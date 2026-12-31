import { expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { PaneView } from "../lib/actions.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { LensToggle } from "./LensToggle.tsx";

function draw(view: PaneView, peek = false, terminalAttach = true, mode: { thread?: boolean; round?: boolean; compact?: boolean } = {}): string {
  const saved = Object.getOwnPropertyDescriptor(navigator, "languages");
  Object.defineProperty(navigator, "languages", { configurable: true, value: ["en"] });
  try {
    const toggle = createElement(LensToggle, { view, peek, terminalAttach, title: (label: string) => `${label} (Ctrl+Shift+J)`, onToggle: () => {}, ...mode });
    return renderToStaticMarkup(createElement(SettingsProvider, { children: toggle }));
  } finally {
    if (saved) Object.defineProperty(navigator, "languages", saved);
    else Reflect.deleteProperty(navigator, "languages");
  }
}

it("is one button named for the lens a press opens", () => {
  const chat = draw("chat");
  expect(chat.match(/<button/g)).toHaveLength(1);
  expect(chat).toContain('data-view="chat"');
  expect(chat).toContain('aria-label="Switch to terminal"');
  expect(chat).toContain('title="Switch to terminal (Ctrl+Shift+J)"');
  expect(chat).not.toContain("aria-pressed");
  expect(draw("terminal")).toContain('aria-label="Switch to chat"');
});

it("shows the current and target mode in the standard phone header", () => {
  for (const [view, current, target] of [["chat", "Chat", "Terminal"], ["terminal", "Terminal", "Chat"]] as const) {
    const markup = draw(view);
    expect(markup).toContain(`<span class="lens-current">${current}</span>`);
    expect(markup).toContain(`<span>${target}</span></button>`);
  }
  expect(draw("chat", true)).toContain('<span class="lens-current">Terminal</span>');
  expect(draw("chat", false, true, { thread: true })).not.toContain("lens-current");
});

it("uses the target icon and a visible current mode caption beside phone header tabs", () => {
  const chat = draw("chat", false, true, { compact: true });
  expect(chat).toContain("lucide-square-terminal");
  expect(chat).toContain('<span class="lens-current">Chat</span></button>');
  expect(chat).toContain('title="Switch to terminal (Ctrl+Shift+J)"');
  const terminal = draw("chat", true, true, { compact: true });
  expect(terminal).toContain("lucide-message-circle");
  expect(terminal).toContain('<span class="lens-current">Terminal</span></button>');
  expect(terminal).toContain('aria-label="Switch to chat"');
});

it("takes a terminal peek over the chat for the terminal: a press goes back to the chat", () => {
  const peek = draw("chat", true);
  expect(peek).toContain('data-view="terminal"');
  expect(peek).toContain('aria-label="Switch to chat"');
});

it("says a Windows PC's terminal is coming, only on the way to it", () => {
  const soon = draw("chat", false, false);
  expect(soon).toContain('aria-label="Switch to terminal · soon"');
  expect(soon).toContain('title="Live terminal: coming to Windows PCs once herdr can attach there"');
  expect(draw("terminal", false, false)).toContain('aria-label="Switch to chat"');
});

it("is an inbox mode thread's monitor button: it shows the terminal in the thread's place and gives the chat back", () => {
  const chat = draw("chat", false, true, { thread: true });
  expect(chat.match(/<button/g)).toHaveLength(1);
  expect(chat).toContain('aria-label="Show the terminal"');
  expect(chat).toContain('title="Show the terminal (Ctrl+Shift+J)"');
  expect(chat).toContain("lucide-monitor");
  const terminal = draw("terminal", false, true, { thread: true });
  expect(terminal).toContain('aria-label="Show the chat"');
  expect(terminal).not.toContain("lucide-monitor");
  expect(draw("chat", true, true, { thread: true })).toContain('aria-label="Show the chat"');
  expect(draw("chat", false, false, { thread: true })).toContain('aria-label="Show the terminal · soon"');
});

it("is outlined in the app's header, a plain button of a phone thread's header, and one of the mode's round controls where a thread's controls float", () => {
  expect(draw("chat")).toContain('class="icon-button is-outlined lens-toggle"');
  for (const view of ["chat", "terminal"] as const) expect(draw(view, false, true, { thread: true })).toContain('class="icon-button lens-toggle"');
  expect(draw("chat", false, true, { thread: true, round: true })).toContain('class="icon-button inbox-round lens-toggle"');
});
