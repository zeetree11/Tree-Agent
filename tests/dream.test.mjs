import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { wantsDetail } from "../src/brevity.ts";
import {
  DreamStore,
  buildDreamPrompt,
  dreamConfigFromEnv,
  formatDreamHistory,
  formatDreamReport,
  isDreamCommand,
  parseDreamPlan,
  runDream,
  shouldDream,
  validateDreamOps,
} from "../src/dream.ts";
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

// 1) Slash command parsing + brevity exemption
{
  const runCmd = isDreamCommand("/dream");
  check("/dream -> run (non-dry-run)", runCmd?.kind === "run" && runCmd.dryRun === false);

  const previewCn = isDreamCommand("/dream 预览");
  check("/dream 预览 -> dry-run", previewCn?.kind === "run" && previewCn.dryRun === true);

  const previewFlag = isDreamCommand("/dream --dry-run");
  check("/dream --dry-run -> dry-run", previewFlag?.kind === "run" && previewFlag.dryRun === true);

  const statusCmd = isDreamCommand("/dream status");
  check("/dream status -> status", statusCmd?.kind === "status");

  const histCmd = isDreamCommand("/dream 历史");
  check("/dream 历史 -> status", histCmd?.kind === "status");

  check("ordinary message is not dream command", isDreamCommand("今天梦到写代码") === null);
  check("/dream bypasses brevity cap", wantsDetail("/dream") === true && wantsDetail("/dream 预览") === true);
}

// 2) Dual-threshold AutoDream gate
{
  const cfg = dreamConfigFromEnv({});
  check("default config enabled & 24h", cfg.enabled === true && cfg.intervalHours === 24 && cfg.minNewMemories === 5);

  const off = shouldDream({
    config: dreamConfigFromEnv({ PI_RT_DREAM: "0" }),
    lastRunAt: null,
    activeCount: 20,
    newCount: 20,
    busyCount: 0,
  });
  check("PI_RT_DREAM=0 disables auto dream", off.due === false);

  const busy = shouldDream({ config: cfg, lastRunAt: null, activeCount: 10, newCount: 10, busyCount: 1 });
  check("busy threads defer auto dream", busy.due === false);

  const tooSmall = shouldDream({ config: cfg, lastRunAt: null, activeCount: 3, newCount: 3, busyCount: 0 });
  check("below minActive defers auto dream", tooSmall.due === false);

  const firstRun = shouldDream({ config: cfg, lastRunAt: null, activeCount: 8, newCount: 8, busyCount: 0 });
  check("first run due once minActive met", firstRun.due === true);

  const nowMs = Date.parse("2026-12-01T12:00:00Z");
  const cooling = shouldDream({
    config: cfg,
    lastRunAt: "2026-12-01T00:00:00Z", // 12h ago
    activeCount: 15,
    newCount: 10,
    busyCount: 0,
    nowMs,
  });
  check("cooldown blocks auto dream before intervalHours", cooling.due === false);

  const lowNew = shouldDream({
    config: cfg,
    lastRunAt: "2026-11-29T00:00:00Z", // 60h ago
    activeCount: 15,
    newCount: 2,
    busyCount: 0,
    nowMs,
  });
  check("low newCount blocks auto dream even after interval", lowNew.due === false);

  const ready = shouldDream({
    config: cfg,
    lastRunAt: "2026-11-29T00:00:00Z",
    activeCount: 15,
    newCount: 6,
    busyCount: 0,
    nowMs,
  });
  check("both interval & newCount met -> due", ready.due === true);
}

// 3) Robust JSON plan parsing
{
  const fenced = "好的，整理如下：\n```json\n{\"summary\":\"合并1条\",\"ops\":[{\"op\":\"retire\",\"target_id\":3,\"reason\":\"过期\"}],\"insights\":[\"建议定期归档\"]}\n```";
  const parsed = parseDreamPlan(fenced);
  check("parseDreamPlan handles fenced + prose JSON", parsed !== null && parsed.ops.length === 1 && parsed.insights.length === 1);

  const bad = parseDreamPlan("这里没有任何 JSON");
  check("parseDreamPlan returns null on non-JSON", bad === null);
}

