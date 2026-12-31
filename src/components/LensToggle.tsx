import { ArrowRight, MessageCircle, Monitor, SquareTerminal } from "lucide-react";
import type { PaneView } from "../lib/actions.ts";
import { useT } from "../lib/i18n.ts";

export function LensToggle({ view, peek, terminalAttach, title, onToggle, thread = false, round = false, compact = false }: {
  view: PaneView;
  peek: boolean;
  terminalAttach: boolean;
  title: (label: string) => string;
  onToggle: () => void;
  thread?: boolean;
  round?: boolean;
  compact?: boolean;
}) {
  const t = useT();
  const shown: PaneView = peek ? "terminal" : view;
  const toTerminal = shown === "chat";
  const TargetGlyph = toTerminal ? SquareTerminal : MessageCircle;
  const label = thread ? t(toTerminal ? "Show the terminal" : "Show the chat") : t(toTerminal ? "Switch to terminal" : "Switch to chat");
  // a Windows PC's live terminal is not there yet: the button says so, as the wide switch's pill does
  const soon = toTerminal && !terminalAttach;
  return (
    <button type="button" className={`icon-button${round ? " inbox-round" : thread ? "" : " is-outlined"} lens-toggle`} data-view={shown}
      aria-label={soon ? `${label} · ${t("soon")}` : label}
      title={soon ? t("Live terminal: coming to Windows PCs once herdr can attach there") : title(label)}
      onClick={onToggle}>
      {thread ? (toTerminal ? <Monitor aria-hidden="true" /> : <MessageCircle aria-hidden="true" />) : compact ? <>
        <TargetGlyph aria-hidden="true" />
        <span className="lens-current">{t(toTerminal ? "Chat" : "Terminal|short")}</span>
      </> : <>
        <span className="lens-current">{t(toTerminal ? "Chat" : "Terminal")}</span>
        <ArrowRight aria-hidden="true" />
        <span>{t(toTerminal ? "Terminal" : "Chat")}</span>
      </>}
    </button>
  );
}
