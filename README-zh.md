# agy-guardian

[English](README.md)

Antigravity 原生插件：在 `agy` 的 **Accept Edits 模式**（推荐）或 **Auto 模式**下，用一个通过 ACP 调用的只读审核模型，对需要确认的工具调用做风险审核。

## 功能

- 通过 `agy acp` 调用审核模型，默认使用 **Gemini Helium + Low thinking**，复用 Antigravity 登录态
- 确定性快速路径：
  - 工作区内的文件读写直接跳过
  - Sandbox 内的命令默认跳过（原生流程处理）
  - `search_web`、内部 harness 工具直接跳过
  - 修改 Antigravity 或插件配置文件的写操作直接 `deny`
- 审核范围：Shell 命令、MCP 调用、工作区外写文件、浏览器等
- 审核证据：读取 Antigravity transcript，仅将 `USER_INPUT` / `USER_EXPLICIT` 视为可信用户请求，assistant / 工具结果 / 文件内容仅作为不可信证据
- 增量 ACP 审核会话：优先 `session/load` 复用会话与上下文，失败自动回退 `session/new`；同会话使用文件锁，锁冲突时执行一次性独立审核，避免并发覆盖状态
- 只读决策缓存：仅缓存低风险、幂等、明确只读的 `allow` 决策（TTL 默认 60 秒，`0` 关闭）；凭证、生产、部署、写/删除等操作永不缓存
- 本地只读 Inspector：读取被引用脚本/文件（`read_file`、`list_dir` 等价能力）、按步读取和搜索 transcript（`read_transcript_step`、`search_transcript` 等价能力），带敏感路径拦截及文件数、行数、字符数、大小限制；不调用 ACP 工具
- 连续拒绝熔断：按会话记录连续拒绝与最近拒绝窗口，达到阈值后直接 `deny` 且不再调用模型；`PreInvocation` 或新的用户请求会重置本轮状态
- 审核结果：`low / medium → auto_approve`，`high → force_ask`（明确授权且范围很窄时可自动通过），`critical → deny`
- 审核失败/超时时回退到 Antigravity 原生审批流程
- 审计日志：`<plugin_data>/audit.jsonl` 记录决策、风险、授权、`policy_fingerprint`、spawn/initialize/session/model 耗时、总耗时、token 用量、缓存/增量命中与 fallback 原因；`node scripts/cli.mjs status` 输出汇总统计

## 安装

### 环境要求

- 已安装 Antigravity CLI（`agy`），并可在 `PATH` 中调用
- `PATH` 中有 Node.js `>= 22.13.0`（插件 hook 通过 `node` 运行）
- 直接从 GitHub 安装时需要能访问 GitHub，并且 `PATH` 中有 `git`

### 方式一：直接从 GitHub 安装（推荐）

`agy plugin install` 支持直接传入 GitHub 仓库地址。它会将仓库克隆到临时目录后安装插件，**不需要手动 clone**：

```bash
# 可选：安装前先校验远程插件
agy plugin validate --strict https://github.com/TerenceLiu98/agy-guardian

# 从 GitHub 克隆并安装
agy plugin install https://github.com/TerenceLiu98/agy-guardian
```

地址请使用仓库 URL，例如 `https://github.com/TerenceLiu98/agy-guardian`（或带 `.git` 后缀的同一地址）。`install` 不支持 `owner/repo` 或 `github:owner/repo` 简写，这类参数会被当作非目录路径拒绝。重复执行安装命令会替换现有安装，并更新到默认分支最新版本。

### 方式二：本地 clone 后安装

适合需要固定某个分支/提交、先阅读代码或参与插件开发的场景：

```bash
git clone https://github.com/TerenceLiu98/agy-guardian.git
cd agy-guardian

agy plugin validate --strict .
agy plugin install .
```

修改本地文件后，再次运行 `agy plugin install .` 即可更新已安装副本。本地安装同样会替换已有安装。

### 验证安装

```bash
agy plugin list
node scripts/cli.mjs status
```

`agy plugin list` 应显示 `agy-guardian (enabled, 0.2.0)`。安装后插件会自动在 `agy` CLI 以及 ACP 会话中生效。

后续更新可再次执行上面的 GitHub 安装命令，或在本地 clone 中运行 `git pull` 后执行 `agy plugin install .`。停用或卸载：

```bash
agy plugin disable agy-guardian
agy plugin uninstall agy-guardian
```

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

使用 ACP 客户端时，请在会话模式选择器选择 **Accept Edits**，并保留 Sandbox / proceed-in-sandbox 设置。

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
| `model` | `gemini-helium` | 审核模型 |
| `thoughtLevel` | `low` | 思考等级：`low / medium / high / xhigh` |
| `activeModes` | `["accept-edits", "auto"]` | 插件生效的 agy 执行模式 |
| `timeoutMs` | `60000` | 单次审核超时 |
| `sandboxPassthrough` | `true` | Sandbox 内命令跳过审核 |
| `approveDecision` | `auto_approve` | 自动通过时返回的决策 |
| `fallbackDecision` | `allow` | 审核不可用时回退决策：`allow / ask / force_ask / deny` |
| `decisionCacheTtlMs` | `60000` | 重复只读决策的缓存 TTL（`0` 关闭） |
| `incrementalSessions` | `true` | 尽量通过 `session/load` 复用 ACP 审核会话 |
| `circuitBreakerMaxConsecutiveDenials` | `3` | 同一轮连续拒绝达到此值后停止自动审核 |
| `circuitBreakerMaxRecentDenials` | `10` | 最近拒绝次数达到此值后停止自动审核 |
| `enableInspector` | `true` | 本地只读检查被引用的脚本/文件 |
| `maxInspectFiles` | `2` | 每次审核最多检查的引用文件数 |
| `auditLog` | `true` | 是否写审计日志 |
| `maxTranscriptChars` | `20000` | 传入审核模型的 transcript 字符上限 |

可参考 `scripts/cli.mjs`：

```bash
node scripts/cli.mjs status
node scripts/cli.mjs logs 20
node scripts/cli.mjs set model gemini-helium
node scripts/cli.mjs set thoughtLevel medium
node scripts/cli.mjs set activeModes accept-edits,auto
```

## 开发

```bash
npm test
agy plugin validate --strict .
npm run benchmark                       # 默认使用 fake ACP 的安全回归集（期望 false_allows: 0）
AGY_GUARDIAN_LIVE=1 npm run benchmark   # 使用真实 agy ACP 审核（复用本机登录态）
```

## 许可证

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](LICENSE)

本项目采用 [MIT + No Capture License (MITNC-1.1)](LICENSE) 授权，完整条款见 [LICENSE](LICENSE)。
