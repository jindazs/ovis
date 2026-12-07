import { describe, expect, it } from "bun:test";
import { findDispatcher, type DispatcherPane } from "./dispatcher.ts";

const root = "/fake/projects";
const pane = (patch: Partial<DispatcherPane> = {}): DispatcherPane => ({ pane_id: "fake-a:p1", workspace_id: "fake-a", agent: "claude", agent_status: "idle", label: "Dispatcher", cwd: root, ...patch });

describe("dispatcher selection from normalized fake paths", () => {
  it("returns none without a root or a Claude pane at exactly the root", () => {
    expect(findDispatcher([pane()], null, null)).toEqual({ state: "none", source: "auto", root: null, pane_id: null, workspace_id: null, candidates: [] });
    expect(findDispatcher([pane({ agent: "codex" }), pane({ cwd: root + "/child" })], null, root).state).toBe("none");
    expect(findDispatcher([pane({ cwd: null, foreground_cwd: null })], null, root).state).toBe("none");
  });
  it("detects one Claude pane and returns its label and agent status", () => {
    expect(findDispatcher([pane()], null, root)).toEqual({ state: "detected", source: "auto", root, pane_id: "fake-a:p1", workspace_id: "fake-a", candidates: [{ pane_id: "fake-a:p1", workspace_id: "fake-a", label: "Dispatcher", agent_status: "idle" }] });
    expect(findDispatcher([pane({ cwd: null, foreground_cwd: root, label: undefined, agent_status: undefined })], {}, root).candidates[0]).toMatchObject({ label: null, agent_status: null });
    expect(findDispatcher([pane({ cwd: root + "/child", foreground_cwd: root })], null, root).state).toBe("none");
  });
  it("returns all ambiguous candidates without selecting or mutating one", () => {
    const panes = Object.freeze([Object.freeze(pane()), Object.freeze(pane({ pane_id: "fake-b:p1", workspace_id: "fake-b" }))]);
    expect(findDispatcher(panes, null, root)).toMatchObject({ state: "ambiguous", source: "auto", pane_id: null, workspace_id: null });
    expect(findDispatcher(panes, null, root).candidates.map((candidate) => candidate.pane_id)).toEqual(["fake-a:p1", "fake-b:p1"]);
  });
  it("gives an explicit pane precedence over workspace, agent kind and cwd", () => {
    const selected = pane({ agent: "codex", cwd: "/fake/other" });
    const config = Object.freeze({ pane_id: selected.pane_id, workspace_id: "fake-other", cwd: "/fake/override" });
    expect(findDispatcher([selected], config, root)).toMatchObject({ state: "configured", source: "config", pane_id: selected.pane_id, workspace_id: "fake-a", root: "/fake/override" });
    expect(findDispatcher([pane()], { pane_id: "fake-missing", workspace_id: "fake-a" }, root)).toMatchObject({ state: "missing", source: "config", candidates: [] });
  });
  it("selects a workspace's Claude root pane before its other Claude panes", () => {
    const panes = [pane({ pane_id: "fake-a:p9" }), pane({ pane_id: "fake-a:p2" }), pane(), pane({ pane_id: "fake-b:p1", workspace_id: "fake-b" })];
    expect(findDispatcher(panes, { workspace_id: "fake-a" }, null)).toMatchObject({ state: "configured", pane_id: "fake-a:p1" });
    const withoutRoot = panes.filter((item) => item.pane_id !== "fake-a:p1");
    expect(findDispatcher(withoutRoot, { workspace_id: "fake-a" }, root).pane_id).toBe("fake-a:p2");
    expect(findDispatcher([...withoutRoot].reverse(), { workspace_id: "fake-a" }, root).pane_id).toBe("fake-a:p2");
    expect(findDispatcher([pane({ agent: "codex" })], { workspace_id: "fake-a" }, root).state).toBe("missing");
  });
  it("uses configured cwd instead of the automatic root and reports missing or ambiguous matches", () => {
    const config = { cwd: "/fake/override" };
    expect(findDispatcher([pane()], config, root)).toMatchObject({ state: "missing", source: "config", root: config.cwd });
    const target = pane({ cwd: config.cwd });
    expect(findDispatcher([target], config, root)).toMatchObject({ state: "configured", pane_id: target.pane_id });
    expect(findDispatcher([target, pane({ pane_id: "fake-b:p1", workspace_id: "fake-b", cwd: config.cwd })], config, root)).toMatchObject({ state: "ambiguous", source: "config", pane_id: null });
  });
});
