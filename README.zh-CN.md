[English](README.md) | [简体中文](README.zh-CN.md)

# AI Multi Launcher（AI 多开助手）

在 Windows 和 macOS 上同时运行多个相互隔离的 AI 桌面客户端配置，目前原生支持 **Google Antigravity（2.0 桌面端 / Antigravity IDE）** 与 **OpenAI Codex / ChatGPT**。每个配置都拥有独立的登录账号、系统凭据域、API Key、自定义网关、模型、应用数据目录与严格隔离的历史会话。

> 本项目架构与交互参照 [JqyModi/codex-multi-launcher](https://github.com/JqyModi/codex-multi-launcher) 设计，采用 **Electron + React 19 + TypeScript** 完整开源实现，并深度适配新增了 **Google Antigravity 双形态（2.0 Hub & IDE）多开隔离管理**。

## 它解决什么问题

- **多 Google 账号同时在线**：在不同 Antigravity 窗口登录个人号、工作号或企业号，通过独立的 `--user-data-dir`、`.gemini` 目录与专属系统凭据域（`ANTIGRAVITY_CREDENTIAL_SCOPE`）彻底解决 Windows 凭据管理器 / macOS Keychain 互相覆盖串号的问题。
- **双引擎统一工作台**：一个管理器同时纳管 **Antigravity 2.0**、**Antigravity IDE** 与 **Codex / ChatGPT Desktop**（Windows 商店版优先使用官方执行别名）。
- **认证与网关自由切换**：
  - **Antigravity**：支持 `Google 账号独立登录 (OAuth)`、`Gemini 官方 API Key`、`自定义 LLM Gateway / 反代（AGY_LLM_GATEWAY_*）`、独立 HTTP/HTTPS 代理及指定 WSL 发行版绑定。
  - **Codex**：支持 `ChatGPT 账号独立登录`、`OpenAI 官方 API Key`、`第三方 Responses 兼容接口`。
- **严格防串号的配置继承与会话同步**：新建配置或手动同步时，仅允许同引擎（Antigravity ↔ Antigravity、Codex ↔ Codex）同步并自动核验源/目标登录账号，跨软件直接阻止、跨账号默认拦截并明确展示各来源已登录邮箱；Codex 同步会自动按每条会话的 `creator_account_id` 过滤异账号记录，并重建本地索引避免跨目录串写。
- **无损迁移已有 Codex 配置**：自动检测本机已有的 `Codex Profile Manager` 配置，一键无损纳管，原目录与历史记录零改动。
- **自定义存储盘与一键跨盘迁移（节省 C 盘空间）**：支持将管理器元数据、Antigravity 多开目录与 Codex 多开目录统一放置在非系统盘（如 `F:\antigravity\profiles`、`F:\CODEX-MULTI\codex-profiles`），并支持将已导入的历史 C 盘配置一键无损迁移到目标盘。
- **常驻双引擎实时剩余额度看护 & 自动 5h 防停滞预热**：
  - **零额度消耗实时看板**：集中查看所有 **Codex**（优先 `codex app-server` `account/rateLimits/read` 实时拉取，并修复 `limit_id="premium"` 遮挡的本地 `rollout` 回退）与 **Antigravity**（基于官方 `agy usage --json` 分组展示 Gemini / Claude 额度）的 5 小时、周剩余额度进度条与重置倒计时。
  - **一键自动 5h 防停滞预热**：基于 Windows 后台计划任务（支持 `WakeToRun` 唤醒睡眠 + 无窗口 `--run-auto-prewarm=<engine>` 触发，关闭管理器也能自动巡检，并内置应用内定时巡检兜底）；Codex 动态从 `models_cache.json` 优先选择现役最轻模型 `gpt-6-luna`（`low` 推理，可选精简系统模板且失败自动回退），Antigravity 自动预热默认关闭可在面板内按需开启；自动跳过已计时、Free 套餐与周额度耗尽账号，零聊天记录污染（Codex 使用 `--ephemeral`，Antigravity 预热后自动 `agy conversations clean <id> --yes`）。

## 核心隔离机制对比

| 隔离维度 | Google Antigravity 引擎 | OpenAI Codex 引擎 |
| --- | --- | --- |
| Electron 实例锁与窗口状态 | 独立 `--user-data-dir`（IDE 额外隔离 `--extensions-dir`） | 独立 `--user-data-dir` + `CODEX_ELECTRON_USER_DATA_PATH` |
| 核心状态与会话目录 | 独立 `HOME` / `USERPROFILE` + `ANTIGRAVITY_GEMINI_DIR` (`~/.antigravity-profiles/<id>/home/.gemini`) | 独立 `CODEX_HOME` (`~/.codex-profiles/<id>/codex-home`) |
| 系统钥匙串 / 凭据隔离 | 强制启用独立文件令牌存储（绕过全局 `gemini:antigravity` Windows 凭据管理器 / Keychain 串号）+ 独立 `ANTIGRAVITY_CREDENTIAL_SCOPE` | 独立 `auth.json` 与 Chromium Profile Cookie 隔离 |
| 开发工具链保持 | 保留真实 `APPDATA` / `LOCALAPPDATA` 并自动关联 `.ssh`、`.gitconfig` | 继承 `AGENTS.md`、`mcp.json`、`skills`、`plugins` |
| 本地密钥保护 | AES-256-GCM 本地主密钥加密存储，日志与诊断自动脱敏 | AES-256-GCM 本地主密钥加密存储，日志与诊断自动脱敏 |

## Windows 上的 Codex、Skydive 和 Ultra

已注册的 Codex 商店包提供 `chatgpt-desktop.exe` 时，助手通过该包专属的执行别名启动，各实例继续使用独立的 `CODEX_HOME` 和浏览器用户数据目录。旧缓存进程需要完全退出后重新打开。尚未完成注册的新版包或缺少此入口的旧包仍可能使用缓存，缓存进程没有 Windows 程序包身份。

通过已注册的 Windows 商店包启动独立配置时，助手会先检查沙箱设置。如果没有显式指定 `prefer_mxc`，且 Windows 沙箱设为 elevated 或尚未设置，助手会用同一版本的 CLI 在临时目录执行一条不联网的测试命令。只有日志确认 MXC 执行成功，才会备份该账号的 `config.toml` 并添加 `[features]` 下的 `prefer_mxc = true`。已有的显式设置会保留。备份位于该配置目录的 `backups` 下。

如果官方版也提示 Windows 拒绝 Skydive 的 UIAccess，请检查应用包是否实际装在非系统盘。即使安装路径以 C 盘开头，它也可能指向另一块盘。可在 Windows 设置的“应用 → 已安装的应用”中移动主应用到系统盘。无需手动搬动多开账号目录。

助手中的推理强度设置控制配置文件的默认值。选择 Ultra 前请确认模型支持该档位。Codex 桌面端还会根据账号的多智能体功能开关和桌面设置过滤可见选项。

## 快速开始（本地开发与打包）

### 环境要求

- Node.js >= 20
- Windows 10/11 x64 或 macOS 12+

### 安装与运行

```bash
git clone https://github.com/JamesAlaHZS/ai-multi-launcher.git
cd ai-multi-launcher
npm install

# 运行类型检查与自动化隔离测试
npm run typecheck
npm test

# 构建并启动桌面应用
npm start
```

### 打包安装包与便携版

```bash
# Windows (生成 NSIS 安装包 + Portable 免安装单文件 exe，输出在 release/ 目录)
npm run dist:win

# macOS (生成 dmg + zip)
npm run dist:mac
```

## 致谢与声明

- 界面交互与 Codex 多开工作流灵感来自 [JqyModi/codex-multi-launcher](https://github.com/JqyModi/codex-multi-launcher)。
- 本项目为独立开源工具，与 Google（Antigravity）及 OpenAI（Codex / ChatGPT）不存在官方隶属或商业合作关系。
- 请勿在 Issue 中公开任何 API Key、OAuth 凭据或私人对话数据；反馈问题时请使用应用内的 **「复制脱敏诊断」** 按钮。
