import { afterEach, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { version as packaged } from "../package.json";
import { buildRevision, buildVersion } from "./app-revision.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function app(build?: unknown): string {
  const root = mkdtempSync(join(tmpdir(), "ovis-app-"));
  roots.push(root);
  if (build !== undefined) { mkdirSync(join(root, "dist")); writeFileSync(join(root, "dist", "build.json"), typeof build === "string" ? build : JSON.stringify(build)); }
  return root;
}
const A = "a".repeat(40), B = "b".repeat(40);
const desktop = { OVIS_DESKTOP_APP: "1" };

it("names the desktop app's own build, from a clean tree, where no supervisor sets OVIS_REVISION", () => {
  expect(buildRevision(app({ revision: B, dirty: false }), desktop)).toBe(B);
});

it("takes the release the supervisor runs first, and names no build it cannot vouch for", () => {
  expect(buildRevision(app({ revision: B, dirty: false }), { ...desktop, OVIS_REVISION: A })).toBe(B);
  expect(buildRevision(app({ revision: B, dirty: false }), { OVIS_REVISION: A })).toBe(A);
  for (const build of [{ revision: B, dirty: true }, { revision: B }]) expect(buildRevision(app(build), desktop)).toBeUndefined();
  expect(buildRevision(app({ revision: B, dirty: false }), {})).toBeUndefined();
  for (const build of [undefined, "", "not json", {}, { revision: "abc", dirty: false }]) expect(buildRevision(app(build), desktop)).toBeUndefined();
  expect(buildRevision(app(), { OVIS_REVISION: "main" })).toBeUndefined();
});

it("is the version the build stamped, a beta's where package.json names the release before it, else package.json's", () => {
  expect(buildVersion(app({ revision: B, dirty: false, version: "0.5.14-beta.10" }))).toBe("0.5.14-beta.10");
  for (const build of [undefined, "not json", { revision: B }, { version: "main" }]) expect(buildVersion(app(build))).toBe(packaged);
});

it("names the fork checkout's HEAD when running sources without a supervisor revision", () => {
  const root = app();
  for (const args of [["init", "-q"], ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "fixture"]]) {
    expect(Bun.spawnSync(["git", "-C", root, ...args]).exitCode).toBe(0);
  }
  const head = Bun.spawnSync(["git", "-C", root, "rev-parse", "HEAD"]).stdout.toString().trim();
  expect(buildRevision(root, {})).toBe(head);
});

it("starts without a revision when git is missing from PATH", () => {
  const root = app();
  const script = `const { buildRevision } = await import(${JSON.stringify(join(import.meta.dir, "app-revision.ts"))});
    if (buildRevision(${JSON.stringify(root)}, {}) !== undefined) throw new Error("expected no revision without git");`;
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], { env: { PATH: root }, stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
});
