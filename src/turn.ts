import type { ApprovalRow, ApprovalStore } from "./approval.ts";
import { extractAskDirectives, parseDecision } from "./approval.ts";
import type { Store } from "./db.ts";
import { isComplaint, type FeedbackStore } from "./feedback.ts";
import type { MemoryStore } from "./memory.ts";
import { resolvePreferences, violations } from "./preference.ts";
import type { ProposalStore } from "./proposal.ts";
import { extractReminderDirectives, parseWhen, type ReminderStore } from "./reminders.ts";

/**
 * Shared per-turn governance pipeline used by both IM channels (`cli.ts`) and the Web channel
 * (`channels/web.ts`).
 *
 * Keeping pre-turn (proposal / approval / badcase capture) and post-turn (reminder scheduling,
 * HITL ask parking, preference violation audit) in one place prevents the two channel adapters
 * from drifting whenever a governance rule changes.
 */

export type ProposalOutcome =
  | { handled: false }
  | { handled: true; reply: string };

export function resolvePendingProposal(
  proposals: ProposalStore,
  thread: string,
  text: string,
): ProposalOutcome {
  const pending = proposals.pendingFor(thread);
  const decision = pending ? parseDecision(text) : null;
  if (!pending || !decision) return { handled: false };

  const result = decision === "approved" ? proposals.apply(pending.id) : proposals.reject(pending.id);
  const isMcp = pending.path.startsWith("mcp:");
  const label = isMcp ? `MCP server「${pending.path.slice(4)}」` : pending.path;
  const reply =
    result?.status === "applied"
      ? `好，已应用：${label}。${isMcp ? "下一条消息起这个工具可用。" : "下一轮对话起生效。"}`
      : `好，没动：${label}。`;
  return { handled: true, reply };
}

export type ApprovalOutcome =
  | { handled: false }
  | { handled: true; decision: "denied"; reply: string }
  | { handled: true; decision: "approved"; request: string };

export function resolvePendingApproval(
  approvals: ApprovalStore,
  thread: string,
  text: string,
  approvedBy: string,
): ApprovalOutcome {
  const pending = approvals.pendingFor(thread);
  const decision = pending ? parseDecision(text) : null;
  if (!pending || !decision) return { handled: false };

  approvals.decide(pending.id, decision, { approvedBy });
  if (decision === "denied") {
    return { handled: true, decision: "denied", reply: "好，取消。" };
  }
  return { handled: true, decision: "approved", request: pending.request };
}

export function captureComplaintIfAny(
  feedback: FeedbackStore,
  thread: string,
  text: string,
  log?: (message: string) => void,
): void {
  if (!isComplaint(text)) return;
  const captured = feedback.captureFromThread(thread, text);
  if (captured) log?.(`badcase #${captured.id} 已记录（草稿，待审）`);
}

export type PostProcessOutcome =
  | { kind: "approval"; approval: ApprovalRow; cleaned: string }
  | { kind: "reply"; text: string };

export function postProcessReply(
  deps: {
    store: Store;
    memory: MemoryStore;
    reminders: ReminderStore;
    approvals: ApprovalStore;
    log?: (message: string) => void;
  },
  input: {
    reply: string;
    thread: string;
    channel: string;
    chatId: string;
    taskId: string;
    requestText: string;
  },
): PostProcessOutcome {
  const reminderDirectives = extractReminderDirectives(input.reply);
  for (const directive of reminderDirectives.reminders) {
    const dueAt = parseWhen(directive.when);
    if (!dueAt || dueAt.getTime() <= Date.now()) continue;
    if (deps.reminders.findDuplicate(input.thread, directive.text, dueAt)) continue;
    deps.reminders.add({
      thread: input.thread,
      channel: input.channel,
      chatId: input.chatId,
      text: directive.text,
      dueAt,
    });
    deps.log?.(`提醒已登记：${directive.text} @ ${dueAt.toISOString()}`);
  }
  const replyAfterReminders = reminderDirectives.cleaned;

  const asks = extractAskDirectives(replyAfterReminders);
  if (asks.asks.length > 0) {
    const approval = deps.approvals.request({
      thread: input.thread,
      taskId: input.taskId,
      action: asks.asks[0].action,
      request: input.requestText,
    });
    deps.log?.(`approval #${approval.id} parked: ${approval.action}`);
    return { kind: "approval", approval, cleaned: asks.cleaned };
  }

  // Guard: a reply that still uses a superseded preference value is recorded, not rewritten.
  // Rewriting would hide the bug; the event is what makes the frequency measurable.
  try {
    const prefs = deps.memory.list(undefined, true).filter((row) => row.category === "preference");
    const resolved = resolvePreferences(prefs);
    if (resolved.outdated.length > 0) {
      const hits = violations(replyAfterReminders, resolved);
      if (hits.length > 0) {
        deps.store.appendEvent(input.taskId, "preference_violation", { hits });
        deps.log?.(`偏好违规：用了 ${hits.map((hit) => hit.staleValue).join(",")}，当前应为 ${hits[0].currentValue}`);
      }
    }
  } catch (error) {
    deps.log?.(`偏好检查失败（不影响回复）：${error instanceof Error ? error.message : String(error)}`);
  }

  return { kind: "reply", text: replyAfterReminders };
}
