import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startControlServer } from "../src/api.ts";
import { Store } from "../src/db.ts";
import { NoteStore } from "../src/fanout.ts";
import { MemoryStore } from "../src/memory.ts";
import { OrchestrationStore } from "../src/orchestrations.ts";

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Invoke one tool call against mcp/spawn-server.mjs over JSON-RPC stdio. */
function callSpawnMcp(apiUrl, toolName, args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve("mcp/spawn-server.mjs")], {
      env: { ...process.env, PI_RT_API: apiUrl, ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buffer = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("mcp timeout"));
    }, 8_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) {
          const msg = JSON.parse(line);
          if (msg.id === 2) {
            clearTimeout(timer);
            child.kill();
            resolve(msg.result);
            return;
          }
        }
        idx = buffer.indexOf("\n");
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: toolName, arguments: args } }) + "\n",
    );
  });
}

const dir = mkdtempSync(path.join(tmpdir(), "pi-api-orch-"));
const dbPath = path.join(dir, "runtime.db");
const notes = new NoteStore(dir);
const memory = new MemoryStore(dir, "Rick");

let failNextChild = false;
let releaseChild = null;
let lastChildSignal = null;
let synthMode = "off"; // "off" | "ok" | "fail"
const seenRoles = [];
const reports = [];

const control = await startControlServer(
  {
    notes,
    dbPath,
    workspace: dir,
    defaultThread: "orchestrate",
    onOrchestrationReport: (entry) => reports.push(entry),
    synthesize: async ({ goal, prompt }) => {
      if (synthMode === "fail") throw new Error("synth-down");
      if (synthMode === "ok") return `【综合结论】针对「${goal}」已汇总完成（参考 ${prompt.length} 字）`;
      return "";
    },
    memory: {
      create: ({ key, content, category, importance, thread }) =>
        memory.apply({
          action: "create",
          targetType: "self",
          category: category ?? "fact",
          key,
          content,
          importance: importance ?? 3,
          thread: thread ?? null,
        }),
      update: () => false,
      remove: () => false,
      list: () => [],
      get: () => undefined,
    },
    runChild: async ({ index, prompt, role, signal }) => {
      lastChildSignal = signal ?? null;
      if (index > 0 && role) seenRoles.push(role);
      if (signal?.aborted) throw new Error("aborted");
      if (failNextChild) throw new Error("boom");
      if (index === 0) {
        return JSON.stringify({
          tasks: [
            { id: "a", title: "调研 A", prompt: "分析 A" },
            { id: "b", title: "调研 B", prompt: "分析 B" },
          ],
        });
      }
      if (releaseChild) {
        await new Promise((resolve, reject) => {
          const prev = releaseChild;
          releaseChild = null;
          const onAbort = () => reject(new Error("aborted"));
          signal?.addEventListener("abort", onAbort, { once: true });
          prev(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          });
        });
      }
      return `结果：${prompt}`;
    },
  },
  0,
);

const baseUrl = `http://127.0.0.1:${control.port}`;

