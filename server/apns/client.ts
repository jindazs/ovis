import { connect, type ClientHttp2Session } from "node:http2";
import type { ApnsDelivery } from "../../shared/apns.ts";
import type { ApnsDevice } from "./devices.ts";
import type { ApnsConfig } from "./config.ts";
import type { ApnsNotification } from "./notifications.ts";
import { ProviderJwt } from "./jwt.ts";

export type ApnsSend = (device: ApnsDevice, notification: ApnsNotification) => Promise<ApnsDelivery>;
export const invalidDevice = (result: ApnsDelivery): boolean => (result.status === 410 && result.reason === "Unregistered")
  || (result.status === 400 && ["BadDeviceToken", "DeviceTokenNotForTopic"].includes(result.reason ?? ""));
const retryable = (result: ApnsDelivery) => result.status === undefined || result.status === 429 || (result.status >= 500 && result.status <= 599);
/** APNs reason strings are untrusted bytes: only this allowlist may leave the sender. */
const REASONS = new Set(["Unregistered", "BadDeviceToken", "DeviceTokenNotForTopic", "ExpiredProviderToken", "InvalidProviderToken", "TooManyRequests", "InternalServerError", "ServiceUnavailable", "Shutdown"]);
export class ApnsClient {
  private sessions = new Map<string, ClientHttp2Session>();
  private jwt: ProviderJwt;
  private stopped = false;
  constructor(private config: Extract<ApnsConfig, { configured: true }>, private now = Date.now,
    private transport?: (host: string, token: string, device: ApnsDevice, message: ApnsNotification) => Promise<ApnsDelivery>,
    private backoff: () => Promise<void> = () => new Promise(resolve => {
      // APNs throttling backoff is a transport policy, not a wait for test readiness.
      const timer = setTimeout(resolve, 250);
      timer.unref();
    }),
    private openSession: (host: string) => ClientHttp2Session = connect) {
    this.jwt = new ProviderJwt(config, now);
  }
  send: ApnsSend = async (device, message) => {
    const host = device.environment === "sandbox" ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com";
    let refreshed = false;
    let retried = false;
    for (;;) {
      if (this.stopped) return { delivered: false, reason: "stopped" };
      let result: ApnsDelivery;
      try { result = await (this.transport ? this.transport(host, this.jwt.token(), device, message) : this.request(host, this.jwt.token(), device, message)); }
      catch { result = { delivered: false, reason: "network" }; }
      if (!refreshed && result.status === 403 && ["ExpiredProviderToken", "InvalidProviderToken"].includes(result.reason ?? "")) {
        refreshed = true;
        this.jwt.token(true);
        continue;
      }
      if (!result.delivered && retryable(result) && !retried) { retried = true; await this.backoff(); continue; }
      return result;
    }
  };
  private session(host: string): ClientHttp2Session {
    const existing = this.sessions.get(host);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const session = this.openSession(host);
    this.sessions.set(host, session);
    const discard = () => { if (this.sessions.get(host) === session) this.sessions.delete(host); session.destroy(); };
    session.on("error", discard);
    session.on("goaway", discard);
    session.on("close", () => { if (this.sessions.get(host) === session) this.sessions.delete(host); });
    session.setTimeout(60_000, discard);
    session.unref();
    return session;
  }
  private request(host: string, jwt: string, device: ApnsDevice, message: ApnsNotification): Promise<ApnsDelivery> {
    return new Promise((resolve) => {
      const stream = this.session(host).request({ ":method": "POST", ":path": `/3/device/${device.token}`, authorization: `bearer ${jwt}`,
        "apns-topic": this.config.topic, "apns-push-type": "alert", "apns-priority": "10", "apns-expiration": String(Math.floor(this.now() / 1000) + 3600), "apns-collapse-id": message.collapseId });
      let status = 0;
      let body = "";
      let done = false;
      const finish = (result: ApnsDelivery) => { if (!done) { done = true; clearTimeout(deadline); resolve(result); } };
      // An absolute deadline also bounds a response that keeps trickling bytes.
      const deadline = setTimeout(() => { finish({ delivered: false, reason: "timeout" }); stream.close(); }, 10_000);
      deadline.unref();
      stream.on("response", headers => { status = Number(headers[":status"]); });
      stream.setEncoding("utf8");
      stream.on("data", chunk => { if (body.length < 4096) body += String(chunk).slice(0, 4096 - body.length); });
      stream.on("error", () => finish({ delivered: false, reason: "network" }));
      stream.on("end", () => {
        let reason: string | undefined;
        try { const value = JSON.parse(body)?.reason; if (REASONS.has(value)) reason = value; } catch {}
        finish({ delivered: status === 200, ...(status ? { status } : {}), ...(reason ? { reason } : {}) });
      });
      stream.on("close", () => finish({ delivered: false, reason: "network" }));
      stream.end(JSON.stringify(message.payload));
    });
  }
  close(): void { this.stopped = true; for (const session of this.sessions.values()) session.destroy(); this.sessions.clear(); }
}
