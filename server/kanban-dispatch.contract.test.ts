import { expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appBuild } from "./app-revision.ts";
import { createServer } from "./index.ts";
import { accountReadAllowed, accountRouteAction } from "./account/account-row-rights.ts";
import { dispatchMutationRegistered } from "./dispatch-routes.ts";

it("serves the board through dispatch with Bearer authentication and registers its account permissions", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ovis-kanban-dispatch-"));
  const server = createServer({ port: 0, stateDir, token: "kanban-fixture" });
  const origin = `http://localhost:${server.port}`;
  const headers = { authorization: "Bearer kanban-fixture", "content-type": "application/json" };
  try {
    expect((await fetch(`${origin}/api/kanban`)).status).toBe(401);
    const health = await (await fetch(`${origin}/api/health`, { headers })).json() as { web_ui: { revision: string | null } };
    expect(health.web_ui.revision).toBe(appBuild.revision() ?? null);
    expect(health.web_ui.revision).toMatch(/^[a-f0-9]{40}$/);
    const made = await fetch(`${origin}/api/kanban/cards`, { method: "POST", headers, body: JSON.stringify({ title: "Dispatch fixture" }) });
    expect(made.status).toBe(201);
    const { card } = await made.json() as { card: { id: string; title: string; column: string } };
    expect(card).toMatchObject({ title: "Dispatch fixture", column: "parking" });
    const board = await fetch(`${origin}/api/kanban`, { headers });
    expect(await board.json()).toMatchObject({ cards: [{ id: card.id }] });
    expect((await fetch(`${origin}/api/kanban/dashboard`, { headers })).status).toBe(200);
    for (const action of ["cards", "update", "image", "image/delete", "delete", "start", "close"]) {
      const path = `/api/kanban/${action}`;
      expect(dispatchMutationRegistered("POST", path)).toBe(true);
      expect(accountRouteAction("POST", path)).toEqual({ action: "drive" });
    }
    for (const path of ["/api/kanban", "/api/kanban/dashboard", "/api/kanban/image"]) expect(accountReadAllowed("GET", path)).toBe(true);
    expect(dispatchMutationRegistered("POST", "/api/kanban/unknown")).toBe(false);
  } finally {
    await server.stop();
    rmSync(stateDir, { recursive: true, force: true });
  }
});
