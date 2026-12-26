import { describe, expect, it, spyOn } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { KanbanCard, KanbanDashboardEntry, KanbanDashboardProject } from "../../shared/kanban.ts";
import * as usageLib from "../lib/usage.ts";
import type { ProviderUsage } from "../../shared/protocol.ts";
import type { SessionSnapshot } from "../../shared/protocol.ts";
import { SettingsProvider, type Settings } from "../lib/settings.ts";
import { KanbanDashboard } from "./KanbanDashboard.tsx";

const entry = (patch: Partial<KanbanDashboardEntry> = {}): KanbanDashboardEntry => ({
  card: { id: "c", title: "[Ovis] Ship dashboard", pane_id: "p", origin: null, column: "active" } as KanbanCard,
  state: "working", lead: { agent: "claude", pane_id: "p", status: "working" }, implementer: { agent: "codex", pane_id: "i", status: "idle" },
  progress: { text: "First\nSecond\nThird\nFourth <script>", truncated: true, size: 20_000, modified_at: 0 },
  git: { commits: 3, dirty: true, last_commit_subject: "Build dashboard", last_commit_at: 1000 },
  started_at: 0, elapsed_ms: 45 * 60_000, updated_at: 0, ...patch,
});
const render = (entries: KanbanDashboardEntry[], snapshot: SessionSnapshot | null = { panes: [{ pane_id: "p" }] } as SessionSnapshot, projects: KanbanDashboardProject[] = [], view: string | null = "work", settings?: Partial<Settings>) => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: { getItem: (key: string) => key === "ovis:kanban-dashboard-view" ? view : key === "ovis:settings" && settings ? JSON.stringify(settings) : null } } });
  const saved = Object.getOwnPropertyDescriptor(navigator, "languages");
  Object.defineProperty(navigator, "languages", { configurable: true, value: ["en"] });
  try { return renderToStaticMarkup(createElement(SettingsProvider, { children: createElement(KanbanDashboard, { dashboard: { dispatcher: { state: "none", pane_id: null, workspace_id: null, root: null, candidates: [], source: "auto" }, entries, generated_at: Date.now(), projects, client_local: false, config_error: null }, error: null, projects: [], snapshot, onOpenPane: () => {} }) })); }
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


