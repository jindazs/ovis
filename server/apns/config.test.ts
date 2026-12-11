import { describe, expect, it } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "./apns.test-helpers.ts";
import { loadApnsConfig } from "./config.ts";
import { ProviderJwt } from "./jwt.ts";

describe("private APNs config", () => {
  it("loads only private P-256 keys outside repositories, refusing symlinks", () => {
    const f = fixture();
    const load = () => loadApnsConfig(f.root, {});
    try {
      expect(load().configured).toBe(true);
      if (process.platform !== "win32") {
        chmodSync(f.path, 0o644);
        expect(load()).toEqual({ configured: false, reason: "key_permissions" });
        chmodSync(f.path, 0o600);
      }
      mkdirSync(join(f.root, ".git"));
      expect(load()).toEqual({ configured: false, reason: "key_in_repository" });
      rmSync(join(f.root, ".git"), { recursive: true });
      const link = join(f.root, "link.p8");
      symlinkSync(f.path, link);
      writeFileSync(join(f.root, "apns.json"), JSON.stringify({ ...f.configFields, key_path: link }));
      expect(load()).toEqual({ configured: false, reason: "key_not_regular" });
      writeFileSync(join(f.root, "apns.json"), JSON.stringify(f.configFields));
      const wrong = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
      writeFileSync(f.path, wrong.privateKey.export({ type: "pkcs8", format: "pem" }));
      expect(load()).toEqual({ configured: false, reason: "key_invalid" });
      rmSync(f.path);
      expect(load()).toEqual({ configured: false, reason: "key_unreadable" });
      mkdirSync(f.path);
      expect(load()).toEqual({ configured: false, reason: "key_not_regular" });
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
  it("handles absent, malformed and environment configuration without reading real state", () => {
    const f = fixture();
    try {
      writeFileSync(join(f.root, "apns.json"), "not json");
      expect(loadApnsConfig(f.root, {})).toEqual({ configured: false, reason: "config_invalid" });
      expect(loadApnsConfig(f.root, { OVIS_APNS_KEY_PATH: f.path, OVIS_APNS_KEY_ID: "TESTKEY123", OVIS_APNS_TEAM_ID: "TESTTEAM12" }).configured).toBe(true);
      expect(loadApnsConfig(f.root, { OVIS_APNS_KEY_PATH: f.path, OVIS_APNS_KEY_ID: "bad", OVIS_APNS_TEAM_ID: "TESTTEAM12" })).toEqual({ configured: false, reason: "config_invalid" });
      rmSync(join(f.root, "apns.json"));
      expect(loadApnsConfig(f.root, {})).toEqual({ configured: false, reason: "not_configured" });
      expect(loadApnsConfig(f.root, { OVIS_APNS_KEY_ID: "TESTKEY123" })).toEqual({ configured: false, reason: "config_invalid" });
      expect(loadApnsConfig(f.root, { OVIS_APNS_KEY_PATH: f.path, OVIS_APNS_KEY_ID: "TESTKEY123", OVIS_APNS_TEAM_ID: "TESTTEAM12" }, f.root)).toEqual({ configured: false, reason: "key_in_repository" });
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
});
it("signs verifiable ES256 JWTs, reuses them for 50 minutes and regenerates on demand", () => {
  const f = fixture();
  try {
    let now = 100_000;
    const jwt = new ProviderJwt(f.config, () => now);
    const first = jwt.token();
    const [header, claims, signature] = first.split(".");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({ alg: "ES256", kid: "TESTKEY123" });
    expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toEqual({ iss: "TESTTEAM12", iat: 100 });
    expect(Buffer.from(signature!, "base64url").length).toBe(64);
    expect(verify("sha256", Buffer.from(`${header}.${claims}`), { key: f.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature!, "base64url"))).toBe(true);
    now += 49 * 60_000;
    expect(jwt.token()).toBe(first);
    expect(jwt.token(true)).not.toBe(first);
    const second = jwt.token();
    now += 50 * 60_000;
    expect(jwt.token()).not.toBe(second);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
