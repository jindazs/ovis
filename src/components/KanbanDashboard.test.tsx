import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { KanbanCard, KanbanDashboardEntry } from "../../shared/kanban.ts";
import type { SessionSnapshot } from "../../shared/protocol.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { KanbanDashboard } from "./KanbanDashboard.tsx";

const entry = (patch: Partial<KanbanDashboardEntry> = {}): KanbanDashboardEntry => ({
  card: { id: "c", title: "[Ovis] Ship dashboard", pane_id: "p", origin: null, column: "active" } as KanbanCard,
  state: "working", lead: { agent: "claude", pane_id: "p", status: "working" }, implementer: { agent: "codex", pane_id: "i", status: "idle" },
  progress: { text: "First\nSecond\nThird\nFourth <script>", truncated: true, size: 20_000, modified_at: 0 },
  git: { commits: 3, dirty: true, last_commit_subject: "Build dashboard", last_commit_at: 1000 },
  started_at: 0, elapsed_ms: 45 * 60_000, updated_at: 0, ...patch,
});
const render = (entries: KanbanDashboardEntry[], snapshot: SessionSnapshot | null = { panes: [{ pane_id: "p" }] } as SessionSnapshot) => {
  const saved = Object.getOwnPropertyDescriptor(navigator, "languages");
  Object.defineProperty(navigator, "languages", { configurable: true, value: ["en"] });
  try { return renderToStaticMarkup(createElement(SettingsProvider, { children: createElement(KanbanDashboard, { dashboard: { entries, generated_at: Date.now() }, error: null, projects: [], snapshot, onOpenPane: () => {} }) })); }
  finally {
    if (saved) Object.defineProperty(navigator, "languages", saved);
    else Reflect.deleteProperty(navigator, "languages");
  }
};

describe("KanbanDashboard", () => {
  it("renders project, agent roles, git and expandable escaped progress, and opens an existing pane", () => {
    const html = render([entry()]);
    for (const text of ["Dispatcher requests only", "No dispatcher requests: showing all", "Ovis", "Ship dashboard", "Lead: Claude", "Implementer: Codex", "45m", "Commits: 3", "uncommitted changes", "Build dashboard", "<details", "<summary>First\nSecond\nThird</summary>", "Fourth &lt;script&gt;", "Open workspace"]) expect(html).toContain(text);
    expect(html).not.toContain("[Ovis]");
    expect(render([entry()], null)).not.toContain("Open workspace");
  });

  it("hides empty sections, reports empty work and filters dispatcher requests", () => {
    expect(render([])).toContain("Nothing here.");
    expect(render([])).not.toContain("<section");
    const html = render([entry(), entry({ card: { ...entry().card, id: "d", title: "Dispatcher task", origin: "dispatcher" }, state: "review" })]);
    expect(html).toContain("Dispatcher task");
    expect(html).toContain("Ready for review");
    expect(html).not.toContain("Ship dashboard");
    expect(html).not.toContain("No dispatcher requests:");
  });

  it("distinguishes stopped work from needs input and labels usage-limit waits and commits", () => {
    const html = render([entry({ state: "stuck", git: { ...entry().git!, commits: 1 } }), entry({ state: "needs_input", card: { ...entry().card, id: "input" } }), entry({ state: "limit", card: { ...entry().card, id: "limit" } })]);
    for (const text of ["Needs attention", "Stopped", "Needs input", "Waiting for usage limit", "Commits: 1"]) expect(html).toContain(text);
    expect(html).not.toContain("1 commits");
  });

  it("shows recent closed merge hashes and omits old closed work", () => {
    const closed = entry({ state: "closed", card: { ...entry().card, column: "closed", closed_at: Date.now(), merge_commit: "abcdef123456" }, progress: null, git: null });
    expect(render([closed])).toContain("abcdef1");
    expect(render([closed])).toContain("Done or closed (last 7 days)");
    expect(render([{ ...closed, card: { ...closed.card, closed_at: 0 } }])).toContain("Nothing here.");
  });
});
