import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkTestDependencies } from "./test-dependencies.ts";

test("missing and stale test dependencies point to the frozen install", () => {
  const root = mkdtempSync(join(tmpdir(), "ovis-deps-"));
  try {
    const dir = join(root, "node_modules", "happy-dom");
    const check = () => checkTestDependencies(root, ["happy-dom"]);
    writeFileSync(join(root, "bun.lock"), '{"packages":{"happy-dom":["happy-dom@2.0.0"]}}');
    expect(check).toThrow("bun install --frozen-lockfile");
    mkdirSync(dir, { recursive: true });
    const install = (version: string) => writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "happy-dom", version }));
    install("1.0.0");
    expect(check).toThrow("bun install --frozen-lockfile");
    install("2.0.0");
    expect(check).not.toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
