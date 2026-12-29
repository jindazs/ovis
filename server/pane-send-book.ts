import { PendingInputError } from "./pending-input.ts";

export const PANE_SEND_RETENTION_MS = 30 * 60 * 1000;
interface Entry<T> { fingerprint: string; reply: Promise<T>; settledAt: number | null; pendingId?: string }

/** HTTP receipts have no connection lifetime. Never evict a send whose outcome is still on its way. */
export class PaneSendBook<T> {
  private readonly entries = new Map<string, Entry<T>>();
  constructor(private readonly now: () => number = () => performance.now(), private readonly ttl = PANE_SEND_RETENTION_MS, private readonly limit = 1024) {}
  get size(): number { return this.entries.size; }

  /** A shared row keeps all its request receipts alive until the row leaves the queue. */
  track(paneId: string, requestId: string, pendingId: string): void {
    this.entries.get(JSON.stringify([paneId, requestId]))!.pendingId = pendingId;
  }

  finish(pendingId: string): void {
    for (const entry of this.entries.values()) {
      if (entry.pendingId !== pendingId) continue;
      delete entry.pendingId;
      entry.settledAt = this.now();
    }
  }

  peek(paneId: string, requestId: string): Promise<T> | undefined {
    const entry = this.entries.get(JSON.stringify([paneId, requestId]));
    if (!entry || (entry.pendingId === undefined && entry.settledAt !== null && this.now() - entry.settledAt >= this.ttl)) return undefined;
    return entry.reply;
  }

  run(paneId: string, requestId: string, fingerprint: string, task: () => Promise<T>): { reply: Promise<T>; duplicate: boolean } {
    for (const [key, entry] of this.entries) if (entry.pendingId === undefined && entry.settledAt !== null && this.now() - entry.settledAt >= this.ttl) this.entries.delete(key);
    const key = JSON.stringify([paneId, requestId]);
    const previous = this.entries.get(key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new PendingInputError("request_id_conflict", "This request_id already belongs to another message or delivery");
      return { reply: previous.reply, duplicate: true };
    }
    if (this.entries.size >= this.limit) {
      const oldest = [...this.entries].filter(([, entry]) => entry.pendingId === undefined && entry.settledAt !== null).sort((a, b) => a[1].settledAt! - b[1].settledAt!)[0];
      if (!oldest) throw new PendingInputError("pending_limit", "Too many pane sends are still in flight; try again later");
      this.entries.delete(oldest[0]);
    }
    const entry: Entry<T> = { fingerprint, reply: undefined!, settledAt: null };
    entry.reply = Promise.resolve().then(task).finally(() => { entry.settledAt = this.now(); });
    this.entries.set(key, entry);
    return { reply: entry.reply, duplicate: false };
  }
}
