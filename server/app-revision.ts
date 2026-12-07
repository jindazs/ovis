import { join } from "node:path";
import { version as packaged } from "../package.json";
import { REVISION } from "../shared/update.ts";
import { stampedVersion } from "./build-version.ts";
import { ASSETS, COMPILED } from "./entries.ts";
import { readJsonSync } from "./fs-json.ts";

/**
 * The server build's revision: the supervisor's release, the desktop's clean build stamp,
 * or this fork's own source checkout HEAD. A staged merge still reports the current HEAD
 * until the lead commits it; the revision is captured once when the server starts.
 */
export function buildRevision(root = ASSETS, env: Record<string, string | undefined> = process.env): string | undefined {
  // the desktop app is its own staged build: an OVIS_REVISION it inherited from where it was launched is not its own
  if (env["OVIS_DESKTOP_APP"] !== "1") {
    const named = env["OVIS_REVISION"];
    if (named && REVISION.test(named)) return named;
    if (!COMPILED) {
      try {
        const git = Bun.spawnSync(["git", "-C", root, "rev-parse", "--show-toplevel", "HEAD"], { stderr: "ignore" });
        const [top, revision] = git.stdout.toString().trim().split(/\r?\n/);
        if (git.exitCode === 0 && top === root && revision && REVISION.test(revision)) return revision;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
  const build = readJsonSync<{ revision?: unknown; dirty?: unknown }>(join(root, "dist", "build.json"));
  return typeof build?.revision === "string" && REVISION.test(build.revision) && build.dirty === false ? build.revision : undefined;
}

/**
 * This server's own version, as the page it serves says it (Settings > About): the version its build stamped (a beta
 * tag's, where package.json still names the release before it), else package.json's (embedded in the compiled binary).
 */
export function buildVersion(root = ASSETS): string {
  return stampedVersion(root) ?? packaged;
}

/** what they were when this server started: a dist/ rebuilt since is not the server that runs */
const atStart = buildRevision();
const versionAtStart = buildVersion();
export const appBuild = { revision: (): string | undefined => atStart, version: (): string => versionAtStart };
