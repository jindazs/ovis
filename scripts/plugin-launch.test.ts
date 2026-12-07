import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type CheckoutCommit, checkoutCommit, gitFailed, main, run } from "./plugin-launch.ts";
import { sourceTrees } from "./server-manifest.ts";

const version = (JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as { version: string }).version;
let scratch = "";
let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "ovis-plugin-launch-"));
  saved = { OVIS_RELEASES_URL: process.env["OVIS_RELEASES_URL"], OVIS_FROM_SOURCE: process.env["OVIS_FROM_SOURCE"] };
  delete process.env["OVIS_FROM_SOURCE"];
});
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

const BUILT_FROM = { server: "a".repeat(40), shared: "b".repeat(40) };
async function launch(args: string[], fetchFile?: typeof fetch, sources: { server: string; shared: string } | { error: string } = BUILT_FROM): Promise<{ code: number; sourced: string[][]; home: string }> {
  const home = join(scratch, "server");
  const sourced: string[][] = [];
  const code = await main(args, { home, fetchFile, sources, source: async (command, rest) => { sourced.push([command, ...rest]); return 7; } });
  return { code, sourced, home };
}
function offline(asked: string[]): typeof fetch {
  return (async (url: string | URL | Request) => { asked.push(String(url)); throw new TypeError("fetch failed"); }) as typeof fetch;
}

