import { sign } from "node:crypto";
import type { ApnsConfig } from "./config.ts";

export class ProviderJwt {
  private cached: { token: string; at: number } | undefined;
  constructor(private config: Extract<ApnsConfig, { configured: true }>, private now = Date.now) {}
  token(regenerate = false): string {
    const now = this.now();
    if (!regenerate && this.cached && now >= this.cached.at && now - this.cached.at < 50 * 60_000) return this.cached.token;
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const data = `${encode({ alg: "ES256", kid: this.config.keyId })}.${encode({ iss: this.config.teamId, iat: Math.floor(now / 1000) })}`;
    const token = `${data}.${sign("sha256", Buffer.from(data), { key: this.config.key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
    this.cached = { token, at: now };
    return token;
  }
}
