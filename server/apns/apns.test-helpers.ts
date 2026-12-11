import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UsageReport } from "../../shared/usage.ts";
import { loadApnsConfig } from "./config.ts";
import { parseSettings, type ApnsDevice } from "./devices.ts";

export function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ovis-apns-"));
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const path = join(root, "throwaway.p8");
  writeFileSync(path, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const configFields = { key_path: path, key_id: "TESTKEY123", team_id: "TESTTEAM12" };
  writeFileSync(join(root, "apns.json"), JSON.stringify(configFields), { mode: 0o600 });
  const config = loadApnsConfig(root, {});
  if (!config.configured) throw new Error("throwaway key refused");
  return { root, path, configFields, config, publicKey };
}
export function device(settings: Parameters<typeof parseSettings>[0] = {}, token = "ab".repeat(32)): ApnsDevice {
  return { token, settings: parseSettings(settings)!, device_id: null, environment: "sandbox", bundle_id: "com.jindazs.OvisRemote", created_at: 1, updated_at: 1 };
}
export function report(used: number, reset: number | null = 10_000_000, kind: "session" | "week" = "session"): UsageReport {
  return { providers: [{ id: "claude", key: "test:account", account: "never-in-payload@example.invalid", plan: null, windows: [{ kind, scope: null, used_percent: used, resets_at: reset === null ? null : new Date(reset).toISOString(), starts_at: null }], checked_at: null, problem: null }] };
}
