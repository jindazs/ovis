import { describe, expect, it } from "bun:test";
import { cacheServiceRead, below, checkServices, detectServices, parseLsof, resolveOpenUrl, tcpProbe, type ServiceConfig, type ServiceDeps } from "./kanban-services.ts";
import { parseTailscaleServed } from "./tailscale.ts";

const service = (patch: Partial<ServiceConfig> = {}): ServiceConfig => ({ name: "dev", command: null, description: null, port: null, health_url: null, ui_url: null, public_url: null, error: null, ...patch });
const deps: ServiceDeps = { tcp: tcpProbe, fetch, now: () => 123, scan: async () => [], served: async () => [] };

describe("service UI URLs", () => {
  it("prefers public, then non-loopback configuration, then existing HTTPS serve, then local", () => {
    const ui_url = "http://127.0.0.1:5173/path?q=1#tab";
    const served = [{ url: "https://pc.example.ts.net:8443", proxy_port: 5173 }];
    expect(resolveOpenUrl(service({ ui_url, public_url: "https://public.test/" }), { local: false, served })).toEqual({ href: "https://public.test/", via: "public" });
    expect(resolveOpenUrl(service({ ui_url: "https://other.test/ui" }), { local: false, served })).toEqual({ href: "https://other.test/ui", via: "configured" });
    expect(resolveOpenUrl(service({ ui_url }), { local: false, served })).toEqual({ href: "https://pc.example.ts.net:8443/path?q=1#tab", via: "tailscale" });
    expect(resolveOpenUrl(service({ ui_url }), { local: false, served: [] })).toEqual({ href: null, reason: "this_pc_only" });
    expect(resolveOpenUrl(service({ ui_url }), { local: true, served: [] })).toEqual({ href: ui_url, via: "local" });
    for (const host of ["localhost", "sub.localhost", "localhost.", "127.0.0.2", "[::1]", "[::ffff:127.0.0.1]"]) expect(resolveOpenUrl(service({ ui_url: `http://${host}:5173/` }), { local: false, served: [] })).toEqual({ href: null, reason: "this_pc_only" });
    expect(resolveOpenUrl(service(), { local: true, served })).toEqual({ href: null, reason: "no_url" });
    expect(resolveOpenUrl(service({ ui_url: "javascript:alert(1)", public_url: "file:///x" }), { local: true, served })).toEqual({ href: null, reason: "no_url" });
  });
});

it("probes real open and closed TCP ports and prioritizes health responses", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("health", { status: 404 }) });
  const port = server.port!;
  try {
    expect((await checkServices([{ service: service({ port }) }], true, [], deps))[0]).toMatchObject({ state: "running", checked_at: 123, source: "declared" });
    expect((await checkServices([{ service: service({ port: 1, health_url: `http://127.0.0.1:${port}/health` }) }], true, [], deps))[0]!.state).toBe("running");
  } finally { await server.stop(true); }
  expect((await checkServices([{ service: service({ port }) }], false, [], deps))[0]!.state).toBe("stopped");
  for (const status of [200, 302, 401, 499, 500, 503]) {
    const fetcher = (async (_url, init) => { expect(init?.redirect).toBe("manual"); expect(init?.signal).toBeInstanceOf(AbortSignal); return new Response(null, { status }); }) as typeof fetch;
    expect((await checkServices([{ service: service({ health_url: "http://example.test/" }) }], false, [], { ...deps, fetch: fetcher }))[0]!.state).toBe(status < 500 ? "running" : "stopped");
  }
  expect((await checkServices([{ service: service() }], false, [], deps))[0]!.state).toBe("unknown");
  expect((await checkServices([{ service: service({ health_url: "http://example.test/" }) }], false, [], { ...deps, fetch: (async () => { throw new Error("offline"); }) as unknown as typeof fetch }))[0]!.state).toBe("stopped");
});

