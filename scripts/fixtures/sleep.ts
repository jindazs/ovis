/**
 * A `sleep` that still runs when copied or linked under an agent's name. Ubuntu 26.04's
 * `/bin/sleep` is rust-coreutils' multicall binary, which picks its program by name: a copy named
 * `hermes` exits with `coreutils: unknown program 'hermes'`, and a link refuses with `Security
 * violation: Requested utility ... does not match executable name`. GNU's own build ships beside
 * it as `gnusleep`: https://packages.ubuntu.com/resolute/amd64/gnu-coreutils/filelist
 */
import { chmodSync, copyFileSync, existsSync } from "node:fs";

export const SLEEP = existsSync("/usr/bin/gnusleep") ? "/usr/bin/gnusleep" : "/bin/sleep";

/**
 * A copy of SLEEP at `path`, which runs. macOS kills a copied system binary on its first exec (SIGKILL): its signature
 * is a platform binary's, which holds only where the system put it, so the copy is signed again, ad hoc.
 */
export function copySleep(path: string): void {
  copyFileSync(SLEEP, path);
  chmodSync(path, 0o755);
  if (process.platform !== "darwin") return;
  const signed = Bun.spawnSync(["/usr/bin/codesign", "--force", "--sign", "-", path], { stdout: "ignore", stderr: "pipe" });
  if (signed.exitCode !== 0) throw new Error(`codesign could not sign the sleep copied to ${path}: ${signed.stderr.toString().trim()}`);
}
