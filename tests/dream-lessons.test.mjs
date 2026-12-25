import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/db.ts";
import {
  DreamStore,
  buildDreamPrompt,
  formatDreamHistory,
  formatDreamReport,
  formatLessonContent,
  runDream,
  validateDreamOps,
} from "../src/dream.ts";
import { FeedbackStore } from "../src/feedback.ts";
import { MemoryStore } from "../src/memory.ts";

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

const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-rt-dream-lessons-"));
const fakeCfg = {
  dataDir: tmpDir,
  workspace: tmpDir,
  maxMinutes: 5,
  ownerName: "Rick",
  ownerIds: [],
  memoryBudgetChars: 1800,
  memoryEnabled: true,
  batchTurns: 10,
  idleMinutes: 15,
  backupKeep: 7,
  sandbox: "safe",
  archiveDays: 30,
  autoExtract: true,
  feishu: {},
  contextTurns: 6,
  contextBudgetChars: 4000,
  summaryEnabled: true,
  summaryTriggerChars: 2400,
  summaryMaxChars: 1200,
  limits: {
    maxAttempts: 1,
    retryBaseMs: 100,
    maxRetryMs: 1000,
    maxConcurrent: 1,
    minIntervalMs: 0,
    dailyTokens: 0,
    taskTokens: 0,
  },
};

