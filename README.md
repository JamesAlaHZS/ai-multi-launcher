[English](README.md) | [简体中文](README.zh-CN.md)

# AI Multi Launcher

Run multiple isolated AI desktop client instances side-by-side on Windows and macOS — natively supporting **Google Antigravity (2.0 Desktop & Antigravity IDE)** and **OpenAI Codex / ChatGPT Desktop**. Each profile maintains its own OAuth account session, OS credential scope, API key, custom gateway, model configuration, skills/MCPs, and account-isolated conversation history.

> Inspired by [JqyModi/codex-multi-launcher](https://github.com/JqyModi/codex-multi-launcher), built from scratch as a clean open-source **Electron + React 19 + TypeScript** desktop manager with first-class **Google Antigravity** multi-instance management.

## Key Features

- **True Multi-Account Antigravity Isolation**:
  - Dedicated `--user-data-dir` (plus `--extensions-dir` for Antigravity IDE).
  - Dedicated `.gemini` directory (`ANTIGRAVITY_GEMINI_DIR` + scoped `HOME`/`USERPROFILE` while preserving real `APPDATA`/`LOCALAPPDATA` and linking `.ssh` & `.gitconfig`).
  - Dedicated per-profile file-based OAuth token storage (bypassing the shared global `gemini:antigravity` OS Keyring entry in Windows Credential Manager / macOS Keychain) + dedicated `ANTIGRAVITY_CREDENTIAL_SCOPE=agy-profile-<id>` for plugin credentials.
- **Unified Dual-Engine Workspace**:
  - Manage **Antigravity 2.0**, **Antigravity IDE**, and **Codex / ChatGPT Desktop** (including Microsoft Store app execution aliases on Windows) in one app.
- **Flexible Auth & Custom Gateways**:
  - **Antigravity**: Google Account OAuth Login, Official `GEMINI_API_KEY`, or Custom LLM Gateway (`AGY_LLM_GATEWAY_*`), plus per-profile proxy & WSL distro binding.
  - **Codex**: ChatGPT Account Login, Official `OPENAI_API_KEY`, or Third-Party `responses`-compatible Base URL.
- **Strict Engine & Account-Safe Sync**:
  - Inherit MCP servers, Skills, Plugins, and global rules, or sync conversation history strictly within the same engine with automatic Google / ChatGPT account verification. Cross-engine sync is always blocked, cross-account sync is blocked by default with clear per-source account labels, and Codex sync filters out foreign `creator_account_id` sessions while reconciling local SQLite indexes safely.
  - Non-destructively detect and import existing `Codex Profile Manager` profiles in one click.
  - **Custom Drive Storage & 1-Click Migration**: Store manager data and isolated `.gemini` / `CODEX_HOME` / `user-data` directories on any secondary drive (e.g., `F:\`) to save `C:` drive space, and migrate existing profiles across drives in one click.
- **Always-On Dual-Engine Quota Guard & Automatic 5h Keep-Alive**:
  - Live zero-cost remaining-quota dashboard across all isolated **Codex** (`codex app-server` `account/rateLimits/read` with `limit_id="codex"` rollout fallback) and **Antigravity** (`agy usage --json`) profiles, showing draining remaining-quota bars, active countdowns, and reset credits.
  - One-switch automatic 5-hour window keep-alive powered by Windows Task Scheduler (`WakeToRun` + headless `--run-auto-prewarm=<engine>`, with automatic in-app keep-alive timer fallback), dynamic lightweight model selection (`gpt-6-luna` + `low` effort by default), optional compact system prompt override with automatic fallback, automatic skip for already-active / non-5h / weekly-exhausted accounts, and zero chat-history clutter (`--ephemeral` for Codex; automatic `agy conversations clean <id> --yes` for Antigravity). Antigravity auto-prewarm is off by default and toggleable per engine.
- **Security by Default**:
  - API keys encrypted locally via **AES-256-GCM** (`0600` master key). Diagnostics and launch logs automatically redact sensitive fields.

## Codex on Windows

The launcher prefers the registered package’s `chatgpt-desktop.exe` alias, keeping each profile’s `CODEX_HOME` and browser data separate. Quit cached instances fully before reopening. Staged updates awaiting registration and older packages without the alias may still use a cache without package identity.

When opening an isolated Store profile without an explicit `prefer_mxc` preference and with an elevated or unspecified Windows sandbox, the launcher tests MXC using the bundled CLI in a temporary directory. Only a confirmed MXC run enables `features.prefer_mxc`. The original configuration is backed up under the profile’s `backups` directory. Explicit preferences are preserved.

If Windows denies Skydive UIAccess even in the official app, check the physical installation drive. A path under WindowsApps may be a junction. Windows Settings can move the app to the system drive independently of launcher profiles.

The reasoning effort selector sets a profile default. Ultra requires model support. The desktop picker also checks desktop settings and multi-agent availability for the account.

## Development & Packaging

```bash
git clone https://github.com/JamesAlaHZS/ai-multi-launcher.git
cd ai-multi-launcher
npm install

# Typecheck & run automated tests
npm run typecheck
npm test

# Build & launch Electron app
npm start

# Package Windows NSIS installer & Portable .exe (outputs to release/)
npm run dist:win

# Package macOS .dmg & .zip
npm run dist:mac
```

## License

[MIT](LICENSE)
