/** Memory-only Home drafts; uploads remain owned by their original pane across navigation. */
import { AttachmentTooLargeError, uploadPaneImage } from "./api.ts";
import { discardPaneImage } from "./discardPaneImage.ts";
import { ATTACH_LIMIT, UPLOADS_AT_ONCE } from "./composerAttachments.ts";
import { composerImageMimeType, normalizeComposerImageFile } from "./composerImageMime.ts";
import { rememberUploadedImage } from "./uploadedImages.ts";

export interface HomeAttachment {
  id: number;
  file: File;
  url: string;
  state: "uploading" | "ready" | "failed";
  path?: string;
  error?: string;
}
const empty: readonly HomeAttachment[] = [];
const panes = new Map<string, readonly HomeAttachment[]>();
const listeners = new Set<() => void>();
const queue: { pane: string; attachment: HomeAttachment }[] = [];
let sequence = 0;
let running = 0;
export const homeAttachments = (pane: string | null): readonly HomeAttachment[] => pane ? panes.get(pane) ?? empty : empty;
export function watchHomeAttachments(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function update(pane: string, attachments: readonly HomeAttachment[]) {
  if (attachments.length) panes.set(pane, attachments); else panes.delete(pane);
  for (const listener of listeners) listener();
}
export function isHomeImage(file: File): boolean {
  const type = file.type.toLowerCase();
  return /^(image\/(png|jpeg|gif|webp|heic|heif))$/.test(type)
    || composerImageMimeType(file.name, type) !== null
    || ((type === "" || type === "application/octet-stream") && /\.(heic|heif)$/i.test(file.name));
}
function pump() {
  while (running < UPLOADS_AT_ONCE && queue.length) {
    const { pane, attachment } = queue.shift()!;
    if (!homeAttachments(pane).some(({ id }) => id === attachment.id)) continue;
    running++;
    void (async () => {
      try {
        const normalized = await normalizeComposerImageFile(attachment.file);
        if (!homeAttachments(pane).some(({ id }) => id === attachment.id)) return;
        const file = normalized.type === "image/jpeg" ? attachment.file : normalized;
        const path = await uploadPaneImage(pane, file);
        if (!homeAttachments(pane).some(({ id }) => id === attachment.id)) { discardPaneImage(pane, path); return; }
        rememberUploadedImage("local", pane, path, file);
        update(pane, homeAttachments(pane).map((item) => item.id === attachment.id ? { ...item, state: "ready", path } : item));
      } catch (error) {
        update(pane, homeAttachments(pane).map((item) => item.id === attachment.id ? { ...item, state: "failed", error: error instanceof AttachmentTooLargeError ? error.message : undefined } : item));
      } finally { running--; pump(); }
    })();
  }
}
export function addHomeAttachments(pane: string, files: readonly File[]) {
  const taken = files.slice(0, ATTACH_LIMIT);
  const images = taken.filter(isHomeImage);
  const added = images.map<HomeAttachment>((file) => ({ id: ++sequence, file, url: URL.createObjectURL(file), state: "uploading" }));
  update(pane, [...homeAttachments(pane), ...added]);
  queue.push(...added.map((attachment) => ({ pane, attachment })));
  pump();
  return { rejected: images.length !== taken.length, limited: files.length > ATTACH_LIMIT };
}
export function removeHomeAttachments(pane: string, ids: readonly number[], reason: "removed" | "sent" = "removed") {
  const removed = new Set(ids);
  const kept = homeAttachments(pane).filter((item) => {
    if (!removed.has(item.id)) return true;
    if (reason === "removed" && item.path) discardPaneImage(pane, item.path);
    URL.revokeObjectURL(item.url);
    return false;
  });
  update(pane, kept);
}
