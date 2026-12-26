import { join } from "node:path";
import { parkingTitle, type KanbanCard } from "../../shared/kanban.ts";
import { writePrivateState } from "../private-state.ts";
import { truncate } from "./chat-alerts.ts";
import { readPrivateDocument } from "./devices.ts";
import type { ApnsMonitor } from "./monitor.ts";

const limit = 200;
export function schedule(fire: () => Promise<void>) {
  const timer = setTimeout(() => { void fire(); }, 2000);
  timer.unref();
  return () => clearTimeout(timer);
}
interface CardOptions {
  stateDir: string;
  apns: ApnsMonitor;
  cards(): readonly KanbanCard[];
  project(card: KanbanCard): string | null;
  schedule?: typeof schedule;
}

export class CardAlerts {
  private path: string;
  private revisions = new Map<string, number>();
  private baseline = true;
  private pending: (() => void) | undefined;
  private stopped = false;
  constructor(private options: CardOptions) {
    this.path = join(options.stateDir, "apns-card-state.json");
    if (!options.apns.config.configured) return;
    const saved = readPrivateDocument(this.path);
    if (saved === undefined) return;
    if (!saved || typeof saved !== "object" || Array.isArray(saved) || Object.keys(saved).length > limit) throw new Error("apns: invalid card state");
    for (const [id, revision] of Object.entries(saved)) {
      if (!id.trim() || !Number.isSafeInteger(revision) || revision < 0) throw new Error("apns: invalid card state");
      this.revisions.set(id, revision);
    }
    this.baseline = false;
  }
  stop() { this.stopped = true; this.pending?.(); this.pending = undefined; }
  changed() {
    if (this.stopped || this.pending || !this.options.apns.config.configured) return;
    this.pending = (this.options.schedule ?? schedule)(async () => {
      this.pending = undefined;
      if (this.stopped) return;
      try { await this.inspect(); }
      catch { console.warn("apns: card delivery failed"); }
    });
  }
  private async inspect() {
    const cards = this.options.cards();
    const live = new Set(cards.map(card => card.id));
    const next = new Map([...this.revisions].filter(([id]) => live.has(id)));
    const requests = cards.filter(card => card.awaiting_approval && card.approval_decision?.revision !== card.approval_revision
      && next.get(card.id) !== card.approval_revision);
    if (!this.baseline && !requests.length && next.size === this.revisions.size) return;
    for (const card of requests) {
      next.delete(card.id);
      next.set(card.id, card.approval_revision);
    }
    // Keep live marks in memory so an oversized board cannot repeatedly evict and resend requests.
    writePrivateState(this.path, Object.fromEntries([...next].slice(-limit)));
    this.revisions = next;
    if (this.baseline) { this.baseline = false; return; }
    for (const card of requests) {
      if (this.stopped) return;
      const { id, approval_revision: revision } = card;
      let preview: string | undefined;
      await this.options.apns.deliverCard(settings => {
        const ja = settings.language === "ja";
        const title = ja ? "カードの承認依頼" : "Card approval requested";
        let body = ja ? "承認待ちのカードがあります" : "A card is waiting for approval";
        if (settings.chat_preview) {
          if (preview === undefined) {
            const question = card.approval_prompt?.split("\n").find(line => line.trim())?.trim() || parkingTitle(card.title);
            const project = this.options.project(card);
            preview = truncate(project ? `${project}: ${question}` : question);
          }
          body = preview;
        }
        return { collapseId: `card-approval:${id}:${revision}`, payload: {
          aps: { alert: { title, body }, sound: "default", "thread-id": `card-approval-${id}`, category: "CARD_APPROVAL" },
          kind: "card_approval", route: "dashboard", card_id: id, approval_revision: revision,
        } };
      });
    }
  }
}
