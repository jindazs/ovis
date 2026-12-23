/**
 * A bare `bun test` (no file or folder named) is refused before any test file loads. It would run every
 * unit and integration file one after another in one process, with Bun's 5 s timeout and none of the
 * suites' HERDR_TEST_MODE, so the unit files would use the test herdr, plus app/electron's tests, which
 * are another package's: it took well over 10 minutes and did not finish (docs/DECISIONS.md, 2026-12-23).
 * `bun run test` is the full run. A preload sees none of the command's arguments (process.argv holds the
 * first test file), so they are read from the command line the system shows for this process; where
 * none can be read (Windows), nothing is refused.
 */
import { readFileSync } from "node:fs";

/** `bun test`'s options that take their value as the next argument, which is then not a path filter. */
const TAKES_VALUE = new Set([
  "-t", "--test-name-pattern", "--timeout", "--rerun-each", "--retry", "--seed", "--shard", "--parallel-delay",
  "--max-concurrency", "--coverage-reporter", "--coverage-dir", "--reporter", "--reporter-outfile", "--timings",
  "--path-ignore-patterns", "--preload", "-r", "--require", "--import", "--cwd", "--config", "-c", "--env-file",
  "--tsconfig-override", "--define", "-d", "--loader", "-l", "--conditions", "--main-fields", "--jsx-factory",
  "--jsx-fragment", "--jsx-import-source", "--jsx-runtime",
]);

/** Whether a `bun test` command line names any file or folder to run. null: it is not `bun test` at all. */
export function namesTests(argv: readonly string[]): boolean | null {
  const at = argv.indexOf("test");
  if (at < 0) return null;
  const args = argv.slice(at + 1);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") return i + 1 < args.length;
    if (arg.startsWith("-")) {
      if (!arg.includes("=") && TAKES_VALUE.has(arg)) i++;
      continue;
    }
    return true;
  }
  return false;
}

function commandLine(pid: number): string[] | null {
  try {
    if (process.platform === "linux") return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
    if (process.platform === "darwin") {
      const ps = Bun.spawnSync(["ps", "-ww", "-o", "args=", "-p", String(pid)], { stderr: "ignore" });
      return ps.success ? ps.stdout.toString().trim().split(/\s+/) : null;
    }
  } catch {}
  return null;
}

export const BARE_RUN = "A bare `bun test` runs every unit and integration file serially in one process and does not finish in "
  + "reasonable time. Run `bun run test` (build, unit, then integration), `bun run test:unit`, `bun run test:integration`, "
  + "or name files or folders: `bun test conventions.test.ts`, `HERDR_TEST_MODE=unit bun test --timeout 60000 <file>`.";

/** The `bun test` command that started this run: a --parallel worker's files come from the run that started it. */
export function runCommand(own: readonly string[] | null, parent: () => readonly string[] | null): readonly string[] {
  return (own?.includes("--test-worker") ? parent() : own) ?? [];
}

if (namesTests(runCommand(commandLine(process.pid), () => commandLine(process.ppid))) === false) {
  console.error(BARE_RUN);
  process.exit(2);
}
