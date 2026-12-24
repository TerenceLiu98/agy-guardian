# agy-guardian

[English](README.md)

Antigravity 原生插件：在 `agy` / Codeg（`agy acp`）的 **Accept Edits 模式**（推荐）或 **Auto 模式**下，用一个通过 ACP 调用的只读审核模型，对需要确认的工具调用做风险审核。

## 功能

- 通过 `agy acp` 调用审核模型，默认使用 **Gemini Neon + Low thinking**，复用 Antigravity 登录态
- 确定性快速路径：
  - 工作区内的文件读写直接跳过
  - Sandbox 内的命令默认跳过（原生 Auto 流程处理）
  - `search_web`、内部 harness 工具直接跳过
  - 修改 Antigravity 或插件配置文件的写操作直接 `deny`
- 审核范围：Shell 命令、MCP（包括 `mcp_codeg-mcp_delegate_to_agent`）、工作区外写文件、浏览器等
- 审核证据：读取 Antigravity transcript，区分可信用户请求与不可信上下文
- 审核结果：`low / medium → auto_approve`，`high → force_ask`（明确授权且范围很窄时可自动通过），`critical → deny`
- 审核失败/超时时回退到 Antigravity 原生审批流程
- 审计日志：`<plugin_data>/audit.jsonl`

## 安装

```bash
agy plugin validate --strict .
agy plugin install .
```

安装后，插件 Hook 会随 `agy` CLI 以及 Codeg（内部使用 `agy acp`）自动加载。

如果之前配置了旧的全局 `~/.gemini/config/hooks.json` 审批 Hook，请同时停用它，避免重复审核。

## 推荐配置（避免双重审核）

Antigravity 内置 **Auto** 模式会对需要离开 Sandbox 的命令运行自己的安全审核器。如果同时启用本插件，同一条命令可能被 Auto 和插件审核两次，而且 Auto 仍可能弹出权限确认。为了让插件成为唯一的审核层，建议：

使用 **Accept Edits** 模式，开启终端 Sandbox，并将工具权限设为 **proceed-in-sandbox**：

```json
// ~/.gemini/antigravity-cli/settings.json
{
  "agentMode": "accept-edits",
  "enableTerminalSandbox": true,
  "toolPermission": "proceed-in-sandbox"
}
```

Codeg 中请在会话模式选择器选择 **Accept Edits**，并保留 Sandbox / proceed-in-sandbox 设置。

插件默认的 `activeModes` 为 `["accept-edits", "auto"]`。Auto 模式仍然支持，但可能出现上述双重审核。

## 设置

配置存放在插件数据目录：

```text
~/.gemini/antigravity-cli/plugin_data/agy-guardian/settings.json
```

常用设置：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否启用插件审核 |
| `model` | `gemini-4-neon` | 审核模型 |
| `thoughtLevel` | `low` | 思考等级：`low / medium / high / xhigh` |
| `activeModes` | `["accept-edits", "auto"]` | 插件生效的 agy 执行模式 |
| `timeoutMs` | `60000` | 单次审核超时 |
| `sandboxPassthrough` | `true` | Sandbox 内命令跳过审核 |
| `approveDecision` | `auto_approve` | 自动通过时返回的决策 |
| `fallbackDecision` | `allow` | 审核不可用时回退决策：`allow / ask / force_ask / deny` |
| `auditLog` | `true` | 是否写审计日志 |
| `maxTranscriptChars` | `20000` | 传入审核模型的 transcript 字符上限 |

可参考 `scripts/cli.mjs`：

```bash
node scripts/cli.mjs status
node scripts/cli.mjs logs 20
node scripts/cli.mjs set model gemini-4-neon
node scripts/cli.mjs set thoughtLevel medium
node scripts/cli.mjs set activeModes accept-edits,auto
```

## 开发

```bash
npm test
agy plugin validate --strict .
```

## 许可证

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](LICENSE)

本项目采用 [MIT + No Capture License (MITNC-1.1)](LICENSE) 授权，完整条款见 [LICENSE](LICENSE)。
