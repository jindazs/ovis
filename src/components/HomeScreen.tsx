import { useEffect, useRef, useState } from "react";
import type { SessionSnapshot } from "../../shared/protocol.ts";
import { chosenDispatcher, clampSplit, homeLayout } from "../lib/home.ts";
import { useHomeChat, type HomeSocket } from "../lib/useHomeChat.ts";
import { useKanbanDashboard } from "../lib/useKanbanDashboard.ts";
import { approveKanbanCard } from "../lib/api.ts";
import { useLocale, useT } from "../lib/i18n.ts";
import { MachineContext } from "../lib/machineContext.tsx";
import { HomeChat } from "./HomeChat.tsx";
import { HomeDashboard } from "./HomeDashboard.tsx";
import "./HomeScreen.css";
import "./KanbanBoard.css";

const CHOICE_KEY = "ovis.home.dispatcher";
const SPLIT_KEY = "ovis.home.split";
const read = (key: string) => { try { return window.localStorage.getItem(key); } catch { return null; } };
const save = (key: string, value: string) => { try { window.localStorage.setItem(key, value); } catch { /* usable without storage */ } };
export interface HomeScreenProps { socket: HomeSocket | null; snapshot: SessionSnapshot | null; onOpenPane(pane: string, view?: "terminal"): void; onBoard(focusCardId?: string): void }
export function HomeScreen(props: HomeScreenProps) { return <MachineContext.Provider value="local"><HomeContent {...props} /></MachineContext.Provider>; }
function HomeContent({ socket, snapshot, onOpenPane, onBoard }: HomeScreenProps) {
  const t = useT();
  const locale = useLocale();
  const { dashboard, error, reload } = useKanbanDashboard(true);
  const [choice, setChoice] = useState(() => read(CHOICE_KEY));
  const paneId = chosenDispatcher(dashboard?.dispatcher, choice);
  const [ratio, setRatio] = useState(() => { const value = read(SPLIT_KEY); return value === null ? 0.5 : clampSplit(Number(value)); });
  const [width, setWidth] = useState(() => window.innerWidth);
  const [tab, setTab] = useState<"dashboard" | "chat">("dashboard");
  const [focus, setFocus] = useState(0);
  const host = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const split = homeLayout(width) === "split";
  const candidate = dashboard?.dispatcher?.candidates.find((item) => item.pane_id === paneId);
  const status = snapshot?.panes?.find((pane) => pane.pane_id === paneId)?.agent_status ?? candidate?.agent_status ?? null;
  const chat = useHomeChat(socket, paneId, snapshot?.herdr_lifetime, split || tab === "chat", status);
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const resize = () => setWidth(element.getBoundingClientRect().width || window.innerWidth);
    resize();
    const observer = new ResizeObserver(resize); observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => { if (focus > 0) inputRef.current?.focus(); }, [focus]);
  const resize = (next: number) => { const clamped = clampSplit(next); setRatio(clamped); save(SPLIT_KEY, String(clamped)); };
  return <div ref={host} className={`home-screen ${split ? "is-split" : "is-tabs"}`} style={split ? { gridTemplateColumns: `minmax(0, ${ratio}fr) var(--space-2) minmax(0, ${1 - ratio}fr)` } : undefined}>
    <div className="home-dashboard-pane" hidden={!split && tab !== "dashboard"}><HomeDashboard dashboard={dashboard} error={error} sending={chat.sending} canSend={chat.ready} paneId={paneId}
      onDiscuss={(ask) => { chat.setDraft(`[${ask.project}] Q#${ask.id}: `); setTab("chat"); setFocus((value) => value + 1); }}
      onChooseDispatcher={() => { setTab("chat"); setFocus((value) => value + 1); }}
      onProject={(name) => { chat.setDraft(`[${name}] `); setTab("chat"); setFocus((value) => value + 1); }}
      onCard={(entry) => entry.card.pane_id ? onOpenPane(entry.card.pane_id) : onBoard()} onParked={(id) => onBoard(id)} onSend={(text, entry, decision) => chat.sendApproval(text, () => approveKanbanCard({ id: entry.card.id, revision: entry.card.approval_revision, decision, request_id: crypto.randomUUID(), ...(paneId ? { dispatcher_pane_id: paneId } : {}), locale: locale.split("-")[0] }), () => void reload())} onReload={() => void reload()} /></div>
    {split && <div className="home-divider" role="separator" aria-label={t("Resize dashboard and chat")} aria-orientation="vertical" aria-valuemin={30} aria-valuemax={70} aria-valuenow={Math.round(ratio * 100)} tabIndex={0}
      onKeyDown={(event) => { if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); resize(ratio + (event.key === "ArrowLeft" ? -0.02 : 0.02)); } }}
      onPointerDown={(event) => { event.currentTarget.setPointerCapture(event.pointerId); }}
      onPointerMove={(event) => { if (!event.currentTarget.hasPointerCapture(event.pointerId)) return; const rect = host.current!.getBoundingClientRect(); if (rect.width > 0) resize((event.clientX - rect.left) / rect.width); }}
      onPointerUp={(event) => event.currentTarget.releasePointerCapture(event.pointerId)} />}
    <div className="home-chat-pane" hidden={!split && tab !== "chat"}><HomeChat shown={split || tab === "chat"} dispatcher={dashboard?.dispatcher ?? null} paneId={paneId} chat={chat} inputRef={inputRef}
      onOpenTerminal={paneId === null ? undefined : () => onOpenPane(paneId, "terminal")}
      onChoose={(id) => { setChoice(id); save(CHOICE_KEY, id); }} /></div>
    {!split && <nav className="home-switcher" aria-label={t("Home panes")}><button type="button" aria-pressed={tab === "dashboard"} onClick={() => setTab("dashboard")}>{t("Dashboard")}</button><button type="button" aria-pressed={tab === "chat"} onClick={() => setTab("chat")}>{t("Chat")}{chat.pending.length > 0 && <span className="home-queue-count" role="status" aria-label={t("{count} messages waiting to send", { count: chat.pending.length })}>{chat.pending.length}</span>}{chat.unread && <span className="home-unread" role="img" aria-label={t("Unread dispatcher message")} />}</button></nav>}
  </div>;
}
