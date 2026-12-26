import { join } from "node:path";
import type { KanbanProjectStatus } from "../../shared/kanban.ts";
import { followupDue } from "../kanban-checks.ts";
import { writePrivateState } from "../private-state.ts";
import { schedule } from "./card-alerts.ts";
import { truncate } from "./chat-alerts.ts";
import { readPrivateDocument } from "./devices.ts";
import type { ApnsMonitor } from "./monitor.ts";

const limit = 200;
function every(fire: () => void, ms: number) {
  const timer = setInterval(fire, ms);
  timer.unref();
  return () => clearInterval(timer);
}
interface AskOptions {
  stateDir: string;
  apns: ApnsMonitor;
  statuses(): Record<string, KanbanProjectStatus>;
  now?: () => number;
  schedule?: typeof schedule;
  every?: typeof every;
}
const validMarks = (value: unknown): value is number[] => Array.isArray(value) && value.length <= limit
  && value.every(id => Number.isSafeInteger(id) && id >= 0) && new Set(value).size === value.length;
const askTitles = {
  question: { ja: "回答待ちの質問", en: "Question waiting for you" },
  approval: { ja: "承認依頼", en: "Approval requested" },
  action: { ja: "操作の依頼", en: "Action requested" },
};

export class AskAlerts {
  private path: string;
  private asks = new Set<number>();
  private followups = new Set<number>();
  private baseline = true;
  private pending: (() => void) | undefined;
  private interval: (() => void) | undefined;
  private stopped = false;
  constructor(private options: AskOptions) {
    this.path = join(options.stateDir, "apns-ask-state.json");
    if (!options.apns.config.configured) return;
    const saved = readPrivateDocument(this.path);
    if (saved === undefined) return;
    if (!saved || typeof saved !== "object" || Array.isArray(saved) || Object.keys(saved).length !== 2
      || !("asks" in saved) || !("followups" in saved) || !validMarks(saved.asks) || !validMarks(saved.followups)) throw new Error("apns: invalid ask state");
    this.asks = new Set(saved.asks);
    this.followups = new Set(saved.followups);
    this.baseline = false;
  }
  start() {
    if (this.stopped || this.interval || !this.options.apns.config.configured) return;
    this.changed();
    this.interval = (this.options.every ?? every)(() => this.changed(), 15 * 60 * 1000);
  }
  stop() {
    this.stopped = true;
    this.pending?.(); this.pending = undefined;
    this.interval?.(); this.interval = undefined;
  }
  changed() {
    if (this.stopped || this.pending || !this.options.apns.config.configured) return;
    this.pending = (this.options.schedule ?? schedule)(async () => {
      this.pending = undefined;
      if (this.stopped) return;
      try { await this.inspect(); }
      catch { console.warn("apns: ask delivery failed"); }
    });
  }
  private async inspect() {
    const statuses = Object.values(this.options.statuses());
    const now = (this.options.now ?? Date.now)();
    const asks = statuses.flatMap(status => status.asks).filter(ask => ask.state === "open");
    const followups = statuses.flatMap(status => status.followups).filter(followup => followupDue(followup, now));
    const newAsks = asks.filter(ask => !this.asks.has(ask.id));
    const newFollowups = followups.filter(followup => !this.followups.has(followup.id));
    const nextAsks = new Set(asks.map(ask => ask.id));
    const nextFollowups = new Set(followups.map(followup => followup.id));
    if (!this.baseline && !newAsks.length && !newFollowups.length && nextAsks.size === this.asks.size && nextFollowups.size === this.followups.size) return;
    writePrivateState(this.path, { asks: [...nextAsks].slice(-limit), followups: [...nextFollowups].slice(-limit) });
    // Keep every live mark in memory so large boards cannot evict and resend requests.
    this.asks = nextAsks;
    this.followups = nextFollowups;
    if (this.baseline) { this.baseline = false; return; }
    for (const ask of newAsks) {
      if (this.stopped) return;
      await this.options.apns.deliverCard(settings => {
        const language = settings.language === "ja" ? "ja" : "en";
        const body = settings.chat_preview ? truncate(`${ask.project}: ${ask.text.split("\n").find(line => line.trim())?.trim() ?? ""}`)
          : language === "ja" ? "回答を待っている依頼があります" : "A request is waiting for your answer";
        return { collapseId: `user-ask:${ask.id}`, payload: {
          aps: { alert: { title: askTitles[ask.kind][language], body }, sound: "default", "thread-id": `user-ask-${ask.project}` },
          kind: "user_ask", route: "dashboard", project: ask.project, ask_id: ask.id,
        } };
      });
    }
    for (const followup of newFollowups) {
      if (this.stopped) return;
      await this.options.apns.deliverCard(settings => {
        const ja = settings.language === "ja";
        const title = ja ? "期限のフォローアップ" : "Follow-up due";
        const body = settings.chat_preview ? truncate(`${followup.project}: ${followup.text}`)
          : ja ? "期限が来たフォローアップがあります" : "A follow-up is due";
        return { collapseId: `followup-due:${followup.id}`, payload: {
          aps: { alert: { title, body }, sound: "default", "thread-id": `followup-${followup.project}` },
          kind: "followup_due", route: "dashboard", project: followup.project, followup_id: followup.id, due_date: followup.due_date,
        } };
      });
    }
  }
}