it("defaults to active project rows with facts, details and safe Open actions", () => {
  const project: KanbanDashboardProject = {
    request: null, last_activity_at: null, recent_closed: [], parked: [], key: "/project", name: "Project", summary: "Project context", repo_root: "/project", missing: false, testflight: true, workspace_id: "w",
    counts: { working: 2, review: 1, limit: 3, attention: 1 }, representative_card_id: "c", card_ids: ["c"],
    git: { branch: "main", dirty: true, upstream: "origin/main", ahead: 2, base_branch: "main", last_merge_at: 1000, last_merge_subject: "Merge project work" },
    services: [
      { name: "Dev server", source: "declared", command: "bun run dev", description: "Development UI", port: 5173, health_url: null, state: "running", checked_at: 1000, pid: null, process: null, open: { href: "https://dev.example.test/ui", via: "public" }, error: null },
      { name: "Local API", source: "detected", command: null, description: null, port: 7317, health_url: null, state: "stopped", checked_at: 1000, pid: 42, process: "bun", open: { href: null, reason: "this_pc_only" }, error: "Invalid port" },
    ],
  };
  const html = render([entry()], undefined, [project], null);
  for (const text of ["Project", "TestFlight", "Active projects", "Started 45m ago", "Project details", "Uncommitted", "1/2 running", "Open workspace", "Ship dashboard", "main", "uncommitted changes", "2 unpushed", "Last merge: main", "Merge project work", "<time", "Running", "Stopped", "Detected", "Checked", "Dev server", "Local API", 'href="https://dev.example.test/ui"', 'target="_blank"', 'rel="noopener noreferrer"', "disabled", "Opens on this PC only", "Invalid port"]) expect(html).toContain(text);
  expect(html).toContain('<p class="kanban-project-summary" title="Project context">Project context</p>');
  expect(render([entry()], null, [{ ...project, summary: null }], null)).not.toContain('class="kanban-project-summary"');
  expect(html).not.toContain("Dispatcher requests only");
  expect(html).toContain('class="kanban-project-grid"');
  expect(html).not.toContain('kanban-project-counts');
  expect(html).toContain('class="kanban-state is-working"');
  expect(html).toContain('class="kanban-active-summary">First</p>');
  expect(html).not.toContain("Second");
  expect(render([entry()], null, [project], null)).not.toContain("Open workspace");
  expect(html).toContain('class="field-hint">Development UI · bun run dev · Checked ');
  const serviceHeader = /<div class="kanban-service-head">(.*?)<\/a><\/div>/s.exec(html)?.[0];
  expect(serviceHeader).toContain("Dev server");
  expect(serviceHeader).toContain('href="https://dev.example.test/ui"');
  expect(html).toContain('class="kanban-tabs kanban-view-switch"');
  expect(html).toContain('class="kanban-tab is-selected" aria-pressed="true">Projects</button>');
  expect(html).toContain('class="kanban-tab" aria-pressed="false">Work</button>');
  const idle = render([], null, [project], null);
  expect(idle).toContain('<strong>Project</strong><span class="kanban-project-summary" title="Project context">Project context</span>');
  expect(render([], null, [{ ...project, summary: "  " }], null)).not.toContain('class="kanban-project-summary"');
  for (const text of ['Other projects (1)', 'No projects with open cards', 'class="kanban-idle-row"', '1/2 running', '2 unpushed', 'href="https://dev.example.test/ui"', 'target="_blank"', 'rel="noopener noreferrer"', '<time', 'open=""']) expect(idle).toContain(text);
  const mergeDate = new Date(project.git!.last_merge_at!).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  expect(idle).toContain(`<time dateTime="${new Date(project.git!.last_merge_at!).toISOString()}">Merged ${mergeDate}</time>`);
  expect(idle).not.toContain('Project details');
  const local = render([], null, [{ ...project, services: [project.services[1]!] }], null);
  expect(local).toContain('disabled="" title="Opens on this PC only"');
  const noUrl = render([], null, [{ ...project, services: [{ ...project.services[0]!, open: { href: null, reason: "no_url" } }] }], null);
  expect(noUrl).not.toContain(">Open</");
  const noFacts = render([], null, [{ ...project, git: { ...project.git!, dirty: false, ahead: null }, services: [] }], null);
  expect(noFacts).not.toContain("unpushed");
  expect(noFacts).not.toContain("No upstream");
  expect(noFacts).not.toContain("running");
  const missing = { ...project, missing: true, git: { ...project.git!, upstream: null }, services: [] };
  expect(render([], null, [missing], null)).toContain("Path missing");
  expect(render([], null, [missing], null)).toContain("No upstream");
  expect(render([entry()], null, [missing], null)).toContain("Project path missing");
  expect(render([], null, [], null)).toContain("Nothing here.");
  const limited = entry({ state: "limit", card: { ...entry().card, limit: { resume_at: 1000 } as NonNullable<KanbanCard["limit"]> } });
  expect(render([limited], null, [project], null)).toContain('Resumes ');
  expect(render([entry({ state: "needs_input" })], null, [project], null)).toContain('kanban-project-panel is-attention');
});


