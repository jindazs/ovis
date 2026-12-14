import { groupText, usageText, type UsageCandidate } from "./usage-alerts.ts";

/** Further categories can carry approval/card events without changing the transport. */
export type ApnsEvent = UsageCandidate | { category: "test"; language: "ja" | "en" };
export function notification(event: ApnsEvent, now: number, language: "ja" | "en") {
  if (event.category === "test") return {
    collapseId: "ovis:test",
    payload: { aps: { alert: { title: event.language === "ja" ? "Ovis テスト通知" : "Ovis test notification", body: event.language === "ja" ? "プッシュ通知が利用できます。" : "Push notifications are available." }, sound: "default", "thread-id": "usage" }, route: "dashboard", kind: "test" },
  };
  return {
    collapseId: `usage:${event.provider.id}:${event.window.kind}:${event.event}${event.threshold ? `:${event.threshold}` : ""}`,
    payload: { aps: { alert: event.scope === "all_accounts" ? groupText(event, now, language) : usageText(event.provider, event.window, event.event, now, language), sound: "default", "thread-id": "usage" }, route: "dashboard", kind: "usage", provider: event.provider.id, window: event.window.kind, event: event.event, scope: event.scope, ...(event.threshold && { threshold: event.threshold }) },
  };
}
export interface ApnsNotification {
  collapseId: string;
  payload: { aps: { alert: { title: string; body: string }; sound: string; "thread-id": string; category?: string }; kind: string; route: string; [key: string]: unknown };
}
