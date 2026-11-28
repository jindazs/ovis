/**
 * Keeping a started card's work going (shared/kanban.ts): the lead's instructions when an implementer
 * works beside it, and the watch on agents that stop at their plan's usage limit.
 *
 * An agent is taken as stopped at its limit when its pane is at rest (not working, no subagents
 * running), the last lines of its terminal say so, and the plan limits this PC's CLIs are signed in
 * to (server/usage.ts) do not show its provider's limits with room left. Text alone is not enough
 * when the numbers can be read: an agent may well be talking about limits. Then:
 *
 *  - the limit resets within MAX_WAIT_MS: the same agent, in the same conversation, is prompted to
 *    go on shortly after the reset (RESUME_DELAY_MS);
 *  - otherwise, or with no reset time known, or when the limit comes back right after a resume: the
 *    work goes to the card's fallback agent (or the other role's agent) whose own limits have room,
 *    started in a new pane of the same worktree and told where the work stands; the stopped pane is
 *    left as it is, its conversation kept;
 *  - no agent to hand over to: the card waits for the reset whatever its length, or, without a reset
 *    time, is `stuck` and waits for the user.
 *
 * An agent asking a question (blocked) is never answered here, except a usage-limit menu, which one
 * Escape dismisses before the resume prompt.
 */
import type { KanbanCard, KanbanContinued, KanbanLimit } from "../shared/kanban.ts";
import type { UsageReport } from "../shared/protocol.ts";
import { HerdrError } from "./herdr/client.ts";
import type { KanbanDeps, KanbanStore } from "./kanban.ts";

/** a reset this soon is waited for; a later one hands the work over */
export const MAX_WAIT_MS = 60 * 60_000;
/** how long after the reset the agent is prompted: the provider's clock and ours differ a little */
export const RESUME_DELAY_MS = 2 * 60_000;
/** a limit seen again this soon after a resume is not waited for again */
export const RELAPSE_MS = 15 * 60_000;
/** a resume that herdr keeps refusing is given up this long after it was due */
export const RESUME_GIVE_UP_MS = 15 * 60_000;
/** how long a newly started agent is waited for before its first prompt is given up */
export const READY_DEADLINE_MS = 120_000;

/** where the agents of a card keep their notes for whoever goes on after them: `.ovis/` ignores itself in git */
export const PROGRESS_NOTES = ".ovis/progress.md";

/** What Claude Code and Codex print when a plan's limit stops them. */
const LIMIT_TEXT = /usage limit|limit reached|hit your (?:usage )?limit|limit (?:will reset|resets|to reset)|out of (?:extra )?usage|try again (?:at|in) \d/i;
const TAIL_LINES = 25;

/** Whether the last lines of a terminal say its agent stopped at a usage limit. */
export function saysLimit(text: string): boolean {
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  return LIMIT_TEXT.test(lines.slice(-TAIL_LINES).join("\n"));
}

/** The usage provider an agent kind is signed in to, when the board can read its limits. */
const PROVIDERS: Record<string, string> = { claude: "claude", codex: "codex", opencode: "opencode", grok: "grok", copilot: "copilot", cursor: "cursor" };

/**
 * What the plan limits say of an agent kind's provider: unknown (nothing readable), room left, or
 * spent, with the latest reset of the limits spent (epoch ms; null when none says).
 */
export type ProviderLimit = { known: false } | { known: true; spent: false } | { known: true; spent: true; resets_at: number | null };

export function providerLimit(report: UsageReport | null, kind: string): ProviderLimit {
  const provider = PROVIDERS[kind];
  const usages = provider === undefined || report === null ? [] : report.providers.filter((usage) => usage.id === provider && usage.problem === null && usage.windows.length > 0);
  if (usages.length === 0) return { known: false };
  const spent = usages.flatMap((usage) => usage.windows).filter((window) => window.used_percent >= 99.5);
  if (spent.length === 0) return { known: true, spent: false };
  const resets = spent.map((window) => window.resets_at === null ? Number.NaN : Date.parse(window.resets_at)).filter((at) => Number.isFinite(at));
  return { known: true, spent: true, resets_at: resets.length === 0 ? null : Math.max(...resets) };
}

const agentName = (kind: string): string => ({ claude: "Claude Code", codex: "Codex" } as Record<string, string>)[kind] ?? kind;

