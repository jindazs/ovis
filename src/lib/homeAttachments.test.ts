import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as api from "./api.ts";
import { MAX_FILES_PER_MESSAGE } from "../../shared/attachments.ts";
import { UPLOADS_AT_ONCE } from "./composerAttachments.ts";
import { addHomeAttachments, homeAttachments, isHomeImage, removeHomeAttachments, watchHomeAttachments } from "./homeAttachments.ts";
import { uploadedImageUrl } from "./uploadedImages.ts";

beforeEach(() => { spyOn(api, "deletePaneImage").mockResolvedValue(); });

afterEach(() => { mock.restore(); });
describe("Home attachment queue", () => {
  it("accepts supported MIME types and extension fallbacks without overriding a known non-image type", () => {
    for (const type of ["png", "jpeg", "gif", "webp", "heic", "heif"]) expect(isHomeImage(new File([], "photo", { type: `image/${type}` }))).toBe(true);
    for (const type of ["", "application/octet-stream"]) {
      for (const extension of ["png", "jpg", "JPEG", "gif", "webp", "HEIC", "heif"]) expect(isHomeImage(new File([], `photo.${extension}`, { type }))).toBe(true);
    }
    for (const [name, type] of [["photo.png", "text/plain"], ["photo.heic", "application/pdf"], ["file.txt", ""], ["image.svg", "image/svg+xml"], ["photo.avif", "image/avif"]]) expect(isHomeImage(new File([], name!, { type }))).toBe(false);
  });
  it("caps the draft at ten and runs at most three uploads, skipping removed queued files", async () => {
    const finishes: (() => void)[] = [];
    const upload = spyOn(api, "uploadPaneImage").mockImplementation(() => new Promise((resolve) => { finishes.push(() => resolve("/fake/queued.png")); }));
    const pane = "fake-queue:p1";
    const result = addHomeAttachments(pane, Array.from({ length: MAX_FILES_PER_MESSAGE + 1 }, (_, index) => new File(["fixture"], `${index}.png`, { type: "image/png" })));
    await Promise.resolve();
    expect(result).toEqual({ rejected: false, limited: true });
    expect(addHomeAttachments(pane, [new File(["extra"], "extra.csv")])).toEqual({ rejected: false, limited: true });
    expect(homeAttachments(pane)).toHaveLength(MAX_FILES_PER_MESSAGE);
    expect(upload).toHaveBeenCalledTimes(UPLOADS_AT_ONCE);
    removeHomeAttachments(pane, homeAttachments(pane).map(({ id }) => id));
    for (const finish of finishes) finish();
    // Let the active uploads finish and drain the removed queue before restoring the API spy.
    await new Promise((resolve) => queueMicrotask(resolve));
    expect(homeAttachments(pane)).toHaveLength(0);
    expect(upload).toHaveBeenCalledTimes(UPLOADS_AT_ONCE);
  });
  it("normalizes an extension-only PNG and remembers its uploaded preview", async () => {
    const upload = spyOn(api, "uploadPaneImage").mockResolvedValue("/fake/normalized.png");
    const file = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0])], "shot.png");
    const pane = "fake-normalize:p1";
    const ready = new Promise<void>((resolve) => {
      const off = watchHomeAttachments(() => { if (homeAttachments(pane)[0]?.state === "ready") { off(); resolve(); } });
    });
    addHomeAttachments(pane, [file]);
    await ready;
    expect(upload.mock.calls[0]?.[1].type).toBe("image/png");
    expect(uploadedImageUrl("local", pane, "/fake/normalized.png")).not.toBeNull();
    removeHomeAttachments(pane, homeAttachments(pane).map(({ id }) => id));
  });
});

it("deletes removed uploads, keeps sent uploads, and cleans up an upload that finishes after removal", async () => {
  const remove = spyOn(api, "deletePaneImage").mockResolvedValue();
  let finish!: (path: string) => void;
  spyOn(api, "uploadPaneImage").mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const file = new File(["fixture"], "fixture.png", { type: "image/png" });
  for (const reason of ["removed", "sent"] as const) {
    const pane = `fixture-cleanup-${reason}`;
    addHomeAttachments(pane, [file]);
    await Promise.resolve();
    finish(`/fake/${reason}.png`);
    await new Promise((resolve) => queueMicrotask(resolve));
    expect(homeAttachments(pane)[0]?.state).toBe("ready");
    removeHomeAttachments(pane, homeAttachments(pane).map(({ id }) => id), reason);
  }
  expect(remove.mock.calls).toEqual([["fixture-cleanup-removed", "/fake/removed.png", "local"]]);
  const pane = "fixture-cleanup-late";
  addHomeAttachments(pane, [file]);
  await Promise.resolve();
  removeHomeAttachments(pane, homeAttachments(pane).map(({ id }) => id));
  finish("/fake/late.png");
  await new Promise((resolve) => queueMicrotask(resolve));
  expect(remove).toHaveBeenLastCalledWith(pane, "/fake/late.png", "local");
  expect(homeAttachments(pane)).toHaveLength(0);
});
