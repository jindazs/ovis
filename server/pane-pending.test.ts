import { expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "./index.ts";
import { accountReadAllowed } from "./account/account-row-rights.ts";
import { DISPATCH_READS, dispatchMutationRegistered } from "./dispatch-routes.ts";

it("gates the pending list like conversation, admits watch devices, and adds no HTTP mutation", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ovis-pending-route-"));
  const watchToken = "f".repeat(64);
  writeFileSync(join(stateDir, "devices.json"), JSON.stringify({ gate_closed_at: new Date().toISOString(), devices: [{
    id: "0123456789abcdef", label: "Watch fixture", role: "watch",
    token_hash: createHash("sha256").update(watchToken).digest("hex"), created_at: new Date().toISOString(), last_seen_at: null,
  }] }), { mode: 0o600 });
  const server = createServer({ port: 0, token: "pending-route-fixture", stateDir });
  const read = spyOn(server.context.services.core, "listPending").mockResolvedValue([{ id: "fixture-id", request_id: 1, text: "private queued text", state: "queued", created_at: "2026-12-01T00:00:00Z" }]);
  const base = `http://localhost:${server.port}`;
  try {
    const path = "/api/pane/pending?pane_id=fixture:p1";
    expect((await fetch(base + path)).status).toBe(401);
    expect(read).not.toHaveBeenCalled();
    const credentials: HeadersInit[] = [{ authorization: "Bearer pending-route-fixture" }, { cookie: `ovis_device=${watchToken}` }];
    for (const headers of credentials) {
      const response = await fetch(base + path, { headers });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ pane_id: "fixture:p1", messages: [{ id: "fixture-id", request_id: 1, text: "private queued text", state: "queued", created_at: "2026-12-01T00:00:00Z" }] });
    }
    expect(DISPATCH_READS.has("/api/pane/pending")).toBe(true);
    expect(accountReadAllowed("GET", "/api/pane/pending")).toBe(true);
    expect(dispatchMutationRegistered("POST", "/api/pane/pending")).toBe(false);
    expect((await fetch(base + path, { method: "POST", headers: { authorization: "Bearer pending-route-fixture" } })).status).not.toBe(200);
  } finally {
    read.mockRestore();
    await server.stop();
    rmSync(stateDir, { recursive: true, force: true });
  }
});
