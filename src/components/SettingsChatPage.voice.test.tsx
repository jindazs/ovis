import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { act } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { getTransport } from "../lib/transport.ts";
import { VoiceMore } from "./SettingsChatPage.tsx";

const status = {
  source: "file", configured: true, base_url: "https://api.openai.com/v1",
  transcribe_model: "gpt-transcribe", polish_model: "gpt-6-luna",
};
let page: Page;
let requests: unknown[];
let restoreFetch: () => void;

beforeEach(() => {
  page = openPage();
  requests = [];
});

afterEach(async () => {
  restoreFetch();
  await page.close();
});

async function render(source: string) {
  const fetch = spyOn(getTransport(), "fetch").mockImplementation(async (url, init) => {
    if (url === "/api/voice") return Response.json({ ...status, source });
    expect(url).toBe("/api/voice/config");
    expect(init?.method).toBe("PUT");
    const update = JSON.parse(String(init?.body));
    requests.push(update);
    return Response.json(status);
  });
  restoreFetch = () => fetch.mockRestore();
  await page.render(<SettingsProvider><VoiceMore /></SettingsProvider>);
  const fields = Array.from(page.container.querySelectorAll<HTMLInputElement>(".voice-settings input"));
  expect(fields.map((field) => field.value)).toEqual([status.base_url, status.transcribe_model, status.polish_model]);
  return fields;
}

it("requires a fresh key for a new server and saves the displayed destination and models together", async () => {
  const [url, transcribe, polish] = await render("file");
  expect(page.one(".voice-destination").textContent).toBe("Audio and your API key are sent to api.openai.com.");
  const base_url = "http://192.168.50.39:8095/v1";
  await page.type(url!, base_url);
  await page.type(transcribe!, "whisper-large-v3-vllm");
  await page.type(polish!, "muse");
  expect(page.one(".voice-destination").textContent).toBe("Audio and your API key are sent to 192.168.50.39:8095.");
  const save = page.one<HTMLButtonElement>(".voice-key-save");
  expect(save.disabled).toBe(true);
  expect(page.one<HTMLButtonElement>(".voice-key button[type=button]:not(.voice-key-remove)").disabled).toBe(true);
  expect(requests).toEqual([]);
  const key = page.one<HTMLInputElement>(".voice-key-input");
  await page.type(key, "sk-fixture");
  await act(async () => save.click());
  expect(requests).toEqual([{ api_key: "sk-fixture", base_url, transcribe_model: "whisper-large-v3-vllm", polish_model: "muse" }]);
  expect(key.value).toBe("");
});

it("shows read-only fields for an environment key", async () => {
  const fields = await render("env");
  expect(fields.every((field) => field.readOnly)).toBe(true);
  expect(page.container.querySelector(".voice-key")).toBeNull();
  expect(page.container.textContent).toContain("OVIS_OPENAI_API_KEY");
});

it("saves model changes without resending the key or server URL", async () => {
  const fields = await render("file");
  await page.type(fields[2]!, "muse");
  const save = page.one<HTMLButtonElement>(".voice-key button[type=button]:not(.voice-key-remove)");
  await act(async () => save.click());
  expect(requests).toEqual([{ transcribe_model: status.transcribe_model, polish_model: "muse" }]);
});
