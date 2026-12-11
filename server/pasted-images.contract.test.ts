import { afterEach, beforeEach, expect, it, mock, spyOn } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PastedImages, PASTED_IMAGES_AGE_MS, PASTED_IMAGES_LIMIT } from "./pasted-images.ts";
import { handlePaneRequest } from "./pane-routes.ts";
import { storePastedImage } from "./paste.ts";
import { createServer } from "./index.ts";
import { handleRequest } from "./dispatch.ts";
import * as herdr from "./herdr/client.ts";
import type { PaneInfo } from "../shared/protocol.ts";

let previousPasteDirectory: string | undefined;
let root: string, directory: string, path: string, registry: PastedImages;
beforeEach(() => {
  previousPasteDirectory = process.env["OVIS_PASTE_DIR"];
  delete process.env["OVIS_PASTE_DIR"];
  root = mkdtempSync(join(tmpdir(), "ovis-pasted-images-"));
  directory = join(root, ".ovis");
  mkdirSync(directory);
  path = join(directory, "fixture.png");
  writeFileSync(path, "fixture");
  registry = new PastedImages(join(root, "state"));
  registry.record({ path, pane_id: "fixture:p1", cwd: root, directory });
});
afterEach(() => {
  if (previousPasteDirectory === undefined) delete process.env["OVIS_PASTE_DIR"]; else process.env["OVIS_PASTE_DIR"] = previousPasteDirectory;
  mock.restore(); rmSync(root, { recursive: true, force: true }); });
const route = (body: unknown, method = "POST", raw = false) => {
  const url = new URL("http://fixture.invalid/api/pane/image/delete");
  return handlePaneRequest(new Request(url, { method, ...(method !== "GET" ? { body: raw ? String(body) : JSON.stringify(body) } : {}) }), url, url.pathname, { pastedImages: registry });
};
const remove = (file = path, pane = "fixture:p1") => route({ pane_id: pane, path: file });

