/** Removing a draft attachment never waits for disk cleanup. */
import { deletePaneImage } from "./api.ts";
export function discardPaneImage(pane: string, path: string, machineId = "local"): void {
  void deletePaneImage(pane, path, machineId).catch(() => { console.warn("Could not delete removed pane attachment"); });
}