try {
  // 1. 通过真实 MCP spawn-server 派发异步编排：必须返回非空字符串（含 runId 与立即结束提示）
  const deliveredA = [];
  const deliveredB = [];
  control.setSession("feishu:oc_chat_a", async (text) => {
    deliveredA.push(text);
  });

  let unblock = null;
  releaseChild = (resolve) => {
    unblock = resolve;
  };

  const mcpRes = await callSpawnMcp(baseUrl, "orchestrate", { goal: "对比两个方案", count: 2 });
  const mcpText = mcpRes?.content?.[0]?.text;
  check(
    "spawn-server returns valid non-empty async receipt text",
    mcpRes?.isError === false && typeof mcpText === "string" && mcpText.includes("orch_") && mcpText.includes("已派发"),
    JSON.stringify(mcpRes),
  );
  const runIdMatch = String(mcpText ?? "").match(/orch_[a-z0-9]+/i);
  const runId1 = runIdMatch ? runIdMatch[0] : "";

  // 子 agent 深度保护：DEPTH=1 时 MCP 工具直接拒绝递归编排
  const nestedRes = await callSpawnMcp(baseUrl, "orchestrate", { goal: "嵌套", count: 2 }, { PI_RT_FANOUT_DEPTH: "1" });
  check("spawn-server blocks nested orchestrate at depth 1", nestedRes?.isError === true, JSON.stringify(nestedRes));

  // 在编排执行期间切换到另一个会话
  control.setSession("qq:group:999", async (text) => {
    deliveredB.push(text);
  });

  // 并发期间再派发应返回 409
  const resBusy = await fetch(`${baseUrl}/orchestrate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ goal: "第二个任务", count: 2 }),
  });
  check("concurrent dispatch rejected with 409", resBusy.status === 409, String(resBusy.status));

  // 等待子任务挂起并放行
  for (let i = 0; i < 40 && !unblock; i++) await sleep(20);
  if (unblock) unblock();

  // 等待后台编排完成并释放租约
  for (let i = 0; i < 60 && deliveredA.length === 0; i++) await sleep(25);
  check("digest delivered to originating session", deliveredA.length === 1 && deliveredA[0].includes("编排结果"), JSON.stringify(deliveredA));
  check("other session did not receive digest", deliveredB.length === 0, JSON.stringify(deliveredB));
  check(
    "onOrchestrationReport persisted digest for originating thread",
    reports.some((r) => r.runId === runId1 && r.thread === "feishu:oc_chat_a" && r.status === "done"),
    JSON.stringify(reports),
  );

  // 等待 finally 释放 runningSince
  let health = { running: true };
  for (let i = 0; i < 40 && health.running; i++) {
    health = await (await fetch(`${baseUrl}/health`)).json();
    if (health.running) await sleep(20);
  }
  check("running lease released after async completion", health.running === false, JSON.stringify(health));

  // 检查 orchestrations 表记录了真实 thread / channel / chat_id
  const orchStore = new OrchestrationStore(dbPath);
  const row1 = orchStore.get(runId1);
  check(
    "orchestration record stores originating channel and chatId",
    row1?.thread === "feishu:oc_chat_a" && row1?.channel === "feishu" && row1?.chat_id === "oc_chat_a" && row1?.status === "done",
    JSON.stringify(row1),
  );

  // 2. 失败路径同样通过 session sender 汇报并释放租约，允许下一次编排
  failNextChild = true;
  const res2 = await fetch(`${baseUrl}/orchestrate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ goal: "会失败的任务", count: 2 }),
  });
  const body2 = await res2.json();
  check("second dispatch accepted immediately after first finished", res2.status === 202, `${res2.status} ${JSON.stringify(body2)}`);

  for (let i = 0; i < 60 && deliveredB.length === 0; i++) await sleep(25);
  check("failure notice delivered via session sender", deliveredB.length === 1 && deliveredB[0].includes("boom"), JSON.stringify(deliveredB));

  health = { running: true };
  for (let i = 0; i < 40 && health.running; i++) {
    health = await (await fetch(`${baseUrl}/health`)).json();
    if (health.running) await sleep(20);
  }
  check("running lease released after async failure", health.running === false, JSON.stringify(health));

  const row2 = orchStore.get(body2.runId);
  check("failed orchestration recorded as failed", row2?.status === "failed" && row2?.error?.includes("boom"), JSON.stringify(row2));

  // 3. 用户说「停」能按线程中断正在跑的异步编排，并立刻释放租约
  failNextChild = false;
  let unblock3 = null;
  releaseChild = (resolve) => {
    unblock3 = resolve;
  };
  control.setSession("feishu:oc_stop", async () => {});
  const res3 = await fetch(`${baseUrl}/orchestrate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ goal: "可中断任务", count: 2 }),
  });
  const body3 = await res3.json();
  for (let i = 0; i < 40 && !unblock3; i++) await sleep(20);

  check("abortOrchestration ignores unrelated thread", control.abortOrchestration("feishu:other") === false);
  check("abortOrchestration stops matching thread", control.abortOrchestration("feishu:oc_stop") === true);
  check("child AbortSignal aborted", lastChildSignal?.aborted === true);
  const row3 = orchStore.get(body3.runId);
  check("stopped orchestration recorded as stopped", row3?.status === "stopped", JSON.stringify(row3));
  const healthAfterStop = await (await fetch(`${baseUrl}/health`)).json();
  check("running lease released immediately on abort", healthAfterStop.running === false, JSON.stringify(healthAfterStop));
  orchStore.close();

  // 4. /memory create 使用 targetType: "self" 时正确落库为 agent 主体
  const memRes = await fetch(`${baseUrl}/memory`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "create", key: "agent_rule_demo", content: "先查文档再给结论", category: "fact" }),
  });
  const memBody = await memRes.json();
  const saved = memBody.id ? memory.byId(memBody.id) : undefined;
  check(
    "memory create persists target_type=self and subject=agent",
    memRes.status === 200 && saved?.target_type === "self" && saved?.subject === "agent",
    JSON.stringify({ memBody, saved }),
  );

  // 5. Store.markRunning + claimNext 按 thread 排除忙碌线程，避免误抢正在跑的任务
  const taskStore = new Store(dbPath);
  const tActive = taskStore.createTask("正在跑", dir, "feishu:busy_thread");
  taskStore.markRunning(tActive);
  const tQueuedBusy = taskStore.createTask("排队中", dir, "feishu:busy_thread");
  const tQueuedIdle = taskStore.createTask("空闲线程", dir, "feishu:idle_thread");
  const claimed1 = taskStore.claimNext(new Set(), new Set(["feishu:busy_thread"]));
  check("claimNext skips busy thread and running task", claimed1?.id === tQueuedIdle, JSON.stringify(claimed1));
  const claimed2 = taskStore.claimNext(new Set(), new Set());
  check("claimNext claims queued task once thread is no longer busy", claimed2?.id === tQueuedBusy, JSON.stringify(claimed2));
  taskStore.close();

  // 6. 模型 Synthesizer + 文件黑板落盘（runs/<runId>/<id>.md + REPORT.md）+ 角色传递 + 汇总失败优雅降级
  const synthDelivered = [];
  synthMode = "ok";
  control.setSession("feishu:oc_synth", async (text) => synthDelivered.push(text));
  const resSynth = await fetch(`${baseUrl}/orchestrate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ goal: "综合分析", count: 2 }),
  });
  const bodySynth = await resSynth.json();
  for (let i = 0; i < 60 && synthDelivered.length === 0; i++) await sleep(25);
  check("synthesized report delivered instead of raw digest", synthDelivered[0]?.includes("【综合结论】"), JSON.stringify(synthDelivered));
  const reportFile = path.join(dir, "runs", bodySynth.runId, "REPORT.md");
  const taskFileA = path.join(dir, "runs", bodySynth.runId, "a.md");
  check("blackboard writes per-task artifact and REPORT.md", existsSync(taskFileA) && existsSync(reportFile));
  check("REPORT.md contains synthesized summary", existsSync(reportFile) && readFileSync(reportFile, "utf8").includes("【综合结论】"));
  check("roles forwarded to runChild", seenRoles.includes("researcher"), JSON.stringify(seenRoles));

  // 等待租约释放后验证 synthesizer 抛错时降级回 digest
  for (let i = 0; i < 40; i++) {
    const h = await (await fetch(`${baseUrl}/health`)).json();
    if (!h.running) break;
    await sleep(20);
  }
  const fallbackDelivered = [];
  synthMode = "fail";
  control.setSession("feishu:oc_fallback", async (text) => fallbackDelivered.push(text));
  await fetch(`${baseUrl}/orchestrate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ goal: "降级验证", count: 2 }),
  });
  for (let i = 0; i < 60 && fallbackDelivered.length === 0; i++) await sleep(25);
  check("synth failure gracefully falls back to digest", fallbackDelivered[0]?.includes("编排结果"), JSON.stringify(fallbackDelivered));
} finally {
  await control.close();
  memory.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail === 0 ? 0 : 1);
