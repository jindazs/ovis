import { badRequest, conflictResponse, jsonResponse, readJsonObject, setRequestRoute } from "../http.ts";
import { DEFAULT_APNS_TOPIC } from "./config.ts";
import { parseSettings, validToken } from "./devices.ts";
import type { ApnsMonitor } from "./monitor.ts";

export async function handleApnsRequest(request: Request, pathname: string, apns: ApnsMonitor, owner: string | null | undefined): Promise<Response> {
  const fail = (code: string, message: string, status: number) => jsonResponse({ error: { code, message } }, status);
  const url = new URL(request.url);
  const route = `${request.method} ${pathname}`;
  if (route === "GET /api/apns/status") {
    setRequestRoute("/api/apns/status");
    const token = url.searchParams.get("token");
    if (token !== null && !validToken(token)) return badRequest("invalid_token", "token must be 64 to 200 hexadecimal characters");
    return jsonResponse(apns.status(owner, token?.toLowerCase()), 200, { "cache-control": "no-store" });
  }
  if (!["GET /api/apns/settings", "PATCH /api/apns/settings", "POST /api/apns/devices", "DELETE /api/apns/devices", "POST /api/apns/test"].includes(route)) return fail("not_found", "Unknown APNs route", 404);
  setRequestRoute(pathname);
  if (owner === undefined) return fail("owner_only", "Sign in or pair this device before registering notifications", 403);
  const body = request.method === "GET" ? { token: url.searchParams.get("token") } : await readJsonObject(request);
  if (body instanceof Response) return body;
  if (!validToken(body["token"])) return badRequest("invalid_token", "token must be 64 to 200 hexadecimal characters");
  const token = body["token"].toLowerCase();
  const existing = apns.devices.get(token);
  // A token never grants the right to replace/delete another paired device's registration.
  if (existing && existing.device_id !== owner) return fail("forbidden", "Registration belongs to another device", 403);
  if (pathname === "/api/apns/settings") {
    if (!existing) return fail("not_registered", "Register this token first", 404);
    if (request.method === "PATCH") {
      const settings = parseSettings(body["settings"], existing.settings, true);
      if (!settings) return badRequest("invalid_settings", "Invalid notification settings");
      apns.devices.upsert({ ...existing, settings, updated_at: Date.now() });
      apns.changed();
    }
    return jsonResponse({ settings: apns.devices.get(token)!.settings }, 200, { "cache-control": "no-store" });
  }
  if (route === "DELETE /api/apns/devices") {
    apns.devices.remove(token); apns.changed();
    return new Response(null, { status: 204 });
  }
  if (route === "POST /api/apns/test") {
    if (!existing) return fail("not_registered", "Register this token first", 404);
    const result = await apns.test(existing);
    if (result === "not_configured") return fail("not_configured", "APNs is not configured", 503);
    if (result === "rate_limited") return fail("rate_limited", "Wait ten seconds before another test", 429);
    // Transport errors are never copied here; injected transports need not return safe text.
    return jsonResponse({ delivered: result.delivered, ...(result.status === undefined ? {} : { status: result.status }) });
  }
  const environment = body["environment"];
  const settings = parseSettings(body["settings"], existing?.settings);
  const topic = apns.config.configured ? apns.config.topic : DEFAULT_APNS_TOPIC;
  if ((environment !== "production" && environment !== "sandbox") || !settings || (body["bundle_id"] !== undefined && body["bundle_id"] !== topic)) return badRequest("invalid_registration", "Invalid environment, bundle_id or usage settings");
  const now = Date.now();
  if (!apns.devices.upsert({ token, environment, settings, bundle_id: topic, device_id: owner, created_at: now, updated_at: now })) return conflictResponse("device_limit", "At most 20 APNs devices may be registered");
  apns.changed();
  return jsonResponse(apns.status(owner, token));
}