it("limits probes to four across projects' flattened services", async () => {
  let running = 0, peak = 0;
  const tcp = async () => { running++; peak = Math.max(peak, running); await Promise.resolve(); running--; return true; };
  await checkServices(Array.from({ length: 20 }, () => ({ service: service({ port: 5173 }) })), false, [], { ...deps, tcp });
  expect(peak).toBe(4);
});

it("parses and deduplicates lsof records and tolerates scan failures", async () => {
  const listeners = "p12\ncnode\nf1\nn127.0.0.1:5173\nf2\nn[::1]:5173\np42\ncbun\nn*:7317\np55\ncother\nn*:80\n";
  const cwd = "p12\nfcwd\nn/tmp/project\np42\nfcwd\nn/tmp/project/wt\n";
  expect(parseLsof(listeners, cwd)).toEqual([{ pid: 12, process: "node", port: 5173, cwd: "/tmp/project" }, { pid: 42, process: "bun", port: 7317, cwd: "/tmp/project/wt" }]);
  const calls: string[][] = [];
  expect(await detectServices(async (cmd) => { calls.push(cmd); return { code: 0, stdout: calls.length === 1 ? listeners : cwd }; }, "darwin")).toHaveLength(2);
  expect(calls[1]).toContain("12,42,55");
  expect(await detectServices(async () => ({ code: 1, stdout: "" }), "linux")).toEqual([]);
  expect(await detectServices(async () => { throw new Error("missing"); }, "linux")).toEqual([]);
  expect(await detectServices(async () => { throw new Error("must not run"); }, "win32")).toEqual([]);
  expect(below("/project/wt", "/project")).toBe(true);
  expect(below("/project-other", "/project")).toBe(false);
});

it("keeps usable lsof records despite nonzero exits and drops processes without a cwd", async () => {
  const listeners = "p12\ncnode\nn127.0.0.1:5173\np42\ncbun\nn*:7317\n";
  const cwd = "p12\nfcwd\nn/tmp/project\n";
  for (const [listenerCode, directoryCode] of [[1, 0], [0, 1], [1, 1]]) {
    let calls = 0;
    const result = await detectServices(async () => ++calls === 1
      ? { code: listenerCode!, stdout: listeners }
      : { code: directoryCode!, stdout: cwd }, "darwin");
    expect(result).toEqual([{ pid: 12, process: "node", port: 5173, cwd: "/tmp/project" }]);
    expect(calls).toBe(2);
  }
  let calls = 0;
  expect(await detectServices(async () => ({ code: 1, stdout: ++calls === 1 ? listeners : "" }), "linux")).toEqual([]);
});

it("reads existing root HTTPS Tailscale proxies without accepting HTTP or non-loopback targets", () => {
  const fixture = { TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true }, "8080": { HTTP: true } }, Web: {
    "pc.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:5173" } } },
    "pc.ts.net:8443": { Handlers: { "/": { Proxy: "http://localhost:7317/" } } },
    "pc.ts.net:8080": { Handlers: { "/": { Proxy: "http://127.0.0.1:8080" } } },
  } };
  expect(parseTailscaleServed(JSON.stringify(fixture))).toEqual([{ url: "https://pc.ts.net", proxy_port: 5173 }, { url: "https://pc.ts.net:8443", proxy_port: 7317 }]);
  expect(parseTailscaleServed("invalid")).toEqual([]);
  expect(parseTailscaleServed(null)).toEqual([]);
});


it("shares in-flight discovery and caches its result for ten seconds", async () => {
  let now = 0, calls = 0;
  let finish: (value: string[]) => void = () => {};
  const read = cacheServiceRead(() => { calls++; return new Promise<string[]>((resolve) => { finish = resolve; }); }, () => now);
  const first = read(), concurrent = read();
  expect(first).toBe(concurrent);
  expect(calls).toBe(1);
  finish(["listener"]);
  expect(await first).toEqual(["listener"]);
  now = 9999;
  expect(read()).toBe(first);
  now = 10000;
  const next = read();
  expect(next).not.toBe(first);
  finish([]);
  expect(await next).toEqual([]);
  expect(calls).toBe(2);
});
