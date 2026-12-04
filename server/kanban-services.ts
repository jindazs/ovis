/** Read-only service probes and listener discovery for the open dashboard. */
import { connect } from "node:net";
import { sep } from "node:path";
import type { KanbanServiceStatus } from "../shared/kanban.ts";
import { isLoopbackBind } from "./access.ts";
import { mapCards } from "./kanban-concurrency.ts";
import { parseTailscaleServed, readTailscale, type ServedPort } from "./tailscale.ts";

export interface ServiceConfig {
  name: string; command: string | null; description: string | null; port: number | null;
  health_url: string | null; ui_url: string | null; public_url: string | null; error: string | null;
}
export interface Listener { pid: number; process: string; port: number; cwd: string }
export const httpUrl = (value: unknown): string | null => {
  try { const url = new URL(String(value)); return ["http:", "https:"].includes(url.protocol) ? url.href : null; } catch { return null; }
};
const loopback = (host: string) => isLoopbackBind(host.replace(/\.$/, "")) || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]+\]$/.test(host);

export function resolveOpenUrl(service: Pick<ServiceConfig, "ui_url" | "public_url">, { local, served }: { local: boolean; served: ServedPort[] }): KanbanServiceStatus["open"] {
  const publicUrl = httpUrl(service.public_url);
  if (publicUrl) return { href: publicUrl, via: "public" };
  const ui = httpUrl(service.ui_url);
  if (!ui) return { href: null, reason: "no_url" };
  const url = new URL(ui);
  if (!loopback(url.hostname)) return { href: ui, via: "configured" };
  const proxy = served.find((item) => item.proxy_port === Number(url.port || (url.protocol === "https:" ? 443 : 80)));
  if (proxy) {
    const target = new URL(proxy.url);
    target.pathname = url.pathname; target.search = url.search; target.hash = url.hash;
    return { href: target.href, via: "tailscale" };
  }
  return local ? { href: ui, via: "local" } : { href: null, reason: "this_pc_only" };
}

/** lsof's process records, with IPv4/IPv6 listeners deduplicated by pid and port. */
export function parseLsof(listening: string, directories: string): Listener[] {
  const cwd = new Map<number, string>();
  let pid = 0;
  for (const line of directories.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    if (line.startsWith("n")) cwd.set(pid, line.slice(1));
  }
  const found = new Map<string, Listener>();
  let command = "";
  for (const line of listening.split("\n")) {
    if (line.startsWith("p")) { pid = Number(line.slice(1)); command = ""; }
    if (line.startsWith("c")) command = line.slice(1);
    if (line.startsWith("n")) {
      const port = Number(/:(\d+)(?:\s.*)?$/.exec(line)?.[1]);
      if (pid > 0 && port > 0 && port <= 65535 && cwd.has(pid)) found.set(`${pid}:${port}`, { pid, process: command, port, cwd: cwd.get(pid)! });
    }
  }
  return [...found.values()];
}

export async function runServiceCommand(cmd: string[]): Promise<{ code: number; stdout: string }> {
  const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true });
  const timer = setTimeout(() => proc.kill(), 2000);
  try { const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]); return { code, stdout }; }
  finally { clearTimeout(timer); }
}
export async function detectServices(run = runServiceCommand, platform = process.platform): Promise<Listener[]> {
  if (platform === "win32") return [];
  try {
    const listeners = await run(["lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"]);
    if (!listeners.stdout.trim()) return [];
    const pids = [...new Set([...listeners.stdout.matchAll(/^p(\d+)$/gm)].map((match) => match[1]))];
    if (!pids.length) return [];
    const directories = await run(["lsof", "-a", "-d", "cwd", "-p", pids.join(","), "-Fpn"]);
    return directories.stdout.trim() ? parseLsof(listeners.stdout, directories.stdout) : [];
  } catch { return []; }
}

export function tcpProbe(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const finish = (running: boolean) => { socket.destroy(); resolve(running); };
    socket.setTimeout(1000);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}
export interface ServiceDeps {
  tcp: typeof tcpProbe; fetch: typeof fetch; scan: () => Promise<Listener[]>;
  served: () => Promise<ServedPort[]>; now: () => number;
}
/** Cache promises too, so simultaneous dashboards share the same bounded CLI reads. */
export function cacheServiceRead<T>(read: () => Promise<T>, now = Date.now): () => Promise<T> {
  let at = -Infinity;
  let value: Promise<T>;
  return () => { if (now() - at >= 10_000) { at = now(); value = read(); } return value; };
}
export const serviceDeps: ServiceDeps = {
  tcp: tcpProbe, fetch, now: Date.now, scan: cacheServiceRead(() => detectServices()),
  served: cacheServiceRead(async () => { try { return parseTailscaleServed((await readTailscale())?.serve ?? null); } catch { return []; } }),
};
export const below = (cwd: string, root: string): boolean => cwd === root || cwd.startsWith(root.endsWith(sep) ? root : root + sep);

export async function checkServices(items: { service: ServiceConfig; listener?: Listener }[], local: boolean, served: ServedPort[], deps: ServiceDeps): Promise<KanbanServiceStatus[]> {
  return mapCards(items, async ({ service, listener }) => {
    let state: KanbanServiceStatus["state"] = "unknown";
    try {
      if (service.health_url) {
        const response = await deps.fetch(service.health_url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(1500) });
        state = response.status < 500 ? "running" : "stopped";
        await response.body?.cancel().catch(() => {});
      }
      else if (service.port !== null) state = await deps.tcp(service.port) ? "running" : "stopped";
    } catch { state = "stopped"; }
    return { name: service.name, command: service.command, description: service.description, port: service.port, health_url: service.health_url,
      state, checked_at: deps.now(), source: listener ? "detected" : "declared", pid: listener?.pid ?? null, process: listener?.process ?? null,
      open: resolveOpenUrl(service, { local, served }), error: service.error };
  });
}