it("shows open-card badges and panel accents only in Projects, keeping Work unchanged", () => {
  const project = { key: "P", name: "Project", summary: null, card_ids: ["c"], services: [] } as unknown as KanbanDashboardProject;
  const parking = entry({ state: "parking", progress: null, git: null, card: { ...entry().card, title: "Unstarted task", column: "parking", pane_id: null, origin: "dispatcher" } });
  const parked = render([parking], null, [project], "projects");
  for (const text of ["Not started", "Added 45m ago", "kanban-state is-parking", "kanban-project-panel is-not-started"]) expect(parked).toContain(text);
  expect(parked).not.toContain("Started");
  expect(parked).not.toContain("Open workspace");
  const done = entry({ state: "done" });
  const waiting = render([done], null, [project], "projects");
  expect(waiting).toContain("Waiting to close");
  expect(waiting).toContain("kanban-project-panel is-waiting-close");
  expect(render([done])).toContain(">Done</span>");
  const emptyWork = render([parking]);
  expect(emptyWork).toContain("Nothing here.");
  expect(emptyWork).not.toContain("Unstarted task");
  expect(emptyWork).not.toContain("No dispatcher requests:");
  const fallback = render([parking, entry()]);
  expect(fallback).toContain("Ship dashboard");
  expect(fallback).toContain("No dispatcher requests: showing all");
  expect(fallback).not.toContain("Unstarted task");
  const closed = render([entry({ state: "closed" })], null, [project], "projects");
  expect(closed).toContain("No projects with open cards");
  expect(closed).toContain('class="kanban-idle-projects" open=""');
});

it("shows Codex and Claude reset counts, none and unknown in both views", () => {
  const account: ProviderUsage = { id: "codex", key: "codex", account: "me@example.com", plan: null, windows: [{ kind: "session", scope: null, used_percent: 12, resets_at: null, starts_at: null }], problem: null, checked_at: null };
  const spy = spyOn(usageLib, "useUsage");
  try {
    for (const view of ["work", "projects"]) {
      for (const resets of [undefined, null, { available: 0, credits: [] }, { available: 2, credits: [] }, { available: 2, credits: [{ type: "weekly", title: "Referral", status: "available", expires_at: "2026-12-10T00:00:00.000Z" }] }]) {
        spy.mockReturnValue({ report: { providers: [{ ...account, resets }, { ...account, id: "claude", key: "claude", resets }] }, loading: false, refresh() {} });
        const html = render([], null, [], view, { showUsage: true, usageCount: "used" });
        expect(html).toContain('aria-label="Usage"');
        expect(html).not.toContain(account.account!);
        expect(html).toContain('aria-label="Codex Account 1"');
        expect(html).toContain('aria-label="Claude Account 1"');
        expect(html).toContain("Session · 12%");
        if (resets?.available === 0) {
          expect(html).toContain("Reset credits: none");
          expect(html.match(/aria-label="Reset credits: none/g)).toHaveLength(2);
        }
        else if (resets?.available === 2) {
          const expiry = resets.credits[0]?.expires_at;
          expect(html).toContain(`Reset credits: 2 available · expires ${expiry ? new Date(expiry).toLocaleString() : "unknown"}`);
          expect(html.match(/aria-label="Reset credits: 2 available/g)).toHaveLength(2);
          if (expiry) expect(html).toContain(`Referral · weekly · expires ${new Date(expiry).toLocaleString()}`);
        } else expect(html.match(/aria-label="Reset credits: unknown/g)).toHaveLength(2);
      }
    }
    spy.mockReturnValue({ report: { providers: [account, { ...account, id: "claude", key: "claude" }] }, loading: false, refresh() {} });
    expect(render([], null, [], "projects", { showUsage: false })).not.toContain('aria-label="Usage"');
    expect(render([], null, [], "projects", { showUsage: true, usageHidden: ["codex", "claude"] })).not.toContain('aria-label="Usage"');
    const ordered = render([], null, [], "projects", { showUsage: true, usageOrder: ["claude", "codex"] });
    expect(ordered.indexOf('aria-label="Claude Account 1"')).toBeLessThan(ordered.indexOf('aria-label="Codex Account 1"'));
    const hidden = render([], null, [], "projects", { showUsage: true, usageHidden: ["codex"] });
    expect(hidden).toContain('aria-label="Claude Account 1"');
    expect(hidden).not.toContain('aria-label="Codex Account 1"');
    spy.mockReturnValue({ report: { providers: [{ ...account, id: "cursor" }] }, loading: false, refresh() {} });
    expect(render([], null, [], "projects", { showUsage: true })).not.toContain('aria-label="Usage"');
  } finally { spy.mockRestore(); }
});
