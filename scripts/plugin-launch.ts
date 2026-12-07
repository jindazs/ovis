/** This fork always builds and runs its own sources, preserving kanban across plugin launches. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { join, resolve } from "node:path";
import { sourceTrees } from "./server-manifest.ts";

const root = resolve(import.meta.dir, "..");
const USAGE = "usage: bun scripts/plugin-launch.ts install | <command> [flags]   (the commands of scripts/plugin.ts: start, stop, status, phone-setup, add, ...)";

/** a process `signal` ended exits with this, as a shell says it: 128 + the signal's number on this platform */
const signalExit = (signal: NodeJS.Signals): number => 128 + constants.signals[signal];

export async function run(argv: string[], env: Record<string, string> = {}, received: { signal?: NodeJS.Signals } = {}): Promise<number> {
  // the child takes back what it handed out (a pairing code) on SIGTERM or SIGHUP: pass them on, and let Ctrl+C reach
  // it alone (it shares the terminal) instead of ending this launcher before it. Listening starts before the child does,
  // so a signal that comes while it starts no longer ends this launcher with the child left running: Bun runs a listener
  // from the event loop, so one for a signal that came before the spawn returned runs once `child` is set.
  let child: Bun.Subprocess | undefined;
  const forward = (signal: NodeJS.Signals) => () => { received.signal ??= signal; try { child?.kill(signal); } catch {} };
  const handlers = { SIGTERM: forward("SIGTERM"), SIGHUP: forward("SIGHUP"), SIGINT: () => {} } as const;
  for (const [signal, handler] of Object.entries(handlers)) process.on(signal, handler);
  try {
    child = Bun.spawn(argv, { cwd: root, env: { ...process.env, ...env }, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    const code = await child.exited;
    return child.signalCode ? signalExit(child.signalCode) : code;
  } finally {
    for (const [signal, handler] of Object.entries(handlers)) process.off(signal, handler);
  }
}

async function fromSource(command: string, args: string[]): Promise<number> {
  if (command !== "install") return await run([process.execPath, join(root, "scripts", "plugin.ts"), command, ...args]);
  const received: { signal?: NodeJS.Signals } = {};
  for (const step of [["install"], ["run", "build"], [join(root, "scripts", "pty-sidecar.ts"), "install"]]) {
    const code = await run([process.execPath, ...step], {}, received);
    if (code !== 0) return code;
    if (received.signal) return signalExit(received.signal);
  }
  return 0;
}

/**
 * What git answers for the checkout in a folder, by one rule that install.ps1 (Read-InstalledCommit) and install.sh
 * (ref_not_moved) read it by too: a checkout's top level has its commit; a folder inside another repository
 * (`--show-prefix` names its path there) or one git says is no repository has none of its own; anything else (git's
 * own error, a lock, no git on PATH) is git failing, on which nothing may be decided. A folder git distrusts (another
 * account owns it) fails on every call: `trust` is the command that trusts it, for this platform's shell (PowerShell on
 * Windows), built from the folder git names on its first line (the command git prints is quoted for a POSIX shell). On
 * Windows herdr shows this launcher's stderr, from where it may as well be pasted into cmd.exe, which keeps single quotes:
 * `trustCmd` is the same command for cmd.exe, double-quoted, and none for a folder with a `%` or a `!` (cmd.exe would
 * expand `%name%` there, and `!name!` under delayed expansion).
 */
export type CheckoutCommit = { commit: string } | { none: "nested" | "no checkout" } | { failed: string; trust?: string; trustCmd?: string };

/** `text` as one argument of the platform's shell: PowerShell on Windows, POSIX elsewhere */
const shellQuote = (text: string, platform = process.platform): string =>
  platform === "win32" ? `'${text.replaceAll("'", "''")}'` : `'${text.replaceAll("'", "'\\''")}'`;

export function gitFailed(err: string, platform = process.platform): CheckoutCommit {
  const first = err.split(/\r?\n/)[0]!;
  const owned = /^fatal: detected dubious ownership in repository at '(.*)'$/.exec(first);
  if (!owned) return { failed: err };
  const folder = owned[1]!;
  const trust = (quoted: string) => `git config --global --add safe.directory ${quoted}`;
  if (platform !== "win32") return { failed: first, trust: trust(shellQuote(folder, platform)) };
  return { failed: first, trust: trust(shellQuote(folder, platform)), ...(/[%!]/.test(folder) ? {} : { trustCmd: trust(`"${folder}"`) }) };
}

const said = (answer: CheckoutCommit): string =>
  "commit" in answer ? `commit ${answer.commit.slice(0, 12)}` : "none" in answer ? (answer.none === "nested" ? "a folder inside another repository" : "no git checkout") : "git failing";

export async function checkoutCommit(dir = root): Promise<CheckoutCommit> {
  // git's own words, untranslated: "not a git repository" is told from its other errors by them
  const git = async (...args: string[]) => {
    const child = Bun.spawn(["git", "-C", dir, ...args], { env: { ...process.env, LC_ALL: "C" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { out: out.trim(), err: err.trim() || `git exited with ${code}`, code };
  };
  try {
    const prefix = await git("rev-parse", "--show-prefix");
    if (prefix.code !== 0) return /not a git repository/.test(prefix.err) ? { none: "no checkout" } : gitFailed(prefix.err);
    if (prefix.out !== "") return { none: "nested" };
    const head = await git("rev-parse", "HEAD");
    return head.code === 0 && head.out !== "" ? { commit: head.out } : gitFailed(head.err);
  } catch (error) {
    return { failed: (error as NodeJS.ErrnoException).code === "ENOENT" ? "git is not on PATH" : String(error) };
  }
}

export async function main(args: string[], { home = join(root, ".ovis", "server"), source = fromSource, fetchFile, sources, commit = () => checkoutCommit() }: { home?: string; source?: typeof fromSource; fetchFile?: typeof fetch; sources?: ReturnType<typeof sourceTrees>; commit?: () => Promise<CheckoutCommit> } = {}): Promise<number> {
  const [command, ...rest] = args;
  if (command === undefined || ["--help", "-h", "help"].includes(command)) {
    console.log(USAGE);
    return command === undefined ? 2 : 0;
  }
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
  // Keep the source marker and build stamp for the installers that inspect them.
  const marker = join(home, "from-source");
  const remember = () => { mkdirSync(home, { recursive: true }); writeFileSync(marker, `${version}\n`); };
  // The marker is the choice, written before the build; the stamp says whether the build finished. It says `started`
  // before the marker is written and names the version and commit only after every step returned 0, so a build that
  // failed or was cut off (in bun install, or over the packages and client of an earlier build) is never taken as
  // finished. A checkout without a stamp was built by a launcher from before it, or took the release's binary. The
  // commit is the one the build started from: a checkout that moved meanwhile (a pull while bun install ran) holds
  // sources other than the ones built, and its build stays `started`. So does one where git failed, before or after:
  // the version alone would claim a folder with no commit of its own, and install.ps1 would take it as built.
  const stamp = join(home, "source-build");
  const build = async () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(stamp, "started\n");
    remember();
    const builtFrom = await commit();
    const code = await source("install", rest);
    if (code !== 0) return code;
    const now = await commit();
    const failed = "failed" in builtFrom ? builtFrom : "failed" in now ? now : null;
    if (failed !== null) {
      console.error(`Ovis: git could not read the checkout's commit (${failed.failed}), so the build is not marked finished`);
      if (failed.trust) {
        const windows = process.platform === "win32";
        console.error(`Ovis: git does not trust this folder (another account owns it); to trust it, run${windows ? " in PowerShell" : ""}:\n${failed.trust}`);
        if (failed.trustCmd) console.error(`Ovis: or in cmd.exe:\n${failed.trustCmd}`);
      }
    }
    else if (JSON.stringify(now) !== JSON.stringify(builtFrom)) {
      console.error("commit" in now && "commit" in builtFrom
        ? "Ovis: the checkout moved to another commit while it was built, so the build is not marked finished"
        : `Ovis: git's answer for the checkout changed while it was built (${said(builtFrom)} before, ${said(now)} after), so the build is not marked finished`);
    }
    else writeFileSync(stamp, `${"commit" in builtFrom ? `${version} ${builtFrom.commit}` : version}\n`);
    return code;
  };
  if (command === "install") {
    rmSync(marker, { force: true });
    rmSync(stamp, { force: true });
    return await build();
  } else {
    return await source(command, rest);
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