try {
  const dbPath = path.join(tmpDir, "runtime.db");
  const store = new Store(dbPath);
  const memory = new MemoryStore(tmpDir, "Rick");
  const dreamStore = new DreamStore(tmpDir);
  const feedback = new FeedbackStore(tmpDir);

  // 1) Seed tool error spans + events and verify Store.recentToolErrors()
  const t1 = store.createTask("抓取这个 React SPA 文档页面", tmpDir, "t:1");
  const s1 = store.startSpan(t1, "tool", "mcp__fetch__fetch", null, {
    toolCallId: "c1",
    argsPreview: '{"url":"https://app.example.com/docs"}',
  });
  store.endSpan(s1, "error");
  store.appendEvent(t1, "tool_execution_end", {
    toolName: "mcp__fetch__fetch",
    isError: true,
    error: "页面没有可读文本（SPA 空壳）",
  });

  const t2 = store.createTask("再抓一次另一个 SPA 控制台", tmpDir, "t:1");
  const s2 = store.startSpan(t2, "tool", "mcp__fetch__fetch", null, {
    toolCallId: "c2",
    argsPreview: '{"url":"https://console.example.com"}',
  });
  store.endSpan(s2, "error");

  const toolErrors = store.recentToolErrors({ days: 7 });
  check("recentToolErrors aggregates failing tool spans", toolErrors.length === 1 && toolErrors[0].tool === "mcp__fetch__fetch");
  check("recentToolErrors counts multiple failures", toolErrors[0]?.count === 2, JSON.stringify(toolErrors));
  check("recentToolErrors attaches args preview", Boolean(toolErrors[0]?.sampleArgs?.includes("console.example.com")));

  // 2) Seed a real user feedback badcase
  store.addConversationEvent("t:1", "Rick", "user", "帮我看下第 5 题原题", t1);
  store.addConversationEvent("t:1", "agent", "assistant", "第 5 题大概是关于快速排序的复杂度", t1);
  store.addConversationEvent("t:1", "Rick", "user", "不对，你没读原文件就瞎编题面", null);
  const draft = feedback.captureFromThread("t:1", "不对，你没读原文件就瞎编题面");
  check("feedback draft captured", draft !== null && draft.id > 0);

  // 3) buildDreamPrompt renders both feedback drafts (with wrong reply) and tool errors
  const prompt = buildDreamPrompt({
    active: memory.active(),
    contested: memory.contested(),
    feedbackDrafts: feedback.drafts(),
    toolErrors,
    today: "2026-12-25",
  });
  check("dream prompt includes tool error section", prompt.includes("近期工具失败记录") && prompt.includes("mcp__fetch__fetch"));
  check("dream prompt includes wrong reply preview", prompt.includes("原错答") && prompt.includes("快速排序"));

  // 4) validateDreamOps guardrails for `lesson`
  const validated = validateDreamOps(
    [
      // Ungrounded (invented feedback ID & unobserved tool) -> MUST reject
      {
        op: "lesson",
        key: "fake_lesson",
        trigger: "写代码",
        anti_pattern: "随便猜测接口字段",
        strategy: "先看代码再写",
        evidence_feedback_ids: [9999],
        evidence_tool: "nonexistent_tool",
        reason: "无依据",
      },
      // Secret in lesson -> MUST reject
      {
        op: "lesson",
        key: "secret_lesson",
        trigger: "登录接口",
        anti_pattern: "直接打印 token sk-1234567890abcdef1234567890",
        strategy: "不要打印密钥",
        evidence_feedback_ids: [draft.id],
        reason: "含凭据",
      },
      // Valid lesson grounded by feedback ID
      {
        op: "lesson",
        key: "read_original_before_answer",
        trigger: "回答工作区题库或文档中的具体题号原题",
        anti_pattern: "凭记忆或上下文猜测原题内容",
        strategy: "必须先用 read 工具打开原文件核对原文再作答",
        importance: 5,
        evidence_feedback_ids: [draft.id],
        reason: "纠错显示凭记忆编造题面",
      },
      // Valid lesson grounded by failing tool name
      {
        op: "lesson",
        key: "lesson_fetch_spa_fallback",
        trigger: "抓取 SPA 动态渲染或前端控制台网页",
        anti_pattern: "只用 fetch 抓取返回空壳并直接判无内容",
        strategy: "改用 browser_open / browser_read 读取浏览器渲染后的正文",
        importance: 4,
        evidence_tool: "mcp__fetch__fetch",
        reason: "fetch 连续失败于 SPA 页面",
      },
      // Duplicate key in same run -> MUST reject
      {
        op: "lesson",
        key: "lesson_fetch_spa_fallback",
        trigger: "重复测试",
        anti_pattern: "重复提交同 key",
        strategy: "应该被拦截",
        evidence_tool: "mcp__fetch__fetch",
        reason: "重复 key",
      },
    ],
    {
      activeById: new Map(),
      contestedByKey: new Map(),
      maxOps: 10,
      feedbackIds: new Set([draft.id]),
      errorTools: new Set(["mcp__fetch__fetch"]),
      existingLessons: [],
    },
  );
  check("validateDreamOps accepts 2 grounded lessons and rejects 3 bad ones", validated.accepted.length === 2 && validated.rejected.length === 3, JSON.stringify(validated));
  check("lesson key auto-prefixed with lesson_", validated.accepted[0]?.op === "lesson" && validated.accepted[0].key === "lesson_read_original_before_answer");

  // 5) runDream works even with 0 declarative memories when feedback/toolErrors exist
  const planJson = JSON.stringify({
    summary: "从近期纠错与工具失败中提炼 2 条经验教训",
    ops: [
      {
        op: "lesson",
        key: "read_original_before_answer",
        trigger: "回答工作区题库或文档中的具体题号原题",
        anti_pattern: "凭记忆或上下文猜测原题内容",
        strategy: "必须先用 read 工具打开原文件核对原文再作答",
        importance: 5,
        evidence_feedback_ids: [draft.id],
        reason: "用户纠错要求先查原文件",
      },
      {
        op: "lesson",
        key: "lesson_fetch_spa_fallback",
        trigger: "抓取 SPA 动态渲染或前端控制台网页",
        anti_pattern: "只用 fetch 抓取返回空壳并直接判无内容",
        strategy: "改用 browser_open / browser_read 读取浏览器渲染后的正文",
        importance: 4,
        evidence_tool: "mcp__fetch__fetch",
        reason: "fetch 多次失败于 SPA",
      },
    ],
    insights: ["建议为动态页面默认配合 browser MCP"],
  });

  // 5a) Dry-run does not persist lessons
  const dryRes = await runDream(
    {
      memory,
      dreamStore,
      cfg: fakeCfg,
      feedbackDrafts: () => feedback.drafts(),
      toolErrors: () => store.recentToolErrors({ days: 7 }),
      complete: async () => planJson,
    },
    { trigger: "cli", dryRun: true, today: "2026-12-25" },
  );
  check("dry-run plans 2 lessons without writing DB", dryRes.status === "ok" && dryRes.applied.length === 2 && memory.activeLessons().length === 0);

  // 5b) Real run persists both lessons and updates dream_runs.lessons
  const realRes = await runDream(
    {
      memory,
      dreamStore,
      cfg: fakeCfg,
      feedbackDrafts: () => feedback.drafts(),
      toolErrors: () => store.recentToolErrors({ days: 7 }),
      complete: async () => planJson,
    },
    { trigger: "manual", dryRun: false, today: "2026-12-25" },
  );
  const activeLessons = memory.activeLessons();
  check("real run stores 2 active lessons", realRes.status === "ok" && activeLessons.length === 2, JSON.stringify(realRes));
  check("lessons are global and owned by agent", activeLessons.every((row) => row.subject === "agent" && row.thread === null && row.category === "lesson"));
  check("dream_runs audit row records lessons=2", dreamStore.lastSuccess()?.lessons === 2);

  const report = formatDreamReport(realRes);
  check("formatDreamReport mentions 沉淀教训", report.includes("沉淀教训"));
  const history = formatDreamHistory(dreamStore.recent(3));
  check("formatDreamHistory includes 教训2", history.includes("教训2"), history);

  const memoryMd = readFileSync(path.join(tmpDir, "memory", "MEMORY.md"), "utf8");
  check("MEMORY.md renders 教训（lesson） section", memoryMd.includes("## 教训（lesson）"));

  // 5c) Near-duplicate lesson with a different key is rejected by validateDreamOps
  const dupCheck = validateDreamOps(
    [
      {
        op: "lesson",
        key: "lesson_spa_dup_key",
        trigger: "抓取 SPA 动态渲染或前端控制台网页",
        anti_pattern: "只用 fetch 抓取返回空壳并直接判无内容",
        strategy: "改用 browser_open / browser_read 读取浏览器渲染后的正文",
        evidence_tool: "mcp__fetch__fetch",
        reason: "重复测试",
      },
    ],
    {
      activeById: new Map(memory.active().map((r) => [r.id, r])),
      contestedByKey: new Map(),
      maxOps: 10,
      errorTools: new Set(["mcp__fetch__fetch"]),
      existingLessons: activeLessons,
    },
  );
  check("near-duplicate lesson under new key rejected", dupCheck.accepted.length === 0 && dupCheck.rejected.length === 1);

  // 5d) Updating same key supersedes old lesson and preserves history
  const beforeSpa = activeLessons.find((r) => r.key === "lesson_fetch_spa_fallback");
  const updated = memory.recordLesson({
    key: "lesson_fetch_spa_fallback",
    content: formatLessonContent(
      "抓取 SPA 动态渲染或登录态页面",
      "只用 fetch 抓取空壳 HTML",
      "改用 browser_open 或 browser_read 并在必要时等待渲染完成",
    ),
    importance: 5,
    reason: "补充登录态场景",
    evidenceQuote: "tool:mcp__fetch__fetch",
  });
  check("same-key lesson update supersedes old row", updated.replacedId === beforeSpa.id && memory.byId(beforeSpa.id)?.status === "superseded" && memory.byId(beforeSpa.id)?.superseded_by === updated.id);

  // 6) Declarative contextBlock excludes lessons; lessonBlock matches on demand only
  memory.apply({ action: "create", category: "fact", key: "user_city", content: "常住杭州", importance: 4 });
  const declBlock = memory.contextBlock(1800, "t:1");
  check("contextBlock injects facts but NOT procedural lessons", declBlock.text.includes("常住杭州") && !declBlock.text.includes("[教训"));

  const smallTalk = memory.lessonBlock("今天杭州天气真不错呀，吃什么午饭");
  check("lessonBlock returns empty on unrelated small talk", smallTalk.ids.length === 0 && smallTalk.text === "", JSON.stringify(smallTalk));

  const spaMatch = memory.lessonBlock("帮我抓取这个 React SPA 动态渲染页面");
  check("lessonBlock retrieves SPA lesson on matching query", spaMatch.ids.includes(updated.id) && spaMatch.text.includes("browser_open"), JSON.stringify(spaMatch));

  const toolMatch = memory.lessonBlock("帮我看看这个链接", 600, { matchedTools: ["mcp__fetch__fetch"] });
  check("lessonBlock boosts lesson matching explicit routed tool", toolMatch.ids.includes(updated.id), JSON.stringify(toolMatch));

  const qMatch = memory.lessonBlock("题库里的第 8 题原题是什么？");
  check("lessonBlock retrieves file-check lesson on exam question", qMatch.text.includes("read 工具"), JSON.stringify(qMatch));

  feedback.close();
  dreamStore.close();
  memory.close();
  store.close();
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
