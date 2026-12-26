import { matchesUserDataDir } from "../electron/main/runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { codexPackageCommand, needsCodexRestart, resolveCodexApp } from "../electron/main/paths";
import { ensureWindowsAppxDesktopCache } from "../electron/main/windows-appx-cache";

const installed = {
  packageName: "OpenAI.Codex",
  packageFullName: "OpenAI.Codex_26.1218.0.0_x64__test",
  packageFamilyName: "OpenAI.Codex_test",
  applicationId: "App",
  installLocation: "C:/WindowsApps/OpenAI.Codex_26.1218.0.0_x64__test",
  executablePath: "C:/WindowsApps/OpenAI.Codex_26.1218.0.0_x64__test/app/ChatGPT.exe",
  productName: "ChatGPT"
};

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-update-"));
  vi.stubEnv("MULTI_LAUNCHER_PLATFORM_OVERRIDE", "win32");
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function gui(folder: string) {
  const dir = path.join(root, folder);
  fs.mkdirSync(dir, { recursive: true });
  const exe = path.join(dir, "ChatGPT.exe");
  fs.writeFileSync(exe, Buffer.alloc(250000));
  return exe;
}

it.each(["WindowsApps", "WindowsAppsCache"])("refreshes an existing %s path", folder => {
  const old = gui(folder + "/OpenAI.Codex_26.1212.0.0_x64__test/app");
  expect(resolveCodexApp(old, installed).executablePath).toBe(installed.executablePath);
});

it("respects a custom desktop executable", () => {
  const custom = gui("portable");
  expect(resolveCodexApp(custom, installed).executablePath).toBe(custom);
});

it("reports a failed extraction instead of launching an older cached version", async () => {
  vi.stubEnv("MULTI_LAUNCHER_DATA_DIR", root);
  vi.stubEnv("LOCALAPPDATA", root);
  const old = gui("WindowsAppsCache/OpenAI.Codex_26.1212.0.0_x64__test/app");
  const resources = path.join(path.dirname(old), "resources");
  fs.mkdirSync(resources);
  fs.writeFileSync(path.join(resources, "app.asar"), "old");
  const executablePath = path.join(root, "missing", "ChatGPT.exe");
  await expect(ensureWindowsAppxDesktopCache({ ...installed, executablePath }))
    .rejects.toThrow(installed.packageFullName);
  expect(fs.existsSync(old)).toBe(true);
});

it("only asks for a restart when the running cache differs from the installed package", () => {
  const current = path.join(root, "WindowsAppsCache", installed.packageFullName, "app", "ChatGPT.exe");
  expect(needsCodexRestart(current.replace("1218", "1212"), installed)).toBe(true);
  expect(needsCodexRestart(current, installed)).toBe(false);
  expect(needsCodexRestart(gui("portable"), installed)).toBe(false);
  expect(needsCodexRestart(current, null)).toBe(false);
});

it("uses only the registered package alias and requires cached instances to restart", () => {
  const desktopAlias = path.join(root, "chatgpt-desktop.exe");
  fs.writeFileSync(desktopAlias, "");
  const pkg = { ...installed, desktopAlias };
  expect(codexPackageCommand(installed.executablePath, pkg)).toBe(desktopAlias);
  expect(codexPackageCommand(gui("portable"), pkg)).toBeNull();
  expect(codexPackageCommand(installed.executablePath, installed)).toBeNull();
  const cached = path.join(root, "WindowsAppsCache", pkg.packageFullName, "app", "ChatGPT.exe");
  expect(needsCodexRestart(cached, pkg)).toBe(true);
  fs.unlinkSync(desktopAlias);
  expect(() => codexPackageCommand(installed.executablePath, pkg)).toThrow("chatgpt-desktop.exe");
});

it("never confuses profiles sharing a directory prefix", () => {
  const cmd = 'ChatGPT.exe "--user-data-dir=C:/Codex Profiles/ala-2" --flag';
  expect(matchesUserDataDir(cmd, "C:/Codex Profiles/ala")).toBe(false);
  expect(matchesUserDataDir(cmd, "C:/Codex Profiles/ala-2")).toBe(true);
});
