import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { ProfileRecord } from "../../src/shared/types.js";
import { buildAntigravityLaunchSpec } from "./antigravity-config.js";
import { findExecutable, type ExecutableLookupResult } from "./executable-lookup.js";
import { fileExistsSync } from "./fs-utils.js";
import { findWindowsCodexAppxDesktopApp, getLocalAppDataDir, getRealHomeDir, getRuntimePlatform } from "./paths.js";

const execFileAsync = promisify(execFile);

let cachedWindowsSystemProxy: { value: string | null; checkedAt: number } | null = null;

function normalizeProxyServer(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed) || /^socks/i.test(trimmed)) {
    return trimmed;
  }
  // Windows ProxyServer may be formatted as "http=127.0.0.1:7890;https=127.0.0.1:7890"
  if (trimmed.includes("=")) {
    const parts = trimmed.split(";").map((p) => p.trim());
    const httpsEntry = parts.find((p) => p.toLowerCase().startsWith("https="));
    const httpEntry = parts.find((p) => p.toLowerCase().startsWith("http="));
    const chosen = httpsEntry ?? httpEntry ?? parts[0];
    const value = chosen?.split("=")[1]?.trim();
    if (!value) return null;
    return /^https?:\/\//i.test(value) ? value : `http://${value}`;
  }
  return `http://${trimmed}`;
}

export function detectWindowsSystemProxy(): string | null {
  if (getRuntimePlatform() !== "win32") {
    return null;
  }
  const now = Date.now();
  if (cachedWindowsSystemProxy && now - cachedWindowsSystemProxy.checkedAt < 60_000) {
    return cachedWindowsSystemProxy.value;
  }
  let detected: string | null = null;
  try {
    const output = execFileSync(
      "reg.exe",
      [
        "query",
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
        "/v",
        "ProxyEnable"
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2500 }
    );
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x1/i.test(output);
    if (enabled) {
      const serverOut = execFileSync(
        "reg.exe",
        [
          "query",
          "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
          "/v",
          "ProxyServer"
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2500 }
      );
      const match = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(serverOut);
      if (match?.[1]) {
        detected = normalizeProxyServer(match[1]);
      }
    }
  } catch {
    detected = null;
  }
  cachedWindowsSystemProxy = { value: detected, checkedAt: now };
  return detected;
}

export function resolveEffectiveProxyUrl(profileProxyUrl?: string): string | null {
  const explicit = profileProxyUrl?.trim();
  if (explicit) {
    return normalizeProxyServer(explicit) ?? explicit;
  }
  const envProxy =
    process.env.HTTPS_PROXY?.trim() ||
    process.env.https_proxy?.trim() ||
    process.env.HTTP_PROXY?.trim() ||
    process.env.http_proxy?.trim();
  if (envProxy) {
    return normalizeProxyServer(envProxy) ?? envProxy;
  }
  return detectWindowsSystemProxy();
}

async function readBinaryVersion(executablePath: string): Promise<string | null> {
  const platform = getRuntimePlatform();
  const isCmd = platform === "win32" && /\.(cmd|bat)$/i.test(executablePath);
  try {
    const { stdout, stderr } = isCmd
      ? await execFileAsync("cmd.exe", ["/c", executablePath, "--version"], { timeout: 5000 })
      : await execFileAsync(executablePath, ["--version"], { timeout: 5000 });
    return `${stdout || stderr}`.trim().split(/\r?\n/)[0]?.trim() || null;
  } catch {
    return null;
  }
}

function findNewestLocalCodexExe(): string | null {
  if (getRuntimePlatform() !== "win32") {
    return null;
  }
  const binRoot = path.join(getLocalAppDataDir(), "OpenAI", "Codex", "bin");
  if (!fileExistsSync(binRoot)) {
    return null;
  }
  const matches: Array<{ fullPath: string; mtimeMs: number }> = [];
  try {
    const entries = fs.readdirSync(binRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && entry.name.toLowerCase() === "codex.exe") {
        const fullPath = path.join(binRoot, entry.name);
        matches.push({ fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs });
      } else if (entry.isDirectory()) {
        const nested = path.join(binRoot, entry.name, "codex.exe");
        if (fileExistsSync(nested)) {
          matches.push({ fullPath: nested, mtimeMs: fs.statSync(nested).mtimeMs });
        }
      }
    }
  } catch {
    return null;
  }
  matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return matches[0]?.fullPath ?? null;
}

