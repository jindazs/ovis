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
export function parseSettings(value: unknown, stored?: ApnsUsageSettings, patch = false): ApnsUsageSettings | null {
  if (value === undefined && !patch) value = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const fields = value as Record<string, unknown>;
  const valid = (n: unknown) => typeof n === "number" && Number.isInteger(n) && n >= 50 && n <= 99;
  if ("warning_percent" in fields && !valid(fields["warning_percent"])) return null;
  const levels = "warning_percents" in fields ? fields["warning_percents"]
    : "warning_percent" in fields ? [fields["warning_percent"]] : stored?.warning_percents ?? [95];
  if (!Array.isArray(levels) || !levels.length || levels.length > 3 || !levels.every(valid) || new Set(levels).size !== levels.length) return null;
  const warning_percents = [...levels].sort((a, b) => a - b);
  const { enabled, warning_enabled, limit_enabled, reset_enabled, language, all_accounts_only, chat_enabled, card_approval_enabled, chat_preview } = {
    enabled: true, warning_enabled: true, limit_enabled: true, reset_enabled: false, language: "en",
    all_accounts_only: stored?.all_accounts_only ?? true, chat_enabled: stored?.chat_enabled ?? true, chat_preview: stored?.chat_preview ?? true,
    card_approval_enabled: stored?.card_approval_enabled ?? true,
    ...(patch ? stored : {}), ...fields,
  };
  if (![enabled, warning_enabled, limit_enabled, reset_enabled, all_accounts_only, chat_enabled, card_approval_enabled, chat_preview].every(v => typeof v === "boolean")
    || (language !== "en" && language !== "ja")) return null;
  return { enabled, warning_enabled, warning_percent: warning_percents[0]!, warning_percents, limit_enabled, reset_enabled, language, all_accounts_only, chat_enabled, card_approval_enabled, chat_preview };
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
