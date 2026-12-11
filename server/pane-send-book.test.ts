import { expect, it } from "bun:test";
import { PaneSendBook } from "./pane-send-book.ts";

it("shares in-flight outcomes, checks fingerprints and scopes IDs to panes", async () => {
  const book = new PaneSendBook<number>();
  let calls = 0, finish!: (value: number) => void;
  const task = () => { calls++; return new Promise<number>((resolve) => { finish = resolve; }); };
  const first = book.run("a", "id", "hash", task);
  const duplicate = book.run("a", "id", "hash", task);
  expect(duplicate.reply).toBe(first.reply);
  expect(duplicate.duplicate).toBe(true);
  expect(() => book.run("a", "id", "changed", task)).toThrow("already belongs");
  await Promise.resolve(); finish(7);
  expect(await first.reply).toBe(7);
  expect(calls).toBe(1);
  expect(await book.run("b", "id", "hash", async () => 8).reply).toBe(8);
});

it("expires settled receipts by TTL and evicts the oldest settled outcome at the limit", async () => {
  let now = 0;
  const book = new PaneSendBook<number>(() => now, 100, 2);
  let calls = 0;
  const run = (id: string) => book.run("p", id, "hash", async () => ++calls);
  await run("a").reply; now = 1;
  await run("b").reply; now = 2;
  await run("c").reply;
  expect(book.size).toBe(2);
  expect(run("b").duplicate).toBe(true);
  expect(run("a").duplicate).toBe(false);
  await run("a").reply;
  now = 200;
  const expired = run("a");
  expect(expired.duplicate).toBe(false);
  await expired.reply;
  expect(book.size).toBe(1);
});

it("never evicts in-flight entries, even beyond TTL", async () => {
  let now = 0, finish!: () => void;
  const book = new PaneSendBook<void>(() => now, 10, 1);
  const first = book.run("p", "a", "hash", () => new Promise<void>((resolve) => { finish = resolve; }));
  await Promise.resolve(); now = 100;
  expect(book.run("p", "a", "hash", async () => {}).duplicate).toBe(true);
  expect(() => book.run("p", "b", "hash", async () => {})).toThrow("in flight");
  finish(); await first.reply;
  expect(book.run("p", "b", "hash", async () => {}).duplicate).toBe(false);
});

it("looks up approval receipts without booking or refreshing their lifetime", async () => {
  let now = 0;
  const book = new PaneSendBook<number>(() => now, 10);
  expect(book.peek("p", "id")).toBeUndefined();
  const first = book.run("p", "id", "hash", async () => 7);
  expect(book.peek("p", "id")).toBe(first.reply);
  expect(await book.peek("p", "id")).toBe(7);
  now = 9; expect(await book.peek("p", "id")).toBe(7);
  now = 10; expect(book.peek("p", "id")).toBeUndefined();
});