export async function resolveCodexCliExecutable(
  preferredPath?: string
): Promise<ExecutableLookupResult> {
  const trimmed = preferredPath?.trim();
  if (trimmed && fileExistsSync(trimmed)) {
    return { path: trimmed, version: await readBinaryVersion(trimmed) };
  }

  // Store upgrades leave old extracted CLIs behind. Use the same package as the GUI.
  if (getRuntimePlatform() === "win32" && !process.env.MULTI_LAUNCHER_HOME_OVERRIDE) {
    const app = findWindowsCodexAppxDesktopApp();
    if (app) {
      const bundled = path.join(path.dirname(app.executablePath), "resources", "codex.exe");
      if (fileExistsSync(bundled)) return { path: bundled, version: await readBinaryVersion(bundled) };
    }
  }

  // Prefer native codex.exe bundled by Codex Desktop over npm .cmd wrappers on Windows
  // because .cmd invocations pass through cmd.exe quoting rules.
  const localExe = findNewestLocalCodexExe();
  if (localExe) {
    return { path: localExe, version: await readBinaryVersion(localExe) };
  }

  const fromPath = await findExecutable("codex");
  if (fromPath.path) {
    return fromPath;
  }

  return { path: null, version: null };
}

export async function resolveAgyCliExecutable(
  preferredPath?: string
): Promise<ExecutableLookupResult> {
  const trimmed = preferredPath?.trim();
  if (trimmed && fileExistsSync(trimmed)) {
    return { path: trimmed, version: await readBinaryVersion(trimmed) };
  }

  const fromPath = await findExecutable("agy");
  if (fromPath.path) {
    return fromPath;
  }

  const platform = getRuntimePlatform();
  const home = getRealHomeDir();
  const localAppData = getLocalAppDataDir(home);
  const candidates =
    platform === "win32"
      ? [
          path.join(localAppData, "Programs", "antigravity-cli", "agy.exe"),
          path.join(localAppData, "Programs", "Antigravity CLI", "agy.exe"),
          path.join(localAppData, "Programs", "antigravity", "resources", "bin", "agy.exe"),
          path.join(home, ".local", "bin", "agy.exe")
        ]
      : [
          "/usr/local/bin/agy",
          "/opt/homebrew/bin/agy",
          path.join(home, ".local", "bin", "agy")
        ];

  for (const candidate of candidates) {
    if (fileExistsSync(candidate)) {
      return { path: candidate, version: await readBinaryVersion(candidate) };
    }
  }

  return { path: null, version: null };
}

export function buildIsolatedCodexCliEnv(
  profile: ProfileRecord,
  options: { proxyUrl?: string | null } = {}
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CODEX_HOME: profile.paths.profileHome
  };

  // For ChatGPT OAuth profiles, strip ambient OPENAI_API_KEY / OPENAI_BASE_URL so the CLI
  // authenticates strictly against the profile's isolated auth.json rather than a global API key.
  if (profile.auth.mode === "chatgpt_account") {
    delete env.OPENAI_API_KEY;
    delete env.OPENAI_BASE_URL;
  }

  const proxy =
    options.proxyUrl !== undefined
      ? options.proxyUrl
      : resolveEffectiveProxyUrl(profile.provider.proxyUrl);
  if (proxy) {
    env.HTTP_PROXY = proxy;
    env.HTTPS_PROXY = proxy;
  }

  return env;
}

export function buildIsolatedAgyCliEnv(
  profile: ProfileRecord,
  options: { proxyUrl?: string | null } = {}
): NodeJS.ProcessEnv {
  const launchSpec = buildAntigravityLaunchSpec(profile, "agy", null);
  const env: NodeJS.ProcessEnv = { ...launchSpec.env };
  const proxy =
    options.proxyUrl !== undefined
      ? options.proxyUrl
      : resolveEffectiveProxyUrl(profile.provider.proxyUrl);
  if (proxy) {
    env.HTTP_PROXY = proxy;
    env.HTTPS_PROXY = proxy;
  }
  return env;
}

export function buildCliSpawnArgs(
  executablePath: string,
  args: string[]
): { command: string; args: string[] } {
  if (getRuntimePlatform() === "win32" && /\.(cmd|bat)$/i.test(executablePath)) {
    return {
      command: "cmd.exe",
      args: ["/d", "/s", "/c", executablePath, ...args]
    };
  }
  return { command: executablePath, args };
}