describe("the fork's source launcher", () => {
  it("never asks for an upstream binary, even with a matching installed binary or an explicit source opt-out", async () => {
    process.env["OVIS_FROM_SOURCE"] = "0";
    const asked: string[] = [];
    const home = join(scratch, "server");
    mkdirSync(join(home, "bin"), { recursive: true });
    writeFileSync(join(home, "bin", "ovis-server"), "must not run");
    writeFileSync(join(home, "from-source"), "old-version\n");
    for (const command of ["install", "start", "status", "stop", "phone-setup"]) {
      expect(await launch([command], offline(asked))).toMatchObject({ code: 7, sourced: [[command]] });
    }
    expect(asked).toEqual([]);
  });
  const head = Bun.spawnSync(["git", "-C", join(import.meta.dir, ".."), "rev-parse", "HEAD"]).stdout.toString().trim();
  const finished = `${[version, head].filter(Boolean).join(" ")}\n`;
  async function build(exitCode: number, fetchFile?: typeof fetch): Promise<{ code: number; during: string; after: string }> {
    const home = join(scratch, "server");
    let during = "";
    const code = await main(["install"], { home, fetchFile, source: async () => { during = readFileSync(join(home, "source-build"), "utf8"); return exitCode; } });
    return { code, during, after: readFileSync(join(home, "source-build"), "utf8") };
  }

  it("stamps the build finished, with the version and the commit, only after every step returned 0", async () => {
    process.env["OVIS_FROM_SOURCE"] = "1";
    expect(await build(0)).toEqual({ code: 0, during: "started\n", after: finished });
    delete process.env["OVIS_FROM_SOURCE"];
    const notFound = (async () => new Response(null, { status: 404 })) as unknown as typeof fetch;
    expect(await build(0, notFound)).toEqual({ code: 0, during: "started\n", after: finished });
  });

  it("stamps the version alone in a folder git says is no repository", async () => {
    process.env["OVIS_FROM_SOURCE"] = "1";
    process.env["GIT_DIR"] = join(scratch, "no-git");
    try {
      expect(await checkoutCommit()).toEqual({ none: "no checkout" });
      expect(await build(0)).toEqual({ code: 0, during: "started\n", after: `${version}\n` });
    } finally {
      delete process.env["GIT_DIR"];
    }
  });

  it("leaves the build unfinished, saying git's words, where git fails at a checkout's top level", async () => {
    process.env["OVIS_FROM_SOURCE"] = "1";
    // git refusing a repository it takes for another user's, as for a folder another account owns (with no config of
    // this PC's that trusts every folder)
    const set = { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", GIT_CONFIG_GLOBAL: join(scratch, "no-config"), GIT_CONFIG_NOSYSTEM: "1" };
    const given = Object.fromEntries(Object.keys(set).map((name) => [name, process.env[name]]));
    Object.assign(process.env, set);
    try {
      expect(await checkoutCommit()).toMatchObject({ failed: expect.stringMatching(/^fatal: detected dubious ownership in repository at /), trust: expect.stringContaining("git config --global --add safe.directory ") });
      expect(await build(0)).toEqual({ code: 0, during: "started\n", after: "started\n" });
    } finally {
      for (const [name, value] of Object.entries(given)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("leaves a build that fails or is cut off unfinished, over an earlier finished one too", async () => {
    process.env["OVIS_FROM_SOURCE"] = "1";
    expect(await build(0)).toMatchObject({ after: finished });
    expect(await build(1)).toEqual({ code: 1, during: "started\n", after: "started\n" });
    delete process.env["OVIS_FROM_SOURCE"];
    const broken = (async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
    expect(await launch(["install"], broken)).toMatchObject({ code: 7, sourced: [["install"]] });
    expect(readFileSync(join(scratch, "server", "source-build"), "utf8")).toBe("started\n");
  });

  it("stamps the commit the build started from, and leaves the build unfinished when the checkout moved while it ran", async () => {
    process.env["OVIS_FROM_SOURCE"] = "1";
    const home = join(scratch, "server");
    const stamped = async (commits: string[]) => {
      const code = await main(["install"], { home, source: async () => 0, commit: async () => ({ commit: commits.shift()! }) });
      return { code, after: readFileSync(join(home, "source-build"), "utf8") };
    };
    expect(await stamped(["a".repeat(40), "a".repeat(40)])).toEqual({ code: 0, after: `${version} ${"a".repeat(40)}\n` });
    expect(await stamped(["a".repeat(40), "b".repeat(40)])).toEqual({ code: 0, after: "started\n" });
    for (const answers of [[{ commit: "a".repeat(40) }, { failed: "git exited with 128" }], [{ failed: "git exited with 128" }, { commit: "a".repeat(40) }]] as const) {
      const given = [...answers];
      expect(await main(["install"], { home, source: async () => 0, commit: async () => given.shift()! })).toBe(0);
      expect(readFileSync(join(home, "source-build"), "utf8")).toBe("started\n");
    }
  });

  it("says the checkout moved to another commit only where both of git's answers name one, else that git's answer changed", async () => {
    process.env["OVIS_FROM_SOURCE"] = "1";
    const home = join(scratch, "server");
    const said: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => { said.push(args.join(" ")); };
    try {
      const a = { commit: "a".repeat(40) }, b = { commit: "b".repeat(40) };
      const nested = { none: "nested" } as const, none = { none: "no checkout" } as const;
      for (const [before, after, moved] of [[a, b, true], [none, nested, false], [none, a, false], [a, nested, false]] as const) {
        said.length = 0;
        const given: CheckoutCommit[] = [before, after];
        expect(await main(["install"], { home, source: async () => 0, commit: async () => given.shift()! })).toBe(0);
        expect(readFileSync(join(home, "source-build"), "utf8")).toBe("started\n");
        expect(said.some((line) => line.includes("moved to another commit")), `${JSON.stringify([before, after])}: ${said.join(" | ")}`).toBe(moved);
        expect(said.some((line) => line.includes("git's answer for the checkout changed while it was built"))).toBe(!moved);
      }
    } finally {
      console.error = error;
    }
  });

  it("stamps the version alone for a folder that is not a checkout's top level, not the commit of the repository around it", async () => {
    process.env["OVIS_FROM_SOURCE"] = "1";
    const around = join(scratch, "around");
    const plugin = join(around, "plugin");
    mkdirSync(plugin, { recursive: true });
    for (const args of [["init", "-q"], ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "x"]]) {
      expect(Bun.spawnSync(["git", "-C", around, ...args]).exitCode).toBe(0);
    }
    const aroundCommit = Bun.spawnSync(["git", "-C", around, "rev-parse", "HEAD"]).stdout.toString().trim();
    expect(await checkoutCommit(around)).toEqual({ commit: aroundCommit });
    expect(await checkoutCommit(plugin)).toEqual({ none: "nested" });
    const home = join(scratch, "server");
    expect(await main(["install"], { home, source: async () => 0, commit: () => checkoutCommit(plugin) })).toBe(0);
    expect(readFileSync(join(home, "source-build"), "utf8")).toBe(`${version}\n`);
  });

  it("names, for a folder git distrusts, a command that trusts it, quoted for a path with a space and an apostrophe, and says it on stderr", async () => {
    process.env["OVIS_FROM_SOURCE"] = "1";
    const folder = join(scratch, "John Doe's plugin");
    mkdirSync(folder);
    for (const args of [["init", "-q"], ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "x"]]) {
      expect(Bun.spawnSync(["git", "-C", folder, ...args]).exitCode).toBe(0);
    }
    const set = { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", GIT_CONFIG_GLOBAL: join(scratch, "global-config"), GIT_CONFIG_NOSYSTEM: "1" };
    const given = Object.fromEntries(Object.keys(set).map((name) => [name, process.env[name]]));
    Object.assign(process.env, set);
    const said: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => { said.push(args.join(" ")); };
    try {
      const answer = await checkoutCommit(folder);
      if (!("failed" in answer) || !answer.trust) throw new Error(`no trust command: ${JSON.stringify(answer)}`);
      // the reason the release's binary is not taken there says git distrusts it, not that it is no checkout
      expect(sourceTrees(folder)).toEqual({ error: "git does not trust this folder (another account owns it), so the binaries cannot be tied to their sources" });
      const home = join(scratch, "server");
      expect(await main(["install"], { home, source: async () => 0, commit: () => checkoutCommit(folder) })).toBe(0);
      expect(readFileSync(join(home, "source-build"), "utf8")).toBe("started\n");
      const lines = said.join("\n").split("\n");
      expect(lines).toContain(answer.trust);
      // the command, run as printed in this platform's shell, trusts the folder: git reads its commit then
      const shell = process.platform === "win32" ? ["powershell", "-NoProfile", "-Command", answer.trust] : ["sh", "-c", answer.trust];
      expect(Bun.spawnSync(shell, { env: process.env }).exitCode).toBe(0);
      expect(await checkoutCommit(folder)).toEqual({ commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
      // on Windows herdr's line may as well be pasted into cmd.exe: its own command, typed there as printed (cmd.exe
      // reading it from its input as from the keyboard), trusts the folder too, once the first one's trust is gone
      if (process.platform === "win32") {
        expect(answer.trustCmd).toBeDefined();
        expect(lines).toContain(answer.trustCmd!);
        rmSync(set.GIT_CONFIG_GLOBAL);
        expect(await checkoutCommit(folder)).toMatchObject({ failed: expect.any(String) });
        const cmd = Bun.spawnSync(["cmd", "/d", "/q"], { env: process.env, stdin: Buffer.from(`${answer.trustCmd}\r\nexit %errorlevel%\r\n`) });
        expect(cmd.exitCode, cmd.stdout.toString()).toBe(0);
        expect(await checkoutCommit(folder)).toEqual({ commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
      } else expect(answer.trustCmd).toBeUndefined();
      // git's ownership answer is told by its own first line, not by the words anywhere: a missing folder named so is not it
      expect(await checkoutCommit(join(scratch, "no such dubious ownership folder"))).toEqual({ failed: expect.stringContaining("cannot change to") });
    } finally {
      console.error = error;
      for (const [name, value] of Object.entries(given)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  // Bun looks a program up on the PATH it started with: a PATH without git needs a process of its own
  it("runs without git on PATH: builds and runs from source, leaving the build unfinished, and gives no binary to sources it cannot tie", async () => {
    const bin = join(scratch, "bin");
    mkdirSync(bin);
    const home = join(scratch, "server");
    const script = `
const { main } = await import(${JSON.stringify(join(import.meta.dir, "plugin-launch.ts"))});
const { sourceTrees } = await import(${JSON.stringify(join(import.meta.dir, "server-manifest.ts"))});
const { readFileSync } = await import("node:fs");
const home = ${JSON.stringify(home)};
const calls = [];
const source = async (command) => { calls.push(command); return 0; };
const install = await main(["install"], { home, source });
const stamp = readFileSync(${JSON.stringify(join(home, "source-build"))}, "utf8");
delete process.env.OVIS_FROM_SOURCE;
const status = await main(["status"], { home, source });
console.log(JSON.stringify({ install, stamp, status, calls, trees: sourceTrees() }));`;
    const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, PATH: bin, OVIS_FROM_SOURCE: "1" }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, err).toBe(0);
    expect(JSON.parse(out)).toEqual({ install: 0, stamp: "started\n", status: 0, calls: ["install", "status"], trees: { error: "git is not on PATH, so the binaries cannot be tied to their sources" } });
    expect(err).toContain("git could not read the checkout's commit (git is not on PATH)");
  });

});

describe("the launcher's child", () => {
  // POSIX signals: on Windows herdr runs scripts/plugin.ps1, and no SIGTERM or SIGHUP reaches a launcher there
  const posix = it.skipIf(process.platform === "win32");
  const launcherModule = JSON.stringify(join(import.meta.dir, "plugin-launch.ts"));
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  async function within<T>(promise: Promise<T>, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(what)), 10_000); })]);
    } finally { clearTimeout(timer); }
  }
  /** the launcher runs `script`, its stderr into a file: a child left running would hold a pipe open */
  const launch = (script: string, env: Record<string, string> = {}) =>
    Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, ...env }, stdout: "pipe", stderr: Bun.file(join(scratch, "stderr")) });
  const said = () => readFileSync(join(scratch, "stderr"), "utf8");
  function cleanUp(launcher: ReturnType<typeof launch>, pidFile: string): void {
    launcher.kill("SIGKILL");
    const child = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
    if (child > 0 && alive(child)) process.kill(child, "SIGKILL");
  }

  posix("gets the SIGTERM sent to the launcher while it runs, and the launcher exits as the child did, leaving no child behind", async () => {
    const pidFile = join(scratch, "child");
    const launcher = launch(`const { run } = await import(${launcherModule});
process.exit(await run(["sh", "-c", 'trap "exit 3" TERM; echo $$ > ${pidFile}; echo up; while :; do sleep 0.05; done']));`);
    try {
      const up = await within(launcher.stdout.getReader().read(), "the child never started");
      expect(new TextDecoder().decode(up.value)).toBe("up\n");
      launcher.kill("SIGTERM");
      const code = await within(launcher.exited, "the launcher never exited");
      expect({ code, childLeft: alive(Number(readFileSync(pidFile, "utf8"))) }, said()).toEqual({ code: 3, childLeft: false });
    } finally { cleanUp(launcher, pidFile); }
  }, 30_000);

  for (const [signal, exit] of [["SIGTERM", 3], ["SIGHUP", 4]] as const) {
    posix(`gets a ${signal} that comes the instant it starts, and the launcher exits as the child did, leaving no child behind`, async () => {
      // A launcher that listens only after the spawn is ended by the signal and leaves its child running; one that
      // listens first passes it on.
      const pidFile = join(scratch, "child");
      const sent = join(scratch, "sent");
      const name = signal.slice(3);
      const launcher = launch(`import { existsSync } from "node:fs";
let spawned = false;
const spawn = Bun.spawn;
Bun.spawn = (...args) => { spawned = true; return spawn(...args); };
process.on("newListener", (event) => {
  if (event !== "${signal}" || !spawned) return;
  for (const deadline = Date.now() + 10_000; !existsSync(${JSON.stringify(sent)});) if (Date.now() > deadline) throw new Error("the child never sent the signal");
});
const { run } = await import(${launcherModule});
process.exit(await run(["sh", "-c", 'trap "exit ${exit}" ${name}; echo $$ > ${pidFile}; kill -${name} $PPID; : > ${sent}; while :; do sleep 0.05; done']));`);
      try {
        const code = await within(launcher.exited, "the launcher never exited");
        expect({ code, childLeft: alive(Number(readFileSync(pidFile, "utf8"))) }, said()).toEqual({ code: exit, childLeft: false });
      } finally { cleanUp(launcher, pidFile); }
    }, 30_000);
  }

  for (const [signal, exit] of [["SIGTERM", 143], ["SIGHUP", 129]] as const) {
    posix(`starts no further build step after a ${signal} that came as one started and found it already ended`, async () => {
      const second = join(scratch, "second-step");
      const pidFile = join(scratch, "child");
      const launcher = launch(`const spawn = Bun.spawn;
let steps = 0;
Bun.spawn = (argv, options) => {
  if (argv[0] !== process.execPath) return spawn(argv, options);
  steps += 1;
  if (steps > 1) return spawn(["sh", "-c", ": >> ${second}"], options);
  process.kill(process.pid, "${signal}");
  const child = spawn(["true"], options);
  // until the step has ended: a zombie, or already reaped
  for (const deadline = Date.now() + 10_000; !/^(Z|$)/.test(Bun.spawnSync(["ps", "-o", "stat=", "-p", String(child.pid)]).stdout.toString().trim());) if (Date.now() > deadline) throw new Error("the first step never ended");
  return child;
};
const { main } = await import(${launcherModule});
process.exit(await main(["install"], { home: ${JSON.stringify(join(scratch, "server"))} }));`, { OVIS_FROM_SOURCE: "1" });
      try {
        const code = await within(launcher.exited, "the launcher never exited");
        expect({ code, secondStep: existsSync(second) }, said()).toEqual({ code: exit, secondStep: false });
      } finally { cleanUp(launcher, pidFile); }
    }, 30_000);
  }

  posix("names the first of two signals that came while a build step ran that then ended with 0", async () => {
    const second = join(scratch, "second-step");
    const pidFile = join(scratch, "child");
    const launcher = launch(`const spawn = Bun.spawn;
let steps = 0;
Bun.spawn = (argv, options) => {
  if (argv[0] !== process.execPath) return spawn(argv, options);
  steps += 1;
  if (steps > 1) return spawn(["sh", "-c", ": >> ${second}"], options);
  return spawn(["sh", "-c", 'trap "kill -HUP $PPID" TERM; trap "exit 0" HUP; echo $$ > ${pidFile}; kill -TERM $PPID; while :; do sleep 0.05; done'], options);
};
const { main } = await import(${launcherModule});
process.exit(await main(["install"], { home: ${JSON.stringify(join(scratch, "server"))} }));`, { OVIS_FROM_SOURCE: "1" });
    try {
      const code = await within(launcher.exited, "the launcher never exited");
      expect({ code, secondStep: existsSync(second) }, said()).toEqual({ code: 143, secondStep: false });
    } finally { cleanUp(launcher, pidFile); }
  }, 30_000);

  posix("does not stop a build at a signal an earlier run in the same process was sent", async () => {
    const pidFile = join(scratch, "child");
    const launcher = launch(`const { main, run } = await import(${launcherModule});
const first = await run(["sh", "-c", 'echo $$ > ${pidFile}; kill -TERM $PPID; while :; do sleep 0.05; done']);
const spawn = Bun.spawn;
let steps = 0;
Bun.spawn = (argv, options) => {
  if (argv[0] !== process.execPath) return spawn(argv, options);
  steps += 1;
  return spawn(["true"], options);
};
const code = await main(["install"], { home: ${JSON.stringify(join(scratch, "server"))} });
console.log(JSON.stringify({ first, code, steps }));
process.exit(0);`, { OVIS_FROM_SOURCE: "1" });
    try {
      const [out, code] = await within(Promise.all([new Response(launcher.stdout).text(), launcher.exited]), "the launcher never exited");
      expect(code, said()).toBe(0);
      expect(JSON.parse(out)).toEqual({ first: 143, code: 0, steps: 3 });
    } finally { cleanUp(launcher, pidFile); }
  }, 30_000);

  posix("exits with 128 + the platform's number of whatever signal ended the child", async () => {
    for (const [signal, code] of [["KILL", 137], ["QUIT", 131], ["TERM", 143]] as const) expect([signal, await run(["sh", "-c", `kill -${signal} $$`])]).toEqual([signal, code]);
  });
});
