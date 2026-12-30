/**
 * The largest file a pane takes as an attachment. The browser checks a file against it before
 * reading or sending any of it, and POST /api/pane/image refuses what is over it. It dates from
 * pasted screenshots; 32 MB takes an archive, a PDF or a short recording too. Raising it is not
 * only this number: the upload is one base64 JSON body the server holds whole (about 4/3 of the
 * file, plus the copy it decodes into), and the route bounds that body itself (server/paste.ts).
 */
export const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;
/** The chat and FAP terminal prompt refer to a stored picture the same way. */
export const imageMention = (path: string): string => `@${path} `;

export const DEFAULT_FILE_ATTACHMENT_BYTES = 50 * 1024 * 1024;
export const MAX_FILES_PER_MESSAGE = 10;

export interface FileAttachment {
  name: string;
  size: number;
  path: string;
}

/** File mentions occupy their own lines, including when a path contains spaces. */
export function appendFileMentions(text: string, attachments: readonly Pick<FileAttachment, "path">[]): string {
  return [text, ...attachments.map(({ path }) => `@${path}`)].filter(Boolean).join("\n");
}

export const MAX_SAFE_ATTACHMENT_NAME_BYTES = 180;

export function sanitizeAttachmentName(name: string): string {
  const clean = name.normalize("NFC").replace(/[\\/\p{Cc}\p{Cf}\u2028\u2029]/gu, "").replace(/\.{2,}/g, ".")
    .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "_").replace(/^\.+|\.+$/g, "");
  // Keep the extension at the end and leave room for the generated prefix on disk.
  let tail = "";
  let bytes = 0;
  const encoder = new TextEncoder();
  for (const char of Array.from(clean).reverse()) {
    bytes += encoder.encode(char).byteLength;
    if (bytes > MAX_SAFE_ATTACHMENT_NAME_BYTES) break;
    tail = char + tail;
  }
  return tail.replace(/^\.+/, "") || "file";
}
