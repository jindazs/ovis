import { expect, it } from "bun:test";
import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { SettingsProvider } from "../lib/settings.ts";
import { KanbanDashboard } from "./KanbanDashboard.tsx";

it("switches to Work, remembers the choice, and tolerates unavailable storage", async () => {
  const names = ["window", "document", "navigator", "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"];
  const saved = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const stored = new Map<string, string>();
  let denied = false;
  const globals = {
    IS_REACT_ACT_ENVIRONMENT: true,
    navigator: { languages: ["en"] },
    window: {
      localStorage: {
        getItem: (key: string) => { if (denied) throw new Error("denied"); return stored.get(key) ?? null; },
        setItem: (key: string, value: string) => { if (denied) throw new Error("denied"); stored.set(key, value); },
      },
      addEventListener() {}, removeEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    },
    document: { addEventListener() {}, removeEventListener() {}, documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } }, querySelector: () => null },
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
  };
  let renderer: ReactTestRenderer | undefined;
  try {
    for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, value });
    const view = () => createElement(SettingsProvider, { children: createElement(KanbanDashboard, {
      dashboard: { dispatcher: { state: "none", pane_id: null, workspace_id: null, root: null, candidates: [], source: "auto" }, entries: [], projects: [], client_local: false, config_error: null, generated_at: 0 }, error: null, snapshot: null, projects: [], onOpenPane() {},
    }) });
    const mount = async () => { await act(async () => { renderer = create(view()); }); };
    await mount();
    expect(renderer!.root.findAllByType("input")).toHaveLength(0);
    expect(renderer!.root.findAllByType("button").map((button) => [button.children.join(""), button.props.className, button.props["aria-pressed"]])).toEqual([
      ["Projects", "kanban-tab is-selected", true], ["Work", "kanban-tab", false],
    ]);
    await act(async () => { renderer!.root.findAllByType("button").find((button) => button.children.join("") === "Work")!.props.onClick(); });
    expect(renderer!.root.findAllByType("input")).toHaveLength(1);
    expect(stored.get("ovis:kanban-dashboard-view")).toBe("work");
    expect(renderer!.root.findAllByType("button").map((button) => [button.children.join(""), button.props.className, button.props["aria-pressed"]])).toEqual([
      ["Projects", "kanban-tab", false], ["Work", "kanban-tab is-selected", true],
    ]);
    await act(async () => { renderer!.unmount(); });
    await mount();
    expect(renderer!.root.findAllByType("input")).toHaveLength(1);
    await act(async () => { renderer!.unmount(); });
    denied = true;
    await mount();
    expect(renderer!.root.findAllByType("input")).toHaveLength(0);
    await act(async () => { renderer!.root.findAllByType("button").find((button) => button.children.join("") === "Work")!.props.onClick(); });
    expect(renderer!.root.findAllByType("input")).toHaveLength(1);
  } finally {
    await act(async () => { renderer?.unmount(); });
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