// 4) Validation guardrails + end-to-end SQLite consolidation (dry-run + real run + mutex)
const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-rt-dream-"));
try {
  const memory = new MemoryStore(tmpDir, "Rick");
  const dreamStore = new DreamStore(tmpDir);

  const r1 = memory.apply({ action: "create", category: "fact", key: "fav_coffee_1", content: "平时习惯喝美式咖啡，不加糖", importance: 3 });
  const r2 = memory.apply({ action: "create", category: "fact", key: "fav_coffee_2", content: "喝咖啡只点冰美式且不要糖浆", importance: 3 });
  const r3 = memory.apply({ action: "create", category: "fact", key: "zhangsan_coffee", content: "只喝美式咖啡不加糖", importance: 3, targetType: "named_member", targetName: "张三" });
  const r4 = memory.apply({ action: "create", category: "event", key: "trip_shanghai", content: "下周五要去上海出差", importance: 3 });
  const r5 = memory.apply({ action: "create", category: "event", key: "old_meeting", content: "2025年3月参加旧项目启动会", importance: 2 });
  const r6 = memory.apply({ action: "create", category: "fact", key: "cold_detail", content: "曾经试用过某冷门终端配色", importance: 4 });
  // Create a contested pair on `user_editor`
  const c1 = memory.apply({ action: "create", category: "fact", key: "user_editor", content: "主力编辑器是 VS Code", importance: 3 });
  const c2 = memory.apply({ action: "contest", category: "fact", key: "user_editor", content: "主力编辑器是 Neovim", importance: 3, targetFactId: c1.id });

  // Attach a dummy embedding on r1 to verify merge clears stale embedding when content changes
  memory.setEmbedding(r1.id, new Float32Array([0.1, 0.2, 0.3, 0.4]), "test-embed");
  check("pre-merge embedding is present", memory.embeddingStats().embedded === 1);

  // Unit-check validateDreamOps guardrails directly
  const activeById = new Map(memory.active().map((row) => [row.id, row]));
  const contestedByKey = new Map([["user_editor", memory.contested()]]);
  const validated = validateDreamOps(
    [
      // Cross-subject merge MUST be rejected
      { op: "merge", keep_id: r1.id, drop_ids: [r3.id], content: "喝美式", reason: "跨主体尝试" },
      // Secret leak MUST be rejected
      { op: "rewrite", target_id: r4.id, content: "密钥是 sk-1234567890abcdef1234567890", reason: "测试凭据" },
      // Valid merge
      { op: "merge", keep_id: r1.id, drop_ids: [r2.id], content: "喝咖啡只点美式（不加糖）", importance: 4, reason: "同主体语义重复" },
      // Double-touching r1 in same run MUST be rejected
      { op: "reweight", target_id: r1.id, importance: 5, reason: "重复触碰同一ID" },
      // Unknown ID MUST be rejected
      { op: "retire", target_id: 99999, reason: "编造ID" },
    ],
    { activeById, contestedByKey, maxOps: 10 },
  );
  check("validateDreamOps accepts valid op and rejects 4 unsafe ops", validated.accepted.length === 1 && validated.rejected.length === 4, JSON.stringify(validated.rejected));

  // Verify prompt contains dates, ids, and subjects
  const prompt = buildDreamPrompt({ active: memory.active(), contested: memory.contested(), today: "2026-12-01" });
  check("buildDreamPrompt includes today & contested section", prompt.includes("2026-12-01") && prompt.includes("争议记忆"));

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
    limits: { maxAttempts: 1, retryBaseMs: 100, maxRetryMs: 1000, maxConcurrent: 1, minIntervalMs: 0, dailyTokens: 0, taskTokens: 0 },
  };

  const mockPlanJson = JSON.stringify({
    summary: "合并1组重复、归一化1条日期、清理1条过期、降权1条冷记忆、裁决1组争议",
    ops: [
      { op: "merge", keep_id: r1.id, drop_ids: [r2.id], content: "习惯喝美式咖啡，不加糖", importance: 4, reason: "同主体重复咖啡偏好" },
      { op: "rewrite", target_id: r4.id, content: "2026-12-04 去上海出差", reason: "相对时间转绝对日期" },
      { op: "retire", target_id: r5.id, reason: "2025年旧会议已过期" },
      { op: "reweight", target_id: r6.id, importance: 2, reason: "长期未使用降权" },
      { op: "resolve", key: "user_editor", keep_id: c2.id, reason: "较新的编辑器记录胜出" },
    ],
    insights: ["张三与 Rick 的咖啡记忆已严格隔离"],
  });

  // 4a) Dry-run leaves DB intact and does not advance lastSuccess()
  const dryRes = await runDream(
    { memory, dreamStore, cfg: fakeCfg, complete: async () => mockPlanJson },
    { trigger: "cli", dryRun: true, today: "2026-12-01" },
  );
  check("dry-run succeeds with 5 planned ops", dryRes.status === "ok" && dryRes.dryRun === true && dryRes.applied.length === 5);
  check("dry-run leaves r2 active and r5 active", memory.byId(r2.id)?.status === "active" && memory.byId(r5.id)?.status === "active");
  check("dry-run does not advance lastSuccess()", dreamStore.lastSuccess() === null);

  // 4b) Real run mutates atomically, preserves history, clears stale embedding, records audit row
  const realRes = await runDream(
    { memory, dreamStore, cfg: fakeCfg, complete: async () => mockPlanJson },
    { trigger: "manual", dryRun: false, today: "2026-12-01" },
  );
  check("real run succeeds with 5 applied ops", realRes.status === "ok" && realRes.applied.filter((a) => a.applied).length === 5);
  check("merge updated r1 & superseded r2 with pointer", memory.byId(r1.id)?.content === "习惯喝美式咖啡，不加糖" && memory.byId(r1.id)?.importance === 4 && memory.byId(r2.id)?.status === "superseded" && memory.byId(r2.id)?.superseded_by === r1.id);
  check("merge cleared stale embedding on r1", memory.embeddingStats().embedded === 0);
  check("rewrite normalized date on r4", memory.byId(r4.id)?.content === "2026-12-04 去上海出差");
  check("retire invalidated r5 without deleting", memory.byId(r5.id)?.status === "invalidated");
  check("reweight adjusted r6 importance to 2", memory.byId(r6.id)?.importance === 2);
  check("resolve activated c2 and superseded c1", memory.byId(c2.id)?.status === "active" && memory.byId(c1.id)?.status === "superseded");
  check("lastSuccess() recorded real run", dreamStore.lastSuccess()?.id === realRes.runId);

  const report = formatDreamReport(realRes);
  check("formatDreamReport renders readable summary", report.includes("Dream 记忆整理完成") && report.includes("合并") && report.includes("观察与建议"));

  const historyText = formatDreamHistory(dreamStore.recent(5), { due: false, reason: "冷却中" });
  check("formatDreamHistory includes runs & gate", historyText.includes("冷却中") && historyText.includes(`#${realRes.runId}`));

  // 4c) Cross-process mutex prevents overlapping runs
  const lockId = dreamStore.tryStart("auto", false, 5);
  check("tryStart acquires lock", lockId !== null);
  const blocked = await runDream(
    { memory, dreamStore, cfg: fakeCfg, complete: async () => { throw new Error("should not call model"); } },
    { trigger: "manual", dryRun: false },
  );
  check("overlapping dream run is skipped via DB lock", blocked.status === "skipped" && blocked.skipReason === "并发锁占用");
  dreamStore.finish(lockId, { status: "skipped", summary: "test release" });

  // 4d) Malformed model output fails gracefully without corrupting state
  const badRes = await runDream(
    { memory, dreamStore, cfg: fakeCfg, complete: async () => "sorry I cannot output JSON" },
    { trigger: "auto", dryRun: false },
  );
  check("malformed model output marks run failed cleanly", badRes.status === "failed" && badRes.runId !== null);

  dreamStore.close();
  memory.close();
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}

// 5) Empty memory bank skips without calling model
const emptyDir = mkdtempSync(path.join(os.tmpdir(), "pi-rt-dream-empty-"));
try {
  const memory = new MemoryStore(emptyDir, "Rick");
  const dreamStore = new DreamStore(emptyDir);
  let called = false;
  const res = await runDream(
    {
      memory,
      dreamStore,
      cfg: { dataDir: emptyDir, workspace: emptyDir },
      complete: async () => {
        called = true;
        return "{}";
      },
    },
    { trigger: "cli", dryRun: false },
  );
  check("empty memory bank skips without LLM call", res.status === "skipped" && called === false);
  dreamStore.close();
  memory.close();
} finally {
  rmSync(emptyDir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