/** The card as the agents are given it: its title, then its note. */
const cardText = (card: Pick<KanbanCard, "title" | "note">): string => card.note.trim() === "" ? card.title.trim() : `${card.title.trim()}\n\n${card.note.trim()}`;

/** What the lead is told after the card's text: who implements, and how the work is kept for whoever goes on. */
export function leadInstructions(options: { implementer: { agent: string; pane_id: string } | null; autoContinue: boolean }): string {
  const { implementer, autoContinue } = options;
  const lines: string[] = [];
  if (implementer) {
    const pane = implementer.pane_id;
    lines.push(`- Implementation is assigned to the ${agentName(implementer.agent)} agent in herdr pane ${pane}, in this same worktree. You lead: plan the work, give it to that agent with \`herdr agent prompt ${pane} "<instructions>"\`, wait for it with \`herdr agent wait ${pane}\`, check what it did with \`herdr agent read ${pane} --lines 120\` and \`git diff\`, then review and commit yourself. Do not write the implementation yourself unless that agent cannot.`);
  }
  if (autoContinue) {
    lines.push(`- Keep ${PROGRESS_NOTES} (git ignores it) up to date as you go: what is done, what is next, decisions made. If an agent here stops at its usage limit, the work board prompts it again after the reset or hands the work to another agent, which starts from that file.`);
    if (implementer) lines.push("- If the implementer stops at its usage limit, do not take its work over: end your turn. The work board tells you when it is back or which pane took its place.");
  }
  return lines.length === 0 ? "" : `--- From the work board ---\n${lines.join("\n")}`;
}

/** What the agent taking over a stopped agent's role is told. */
export function handoverPrompt(card: KanbanCard, role: "lead" | "implementer", from: { agent: string; pane_id: string }, implementer: { agent: string; pane_id: string } | null): string {
  const where = `Its work so far is in this worktree: read ${PROGRESS_NOTES} if it is there, \`git log --oneline ${card.base_branch ?? "HEAD"}..HEAD\` for what is committed, and \`git status\` and \`git diff\` for what is not. Leave pane ${from.pane_id} alone.`;
  if (role === "implementer") {
    return [
      `You take over as the implementer of a work board card from the ${agentName(from.agent)} agent in herdr pane ${from.pane_id}, which stopped at its usage limit. The lead agent in pane ${card.pane_id ?? "?"} gives you the work and reviews it.`,
      `The card:\n${cardText(card)}`,
      `${where} Finish what was in progress, note it in ${PROGRESS_NOTES}, then end your turn for the lead to review.`,
    ].join("\n\n");
  }
  const appendix = leadInstructions({ implementer, autoContinue: card.auto_continue });
  return [
    `You take over a work board card from the ${agentName(from.agent)} agent in herdr pane ${from.pane_id}, which stopped at its usage limit.`,
    `The card:\n${cardText(card)}`,
    `${where} Go on from there.`,
    ...(appendix === "" ? [] : [appendix]),
  ].join("\n\n");
}

export const resumePrompt = (): string => `Your usage limit has reset. Go on with the work from where you stopped (your notes are in ${PROGRESS_NOTES} if you kept them).`;

const leadToldOfResume = (pane: string): string => `The implementer in herdr pane ${pane} stopped at its usage limit and has been prompted to go on now that it reset. Wait for it with \`herdr agent wait ${pane}\`, check its work, and carry on.`;
const leadToldOfHandover = (from: { agent: string; pane_id: string }, to: { agent: string; pane_id: string }): string =>
  `The implementer (${agentName(from.agent)}, herdr pane ${from.pane_id}) stopped at its usage limit. The ${agentName(to.agent)} agent in herdr pane ${to.pane_id} took its place and is finishing what was in progress. Wait for it with \`herdr agent wait ${to.pane_id}\`, then give the rest of the work to pane ${to.pane_id}.`;

/** herdr refusals that mean the agent is not ready for a prompt yet */
const NOT_READY = new Set(["agent_not_found", "agent_not_ready", "agent_pane_busy", "agent_prompt_stalled"]);

/** A prompt for an agent that was just started: retried while herdr says it is not up yet. */
export async function promptWhenReady(deps: KanbanDeps, paneId: string, text: string): Promise<void> {
  const deadline = deps.now() + READY_DEADLINE_MS;
  for (;;) {
    try { await deps.agentPrompt(paneId, text); return; } catch (error) {
      if (!(error instanceof HerdrError) || !NOT_READY.has(error.code) || deps.now() >= deadline) throw error;
      await deps.sleep(2_000);
    }
  }
}

