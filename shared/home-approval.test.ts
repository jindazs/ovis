import { describe, expect, it } from "bun:test";
import type { ConversationTurn } from "./protocol.ts";
import { detectApproval, homeApprovalRequest } from "./home-approval.ts";
const turn = (text: string, role: "assistant" | "user" = "assistant"): ConversationTurn => ({ role, ts: null, parts: [{ kind: "text", text }] });
describe("Home approval detection", () => {
  it("returns the explicit request only while the latest assistant is stopped", () => {
    for (const status of ["idle", "done", "blocked"]) expect(detectApproval([turn("Summary\n【承認依頼】 Merge this？")], status)).toBe("Merge this");
    for (const status of ["working", "unknown", null, undefined]) expect(detectApproval([turn("【承認依頼】 Merge this")], status)).toBeNull();
    expect(detectApproval([turn("【承認依頼】 Merge"), turn("Now do it", "user")], "idle")).toBeNull();
    expect(detectApproval([turn("【承認依頼】 Merge"), turn("Done")], "idle")).toBeNull();
    expect(detectApproval([], "idle")).toBeNull();
    expect(detectApproval([{ role: "assistant", ts: null, parts: [{ kind: "thinking", text: "【承認依頼】 Merge" }] }], "idle")).toBeNull();
  });
  it("trims request punctuation and cuts only bodies longer than 200 characters", () => {
    expect(detectApproval([turn("【承認依頼】Merge this ？")], "idle")).toBe("Merge this");
    expect(detectApproval([turn("【承認依頼】Merge ? !")], "idle")).toBe("Merge");
    expect(detectApproval([turn("【承認依頼】 \t Merge this？?。.!！ \t")], "idle")).toBe("Merge this");
    expect(detectApproval([turn("【承認依頼】Merge?")], "idle")).toBe("Merge");
    expect(detectApproval([turn("【承認依頼】" + "あ".repeat(200))], "idle")).toBe("あ".repeat(200));
    expect(detectApproval([turn("【承認依頼】" + "あ".repeat(201) + "？")], "idle")).toBe("あ".repeat(200) + "…");
  });
  it("uses the last marker line and accepts only spaces and tabs before it", () => {
    expect(detectApproval([turn("【承認依頼】 First\n \t【承認依頼】 Last？\nOther text")], "idle")).toBe("Last");
    expect(detectApproval([turn("【承認依頼】 First\n【承認依頼】")], "idle")).toBeNull();
    for (const text of ["次は【承認依頼】を付けます", "\u00a0【承認依頼】 Merge", "【承認依頼】", "【承認依頼】 \t", "【承認依頼】？?!。！."]) expect(detectApproval([turn(text)], "idle")).toBeNull();
  });
  it("ignores approval words and questions without a marker", () => {
    for (const text of ["承認待ち", "承認しました", "承認待ちの要約も消しました", "よろしいですか？", "Shall I proceed?"]) expect(detectApproval([turn(text)], "idle")).toBeNull();
  });
  it("uses a stable revision independent of paging and changes with timestamp or content", () => {
    const latest = turn("【承認依頼】 Merge");
    const request = homeApprovalRequest([latest], "idle");
    expect(request?.revision).toMatch(/^[a-f0-9]{16}$/);
    expect(homeApprovalRequest([turn("older"), latest], "idle")).toEqual(request);
    expect(homeApprovalRequest([{ ...latest, ts: "new" }], "idle")).not.toEqual(request);
    expect(homeApprovalRequest([turn("【承認依頼】 Other")], "idle")).not.toEqual(request);
  });
});
