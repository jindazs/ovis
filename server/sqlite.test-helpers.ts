import { rmSync, statSync } from "node:fs";

/** Model a closed, checkpointed fixture with no side files. Darwin can retain both after the last close. */
export function removeEmptyWal(path: string): void {
  const wal = statSync(path + "-wal", { throwIfNoEntry: false });
  if (wal && wal.size !== 0) throw new Error("The fixture still has WAL frames");
  rmSync(path + "-wal", { force: true });
  rmSync(path + "-shm", { force: true });
}
