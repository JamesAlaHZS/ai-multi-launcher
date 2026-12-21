import { expect, it, vi } from "vitest";
import { testProviderConnection } from "../electron/main/provider-test.js";

const input = { engine: "codex", authMode: "chatgpt_account" } as const;

it.each([["EACCES", "10013"], ["EADDRINUSE", "占用"]])("reports %s for Windows login", async (code, message) => {
  const probe = vi.fn().mockResolvedValue(code);
  const result = await testProviderConnection(input, probe, "win32");
  expect(result.ok).toBe(false);
  expect(result.summary).toContain(message);
  expect(result.summary).toContain("1455");
  expect(result.details).toContain("--device-auth");
});

it("checks only local availability for Windows ChatGPT login", async () => {
  const probe = vi.fn().mockResolvedValue(null);
  await testProviderConnection(input, probe, "darwin");
  await testProviderConnection({engine:"antigravity", authMode:"google_account"}, probe, "win32");
  expect(probe).not.toHaveBeenCalled();
  const result = await testProviderConnection(input, probe, "win32");
  expect(probe).toHaveBeenCalledTimes(1);
  expect(result.status).toBe("ok");
});
