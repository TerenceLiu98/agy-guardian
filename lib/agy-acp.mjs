import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseAssessment } from './guardian.mjs';

class AcpError extends Error {}

class AcpClient {
  constructor(child, deadline) {
    this.child = child;
    this.deadline = deadline;
    this.buffer = '';
    this.pending = new Map();
    this.nextId = 1;
    this.chunks = [];
    this.sessionId = null;
    this.closed = false;
    this.error = null;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => this.onData(chunk));
    child.stdout.on('end', () => this.fail(new AcpError('ACP process stdout ended')));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', () => {
      // Keep stderr drained; diagnostics are intentionally quiet.
    });
    child.on('error', error => this.fail(new AcpError(`ACP process error: ${error.message}`)));
    child.on('exit', code => {
      if (!this.closed) this.fail(new AcpError(`ACP process exited with code ${code}`));
    });
  }

  fail(error) {
    if (this.closed) return;
    this.error = error;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  onData(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        this.fail(new AcpError('ACP returned invalid JSON'));
        return;
      }
      this.dispatch(message);
    }
  }

  dispatch(message) {
    if (!message || typeof message !== 'object') return;
    if (typeof message.method === 'string') {
      if (message.id !== undefined && message.id !== null) {
        this.handleServerRequest(message);
      } else {
        this.handleNotification(message);
      }
      return;
    }
    if (message.id === undefined) return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      pending.reject(new AcpError(`${message.error.message || 'ACP request failed'}`));
    } else {
      pending.resolve(message.result);
    }
  }

  handleNotification(message) {
    if (message.method !== 'session/update') return;
    const params = message.params || {};
    if (this.sessionId && params.sessionId !== this.sessionId) return;
    const update = params.update || {};
    const meta = update._meta || update.meta;
    if (meta && typeof meta === 'object' && 'opencode/child-session' in meta) return;
    if (update.sessionUpdate !== 'agent_message_chunk') return;
    const content = update.content || {};
    if (content.type === 'text' && typeof content.text === 'string') {
      this.chunks.push(content.text);
    }
  }

  handleServerRequest(message) {
    const method = message.method;
    if (method === 'session/request_permission') {
      const options = Array.isArray(message.params?.options) ? message.params.options : [];
      const reject = options.find(option => option && ['reject_once', 'reject_always'].includes(option.kind));
      const result = reject?.optionId
        ? { outcome: { outcome: 'selected', optionId: reject.optionId } }
        : { outcome: { outcome: 'cancelled' } };
      this.send({ jsonrpc: '2.0', id: message.id, result });
      return;
    }
    this.send({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32601, message: 'Not supported by agy-guardian reviewer' }
    });
  }

  send(message) {
    if (!this.child.stdin || this.child.stdin.destroyed) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method, params) {
    if (this.error) {
      return Promise.reject(this.error);
    }
    const id = this.nextId;
    this.nextId += 1;
    const remaining = this.deadline - Date.now();
    if (remaining <= 0) {
      return Promise.reject(new AcpError(`ACP ${method} timed out`));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AcpError(`ACP ${method} timed out`));
      }, remaining);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(resolve, timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function shutdown(child) {
  if (!child) return;
  try {
    if (child.stdin && !child.stdin.destroyed) child.stdin.end();
  } catch {
    // Ignore close failures.
  }
  await waitForExit(child, 1200);
  if (child.exitCode === null && child.signalCode === null) {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore kill failures.
      }
    }
    await waitForExit(child, 1000);
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill failures.
      }
    }
  }
}

async function setConfigOption(client, sessionId, configId, value) {
  await client.request('session/set_config_option', { sessionId, configId, value });
}

