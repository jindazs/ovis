import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { FileAttachment } from "../shared/attachments.ts";
import { uploadFileAttachment } from "./file-attachments.ts";

const roots: string[] = [];
let previousPasteDir: string | undefined;
beforeEach(() => {
  previousPasteDir = process.env["OVIS_PASTE_DIR"];
  delete process.env["OVIS_PASTE_DIR"];
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ovis-file-attachment-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  if (previousPasteDir !== undefined) process.env["OVIS_PASTE_DIR"] = previousPasteDir;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("stores arbitrary bytes under a sanitized, non-executable name in the paste folder", async () => {
  const root = fixture();
  const response = await uploadFileAttachment(new Request("http://localhost", {
    method: "POST",
    headers: { "x-ovis-filename": encodeURIComponent("../資料\\sub/../report\r\n\x00..PDF") },
    body: new Uint8Array([0, 27, 128, 255]),
  }), () => root);
  expect(response.status).toBe(201);
  const { attachment } = await response.json() as { attachment: FileAttachment };
  expect(attachment).toEqual({
    name: "資料sub.report.PDF", size: 4,
    path: expect.stringMatching(/[/\\]\.ovis[/\\]attach-\d{8}-\d{6}-[a-f0-9]{12}-資料sub\.report\.PDF$/u),
  });
  expect(dirname(attachment.path)).toBe(join(root, ".ovis"));
  expect(readFileSync(attachment.path)).toEqual(Buffer.from([0, 27, 128, 255]));
  expect(statSync(attachment.path).mode & 0o111).toBe(0);
});

it("refuses both announced and streamed overflow and removes partial uploads", async () => {
  const root = fixture();
  const before = process.env["OVIS_MAX_ATTACHMENT_BYTES"];
  process.env["OVIS_MAX_ATTACHMENT_BYTES"] = "4";
  try {
    const headers = { "x-ovis-filename": "report.txt" };
    const announced = new Request("http://localhost", { method: "POST", headers: { ...headers, "content-length": "5" }, body: "01234" });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(0, 1, 2, 3));
        controller.enqueue(Uint8Array.of(4));
        controller.close();
      },
    });
    const streamed = new Request("http://localhost", { method: "POST", headers, body: stream });
    for (const request of [announced, streamed]) {
      const response = await uploadFileAttachment(request, () => root);
      expect(response.status).toBe(413);
      expect(await response.json()).toMatchObject({ error: { code: "attachment_too_large", max_bytes: 4 } });
    }
    const truncated = new Request("http://localhost", { method: "POST", headers: { ...headers, "content-length": "4" }, body: "12" });
    expect((await uploadFileAttachment(truncated, () => root)).status).toBe(400);
    expect(readdirSync(join(root, ".ovis"))).toEqual([".gitignore"]);
    const boundary = new Request("http://localhost", { method: "POST", headers, body: "1234" });
    expect((await uploadFileAttachment(boundary, () => root)).status).toBe(201);
  } finally {
    if (before === undefined) delete process.env["OVIS_MAX_ATTACHMENT_BYTES"];
    else process.env["OVIS_MAX_ATTACHMENT_BYTES"] = before;
  }
});
