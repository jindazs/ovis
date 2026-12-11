import { createPrivateKey, type KeyObject } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ApnsDisabledReason } from "../../shared/apns.ts";
import { readStateDocument } from "../state-document.ts";

export const DEFAULT_APNS_TOPIC = "com.jindazs.OvisRemote";
export type ApnsConfig = { configured: true; key: KeyObject; keyId: string; teamId: string; topic: string } | { configured: false; reason: ApnsDisabledReason };
const inside = (root: string, path: string) => { const rel = relative(root, path); return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)); };

/** Never include filesystem errors: a parser error can quote private key material. */
export function loadApnsConfig(stateDir: string, env: NodeJS.ProcessEnv = process.env, appRoot = resolve(import.meta.dir, "../..")): ApnsConfig {
  const off = (reason: ApnsDisabledReason): ApnsConfig => {
    if (reason !== "not_configured") console.warn(`apns: disabled (${reason})`);
    return { configured: false, reason };
  };
  let value: unknown;
  const overrides = [env["OVIS_APNS_KEY_PATH"], env["OVIS_APNS_KEY_ID"], env["OVIS_APNS_TEAM_ID"]];
  if (overrides.every(Boolean)) value = { key_path: overrides[0], key_id: overrides[1], team_id: overrides[2], topic: env["OVIS_APNS_TOPIC"] };
  else {
    try {
      const doc = readStateDocument(join(stateDir, "apns.json"));
      if (doc.kind === "missing") return off(overrides.some(Boolean) ? "config_invalid" : "not_configured");
      if (doc.kind !== "json") return off("config_invalid");
      value = doc.value;
    } catch { return off("config_invalid"); }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return off("config_invalid");
  const fields = value as Record<string, unknown>;
  const { key_path: path, key_id: keyId, team_id: teamId } = fields;
  const topic = fields["topic"] ?? DEFAULT_APNS_TOPIC;
  if (typeof path !== "string" || !isAbsolute(path) || typeof keyId !== "string" || !/^[a-zA-Z0-9]{10}$/.test(keyId)
    || typeof teamId !== "string" || !/^[a-zA-Z0-9]{10}$/.test(teamId) || typeof topic !== "string" || !/^[A-Za-z0-9.-]{1,255}$/.test(topic)) return off("config_invalid");
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) return off("key_not_regular"); // symlinks are deliberately refused
    if (process.platform !== "win32") {
      if (stat.uid !== process.getuid?.()) return off("key_owner");
      if ((stat.mode & 0o077) !== 0) return off("key_permissions");
    }
    const real = realpathSync(path);
    if (inside(realpathSync(appRoot), real)) return off("key_in_repository");
    for (let at = dirname(real);;) {
      if (existsSync(join(at, ".git"))) return off("key_in_repository");
      const parent = dirname(at);
      if (parent === at) break;
      at = parent;
    }
  } catch { return off("key_unreadable"); }
  let bytes: Buffer;
  try { bytes = readFileSync(path); } catch { return off("key_unreadable"); }
  let key: KeyObject;
  try { key = createPrivateKey(bytes); } catch { return off("key_invalid"); }
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") return off("key_invalid");
  return { configured: true, key, keyId, teamId, topic };
}