it("deletes a recorded upload without looking up a pane, and persists repeat-delete receipts", async () => {
  const pane = spyOn(herdr, "paneGet").mockImplementation(() => { throw new Error("must not query herdr"); });
  registry = new PastedImages(join(root, "state"));
  expect(await (await remove())!.json()).toEqual({ ok: true, deleted: true });
  expect(existsSync(path)).toBe(false);
  registry = new PastedImages(join(root, "state"));
  expect(await (await remove())!.json()).toEqual({ ok: true, deleted: false });
  writeFileSync(path, "replacement");
  expect(await (await remove())!.json()).toEqual({ ok: true, deleted: false });
  expect(readFileSync(path, "utf8")).toBe("replacement");
  expect(pane).not.toHaveBeenCalled();
});
it("forgets an already missing file idempotently", async () => {
  unlinkSync(path);
  expect(await (await remove())!.json()).toEqual({ ok: true, deleted: false });
  expect(await (await remove())!.json()).toEqual({ ok: true, deleted: false });
});
it("refuses unrecorded files inside and outside .ovis", async () => {
  const terminalUpload = storePastedImage(root, { name: "terminal-driver.png", data: Buffer.from("fixture") });
  for (const file of [terminalUpload, join(directory, "unrecorded.png"), join(root, "outside.png")]) {
    writeFileSync(file, "untouched");
    const response = (await remove(file))!;
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "image_not_uploaded" } });
    expect(readFileSync(file, "utf8")).toBe("untouched");
  }
});
it("refuses another pane", async () => {
  const response = (await remove(path, "fixture:p2"))!;
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: { code: "image_other_pane" } });
  expect(existsSync(path)).toBe(true);
});
it("validates input, method and JSON before deleting", async () => {
  for (const [body, code] of [
    [{ path }, "missing_pane_id"], [{ pane_id: " " , path }, "missing_pane_id"],
    [{ pane_id: "fixture:p1", path: "" }, "invalid_path"],
    [{ pane_id: "fixture:p1", path: 1 }, "invalid_path"],
    [{ pane_id: "fixture:p1", path: "relative.png" }, "invalid_path"],
    [{ pane_id: "fixture:p1", path: `${directory}/../.ovis/fixture.png` }, "invalid_path"],
    [{ pane_id: "fixture:p1", path: `${directory}//fixture.png` }, "invalid_path"],
  ] as const) {
    const response = (await route(body))!;
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code } });
  }
  expect(await (await route({}, "GET"))!.json()).toMatchObject({ error: { code: "method_not_allowed" } });
  expect(await (await route("{", "POST", true))!.json()).toMatchObject({ error: { code: "invalid_json" } });
  expect(existsSync(path)).toBe(true);
});
it("refuses protected names and a mismatched recorded parent even when recorded", async () => {
  for (const name of [".gitignore", "progress.md"]) {
    const file = join(directory, name);
    writeFileSync(file, "protected");
    registry.record({ path: file, directory, cwd: root, pane_id: "fixture:p1" });
    expect((await remove(file))!.status).toBe(400);
    expect(readFileSync(file, "utf8")).toBe("protected");
  }
  registry.record({ path, directory: root, cwd: root, pane_id: "fixture:p1" });
  expect((await remove())!.status).toBe(400);
  expect(existsSync(path)).toBe(true);
});
it("refuses a symlinked file, directory or non-regular file", async () => {
  const target = join(root, "target.png");
  writeFileSync(target, "target");
  unlinkSync(path);
  symlinkSync(target, path);
  expect((await remove())!.status).toBe(400);
  expect(lstatSync(path).isSymbolicLink()).toBe(true);
  expect(readFileSync(target, "utf8")).toBe("target");
  unlinkSync(path);
  mkdirSync(path);
  expect((await remove())!.status).toBe(400);
  rmSync(path, { recursive: true });
  writeFileSync(path, "original");
  const moved = join(root, "moved");
  renameSync(directory, moved);
  symlinkSync(moved, directory, "dir");
  expect((await remove())!.status).toBe(400);
  expect(readFileSync(join(moved, "fixture.png"), "utf8")).toBe("original");
});
it("loads only valid registries and bounds active records and receipts by age and count", () => {
  const state = join(root, "limits"), file = join(state, "pasted-images.json");
  mkdirSync(state);
  let now = 1000000000;
  const entry = (index: number) => ({ path: join(directory, `${index}.png`), directory, cwd: root, pane_id: "fixture:p1", saved_at: now + index });
  writeFileSync(file, JSON.stringify(Array.from({ length: PASTED_IMAGES_LIMIT + 2 }, (_, index) => entry(index))));
  let images = new PastedImages(state, () => now);
  expect(JSON.parse(readFileSync(file, "utf8"))).toHaveLength(PASTED_IMAGES_LIMIT);
  expect(() => images.delete("fixture:p1", entry(0).path)).toThrow("image_not_uploaded");
  expect(images.delete("fixture:p1", entry(2).path)).toBe(false);
  images.record({ ...entry(2000), path });
  expect(JSON.parse(readFileSync(file, "utf8"))).toHaveLength(PASTED_IMAGES_LIMIT);
  if (process.platform !== "win32") expect(lstatSync(file).mode & 0o777).toBe(0o600);
  now += PASTED_IMAGES_AGE_MS + 3000;
  images = new PastedImages(state, () => now);
  expect(() => images.delete("fixture:p1", path)).toThrow("image_not_uploaded");
  images.record({ ...entry(3000), path });
  expect(JSON.parse(readFileSync(file, "utf8"))).toHaveLength(1);
  for (const corrupt of ["{", "{}", '[{"path":1}]']) {
    writeFileSync(file, corrupt);
    expect(() => new PastedImages(state).delete("fixture:p1", path)).toThrow("image_not_uploaded");
  }
  expect(() => new PastedImages(join(root, "missing")).delete("fixture:p1", path)).toThrow("image_not_uploaded");
});
it("prunes oldest and expired records on save, with no state shared by other instances", () => {
  const state = join(root, "save-limits");
  let now = 1000000000;
  const images = new PastedImages(state, () => now);
  for (let index = 0; index <= PASTED_IMAGES_LIMIT; index++) {
    images.record({ path: join(directory, `${index}.png`), directory, cwd: root, pane_id: "fixture:p1" });
    now++;
  }
  expect(() => images.delete("fixture:p1", join(directory, "0.png"))).toThrow("image_not_uploaded");
  expect(images.delete("fixture:p1", join(directory, "1.png"))).toBe(false);
  expect(() => new PastedImages(join(root, "separate")).delete("fixture:p1", join(directory, "1.png"))).toThrow("image_not_uploaded");
  now += PASTED_IMAGES_AGE_MS;
  images.record({ path, directory, cwd: root, pane_id: "fixture:p1" });
  expect(JSON.parse(readFileSync(join(state, "pasted-images.json"), "utf8"))).toEqual([
    { path, directory, cwd: root, pane_id: "fixture:p1", saved_at: now },
  ]);
});
it("keeps upload response unchanged, records only pane uploads, exposes health and enforces dispatch access", async () => {
  spyOn(herdr, "ping").mockResolvedValue({ version: "fixture", protocol: 22, terminal_attach: false, terminal_mirror: true });
  spyOn(herdr, "paneGet").mockResolvedValue({ pane_id: "fixture:p1", cwd: root } as PaneInfo);
  const stateDir = join(root, "dispatch");
  const app = createServer({ port: 0, hostname: "127.0.0.1", stateDir, token: "fixture-owner", machines: false, sidecar: false, tailscaleOwner: null });
  const ctx = { ...app.context, requestIP: () => ({ address: "127.0.0.1" }), timeout() {}, upgrade() { return false; } };
  const base = `http://127.0.0.1:${app.port}`;
  const owner = { authorization: "Bearer fixture-owner", "content-type": "application/json", "x-herdr-machine": "1", origin: base };
  const request = (endpoint: string, headers = owner, body: unknown = { pane_id: "fixture:p1", path }) => handleRequest(new Request(`${base}/api/${endpoint}`, { method: "POST", headers, body: JSON.stringify(body) }), ctx);
  try {
    const health = await handleRequest(new Request(`${base}/api/health`, { headers: owner }), ctx);
    expect(await health!.json()).toMatchObject({ features: expect.arrayContaining(["pane_image_delete"]) });
    const uploaded = await request("pane/image", owner, { pane_id: "fixture:p1", content_type: "text/plain", name: "fixture.txt", data_base64: Buffer.from("fixture").toString("base64") });
    const upload = await uploaded!.json() as { ok: boolean; path: string };
    expect(Object.keys(upload).sort()).toEqual(["ok", "path"]);
    expect(upload.ok).toBe(true);
    expect(JSON.parse(readFileSync(join(stateDir, "pasted-images.json"), "utf8"))).toEqual([
      { path: upload.path, pane_id: "fixture:p1", cwd: root, directory, saved_at: expect.any(Number) },
    ]);
    expect(await (await request("pane/image/delete", owner, { pane_id: "fixture:p1", path: upload.path }))!.json()).toEqual({ ok: true, deleted: true });
    expect((await request("pane/image/delete", {} as typeof owner))!.status).toBe(401);
    const store = app.context.services.devices;
    const watcher = store.pair(store.startPairing().code, "Fixture watcher", "watch")!;
    const watching = { ...owner, authorization: "", cookie: `ovis_device=${watcher.token}` };
    const refused = await request("pane/image/delete", watching);
    expect(refused!.status).toBe(403);
    expect(await refused!.json()).toMatchObject({ error: { code: "read_only" } });
    expect((await request("pane/image/delete", { ...owner, origin: "https://other.invalid" }))!.status).toBe(403);
    expect(existsSync(path)).toBe(true);
  } finally { app.stop(); }
});
