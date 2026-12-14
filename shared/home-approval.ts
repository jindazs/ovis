import type { ConversationTurn } from "./protocol.ts";

export const turnText = (turn: ConversationTurn): string => turn.parts.flatMap((part) => part.kind === "text" ? [part.text] : []).join("\n");
export const APPROVAL_MARKER = "【承認依頼】";
export function detectApproval(turns: readonly ConversationTurn[], agentStatus: string | null | undefined): string | null {
  if (!["idle", "done", "blocked"].includes(agentStatus ?? "")) return null;
  const latest = turns.at(-1);
  if (!latest || latest.role !== "assistant") return null;
  const markerLine = turnText(latest).split("\n").map((line) => line.replace(/^[ \t]*/, "")).reverse().find((line) => line.startsWith(APPROVAL_MARKER));
  if (markerLine === undefined) return null;
  const body = markerLine.slice(APPROVAL_MARKER.length).trim().replace(/[\s？?。.!！]+$/, "");
  return body ? (body.length > 200 ? `${body.slice(0, 200)}…` : body) : null;
}
/** FNV-1a over UTF-8 bytes: independent of paging and usable in browsers. */
export function homeApprovalRequest(turns: readonly ConversationTurn[], agentStatus: string | null | undefined): { text: string; revision: string } | null {
  const text = detectApproval(turns, agentStatus);
  if (text === null) return null;
  return { text, revision: turnRevision(turns.at(-1)!) };
}
export function turnRevision(turn: ConversationTurn): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(`${turn.ts ?? ""}\n${turnText(turn)}`)) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  return hash.toString(16).padStart(16, "0");
}
