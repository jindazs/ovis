import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { KanbanCard, KanbanDashboardEntry, KanbanProjectStatus } from "../../shared/kanban.ts";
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
const render = (entries: KanbanDashboardEntry[], snapshot: SessionSnapshot | null = { panes: [{ pane_id: "p" }] } as SessionSnapshot, projects: KanbanProjectStatus[] = [], view: string | null = "work") => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: { getItem: (key: string) => key === "ovis:kanban-dashboard-view" ? view : null } } });
  const saved = Object.getOwnPropertyDescriptor(navigator, "languages");
  Object.defineProperty(navigator, "languages", { configurable: true, value: ["en"] });
  try { return renderToStaticMarkup(createElement(SettingsProvider, { children: createElement(KanbanDashboard, { dashboard: { entries, generated_at: Date.now(), projects, client_local: false, config_error: null }, error: null, projects: [], snapshot, onOpenPane: () => {} }) })); }
  finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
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


it("defaults to project panels with counts, TestFlight, git, services and safe Open actions", () => {
  const project: KanbanProjectStatus = {
    key: "/project", name: "Project", repo_root: "/project", missing: false, testflight: true, workspace_id: "w",
    counts: { working: 2, review: 1, limit: 3, attention: 1 }, representative_card_id: "c", card_ids: ["c"],
    git: { branch: "main", dirty: true, upstream: "origin/main", ahead: 2, base_branch: "main", last_merge_at: 1000, last_merge_subject: "Merge project work" },
    services: [
      { name: "Dev server", source: "declared", command: "bun run dev", description: "Development UI", port: 5173, health_url: null, state: "running", checked_at: 1000, pid: null, process: null, open: { href: "https://dev.example.test/ui", via: "public" }, error: null },
      { name: "Local API", source: "detected", command: null, description: null, port: 7317, health_url: null, state: "stopped", checked_at: 1000, pid: 42, process: "bun", open: { href: null, reason: "this_pc_only" }, error: "Invalid port" },
    ],
  };
  const html = render([entry()], null, [project], null);
  for (const text of ["Project", "TestFlight", "Working 2", "Ready for review 1", "Usage limit 3", "Needs attention 1", "Ship dashboard", "main", "uncommitted changes", "2 unpushed", "Last merge: main", "Merge project work", "<time", "Running", "Stopped", "Detected", "Checked", "Dev server", "Local API", 'href="https://dev.example.test/ui"', 'target="_blank"', 'rel="noopener noreferrer"', "disabled", "Opens on this PC only", "Work (1)", "Invalid port"]) expect(html).toContain(text);
  expect(html).not.toContain("Dispatcher requests only");
  expect(html).toContain('class="kanban-project-grid"');
  expect(html).toContain('class="kanban-project-counts"');
  expect(html).toContain('class="field-hint">Development UI · bun run dev · Checked ');
  const serviceHeader = /<div class="kanban-service-head">(.*?)<\/a><\/div>/s.exec(html)?.[0];
  expect(serviceHeader).toContain("Dev server");
  expect(serviceHeader).toContain('href="https://dev.example.test/ui"');
  expect(html).toContain('class="kanban-tabs kanban-view-switch"');
  expect(html).toContain('class="kanban-tab is-selected" aria-pressed="true">Projects</button>');
  expect(html).toContain('class="kanban-tab" aria-pressed="false">Work</button>');
  const noUrl = render([], null, [{ ...project, services: [{ ...project.services[0]!, open: { href: null, reason: "no_url" } }] }], null);
  expect(noUrl).toContain("Dev server");
  expect(noUrl).not.toContain("disabled");
  expect(noUrl).not.toContain(">Open</");
  expect(noUrl).not.toContain("Opens on this PC only");
  const unknownAhead = render([], null, [{ ...project, git: { ...project.git!, dirty: false, ahead: null }, services: [] }], null);
  expect(unknownAhead).toContain('<p class="kanban-card-meta">main</p>');
  expect(unknownAhead).not.toContain("unpushed");
  expect(unknownAhead).not.toContain("No upstream");
  const dirtyUnknownAhead = render([], null, [{ ...project, git: { ...project.git!, ahead: null }, services: [] }], null);
  expect(dirtyUnknownAhead).toContain('<p class="kanban-card-meta">main · uncommitted changes</p>');
  expect(render([], null, [{ ...project, missing: true, counts: { working: 0, review: 0, limit: 0, attention: 0 }, git: { ...project.git!, upstream: null }, services: [], card_ids: [] }], null)).toContain("No active work");
  expect(render([], null, [{ ...project, missing: true }], null)).toContain("Project path missing");
  expect(render([], null, [{ ...project, git: { ...project.git!, upstream: null } }], null)).toContain("No upstream");
});
