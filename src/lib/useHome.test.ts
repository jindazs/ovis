import { afterEach, expect, it } from "bun:test";
import { act, createElement } from "react";
import { useHome } from "./useHome.ts";
import { openPage, type Page } from "./page.fixture.ts";
let page: Page | undefined;
afterEach(async () => { await page?.close(); page = undefined; });
it("starts at Home, leaves in memory and returns without adding a view parameter", async () => {
  page = openPage();
  let home!: ReturnType<typeof useHome>;
  function Harness() { home = useHome(); return null; }
  await page.render(createElement(Harness));
  expect(home.shown).toBe(true);
  await act(async () => { home.leave(); });
  expect(home.shown).toBe(false);
  expect(page.window.location.search).toBe("");
  await act(async () => { page!.window.history.replaceState(null, "", "/?pane=fake:p1&view=chat"); home.show(); });
  expect(home.shown).toBe(true);
  expect(page.window.location.search).toBe("");
});
it("leaves deep links alone and follows Back or Forward navigation", async () => {
  page = openPage("http://localhost/?settings=usage");
  let home!: ReturnType<typeof useHome>;
  function Harness() { home = useHome(); return null; }
  await page.render(createElement(Harness));
  expect(home.shown).toBe(false);
  expect(page.window.location.search).toBe("?settings=usage");
  await act(async () => { page!.window.history.replaceState(null, "", "/"); page!.window.dispatchEvent(new page!.window.PopStateEvent("popstate")); });
  expect(home.shown).toBe(true);
  await act(async () => { page!.window.history.replaceState(null, "", "/?pane=fake:p1"); page!.window.dispatchEvent(new page!.window.PopStateEvent("popstate")); });
  expect(home.shown).toBe(false);
});
