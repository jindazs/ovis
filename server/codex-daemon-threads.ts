import { readFile } from "node:fs/promises";
import { controlSocketTarget, DaemonConnection } from "./codex-daemon.ts";
import { processStartIdentity } from "./process-start.ts";
import { descriptorTargets, socketInodes, unixSocketTable } from "./unix-peer.ts";

/** Which writer processes own the canonical daemon socket. A socket path or PID file alone does not name its owner. */
async function socketOwners(path: string, pids: readonly number[]): Promise<number[]> {
  if (process.platform === "darwin") {
    const child = Bun.spawn(["/usr/sbin/lsof", "-nPbw", "-a", "-U", "-p", pids.join(","), "-Fpn"], { stdout: "pipe", stderr: "ignore", timeout: 3000 });
    const output = await new Response(child.stdout).text();
    if (await child.exited !== 0) return [];
    let pid = 0;
    const found = new Set<number>();
    for (const line of output.split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      if (line === `n${path}` && pids.includes(pid)) found.add(pid);
    }
    return [...found];
  }
  if (process.platform !== "linux") return [];
  const sockets = await readFile("/proc/net/unix", "utf8");
  const listeners = sockets.split("\n").flatMap((line) => {
    const match = /^\S+:\s+\S+\s+\S+\s+(\S+)\s+0001\s+01\s+(\d+)\s+(\/.*)$/.exec(line);
    return match?.[3] === path && (Number.parseInt(match[1]!, 16) & 0x10000) !== 0 ? [match[2]!] : [];
  });
  if (listeners.length !== 1) return [];
  return pids.filter((pid) => {
    const descriptors = descriptorTargets(pid);
    return descriptors !== null && socketInodes(descriptors).has(listeners[0]!);
  });
}

/**
 * An inventory can only account for locks held by the daemon that supplied it. Recheck the
 * owner after the RPC in case the daemon was replaced while the socket was being read.
 */
export async function daemonLoadedCodexThreads(home: string, pids: readonly number[], limit: number, daemonRoot?: () => string): Promise<{ pid: number; ids: Set<string> } | null> {
  if (pids.length === 0) return null;
  let connection: DaemonConnection | undefined;
  try {
    const path = await controlSocketTarget(home, daemonRoot);
    const [pid, other] = await socketOwners(path, pids);
    if (pid === undefined || other !== undefined) return null;
    const birth = processStartIdentity(pid);
    if (birth === null) return null;
    connection = await DaemonConnection.open(path, () => {}, () => {});
    const result = await connection.request("thread/loaded/list", { limit });
    if (result === null || typeof result !== "object" || !("nextCursor" in result)
      || result.nextCursor !== null || !("data" in result)) return null;
    const { data } = result;
    if (!Array.isArray(data) || data.length > limit
      || !data.every((id) => typeof id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))) return null;
    const ids = new Set<string>(data.map((id: string) => id.toLowerCase()));
    if (ids.size !== data.length) return null;
    const after = await socketOwners(path, pids);
    return after.length === 1 && after[0] === pid && processStartIdentity(pid) === birth ? { pid, ids } : null;
  } catch { return null; }
  finally { connection?.close(); }
}

/** A client's particular connection to the worker owning the store's canonical control socket.
 * A shared worker can have several clients, so the listener alone never binds a pane. */
export async function sharedCodexPeer(home: string, tui: number, worker: number, daemonRoot?: () => string): Promise<string | null> {
  const birth = processStartIdentity(worker);
  if (birth === null || worker === tui) return null;
  try {
    const path = await controlSocketTarget(home, daemonRoot);
    let peers: string[] = [];
    if (process.platform === "darwin") {
      const child = Bun.spawn(["/usr/sbin/lsof", "-nPbw", "-a", "-U", "-p", `${tui},${worker}`], {
        stdout: "pipe", stderr: "ignore", timeout: 3000,
      });
      const output = await new Response(child.stdout).text();
      if (await child.exited !== 0) return null;
      const connected = new Map<string, string>();
      const named = new Set<string>();
      for (const line of output.split("\n")) {
        const match = /^\S+\s+(\d+)\s+\S+\s+(\d+)[urw]\s+unix\s+(0x[0-9a-f]+)\s+\S+\s+(.*)$/.exec(line);
        if (match === null) continue;
        const [, pid, fd, address, name] = match;
        if (Number(pid) === tui && /^->0x[0-9a-f]+$/.test(name!)) connected.set(name!.slice(2), `${fd}:${address}`);
        if (Number(pid) === worker && name === path) named.add(address!);
      }
      peers = [...named].flatMap((address) => connected.has(address) ? [`${connected.get(address)}:${address}`] : []);
    } else if (process.platform === "linux") {
      const table = await unixSocketTable();
      const workerFiles = descriptorTargets(worker), tuiFiles = descriptorTargets(tui);
      if (table === null || workerFiles === null || tuiFiles === null) return null;
      const workerSockets = socketInodes(workerFiles);
      peers = [...socketInodes(tuiFiles)].flatMap((inode) => {
        const other = table.peers.get(inode);
        return other !== undefined && workerSockets.has(other) && table.names.get(other) === path ? [`${inode}:${other}`] : [];
      });
    }
    return peers.length === 1 && processStartIdentity(worker) === birth ? `${worker}:${birth}:${peers[0]}` : null;
  } catch {
    return null;
  }
}
