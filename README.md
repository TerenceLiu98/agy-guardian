# agy-guardian

[简体中文](README-zh.md)

A native Antigravity plugin that performs automatic risk review for tool calls that need approval when `agy` (or Codeg via `agy acp`) is running in **Accept Edits** mode (recommended) or **Auto** mode. The reviewer is invoked through ACP and is read-only.

## Features

- Uses `agy acp` as the reviewer backend (Gemini Neon + Low thinking by default) and reuses Antigravity's existing login session
- Deterministic fast paths:
  - Workspace file reads and writes pass through
  - Commands inside the sandbox pass through by default (handled by the native Auto flow)
  - `search_web` and internal harness tools pass through
  - Writes to Antigravity or plugin configuration files are hard `deny`
- Reviews Shell commands, MCP calls (including `mcp_codeg-mcp_delegate_to_agent`), out-of-workspace file writes, browser actions, and more
- Reads the Antigravity transcript and separates trusted user requests from untrusted context
- Decision policy: `low / medium → auto_approve`, `high → force_ask` (can auto-approve when explicitly authorized and narrowly scoped), `critical → deny`
- Falls back to Antigravity's native approval flow if review fails or times out
- Audit log written to `<plugin_data>/audit.jsonl`

## Install

```bash
agy plugin validate --strict .
agy plugin install .
```

After installation, plugin hooks load automatically for `agy` CLI and Codeg (which uses `agy acp`).

If you previously configured a global `~/.gemini/config/hooks.json` approval hook, disable it to avoid duplicate review.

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

For Codeg, choose **Accept Edits** in the session mode picker and keep the sandbox/proceed-in-sandbox settings.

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
| `model` | `gemini-4-neon` | Reviewer model |
| `thoughtLevel` | `low` | Thinking level: `low / medium / high / xhigh` |
| `activeModes` | `["accept-edits", "auto"]` | agy execution modes where the plugin is active |
| `timeoutMs` | `60000` | Per-review timeout |
| `sandboxPassthrough` | `true` | Skip review for commands inside the sandbox |
| `approveDecision` | `auto_approve` | Decision returned when approved |
| `fallbackDecision` | `allow` | Fallback when review is unavailable: `allow / ask / force_ask / deny` |
| `auditLog` | `true` | Write audit log |
| `maxTranscriptChars` | `20000` | Transcript character budget sent to the reviewer |

Use the bundled CLI:

```bash
node scripts/cli.mjs status
node scripts/cli.mjs logs 20
node scripts/cli.mjs set model gemini-4-neon
node scripts/cli.mjs set thoughtLevel medium
node scripts/cli.mjs set activeModes accept-edits,auto
```

## Development

```bash
npm test
agy plugin validate --strict .
```

## License

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](LICENSE)

Licensed under the [MIT + No Capture License (MITNC-1.1)](LICENSE). See [LICENSE](LICENSE) for the full terms.
