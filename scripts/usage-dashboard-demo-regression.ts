/** Dashboard usage on the disposable demo: never reads a CLI sign-in or a herdr session. */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { UsageReport } from "../shared/protocol.ts";
import { withDemoBrowser } from "./demo-browser.ts";

const baseline = process.argv.includes("--baseline");
const at = (hours: number) => new Date(Date.now() + hours * 3600_000).toISOString();
const report: UsageReport = { providers: [
  { id: "claude", key: "claude:personal", slot: { role: "main", index: 0 }, account: "personal@example.com", plan: "max", problem: null, checked_at: at(0), windows: [
    { kind: "session", scope: null, used_percent: 80, resets_at: at(2.2), starts_at: null },
    { kind: "week", scope: null, used_percent: 62, resets_at: at(82), starts_at: null },
    { kind: "week", scope: "Sonnet", used_percent: 15, resets_at: at(82), starts_at: null },
  ], resets: { available: 2, expires_at: at(72), credits: [
    { title: "Spring reward", type: "promo", expires_at: at(72), status: "available" },
    { title: "Plan bonus", type: "subscription", expires_at: at(168), status: "available" },
  ] } },
  ...(["work", "personal", "team"] as const).map((account, index) => ({ id: "codex" as const, key: `codex:${account}`, slot: { role: index === 0 ? "main" as const : "sub" as const, index }, account: `${account}@example.com`, plan: "pro", problem: null, checked_at: at(0), windows: [
    { kind: "session" as const, scope: null, used_percent: [95, 34, 20][index]!, resets_at: at(2.2), starts_at: null },
    { kind: "week" as const, scope: null, used_percent: 70, resets_at: at(99), starts_at: null },
  ], resets: { available: index, expires_at: at(120), credits: [{ title: "Weekly reward", type: "promo", expires_at: at(120), status: "available" }] } })),
] };
const heights: Record<string, number> = {};
await withDemoBrowser({ tempPrefix: "ovis-usage-dashboard-", prefix: "/", afterTransport: `<script>
const usageFetch = window.fetch.bind(window);
window.fetch = (input, init) => new URL(typeof input === 'string' ? input : input.url || input, location.href).pathname === '/api/usage'
  ? Promise.resolve(Response.json(${JSON.stringify(report)})) : usageFetch(input, init);
</script>` }, async ({ newContext, baseUrl, evidence }) => {
  for (const viewport of [{ width: 393, height: 852 }, { width: 375, height: 667 }, { width: 1440, height: 900 }]) {
    for (const theme of ["light", "dark"]) for (const dashboard of ["home", "kanban"]) {
      const context = await newContext({ viewport, isMobile: viewport.width < 900, hasTouch: viewport.width < 900 });
      try {
        await context.addInitScript(({ theme }) => {
          if (localStorage.getItem("ovis:settings") === null) localStorage.setItem("ovis:settings", JSON.stringify({ language: "en", theme, showUsage: true, usageCount: "used", usageGlance: "session" }));
          localStorage.setItem("ovis:kanban-view", "dashboard");
        }, { theme });
        const page = await context.newPage();
        page.setDefaultTimeout(15_000);
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await page.goto(dashboard === "home" ? baseUrl : `${baseUrl}?pane=w1D%3Ap1`);
        if (dashboard === "kanban") {
          await page.locator(".header-board-button").click();
        }
        const section = page.locator(dashboard === "home" ? '.home-dashboard section[aria-label="Usage"]' : '.kanban-dashboard section[aria-label="Usage"]');
        await section.waitFor();
        assert.equal(await section.locator(".kanban-usage-account").count(), 4);
        const label = `${dashboard}-${viewport.width}x${viewport.height}-${theme}`;
        const height = await section.evaluate((element) => element.getBoundingClientRect().height);
        heights[label] = height;
        console.log(`${baseline ? "BEFORE" : "AFTER"} ${label}: ${height}px`);
        if (!baseline) {
          assert.ok(height < 176, `${label}: smaller than the 176px baseline`);
          assert.ok(height <= viewport.height * 0.3, `${label}: usage takes at most 30% of the viewport`);
          assert.deepEqual(await section.locator(".kanban-usage-name").allTextContents(), ["Main", "Main", "Sub", "Sub 2"]);
          assert.deepEqual(await section.locator(".kanban-usage-toggle").evaluateAll((rows) => rows.map((row) => row.getAttribute("aria-label"))), ["Claude Main", "Codex Main", "Codex Sub", "Codex Sub 2"]);
          assert.equal(await section.locator(".kanban-usage-icon svg").count(), 4);
          assert.equal(await section.locator(".kanban-usage-toggle").evaluateAll((rows) => rows.every((row) => row.getBoundingClientRect().height >= 32)), true);
          assert.equal(await section.locator(".is-warning").count(), 1);
          assert.equal(await section.locator(".is-danger").count(), 1);
          assert.equal(await section.evaluate((element) => element.scrollWidth <= element.clientWidth), true);
        }
        const assertPrivate = async () => {
          assert.doesNotMatch(await section.textContent() ?? "", /@/);
          assert.equal(await section.locator("[title]").evaluateAll((elements) => elements.some((element) => element.getAttribute("title")?.includes("@"))), false);
        };
        if (!baseline) await assertPrivate();
        if (evidence) await page.screenshot({ path: join(evidence, `${baseline ? "before" : "after"}-${label}-collapsed.png`), animations: "disabled" });
        if (!baseline) {
          const buttons = section.locator("button[aria-expanded]");
          const first = buttons.first();
          await first.focus();
          await page.keyboard.press("Enter");
          assert.equal(await first.getAttribute("aria-expanded"), "true");
          const details = page.locator(`[id="${await first.getAttribute("aria-controls")}"]`);
          assert.ok((await details.textContent())?.includes("Sonnet"));
          assert.ok((await details.textContent())?.includes("Resets in"));
          assert.ok((await details.textContent())?.includes("Spring reward · promo"));
          assert.ok((await details.textContent())?.includes("Plan bonus · subscription"));
          for (let index = 1; index < await buttons.count(); index++) await buttons.nth(index).click();
          await assertPrivate();
          if (evidence) await page.screenshot({ path: join(evidence, `after-${label}-expanded.png`), animations: "disabled" });
          await first.focus();
          await page.keyboard.press("Space");
          assert.equal(await first.getAttribute("aria-expanded"), "false");
        }
        if (!baseline && viewport.width === 375 && theme === "light") {
          await page.evaluate(() => {
            const settings = JSON.parse(localStorage.getItem("ovis:settings") ?? "{}");
            localStorage.setItem("ovis:settings", JSON.stringify({ ...settings, usageCount: "left", usageGlance: "week", usageHidden: ["codex:team"], usageOrder: ["codex:work", "claude:personal"] }));
          });
          await page.reload();
          if (dashboard === "kanban") await page.locator(".header-board-button").click();
          await section.waitFor();
          await page.waitForFunction(() => document.querySelectorAll(".kanban-usage-toggle").length === 3);
          assert.deepEqual(await section.locator(".kanban-usage-value").allTextContents(), ["30% left", "38% left", "30% left"]);
          assert.match(await section.locator(".kanban-usage-name").first().textContent() ?? "", /^Main$/);
          assert.equal(await section.locator(".is-danger, .is-warning").count(), 0, "colors follow the selected window's used percentage even in remaining mode");
          assert.equal(await section.locator(".kanban-usage-toggle").evaluateAll((rows) => rows.every((row) => row.scrollWidth <= row.clientWidth)), true, "remaining text fits each row");
          const creditBadge = section.locator(".kanban-usage-credits").nth(1);
          assert.match(await creditBadge.getAttribute("title") ?? "", /Spring reward · promo · expires/);
          assert.match(await creditBadge.getAttribute("title") ?? "", /Plan bonus · subscription · expires/);
          await section.locator("button[aria-expanded]").nth(1).click();
          assert.equal(await section.locator(".kanban-usage-details:not([hidden])").count(), 1, "each account expands independently");
        }
        assert.deepEqual(errors, []);
      } finally { await context.close(); }
    }
  }
  if (evidence && !baseline) writeFileSync(join(evidence, "heights.txt"), Object.entries(heights).map(([label, height]) => `${label}: before 176px; after ${height}px`).join("\n") + "\n");
  if (evidence) writeFileSync(join(evidence, baseline ? "before-heights.json" : "after-heights.json"), JSON.stringify(heights, null, 2));
});
