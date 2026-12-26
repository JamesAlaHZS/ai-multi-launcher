import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "smol-toml";
import { ensureCodexWindowsSandbox, withMxcPreference } from "../electron/main/codex-windows-sandbox";
import { inheritDefaultCodexResources, mergeCodexSettings } from "../electron/main/codex-config";
import type { ProfileRecord } from "../src/shared/types";

const source = "# local\r\nservice_tier = 'priority'\r\n[features] # custom\r\nother = true\r\n[windows]\r\nsandbox = 'elevated'\r\n";
const generated = 'model = "new"\nmodel_reasoning_effort = "high"\n\n';

describe("Windows Codex profile compatibility", () => {
  let home: string;
  let file: string;
  let profile: ProfileRecord;
  beforeEach(async () => {
    vi.stubEnv("MULTI_LAUNCHER_PLATFORM_OVERRIDE", "win32");
    home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-config-test-"));
    file = path.join(home, "config.toml");
    profile = { engine: "codex", status: "active", paths: { profileHome: home } } as ProfileRecord;
    await fs.writeFile(file, source);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(home, { recursive: true, force: true });
  });

  it("probes the packaged CLI, backs up once and leaves every other byte intact", async () => {
    const probe = vi.fn(async () => true);
    const app = path.join(home, "ChatGPT.exe");
    expect(await ensureCodexWindowsSandbox(profile, app, probe)).toBe("enabled");
    expect(probe).toHaveBeenCalledWith(path.join(home, "resources", "codex.exe"));
    expect(await fs.readFile(file, "utf8")).toBe(source.replace("# custom", "# custom\r\nprefer_mxc = true"));
    expect(await ensureCodexWindowsSandbox(profile, app, probe)).toBe("unchanged");
    expect(probe).toHaveBeenCalledTimes(1);
    const dir = path.join(home, "backups");
    const backups = await fs.readdir(dir);
    expect(backups).toHaveLength(1);
    expect(await fs.readFile(path.join(dir, backups[0]), "utf8")).toBe(source);
  });

  it("leaves unsupported machines and concurrent edits alone", async () => {
    expect(await ensureCodexWindowsSandbox(profile, "gui", async () => false)).toBe("unavailable");
    expect(await fs.readFile(file, "utf8")).toBe(source);
    expect(await ensureCodexWindowsSandbox(profile, "gui", async () => {
      await fs.writeFile(file, "# changed");
      return true;
    })).toBe("concurrent-edit");
    expect(await fs.readFile(file, "utf8")).toBe("# changed");
  });

  it("skips deleted, default, non-Codex and non-Windows profiles", async () => {
    const probe = vi.fn(async () => true);
    for (const fields of [{ status: "deleted" }, { engine: "antigravity" }, { useDefaultHome: true }]) {
      await ensureCodexWindowsSandbox({ ...profile, ...fields } as ProfileRecord, "gui", probe);
    }
    vi.stubEnv("MULTI_LAUNCHER_PLATFORM_OVERRIDE", "darwin");
    await ensureCodexWindowsSandbox(profile, "gui", probe);
    expect(probe).not.toHaveBeenCalled();
  });

  it.each(["[features]\nprefer_mxc=false", "features.prefer_mxc = false", "[windows]\nsandbox='unelevated'", "features = { x = true }"])("honors %s", text => {
    expect(withMxcPreference(text)).toBe(text);
  });

  it("handles new files and keeps MXC and root settings on repeated saves", () => {
    expect(parse(withMxcPreference(generated)).features).toEqual({ prefer_mxc: true });
    const saved = mergeCodexSettings(withMxcPreference(source), generated);
    expect(mergeCodexSettings(saved, generated)).toBe(saved);
    expect(parse(saved)).toMatchObject({ service_tier: "priority", model: "new",
      features: { prefer_mxc: true, other: true }, windows: { sandbox: "elevated" } });
  });

  it("inherits settings tables without account-specific provider definitions or root credentials", async () => {
    const dest = path.join(home, "target");
    await fs.writeFile(file, "api_key='example'\n[features]\nprefer_mxc=false\n[model_providers.work]\nname='work'\n");
    await inheritDefaultCodexResources({ ...profile, paths: { ...profile.paths, profileHome: dest } }, home);
    expect(parse(await fs.readFile(path.join(dest, "config.toml"), "utf8"))).toEqual({
      features: { prefer_mxc: false }
    });
  });

  it("replaces only the managed proxy while retaining other providers", () => {
    const existing = "model='old'\n[model_providers.proxy]\nname='old'\n[model_providers.work]\nname='work'\n";
    const next = generated + "[model_providers.proxy]\nname='new'\n";
    expect(parse(mergeCodexSettings(existing, next)).model_providers).toEqual({
      proxy: { name: "new" }, work: { name: "work" }
    });
  });
});
