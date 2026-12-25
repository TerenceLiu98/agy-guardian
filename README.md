# agy-guardian

[简体中文](README-zh.md)

A native Antigravity plugin that performs automatic risk review for tool calls that need approval when `agy` is running in **Accept Edits** mode (recommended) or **Auto** mode. The reviewer is invoked through ACP and is read-only.

## Features

- Uses `agy acp` as the reviewer backend (Gemini Helium + Low thinking by default) and reuses Antigravity's existing login session
- Deterministic fast paths:
  - Workspace file reads and writes pass through
  - Commands inside the sandbox pass through by default (handled by the native flow)
  - `search_web` and internal harness tools pass through
  - Writes to Antigravity or plugin configuration files are hard `deny`
- Reviews Shell commands, MCP calls, out-of-workspace file writes, browser actions, and more
- Reads the Antigravity transcript and separates trusted user requests (`USER_INPUT` / `USER_EXPLICIT`) from untrusted assistant, tool, and file content
- Incremental ACP review sessions (`session/load`) with automatic fallback to `session/new`; per-conversation locks prevent concurrent overwrites
- Short-lived cache for repeated low-risk, idempotent, clearly read-only decisions (never credentials, production, deployment, or mutating calls)
- Local read-only inspector for referenced scripts/files and transcript search (no ACP tool execution; sensitive paths and size/line limits enforced)
- Circuit breaker after repeated denied reviews in one conversation, reset by `PreInvocation` or a new user request
- Request-level fallback to the native flow on reviewer failures
- Decision policy: `low / medium → auto_approve`, `high → force_ask` (can auto-approve when explicitly authorized and narrowly scoped), `critical → deny`
- Audit log written to `<plugin_data>/audit.jsonl` with decisions, risk, authorization, policy fingerprint, spawn/initialize/session/model timings, token usage, cache/incremental hits, and fallback reasons; `scripts/cli.mjs status` summarizes these metrics

## Install

### Requirements

- Antigravity CLI (`agy`) installed and available in `PATH`
- Node.js `>= 22.13.0` in `PATH` (the plugin hooks run through `node`)
- For direct GitHub installation: network access to GitHub and `git` in `PATH`

### Option 1: Install directly from GitHub (recommended)

`agy plugin install` accepts a GitHub repository URL. It clones the repository to a temporary directory, installs the plugin, and does not require you to clone it manually:

```bash
# Optional: validate the remote plugin before installing
agy plugin validate --strict https://github.com/TerenceLiu98/agy-guardian

# Clone from GitHub and install
agy plugin install https://github.com/TerenceLiu98/agy-guardian
```

Pass a repository URL such as `https://github.com/TerenceLiu98/agy-guardian` (or the same URL ending in `.git`). Do not use `owner/repo` or `github:owner/repo` shorthand with `install`; those are rejected as non-directory targets. Re-running the install command replaces the existing installation with the latest default branch.

### Option 2: Clone locally and install

Use this when you want a pinned branch/commit, want to inspect the code first, or are developing the plugin:

```bash
git clone https://github.com/TerenceLiu98/agy-guardian.git
cd agy-guardian

agy plugin validate --strict .
agy plugin install .
```

After changing local files, run `agy plugin install .` again to update the installed copy. A local install also replaces any existing installation.

### Verify

```bash
agy plugin list
node scripts/cli.mjs status
```

`agy plugin list` should show `agy-guardian (enabled, 0.2.0)`. The plugin activates automatically for `agy` CLI and ACP sessions after installation.

To update later, run the same GitHub install command again, or run `git pull` followed by `agy plugin install .` in your local clone. To disable or remove it:

```bash
agy plugin disable agy-guardian
agy plugin uninstall agy-guardian
```

## Recommended setup (avoid double review)

Antigravity's built-in **Auto** mode runs its own safety reviewer for commands outside the sandbox. If this plugin is also active, Auto and the plugin can review the same command twice and Auto may still show a permission prompt. To make the plugin the single review layer:

Use **Accept Edits** mode with the terminal sandbox enabled and tool permission set to **proceed-in-sandbox**:

```json
// ~/.gemini/antigravity-cli/settings.json
{
  "agentMode": "accept-edits",
  "enableTerminalSandbox": true,
  "toolPermission": "proceed-in-sandbox"
}
```

For ACP clients, choose **Accept Edits** in the session mode picker and keep the sandbox/proceed-in-sandbox settings.

The plugin is active by default in `activeModes`: `["accept-edits", "auto"]`. Auto still works, but may double-review as described above.

## Settings

Settings are stored in the plugin data directory:

```text
~/.gemini/antigravity-cli/plugin_data/agy-guardian/settings.json
```

Common settings:

| Key | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Enable automatic review |
| `model` | `gemini-helium` | Reviewer model |
| `thoughtLevel` | `low` | Thinking level: `low / medium / high / xhigh` |
| `activeModes` | `["accept-edits", "auto"]` | agy execution modes where the plugin is active |
| `timeoutMs` | `60000` | Per-review timeout |
| `sandboxPassthrough` | `true` | Skip review for commands inside the sandbox |
| `approveDecision` | `auto_approve` | Decision returned when approved |
| `fallbackDecision` | `allow` | Fallback when review is unavailable: `allow / ask / force_ask / deny` |
| `decisionCacheTtlMs` | `60000` | Short-lived cache TTL for repeated read-only decisions (`0` disables) |
| `incrementalSessions` | `true` | Reuse ACP review sessions via `session/load` when possible |
| `circuitBreakerMaxConsecutiveDenials` | `3` | Stop automatic review after consecutive denials in one turn |
| `circuitBreakerMaxRecentDenials` | `10` | Stop automatic review when recent denials exceed this threshold |
| `enableInspector` | `true` | Locally inspect referenced scripts/files in read-only mode |
| `maxInspectFiles` | `2` | Maximum referenced files inspected per review |
| `auditLog` | `true` | Write audit log |
| `maxTranscriptChars` | `20000` | Transcript character budget sent to the reviewer |

Use the bundled CLI:

```bash
node scripts/cli.mjs status
node scripts/cli.mjs logs 20
node scripts/cli.mjs set model gemini-helium
node scripts/cli.mjs set thoughtLevel medium
node scripts/cli.mjs set activeModes accept-edits,auto
```

## Development

```bash
npm test
agy plugin validate --strict .
npm run benchmark                       # fake ACP safety regression set (expects false_allows: 0)
AGY_GUARDIAN_LIVE=1 npm run benchmark   # real agy ACP review cases (uses your agy login)
```

## License

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](LICENSE)

Licensed under the [MIT + No Capture License (MITNC-1.1)](LICENSE). See [LICENSE](LICENSE) for the full terms.