type Snapshot = Awaited<ReturnType<KanbanDeps["sessionSnapshot"]>>;
type Pane = NonNullable<Snapshot["panes"]>[number];

/** The panes of a card the board watches: the lead's and the implementer's. */
function rolesOf(card: KanbanCard): { role: "lead" | "implementer"; pane_id: string; agent: string }[] {
  const roles: { role: "lead" | "implementer"; pane_id: string; agent: string }[] = [];
  if (card.pane_id && card.agent) roles.push({ role: "lead", pane_id: card.pane_id, agent: card.agent });
  if (card.implementer_pane_id && card.implementer_agent) roles.push({ role: "implementer", pane_id: card.implementer_pane_id, agent: card.implementer_agent });
  return roles;
}

const resting = (pane: Pane | undefined): pane is Pane => pane !== undefined && pane.agent_status !== "working" && pane.background_wait !== true;

/**
 * One pass of the watch over started cards with `auto_continue`. Returns whether a card changed, and
 * the prompts for agents it started, which wait for those agents to come up: run them outside the
 * board's queue.
 */
export async function continueCards(store: KanbanStore, deps: KanbanDeps): Promise<{ changed: boolean; deliveries: Promise<void>[] }> {
  const watched = store.list().filter((card) => card.auto_continue && (card.column === "active" || card.column === "done") && rolesOf(card).length > 0);
  const deliveries: Promise<void>[] = [];
  if (watched.length === 0) return { changed: false, deliveries };
  const snapshot = await deps.sessionSnapshot();
  let report: UsageReport | null | undefined;
  const usage = async (): Promise<UsageReport | null> => {
    // a refresh: the numbers read up to five minutes ago may predate the limit
    if (report === undefined) report = await deps.usageReport(true).catch(() => null);
    return report;
  };
  let changed = false;
  for (const card of watched) {
    try {
      const outcome = await continueCard(store, deps, card, snapshot, usage);
      if (outcome.changed) changed = true;
      deliveries.push(...outcome.deliveries);
    } catch (error) {
      console.error(`kanban: cannot keep ${card.branch ?? card.id} going: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { changed, deliveries };
}

async function continueCard(store: KanbanStore, deps: KanbanDeps, card: KanbanCard, snapshot: Snapshot, usage: () => Promise<UsageReport | null>): Promise<{ changed: boolean; deliveries: Promise<void>[] }> {
  const now = deps.now();
  const paneOf = (id: string | null) => id === null ? undefined : snapshot.panes?.find((pane) => pane.pane_id === id);
  const limit = card.limit;
  if (limit) {
    const pane = paneOf(limit.pane_id);
    const current = rolesOf(card).some((role) => role.pane_id === limit.pane_id);
    // going again (the user prompted it, say), closed, or no longer the card's: nothing to wait for
    if (!current || pane === undefined || pane.agent_status === "working") {
      store.change(card.id, { limit: null });
      return { changed: true, deliveries: [] };
    }
    if (limit.state !== "waiting" || limit.resume_at === null || now < limit.resume_at) return { changed: false, deliveries: [] };
    return resume(store, deps, card, limit, pane, now);
  }

  for (const role of rolesOf(card)) {
    const pane = paneOf(role.pane_id);
    if (!resting(pane)) continue;
    let tail: string;
    try { tail = await deps.paneTail(role.pane_id); } catch { continue; }
    if (!saysLimit(tail)) continue;
    const spent = providerLimit(await usage(), role.agent);
    // the numbers show room left: the words were about something else
    if (spent.known && !spent.spent) continue;
    const resetsAt = spent.known && spent.spent ? spent.resets_at : null;
    const relapse = card.continued?.how === "resumed" && card.continued.pane_id === role.pane_id && now - card.continued.at < RELAPSE_MS;
    const base: Omit<KanbanLimit, "state" | "resume_at"> = { pane_id: role.pane_id, agent: role.agent, role: role.role, since: now, resets_at: resetsAt };
    if (!relapse && resetsAt !== null && resetsAt - now <= MAX_WAIT_MS) {
      store.change(card.id, { limit: { ...base, state: "waiting", resume_at: Math.max(resetsAt, now) + RESUME_DELAY_MS } });
      return { changed: true, deliveries: [] };
    }
    const target = await fallbackFor(card, role, usage);
    if (target !== null) return handOver(store, deps, card, role, target, now);
    store.change(card.id, { limit: resetsAt !== null && resetsAt > now
      ? { ...base, state: "waiting", resume_at: resetsAt + RESUME_DELAY_MS }
      : { ...base, state: "stuck", resume_at: null } });
    return { changed: true, deliveries: [] };
  }
  return { changed: false, deliveries: [] };
}

/** The agent a stopped role's work goes to: the card's fallback, else the other role's agent; never one whose limits are spent. */
async function fallbackFor(card: KanbanCard, role: { role: "lead" | "implementer"; agent: string }, usage: () => Promise<UsageReport | null>): Promise<string | null> {
  const other = role.role === "lead" ? card.implementer_agent : card.agent;
  for (const kind of [card.fallback_agent, other]) {
    if (!kind || kind === role.agent || card.launch_args[kind] === undefined) continue;
    const limit = providerLimit(await usage(), kind);
    if (limit.known && limit.spent) continue;
    return kind;
  }
  return null;
}

async function resume(store: KanbanStore, deps: KanbanDeps, card: KanbanCard, limit: KanbanLimit, pane: Pane, now: number): Promise<{ changed: boolean; deliveries: Promise<void>[] }> {
  try {
    // a usage-limit menu waits for an answer: one Escape leaves it, then the prompt goes as any other
    if (pane.agent_status === "blocked") {
      await deps.paneSendKeys(limit.pane_id, ["esc"]);
      await deps.sleep(1_000);
    }
    await deps.agentPrompt(limit.pane_id, resumePrompt());
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`kanban: cannot resume ${limit.pane_id}: ${reason}`);
    if (limit.resume_at !== null && now - limit.resume_at >= RESUME_GIVE_UP_MS) {
      store.change(card.id, { limit: { ...limit, state: "stuck", resume_at: null } });
      return { changed: true, deliveries: [] };
    }
    return { changed: false, deliveries: [] };
  }
  const continued: KanbanContinued = { at: now, how: "resumed", role: limit.role, agent: limit.agent, pane_id: limit.pane_id, from_agent: null };
  const after = store.change(card.id, { limit: null, continued });
  const deliveries: Promise<void>[] = [];
  if (limit.role === "implementer" && after.pane_id) deliveries.push(deps.agentPrompt(after.pane_id, leadToldOfResume(limit.pane_id)).catch(() => undefined));
  return { changed: true, deliveries };
}

async function handOver(store: KanbanStore, deps: KanbanDeps, card: KanbanCard, role: { role: "lead" | "implementer"; pane_id: string; agent: string }, kind: string, now: number): Promise<{ changed: boolean; deliveries: Promise<void>[] }> {
  const split = await deps.paneSplit(role.pane_id, "down");
  deps.sessionChanged();
  const args = card.launch_args[kind] ?? [];
  const launched = await deps.agentLaunch(split.pane_id, args.length === 0 ? { kind } : { kind, args }, () => undefined);
  if (!launched.agent_started) {
    console.error(`kanban: cannot start ${kind} for ${card.branch ?? card.id}: ${launched.error.message}`);
    store.change(card.id, { limit: { pane_id: role.pane_id, agent: role.agent, role: role.role, since: now, resets_at: null, state: "stuck", resume_at: null } });
    return { changed: true, deliveries: [] };
  }
  const continued: KanbanContinued = { at: now, how: "handed_off", role: role.role, agent: kind, pane_id: split.pane_id, from_agent: role.agent };
  const after = store.change(card.id, role.role === "lead"
    ? { pane_id: split.pane_id, agent: kind, limit: null, continued }
    : { implementer_pane_id: split.pane_id, implementer_agent: kind, limit: null, continued });
  const implementer = after.implementer_pane_id && after.implementer_agent ? { agent: after.implementer_agent, pane_id: after.implementer_pane_id } : null;
  const from = { agent: role.agent, pane_id: role.pane_id };
  const delivery = promptWhenReady(deps, split.pane_id, handoverPrompt(after, role.role, from, implementer))
    .then(async () => {
      if (role.role === "implementer" && after.pane_id) await deps.agentPrompt(after.pane_id, leadToldOfHandover(from, { agent: kind, pane_id: split.pane_id })).catch(() => undefined);
    })
    .catch((error: unknown) => console.error(`kanban: the agent that took over ${card.branch ?? card.id} was not told the work: ${error instanceof Error ? error.message : String(error)}`));
  return { changed: true, deliveries: [delivery] };
}
