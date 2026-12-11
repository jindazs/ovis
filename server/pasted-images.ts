/** Pane uploads and bounded deletion receipts; each server owns its registry. */
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";

export const PASTED_IMAGES_LIMIT = 1000;
export const PASTED_IMAGES_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export interface PastedImageRecord {
  path: string;
  pane_id: string;
  cwd: string | null;
  directory: string;
  saved_at: number;
  deleted?: boolean;
}
export class PastedImageError extends Error {
  constructor(readonly code: string, readonly status: number) { super(code); }
}
const validPath = (path: unknown): path is string => typeof path === "string" && path.trim().length > 0 && !path.includes("\0") && isAbsolute(path) && normalize(path) === path && !path.split(/[\\/]/).includes("..");

export class PastedImages {
  private entries = new Map<string, PastedImageRecord>();
  private readonly file: string;
  constructor(private readonly stateDir: string, private readonly now = Date.now) {
    this.file = join(stateDir, "pasted-images.json");
    try {
      const data: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      if (!Array.isArray(data) || !data.every((item) => item && validPath(item.path) && validPath(item.directory) && typeof item.pane_id === "string" && item.pane_id.trim() && (item.cwd === null || typeof item.cwd === "string") && typeof item.saved_at === "number" && Number.isFinite(item.saved_at) && (item.deleted === undefined || typeof item.deleted === "boolean"))) return;
      for (const entry of data as PastedImageRecord[]) this.entries.set(entry.path, entry);
      const loaded = this.entries.size;
      this.prune();
      if (this.entries.size !== loaded) this.persist();
    } catch { /* Missing or corrupt registries grant no deletion rights. */ }
  }
  private prune() {
    this.entries = new Map([...this.entries.values()].filter((entry) => entry.saved_at > this.now() - PASTED_IMAGES_AGE_MS).sort((a, b) => a.saved_at - b.saved_at).slice(-PASTED_IMAGES_LIMIT).map((entry) => [entry.path, entry]));
  }
  private persist() {
    mkdirSync(this.stateDir, { recursive: true });
    const temporary = `${this.file}.${crypto.randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify([...this.entries.values()]), { mode: 0o600, flag: "wx" });
      renameSync(temporary, this.file);
    } finally {
      try { unlinkSync(temporary); } catch { /* Renamed already, or never created. */ }
    }
  }
  record(entry: Omit<PastedImageRecord, "saved_at" | "deleted">) {
    this.entries.set(entry.path, { ...entry, saved_at: this.now() });
    this.prune();
    this.persist();
  }
  delete(paneId: unknown, path: unknown): boolean {
    if (typeof paneId !== "string" || !paneId.trim()) throw new PastedImageError("missing_pane_id", 400);
    if (!validPath(path)) throw new PastedImageError("invalid_path", 400);
    this.prune();
    const entry = this.entries.get(path);
    if (!entry) throw new PastedImageError("image_not_uploaded", 404);
    if (entry.pane_id !== paneId) throw new PastedImageError("image_other_pane", 403);
    if ([".gitignore", "progress.md"].includes(basename(path)) || dirname(path) !== entry.directory) throw new PastedImageError("invalid_path", 400);
    // Receipts never authorize another unlink, even if a file reappears at this path.
    if (entry.deleted) return false;
    try {
      const directory = lstatSync(entry.directory);
      if (directory.isSymbolicLink() || !directory.isDirectory()) throw new PastedImageError("invalid_path", 400);
      const file = lstatSync(path);
      if (file.isSymbolicLink() || !file.isFile() || dirname(realpathSync(path)) !== realpathSync(entry.directory)) throw new PastedImageError("invalid_path", 400);
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.entries.set(path, { ...entry, deleted: true });
      this.persist();
      return false;
    }
    this.entries.set(path, { ...entry, deleted: true });
    this.persist();
    return true;
  }
}
