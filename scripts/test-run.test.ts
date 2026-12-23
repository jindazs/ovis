import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BARE_RUN, namesTests, runCommand } from "./test-run.ts";

test("a bun test command names tests only through a path argument", () => {
  expect(namesTests(["/usr/bin/bun", "test"])).toBe(false);
  expect(namesTests(["bun", "test", "--timeout", "60000", "-t", "conventions"])).toBe(false);
  expect(namesTests(["bun", "test", "--timeout=60000", "--bail"])).toBe(false);
  expect(namesTests(["bun", "test", "conventions.test.ts"])).toBe(true);
  expect(namesTests(["bun", "test", "--timeout", "60000", "./server/x.test.ts"])).toBe(true);
  expect(namesTests(["bun", "test", "--", "server"])).toBe(true);
  expect(namesTests(["bun", "run", "server/index.ts"])).toBeNull();
});

test("a --parallel worker is judged by the run that started it", () => {
  const worker = ["bun", "test", "--test-worker", "--isolate", "--timeout=5000", "--preload", "./scripts/test-run.ts"];
  expect(namesTests(runCommand(worker, () => ["bun", "test", "--parallel=4"]))).toBe(false);
  expect(namesTests(runCommand(worker, () => ["bun", "test", "--parallel=4", "server"]))).toBe(true);
  expect(runCommand(["bun", "test", "x.test.ts"], () => { throw new Error("not read"); })).toEqual(["bun", "test", "x.test.ts"]);
  expect(runCommand(null, () => ["bun", "test"])).toEqual([]);
});

test.skipIf(process.platform === "win32")("a bare bun test is refused before any file runs, and a named file still runs", () => {
  const repo = join(import.meta.dir, "..");
  const dir = mkdtempSync(join(tmpdir(), "ovis-test-run-"));
  try {
    const file = join(dir, "probe.test.ts");
    writeFileSync(file, `import { test } from "bun:test"; test("probe", () => {});`);
    const run = (args: string[]) => Bun.spawnSync([process.execPath, "test", ...args], { cwd: repo, env: { ...process.env, HERDR_TEST_MODE: "unit" }, timeout: 30_000 });
    const bare = run(["--timeout", "1000"]);
    expect(bare.exitCode).toBe(2);
    expect(bare.stderr.toString()).toContain(BARE_RUN);
    const named = run([file]);
    expect(`${named.stdout}${named.stderr}`).toContain("1 pass");
    expect(named.exitCode).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
