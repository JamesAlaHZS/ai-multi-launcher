import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { expect, it } from "vitest";
import { focusWindowsProcessWindow } from "../electron/main/windows-window-helper.js";

it.skipIf(process.platform !== "win32").each(["helper-only", "tray"])(
    "never reveals a Chromium helper during Codex startup or wake (%s)", async (scenario) => {
    const child = spawn("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", path.resolve("tests/fixtures/codex-windows.ps1"), scenario
    ], { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
    try {
      const [data] = await Promise.race([
        once(child.stdout, "data"),
        once(child, "exit").then(() => { throw new Error("Window fixture exited early"); })
      ]);
      const [helper, main] = String(data).trim().split(" ");
      expect(helper).toMatch(/^[1-9]\d*$/);
      if (scenario === "tray") expect(main).toMatch(/^[1-9]\d*$/);
      const startup = await focusWindowsProcessWindow(child.pid!, 1000, "codex-start");
      expect(startup.windowHandle).toBeNull();
      const wake = await focusWindowsProcessWindow(child.pid!, 2000, "codex-wake");
      expect(wake.windowHandle).not.toBe(helper);
      expect(wake.windowHandle).toBe(scenario === "tray" ? main : null);
    } finally {
      child.kill();
    }
  }
);
