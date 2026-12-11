import { expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { connect, createServer } from "node:http2";
import type { AddressInfo } from "node:net";
import type { ApnsDelivery } from "../../shared/apns.ts";
import { ApnsClient, invalidDevice } from "./client.ts";
import { device, fixture } from "./apns.test-helpers.ts";
import { notification } from "./notifications.ts";

const message = notification({ category: "test", language: "en" }, 0, "en");
it("retries network/timeout/429/5xx once, regenerates rejected JWTs once, and never retries other errors", async () => {
  const f = fixture();
  try {
    for (const failure of [{ delivered: false, reason: "network" }, { delivered: false, reason: "timeout" }, { delivered: false, status: 429 }, { delivered: false, status: 500 }, { delivered: false, status: 503 }, { delivered: false, status: 400, reason: "BadDeviceToken" }, { delivered: false, status: 410, reason: "Unregistered" }] satisfies ApnsDelivery[]) {
      let calls = 0;
      let backs = 0;
      const client = new ApnsClient(f.config, Date.now, async (host) => { expect(host).toBe("https://api.sandbox.push.apple.com"); calls++; return failure; }, async () => { backs++; });
      await client.send(device(), message);
      expect(calls).toBe(failure.status === 400 || failure.status === 410 ? 1 : 2);
      expect(backs).toBe(calls - 1);
      client.close();
    }
    let calls = 0;
    const tokens: string[] = [];
    const client = new ApnsClient(f.config, () => 100_000, async (host, jwt) => {
      expect(host).toBe("https://api.push.apple.com");
      tokens.push(jwt); calls++;
      return { delivered: false, status: 403, reason: "InvalidProviderToken" };
    }, async () => {});
    await client.send({ ...device(), environment: "production" }, message);
    expect(calls).toBe(2);
    expect(tokens[0]).not.toBe(tokens[1]);
    client.close();
    expect(invalidDevice({ delivered: false, status: 400, reason: "DeviceTokenNotForTopic" })).toBe(true);
    expect(invalidDevice({ delivered: false, status: 403, reason: "InvalidProviderToken" })).toBe(false);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
it("sends HTTP/2 headers and payload under Bun, reuses sessions, sanitizes replies and closes", async () => {
  const f = fixture();
  const server = createServer();
  let requests = 0;
  let sessions = 0;
  server.on("session", () => { sessions++; });
  server.on("stream", (stream, headers) => {
    requests++;
    expect(headers[":path"]).toBe(`/3/device/${device().token}`);
    expect(headers["apns-topic"]).toBe("com.jindazs.OvisRemote");
    expect(headers["apns-push-type"]).toBe("alert");
    expect(headers["apns-priority"]).toBe("10");
    expect(headers["apns-expiration"]).toBe("3700");
    expect(headers["apns-collapse-id"]).toBe("ovis:test");
    expect(headers["authorization"]?.toString().startsWith("bearer ")).toBe(true);
    let body = "";
    stream.on("data", chunk => { body += chunk; });
    stream.on("end", () => {
      expect(JSON.parse(body)).toEqual(message.payload);
      stream.respond({ ":status": requests === 1 ? 200 : 400 });
      stream.end(requests === 1 ? "" : JSON.stringify({ reason: device().token }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const client = new ApnsClient(f.config, () => 100_000, undefined, async () => {}, () => connect(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  try {
    expect(await client.send(device(), message)).toEqual({ delivered: true, status: 200 });
    expect(await client.send(device(), message)).toEqual({ delivered: false, status: 400 });
    expect(sessions).toBe(1);
  } finally { client.close(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(f.root, { recursive: true, force: true }); }
});
it("bounds a trickling HTTP/2 response to ten seconds and retries it once", async () => {
  const f = fixture();
  const server = createServer();
  let requests = 0;
  server.on("stream", stream => {
    requests++;
    stream.on("error", () => {});
    stream.on("data", () => {});
    stream.on("end", () => {
      stream.respond({ ":status": 200 });
      if (requests > 1) { stream.end(); return; }
      // Keep activity going: an inactivity timeout alone would never finish this response.
      const trickle = setInterval(() => { if (!stream.destroyed) stream.write(" "); }, 200);
      trickle.unref();
      stream.on("close", () => clearInterval(trickle));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  let backoffs = 0;
  const client = new ApnsClient(f.config, Date.now, undefined, async () => { backoffs++; }, () => connect(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  try {
    const started = Date.now();
    expect(await client.send(device(), message)).toEqual({ delivered: true, status: 200 });
    expect(requests).toBe(2);
    expect(backoffs).toBe(1);
    expect(Date.now() - started).toBeLessThan(14_000);
  } finally { client.close(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(f.root, { recursive: true, force: true }); }
}, 15_000);
