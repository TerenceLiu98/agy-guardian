#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextId = 1000;
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}
function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}
function reviewText() {
  return process.env.FAKE_GUARDIAN_RESPONSE || JSON.stringify({
    risk_level: 'low',
    user_authorization: 'high',
    outcome: 'allow',
    rationale: '测试用低风险判断'
  });
}

rl.on('line', line => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (!msg || typeof msg !== 'object') return;
  if (msg.method === 'initialize') {
    if (process.env.FAKE_GUARDIAN_SERVER_ERROR === '1') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'fake failure' } });
      return;
    }
    reply(msg.id, {
      protocolVersion: 1,
      agentCapabilities: {},
      authMethods: []
    });
    return;
  }
  if (msg.method === 'session/new') {
    reply(msg.id, {
      sessionId: 'fake-session',
      configOptions: [
        { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
        { id: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] },
        { id: 'mode', currentValue: 'default', options: [{ value: 'default' }] }
      ]
    });
    return;
  }
  if (msg.method === 'session/load') {
    if (process.env.FAKE_GUARDIAN_LOAD_ERROR === '1') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'fake load failure' } });
      return;
    }
    reply(msg.id, {
      sessionId: msg.params?.sessionId || 'fake-session',
      configOptions: [
        { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
        { id: 'thought_level', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] }
      ]
    });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    reply(msg.id, {});
    return;
  }
  if (msg.method === 'session/prompt') {
    const text = process.env.FAKE_GUARDIAN_RAW_RESPONSE || reviewText();
    if (process.env.FAKE_GUARDIAN_PROMPT_LOG) {
      try {
        appendFileSync(
          process.env.FAKE_GUARDIAN_PROMPT_LOG,
          `${JSON.stringify({ sessionId: msg.params?.sessionId || '', prompt: msg.params?.prompt?.[0]?.text || '' })}\n`
        );
      } catch {
        // Ignore prompt logging failures in tests.
      }
    }
    if (process.env.FAKE_GUARDIAN_FORCE_PERMISSION === '1') {
      send({
        jsonrpc: '2.0',
        id: nextId++,
        method: 'session/request_permission',
        params: {
          sessionId: 'fake-session',
          toolCall: { toolCallId: 'fake-tool' },
          options: [
            { optionId: 'allow', kind: 'allow_once' },
            { optionId: 'reject', kind: 'reject_once' }
          ]
        }
      });
    }
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'fake-session',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text }
          }
        }
      });
      reply(msg.id, { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } });
    }, 5);
    return;
  }
  if (msg.method === 'session/delete') {
    reply(msg.id, {});
    setTimeout(() => process.exit(0), 5);
    return;
  }
  if (msg.id !== undefined) {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown method' } });
  }
});
