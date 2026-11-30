import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ApprovalStore } from "../src/approval.ts";
import { Store } from "../src/db.ts";
import { FeedbackStore } from "../src/feedback.ts";
import { MemoryStore } from "../src/memory.ts";
import { ProposalStore } from "../src/proposal.ts";
import { ReminderStore } from "../src/reminders.ts";
import { captureComplaintIfAny, postProcessReply, resolvePendingApproval, resolvePendingProposal } from "../src/turn.ts";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) {
    pass += 1;
    console.log("PASS " + name);
  } else {
    fail += 1;
    console.log("FAIL " + name + (detail ? " " + detail : ""));
  }
};

const dir = mkdtempSync(path.join(tmpdir(), "pi-turn-"));
mkdirSync(path.join(dir, "persona"), { recursive: true });
writeFileSync(path.join(dir, "persona", "SOUL.md"), "旧人格\n", "utf8");

const store = new Store(path.join(dir, "runtime.db"));
const memory = new MemoryStore(dir, "Rick");
const approvals = new ApprovalStore(dir);
const proposals = new ProposalStore(dir);
const reminders = new ReminderStore(dir);
const feedback = new FeedbackStore(dir);

try {
  // 1) Proposal decision
  const p = proposals.request({ thread: "feishu:c1", path: "persona/SOUL.md", content: "新人格\n", rationale: "更简短" });
  check("setup proposal", p.ok === true);
  check("unrelated text does not resolve proposal", resolvePendingProposal(proposals, "feishu:c1", "今天吃啥").handled === false);
  const applied = resolvePendingProposal(proposals, "feishu:c1", "同意");
  check("approval applies proposal", applied.handled === true && applied.reply.includes("已应用"), JSON.stringify(applied));

  // 2) Approval decision (deny + approve)
  approvals.request({ thread: "feishu:c2", taskId: "t1", action: "rm -rf dist", request: "清理构建目录" });
  const denied = resolvePendingApproval(approvals, "feishu:c2", "拒绝", "u1");
  check("denied approval returns cancel text", denied.handled === true && denied.decision === "denied", JSON.stringify(denied));

  approvals.request({ thread: "feishu:c2", taskId: "t2", action: "git push", request: "推送代码" });
  const approved = resolvePendingApproval(approvals, "feishu:c2", "同意", "u1");
  check(
    "approved approval returns original request",
    approved.handled === true && approved.decision === "approved" && approved.request === "推送代码",
    JSON.stringify(approved),
  );

  // 3) Complaint capture
  store.addConversationEvent("feishu:c3", "Rick", "user", "端口是多少", "t3");
  store.addConversationEvent("feishu:c3", "agent", "assistant", "3000", "t3");
  store.addConversationEvent("feishu:c3", "Rick", "user", "不对，端口是 8080", null);
  captureComplaintIfAny(feedback, "feishu:c3", "不对，端口是 8080");
  check("complaint captured as badcase draft", feedback.drafts().length === 1);

  // 4) postProcessReply: reminders + deduplication
  const r1 = postProcessReply(
    { store, memory, reminders, approvals },
    {
      reply: "好的，到点叫你。\n<!--remind: 2099-05-01 10:00 | 开会-->",
      thread: "feishu:c4",
      channel: "feishu",
      chatId: "c4",
      taskId: "t4",
      requestText: "提醒我开会",
    },
  );
  check("reminder directive stripped from reply", r1.kind === "reply" && r1.text === "好的，到点叫你。", JSON.stringify(r1));
  check("reminder saved in store", reminders.pending("feishu:c4").length === 1);

  // 5) postProcessReply: HITL ask parks approval
  const r2 = postProcessReply(
    { store, memory, reminders, approvals },
    {
      reply: "准备删除旧备份。\n<!--ask: rm -rf old-backups-->",
      thread: "feishu:c5",
      channel: "feishu",
      chatId: "c5",
      taskId: "t5",
      requestText: "删掉旧备份",
    },
  );
  check("ask directive parks approval", r2.kind === "approval" && r2.approval.action === "rm -rf old-backups", JSON.stringify(r2));

  // 6) postProcessReply: preference violation audited without mutating reply
  memory.apply({ action: "create", category: "preference", key: "lang_old", content: "写代码用 Python", importance: 4 });
  memory.apply({ action: "create", category: "preference", key: "lang_new", content: "写代码用 Rust", importance: 4 });
  const r3 = postProcessReply(
    { store, memory, reminders, approvals },
    {
      reply: "我先用 Python 给你写一个脚本。",
      thread: "feishu:c6",
      channel: "feishu",
      chatId: "c6",
      taskId: "t6",
      requestText: "帮我写个脚本",
    },
  );
  check("preference violation does not rewrite reply", r3.kind === "reply" && r3.text.includes("Python"));
  const events = store.eventsOf("t6");
  check("preference_violation event recorded", events.some((e) => e.type === "preference_violation"), JSON.stringify(events));
} finally {
  feedback.close();
  reminders.close();
  proposals.close();
  approvals.close();
  memory.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
