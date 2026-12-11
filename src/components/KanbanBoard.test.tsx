import { afterEach, expect, it, mock } from "bun:test";
import { createElement } from "react";
import type { KanbanCard, KanbanColumn } from "../../shared/kanban.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { KanbanBoard } from "./KanbanBoard.tsx";

const card = (id: string, column: KanbanColumn): KanbanCard => ({ id, title: `Card ${id}`, note: `Note of ${id}`, column, images: [], awaiting_approval: false, approval_prompt: null, approval_revision: 0, approval_decision: null, origin: null,
  started_at: null, created_at: 0, updated_at: 0, closed_at: null, source_workspace_id: null, repo_root: null, base_branch: null, branch: null, worktree_path: null, workspace_id: null,
  pane_id: null, agent: null, merge_commit: null, branch_head: null, closed_outside: false, implementer_agent: null, implementer_pane_id: null, fallback_agent: null, auto_continue: false,
  launch_args: {}, limit: null, continued: null });
let page: Page | undefined;
afterEach(async () => { await page?.close(); page = undefined; });

it("opens on the Board view at a card Home asked for, scrolled to and highlighted once", async () => {
  page = openPage();
  page.window.localStorage.setItem("ovis:kanban-view", "dashboard");
  const scrolled = mock(function (this: Element) { return this; });
  (page.window.HTMLElement.prototype as unknown as { scrollIntoView: unknown }).scrollIntoView = scrolled;
  const cards = [card("first", "parking"), card("wanted", "done"), card("other", "parking")];
  const board = (focusCardId: string | null) => createElement(SettingsProvider, { children: createElement(KanbanBoard, {
    cards, error: null, snapshot: null, focusCardId, onReload: async () => {}, onOpenPane() {}, onClose() {},
  }) });
  await page.render(board("wanted"));
  const document = page.window.document;
  expect(document.querySelector('.kanban-view-switch [aria-pressed="true"]')!.textContent).toBe("Board");
  expect(document.querySelector(".kanban-body")!.getAttribute("data-column")).toBe("done");
  const focused = document.querySelectorAll(".is-focused");
  expect(focused).toHaveLength(1);
  expect(focused[0]!.textContent).toContain("Note of wanted");
  expect(scrolled.mock.contexts[0] === (focused[0] as unknown)).toBe(true);
  await page.render(board("wanted"));
  expect(scrolled).toHaveBeenCalledTimes(1);
  await page.render(board(null));
  expect(document.querySelectorAll(".is-focused")).toHaveLength(0);
});