export async function reviewWithAgy({
  settings,
  fullPrompt,
  followUpPrompt = null,
  resumeSessionId = null,
  persistSession = false,
  dataDir,
  agyBinary = 'agy',
  env = process.env
}) {
  const startedAt = Date.now();
  const reviewerWorkspace = join(dataDir, 'reviewer-workspace');
  mkdirSync(reviewerWorkspace, { recursive: true, mode: 0o700 });
  const deadline = startedAt + settings.timeoutMs;
  const timings = {
    spawnMs: 0,
    initializeMs: 0,
    sessionMs: 0,
    modelMs: 0
  };
  let child;
  let client;
  let sessionId = null;
  let reusedSession = false;
  let sessionReady = false;
  let success = false;
  let loadError = null;

  async function configureOptions(options) {
    const modelOption = options.find(option => option?.id === 'model');
    if (modelOption && modelOption.currentValue !== settings.model) {
      await setConfigOption(client, sessionId, 'model', settings.model);
    }
    const thoughtOption = options.find(option => option?.id === 'thought_level');
    if (thoughtOption && thoughtOption.currentValue !== settings.thoughtLevel) {
      await setConfigOption(client, sessionId, 'thought_level', settings.thoughtLevel);
    }
  }

  async function createNewSession() {
    const session = await client.request('session/new', {
      cwd: reviewerWorkspace,
      mcpServers: []
    });
    if (!session || typeof session.sessionId !== 'string' || !session.sessionId) {
      throw new AcpError('ACP session/new returned no sessionId');
    }
    sessionId = session.sessionId;
    client.sessionId = sessionId;
    const options = Array.isArray(session.configOptions) ? session.configOptions : [];
    await configureOptions(options);
    sessionReady = true;
    return session;
  }

  try {
    const spawnStart = Date.now();
    child = spawn(agyBinary, ['acp'], {
      cwd: reviewerWorkspace,
      env: {
        ...env,
        AGY_GUARDIAN_REVIEWER: '1',
        NO_COLOR: '1'
      },
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    client = new AcpClient(child, deadline);
    timings.spawnMs = Date.now() - spawnStart;

    const initializeStart = Date.now();
    await client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false
      }
    });
    timings.initializeMs = Date.now() - initializeStart;

    const sessionStart = Date.now();
    if (resumeSessionId && settings.incrementalSessions !== false) {
      try {
        client.sessionId = resumeSessionId;
        const loaded = await client.request('session/load', {
          sessionId: resumeSessionId,
          cwd: reviewerWorkspace,
          mcpServers: []
        });
        client.chunks = [];
        sessionId = resumeSessionId;
        const loadedOptions = Array.isArray(loaded?.configOptions) ? loaded.configOptions : [];
        await configureOptions(loadedOptions);
        reusedSession = true;
        sessionReady = true;
      } catch (error) {
        loadError = error?.message || String(error);
        reusedSession = false;
        sessionId = null;
        client.sessionId = null;
        client.chunks = [];
        await createNewSession();
      }
    } else {
      await createNewSession();
    }
    timings.sessionMs = Date.now() - sessionStart;

    if (!sessionReady || !sessionId) {
      throw new AcpError('ACP reviewer session is not ready');
    }
    const promptText = reusedSession ? (followUpPrompt || fullPrompt) : fullPrompt;
    if (!promptText) {
      throw new AcpError('missing reviewer prompt');
    }

    let promptStart = Date.now();
    let promptResult;
    try {
      promptResult = await client.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: promptText }]
      });
    } catch (error) {
      if (!reusedSession) throw error;
      // Loaded session could not continue; fall back to a fresh full review.
      loadError = error?.message || String(error);
      reusedSession = false;
      client.chunks = [];
      const fallbackStart = Date.now();
      await createNewSession();
      timings.sessionMs += Date.now() - fallbackStart;
      promptStart = Date.now();
      promptResult = await client.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: fullPrompt }]
      });
    }
    timings.modelMs = Date.now() - promptStart;

    const text = client.chunks.join('');
    const assessment = parseAssessment(text);
    success = true;
    return {
      assessment,
      elapsedMs: Date.now() - startedAt,
      model: settings.model,
      thoughtLevel: settings.thoughtLevel,
      sessionId,
      reusedSession,
      timings,
      usage: promptResult?.usage || null,
      loadError
    };
  } finally {
    if (client && sessionId && !(persistSession && success)) {
      try {
        if (deadline - Date.now() > 500) {
          await client.request('session/delete', { sessionId });
        }
      } catch {
        // Session cleanup is best effort.
      }
    }
    if (client) client.closed = true;
    await shutdown(child);
  }
}
