import { afterEach, expect, it, mock, spyOn } from "bun:test";
import { deletePaneImage } from "./api.ts";
import { discardPaneImage } from "./discardPaneImage.ts";
afterEach(() => { mock.restore(); });
it("posts pane and path through the selected machine and accepts an old server's 404", async () => {
  const requests: { url: string; init?: RequestInit }[] = [];
  spyOn(globalThis, "fetch").mockImplementation((async (url, init) => {
    requests.push({ url: String(url), init });
    return new Response("", { status: 404 });
  }) as typeof fetch);
  await deletePaneImage("fixture:p1", "/fixture/.ovis/file.png", "remote-fixture");
  expect(requests[0]?.url).toBe("/api/machines/remote-fixture/pane/image/delete");
  expect(requests[0]?.init?.method).toBe("POST");
  expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({ pane_id: "fixture:p1", path: "/fixture/.ovis/file.png" });
});
it("reports other failures to callers while draft cleanup catches them", async () => {
  spyOn(globalThis, "fetch").mockRejectedValue(new Error("fixture offline"));
  await expect(deletePaneImage("fixture:p1", "/fixture/file.png")).rejects.toThrow("fixture offline");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  expect(discardPaneImage("fixture:p1", "/fixture/file.png")).toBeUndefined();
  await new Promise((resolve) => queueMicrotask(resolve));
  expect(warn).toHaveBeenCalledTimes(1);
});
