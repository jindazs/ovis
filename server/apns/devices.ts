import { join } from "node:path";
import type { ApnsEnvironment, ApnsUsageSettings } from "../../shared/apns.ts";
import { privateStateRefusal, writePrivateState } from "../private-state.ts";
import { readStateDocument } from "../state-document.ts";

export interface ApnsDevice {
  token: string;
  environment: ApnsEnvironment;
  bundle_id: string;
  settings: ApnsUsageSettings;
  device_id: string | null;
  created_at: number;
  updated_at: number;
}
export const validToken = (token: unknown): token is string => typeof token === "string" && /^[a-fA-F0-9]{64,200}$/.test(token);
export function parseSettings(value: unknown): ApnsUsageSettings | null {
  if (value === undefined) value = {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const fields = value as Record<string, unknown>;
  const result = { enabled: true, warning_enabled: true, warning_percent: 90, limit_enabled: true, reset_enabled: false, language: "en", ...fields };
  if (![result.enabled, result.warning_enabled, result.limit_enabled, result.reset_enabled].every(v => typeof v === "boolean")
    || !Number.isInteger(result.warning_percent) || result.warning_percent < 50 || result.warning_percent > 99 || !["en", "ja"].includes(result.language)) return null;
  return { enabled: result.enabled, warning_enabled: result.warning_enabled, warning_percent: result.warning_percent, limit_enabled: result.limit_enabled, reset_enabled: result.reset_enabled, language: result.language as "en" | "ja" };
}

/** Invalid private records fail closed rather than becoming an empty registry. */
export function readPrivateDocument(path: string): unknown {
  if (privateStateRefusal(path) !== null) throw new Error("apns: private state refused");
  const doc = readStateDocument(path);
  if (doc.kind === "malformed") throw new Error("apns: invalid state document");
  return doc.kind === "json" ? doc.value : undefined;
}
export class ApnsDevices {
  private path: string;
  private rows: ApnsDevice[];
  constructor(stateDir: string) {
    this.path = join(stateDir, "apns-devices.json");
    const saved = readPrivateDocument(this.path);
    if (saved !== undefined && (!Array.isArray(saved) || saved.length > 20 || !saved.every(row => row && validToken(row.token) && ["production", "sandbox"].includes(row.environment)
      && typeof row.bundle_id === "string" && (row.device_id === null || typeof row.device_id === "string") && Number.isFinite(row.created_at) && Number.isFinite(row.updated_at) && parseSettings(row.settings)))) throw new Error("apns: invalid device registry");
    this.rows = ((saved ?? []) as ApnsDevice[]).map(row => ({ ...row, token: row.token.toLowerCase(), settings: parseSettings(row.settings)! }));
    if (new Set(this.rows.map(row => row.token)).size !== this.rows.length) throw new Error("apns: duplicate device registry entries");
  }
  list(): readonly ApnsDevice[] { return this.rows; }
  get(token: string): ApnsDevice | undefined { return this.rows.find(row => row.token === token); }
  upsert(row: ApnsDevice): boolean {
    const old = this.get(row.token);
    if (!old && this.rows.length >= 20) return false;
    this.save([...this.rows.filter(held => held.token !== row.token), { ...row, created_at: old?.created_at ?? row.created_at }]);
    return true;
  }
  remove(token: string): void { this.save(this.rows.filter(row => row.token !== token)); }
  revokeDevice(id: string): void { this.save(this.rows.filter(row => row.device_id !== id)); }
  private save(rows: ApnsDevice[]): void { writePrivateState(this.path, rows); this.rows = rows; }
}
