import { lstatSync } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DEFAULT_FILE_ATTACHMENT_BYTES, MAX_SAFE_ATTACHMENT_NAME_BYTES, sanitizeAttachmentName, type FileAttachment } from "../shared/attachments.ts";
import { badRequest, jsonResponse } from "./http.ts";
import { pasteDirectory, preparePasteDirectory } from "./paste.ts";

export function fileAttachmentLimit(): number {
  const limit = Number(process.env["OVIS_MAX_ATTACHMENT_BYTES"]);
  return Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_FILE_ATTACHMENT_BYTES;
}

const safeName = /^[\p{L}\p{M}\p{N}._-]+$/u;
const unsafePathCharacters = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

const attachmentDirectory = (cwd: string | null | undefined) => resolve(pasteDirectory(cwd));

/** Resolve only a stored filename belonging to this ask, never a path supplied by a client. */
export function readAskAttachment(cwd: string | null | undefined, askId: number, ref: unknown): FileAttachment | null {
  if (typeof ref !== "string" || ref.length > 255) return null;
  const match = new RegExp(`^attach-\\d{8}-\\d{6}-${askId}_[0-9a-f]{12}-(.+)$`, "u").exec(ref);
  const name = match?.[1];
  if (!name || !safeName.test(name) || name.includes("..") || Buffer.byteLength(name) > MAX_SAFE_ATTACHMENT_NAME_BYTES) return null;
  const path = join(attachmentDirectory(cwd), ref);
  if (unsafePathCharacters.test(path)) return null;
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() ? { name, size: stat.size, path } : null;
}

function tooLarge(limit: number): Response {
  return jsonResponse({ error: { code: "attachment_too_large", message: `file exceeds ${limit} bytes`, max_bytes: limit } }, 413);
}

/** One bounded binary body per request. Publish its reference only after the last byte is written. */
export async function uploadFileAttachment(request: Request, cwd: () => string | null | undefined | Promise<string | null | undefined>, askId?: number): Promise<Response> {
  const encoded = request.headers.get("x-ovis-filename");
  if (!encoded || encoded.length > 8192) return badRequest("invalid_attachment_name", "provide an encoded filename in X-Ovis-Filename");
  let name: string;
  try { name = sanitizeAttachmentName(decodeURIComponent(encoded)); }
  catch { return badRequest("invalid_attachment_name", "X-Ovis-Filename must be percent encoded UTF-8"); }

  const limit = fileAttachmentLimit();
  const length = request.headers.get("content-length");
  const announced = length === null ? null : Number(length);
  if (announced !== null && announced > limit) {
    void request.body?.cancel().catch(() => undefined);
    return tooLarge(limit);
  }

  const directoryCwd = await cwd();
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const ref = `attach-${stamp}-${askId === undefined ? id : `${askId}_${id}`}-${name}`;
  const path = join(attachmentDirectory(directoryCwd), ref);
  if (unsafePathCharacters.test(path)) return badRequest("invalid_attachment_path", "the attachment directory must have a single-line path");
  preparePasteDirectory(directoryCwd);

  const handle = await open(path, "wx", 0o600);
  const reader = request.body?.getReader();
  let size = 0;
  let complete = false;
  try {
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) return tooLarge(limit);
        for (let offset = 0; offset < value.byteLength;) {
          const { bytesWritten } = await handle.write(value, offset, value.byteLength - offset);
          if (!bytesWritten) throw new Error("could not write attachment");
          offset += bytesWritten;
        }
      }
    }
    if (announced !== null && size !== announced) return badRequest("invalid_attachment_body", "file does not match Content-Length");
    await handle.close();
    complete = true;
    return jsonResponse({ attachment: { name, size, path } satisfies FileAttachment, ...(askId === undefined ? {} : { ref }) }, 201, { "cache-control": "no-store" });
  } finally {
    if (!complete) {
      void reader?.cancel().catch(() => undefined);
      try { await handle.close(); } finally { await unlink(path); }
    }
  }
}
