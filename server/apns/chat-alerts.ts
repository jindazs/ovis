import { join } from "node:path";
import { homeApprovalRequest, turnRevision, turnText } from "../../shared/home-approval.ts";
import type { ConversationTurn } from "../../shared/protocol.ts";
import { writePrivateState } from "../private-state.ts";
import { readPrivateDocument } from "./devices.ts";
import type { ApnsMonitor } from "./monitor.ts";

type Status = string | null | undefined;
const resting = (status: Status) => ["idle", "done", "blocked"].includes(status ?? "");
export const truncate = (text: string) => {
  const chars = Array.from(text);
  return chars.length > 80 ? chars.slice(0, 80).join("") + "…" : text;
};
function schedule(fire: () => Promise<void>) {
  const timer = setTimeout(() => { void fire(); }, 5000);
  timer.unref();
  return () => clearTimeout(timer);
}
interface ChatOptions {
  stateDir: string;
  apns: ApnsMonitor;
  resolve(): Promise<{ pane: string; status: Status } | null>;
  read(pane: string): Promise<{ turns: ConversationTurn[]; status: Status }>;
  schedule?: (fire: () => Promise<void>) => () => void;
}

interface Pending { pane: string; cancel: () => void }

/** Session events cover every pane. Only dispatcher transitions invalidate a pending read. */
export class ChatAlerts {
  private path: string;
  private revisions = new Map<string, string | null>();
  private observed = new Set<string>();
  private observation = 0;
  private pending: Pending | undefined;
  private stopped = false;
  constructor(private options: ChatOptions) {
    this.path = join(options.stateDir, "apns-chat-state.json");
    const saved = readPrivateDocument(this.path);
    if (saved === undefined) return;
    if (!saved || typeof saved !== "object" || Array.isArray(saved) || Object.keys(saved).length > 16) throw new Error("apns: invalid chat state");
    for (const [pane, revision] of Object.entries(saved)) {
      if (revision !== null && (typeof revision !== "string" || !/^[a-f0-9]{16}$/.test(revision))) throw new Error("apns: invalid chat state");
      this.revisions.set(pane, revision);
    }
  }
  private cancel() {
    this.pending?.cancel();
    this.pending = undefined;
  }
  stop() { this.stopped = true; this.observation++; this.cancel(); }
  async changed() {
    if (this.stopped || !this.options.apns.config.configured) return;
    const observation = ++this.observation;
    try {
      const current = await this.options.resolve();
      if (observation !== this.observation) return;
      if (this.pending && current?.pane === this.pending.pane && resting(current.status)) return;
      this.cancel();
      if (!current) return;
      const { pane, status } = current;
      if (!this.observed.has(pane)) {
        await this.inspect(pane, observation);
      } else if (resting(status)) {
        const pending: Pending = { pane, cancel: (this.options.schedule ?? schedule)(() => this.fire(pending)) };
        this.pending = pending;
      }
    } catch { console.warn("apns: chat observation failed"); }
  }
  private async fire(pending: Pending) {
    if (this.pending !== pending) return;
    try {
      const current = await this.options.resolve();
      if (this.pending === pending && current?.pane === pending.pane && resting(current.status)) await this.inspect(pending.pane, pending);
    } catch { console.warn("apns: chat delivery failed"); }
    finally { if (this.pending === pending) this.pending = undefined; }
  }
  private async inspect(pane: string, source: number | Pending) {
    const { turns, status } = await this.options.read(pane);
    const baseline = typeof source === "number";
    if (baseline ? source !== this.observation : source !== this.pending || !resting(status)) return;
    if (!baseline) this.pending = undefined;
    const turn = turns.at(-1);
    const revision = turn?.role === "assistant" ? turnRevision(turn) : null;
    if (!baseline && (!revision || this.revisions.get(pane) === revision)) return;
    if (revision || !this.revisions.has(pane)) {
      const next = new Map(this.revisions);
      next.delete(pane);
      next.set(pane, revision);
      const oldest = next.size > 16 ? next.keys().next().value : undefined;
      if (oldest !== undefined) next.delete(oldest);
      writePrivateState(this.path, Object.fromEntries(next));
      if (oldest !== undefined) this.observed.delete(oldest);
      this.revisions = next;
    }
    this.observed.add(pane);
    if (baseline || !turn || !revision) return;
    const approval = homeApprovalRequest(turns, status);
    const preview = approval?.text ?? turnText(turn).trim().split("\n", 1)[0]?.trim();
    await this.options.apns.deliverChat(settings => {
      const ja = settings.language === "ja";
      const title = approval ? (ja ? "承認依頼" : "Approval requested") : (ja ? "ディスパッチャー" : "Dispatcher");
      const body = settings.chat_preview && preview ? truncate(preview) : (ja ? "新しいメッセージがあります" : "New message");
      return { collapseId: "chat:dispatcher", payload: {
        aps: { alert: { title, body }, sound: "default", "thread-id": "dispatcher-chat", category: approval ? "DISPATCHER_APPROVAL" : "DISPATCHER_CHAT" },
        kind: "chat", route: "chat", url: "ovisremote://chat", pane_id: pane,
        ...(approval && { approval: { pane_id: pane, revision: approval.revision } }),
      } };
    });
  }
}
