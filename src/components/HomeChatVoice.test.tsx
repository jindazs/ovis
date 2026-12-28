import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { act, createElement, useEffect, useRef } from "react";
import * as api from "../lib/api.ts";
import { MAX_COMPOSER_CHARS } from "../lib/compose.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider, useSettings, type VoiceButton } from "../lib/settings.ts";
import { useHomeChat, type HomeSocket } from "../lib/useHomeChat.ts";
import * as voiceLib from "../lib/voice.ts";
import type { VoiceText } from "../lib/voice.ts";
import { HomeChat } from "./HomeChat.tsx";

describe("Home chat dictation", () => {
  let page: Page;
  let say: (result: VoiceText) => void;
  let presses: number;
  let submit: ReturnType<typeof mock<HomeSocket["submit"]>>;
  // a Home draft outlives its chat in memory, per pane: each chat gets a pane of its own
  let panes = 0;

  beforeEach(() => {
    page = openPage();
    presses = 0;
    spyOn(voiceLib, "useVoiceInput").mockImplementation((options) => {
      say = options.onText;
      return {
        available: true, unavailableReason: null, engine: "browser", state: "idle", elapsedMs: 0, silent: false, error: null,
        press: () => { presses++; }, release: () => {}, finish: () => {}, cancel: () => {}, bindBars: () => {}, bindRing: () => {}, bindMeter: () => {},
      };
    });
    spyOn(api, "fetchPaneConversation").mockResolvedValue({ source: "claude-transcript", turns: [] });
    spyOn(api, "fetchPanePending").mockResolvedValue(null);
  });

  afterEach(async () => {
    await page.close();
    mock.restore();
  });

  async function chat(voiceInput: VoiceButton, shown = true) {
    submit = mock<HomeSocket["submit"]>(async () => ({ ok: true }));
    const socket: HomeSocket = {
      connected: true, attach() {}, detach() {}, watchConversation() {},
      canInput: () => true, canQueueMessages: () => true,
      on: () => () => {}, onDisconnect: () => () => {}, outputAcknowledgement: () => () => {},
      pendingAction: mock<HomeSocket["pendingAction"]>(async () => ({ ok: true })), submit,
    };
    const pane = `fake-voice:p${++panes}`;
    function Harness() {
      const { update } = useSettings();
      useEffect(() => { update({ voiceInput }); }, [update]);
      const home = useHomeChat(socket, pane, "fixture", shown, "idle");
      return createElement(HomeChat, { shown, paneId: pane, dispatcher: null, chat: home, inputRef: useRef(null), onChoose() {} });
    }
    await page.render(createElement(SettingsProvider, { children: createElement(Harness) }));
    const box = () => page.one<HTMLTextAreaElement>("#home-message");
    // happy-dom lays nothing out: the box reports one rect, as a shown box does
    Object.defineProperty(box(), "getClientRects", { configurable: true, value: () => [{}] });
    return {
      box,
      mic: () => page.container.querySelector(".home-composer-input .voice-mic"),
      say: (text: string) => act(async () => { say({ text, phase: "raw", take: 1 }); }),
      pressShortcut: () => {
        const keys = { key: " ", code: "Space", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false };
        const keydown = new page.window.KeyboardEvent("keydown", { ...keys, cancelable: true });
        page.window.dispatchEvent(keydown);
        page.window.dispatchEvent(new page.window.KeyboardEvent("keyup", keys));
        return keydown.defaultPrevented;
      },
    };
  }

  it("shows the mic in the dispatcher composer only while voice input is on", async () => {
    expect((await chat("off")).mic()).toBeNull();
    await page.render(null);
    expect((await chat("on")).mic()).not.toBeNull();
  });

  it("puts a dictation into the draft and sends nothing", async () => {
    const view = await chat("on");
    await view.say("hello dispatcher");
    expect(view.box().value).toBe("hello dispatcher");
    expect(submit).not.toHaveBeenCalled();
  });

  it("refuses a dictation that does not fit with a note", async () => {
    const view = await chat("on");
    await view.say("x".repeat(MAX_COMPOSER_CHARS + 1));
    expect(view.box().value).toBe("");
    expect(page.one('.home-composer [role="alert"]').textContent).toBe("The dictation does not fit in the box");
  });

  it("clears the refusal note once the box is typed into or a dictation fits", async () => {
    const view = await chat("on");
    const note = () => page.container.querySelector('.home-composer [role="alert"]');
    await view.say("x".repeat(MAX_COMPOSER_CHARS + 1));
    expect(note()).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(page.window.HTMLTextAreaElement.prototype, "value")?.set?.call(view.box(), "typed");
      view.box().dispatchEvent(new page.window.Event("input", { bubbles: true }) as unknown as Event);
    });
    expect(view.box().value).toBe("typed");
    expect(note()).toBeNull();
    await view.say("x".repeat(MAX_COMPOSER_CHARS + 1));
    expect(note()).not.toBeNull();
    await view.say("fits");
    expect(note()).toBeNull();
  });

  it("leaves the voice shortcut to others while the Home chat is hidden", async () => {
    const shown = await chat("on");
    expect(shown.pressShortcut()).toBe(true);
    expect(presses).toBe(1);
    await page.render(null);
    presses = 0;
    const hidden = await chat("on", false);
    expect(hidden.pressShortcut()).toBe(false);
    expect(presses).toBe(0);
  });
});
