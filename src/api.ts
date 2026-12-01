import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { NoteStore, type Note } from "./fanout.ts";
import { FileLockStore } from "./file-lock.ts";
import { ProposalStore, describeMcpEntry } from "./proposal.ts";
import { buildSplitPrompt, parseSubtasks, runWithLimit, type ChildSpec } from "./subagent.ts";
import { buildSeedPrompt, buildSynthPrompt, formatFallbackDigest, orchestrate, parseSeeds } from "./orchestrate-run.ts";
import type { Role } from "./orchestrator.ts";
import { OrchestrationStore } from "./orchestrations.ts";
import { OutboundLog, outboundKey } from "./outbound.ts";
import { DB_PATH } from "./config.ts";

/**
 * Local control API.
 *
 * The agent reaches fan-out through an MCP server, which is a separate process from the runtime.
 * Rather than letting that server own a second scheduler (two owners of one queue is how you get
 * double-spawned children), it calls this API: one process decides what runs, how many at once,
 * and when to stop.
 *
 * Bound to 127.0.0.1 on purpose. It has no auth, because it must not be reachable from anywhere
 * except inside the container.
 *
 * Known limitation, stated rather than hidden: one fan-out at a time. The shared-note scope is a
 * process-wide variable, so two concurrent fan-outs would see each other's notes. The gate that
 * serialises tasks per thread makes this acceptable at single-user scale; a per-scope registry
 * is the fix when it stops being true.
 */
export type ControlDeps = {
  /** Run one child task and return its text. Index 0 is reserved for the split step. */
  runChild: (input: {
    prompt: string;
    thread: string;
    index: number;
    role?: Role;
    parentTaskId?: string;
    signal?: AbortSignal;
  }) => Promise<string>;
  /** Optional synthesizer turn to turn raw child results into a coherent user-facing report. */
  synthesize?: (input: { goal: string; prompt: string; thread: string; signal?: AbortSignal }) => Promise<string>;
  /** Workspace root where orchestration artifact blackboards (`runs/<runId>/`) are persisted. */
  workspace?: string;
  notes: NoteStore;
  maxChildren?: number;
  concurrency?: number;
  /** Thread the children belong to; also the parent task's thread. */
  defaultThread?: string;
  /** Deliver a proactive message to the user. Set by the channel adapter per incoming message. */
  sendText?: (text: string) => Promise<void>;
  /** Deliver a file from the workspace (image or document). */
  sendFile?: (path: string, caption?: string) => Promise<void>;
  /** Advisory path locks shared by fan-out children. */
  locks?: FileLockStore;
  /** Controlled self-modification: persona files and MCP server entries. */
  /** 记忆库 CRUD：走运行时，保证同一时刻只有一个写者。 */
  memory?: {
    create: (input: { key: string; content: string; category?: string; importance?: number; thread?: string | null }) => {
      id?: number | null;
      action?: string;
      status?: string;
      key?: string;
      reason?: string;
    };
    update: (input: { id: number; content?: string; importance?: number }) => boolean;
    remove: (input: { id: number }) => boolean;
    list: (input: { limit?: number; category?: string }) => Array<Record<string, unknown>>;
    get: (id: number) => Record<string, unknown> | undefined;
  };
  /** 出站幂等与发送记录；缺省时用默认库。 */
  outbound?: OutboundLog;
  /** 异步编排记录表；缺省时用默认库。 */
  orchestrations?: OrchestrationStore;
  /** 覆盖默认数据库路径（缺省走 PI_RT_DB ?? DB_PATH）。 */
  dbPath?: string;
  proposals?: ProposalStore;
  log?: (message: string) => void;
  /** Persist an orchestration event. Without this, a run leaves no trace after the console scrolls. */
  recordEvent?: (type: string, payload: unknown) => void;
  /** Called when an async orchestration finishes so the runtime can also persist the report into conversation history. */
  onOrchestrationReport?: (input: { runId: string; thread: string; text: string; status: "done" | "failed" | "stopped" }) => void;
};

export type ControlServer = {
  port: number;
  /** Bind the sender + reset the quota for the task that is starting. */
  setSession: (thread: string, sendText: (text: string) => Promise<void>, sendFile?: (path: string, caption?: string) => Promise<void>) => void;
  /** Abort an in-flight async orchestration (optionally scoped to one thread). */
  abortOrchestration: (thread?: string) => boolean;
  close: () => Promise<void>;
};

const MAX_BODY = 256 * 1024;

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("请求体过大");
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

function json(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(payload);
}

export function startControlServer(deps: ControlDeps, port = Number(process.env.PI_RT_API_PORT ?? 8899)): Promise<ControlServer> {
  const log = deps.log ?? (() => {});
  const maxChildren = Math.min(Math.max(deps.maxChildren ?? 4, 2), 6);
  const concurrency = Math.min(Math.max(deps.concurrency ?? Number(process.env.PI_RT_SPAWN_CONCURRENCY ?? 3), 1), 4);

  // Notes are scoped to the fan-out that is currently running. Single-user scale means one at a
  // time; the gate already serialises tasks per thread.
  let currentScope = "default";
  // A boolean here was a bug with teeth: if a child task hangs (or the caller gives up and retries),
  // the flag never clears and every later call answers "already running" forever. A lease with a
  // hard expiry turns that permanent deadlock into a bounded wait.
  // 异步编排的记录表：派发即返回，完成后按 chatId 汇报；进程重启也能续报。
  const defaultDbPath = deps.dbPath ?? process.env.PI_RT_DB ?? DB_PATH;
  const ownsOutbound = !deps.outbound;
  const outbound = deps.outbound ?? new OutboundLog(defaultDbPath);
  const ownsOrchestrations = !deps.orchestrations;
  const orchestrationRecords = deps.orchestrations ?? new OrchestrationStore(defaultDbPath);
  const MAX_RUN_MS = Number(process.env.PI_RT_ORCHESTRATE_MAX_MS ?? process.env.PI_RT_FANOUT_MAX_MS ?? 900_000);
  let runningSince: number | null = null;
  let activeRun: { id: string; thread: string; controller: AbortController } | null = null;
  const isRunning = () => runningSince !== null && Date.now() - runningSince < MAX_RUN_MS;

  // Proactive sends are quota-limited per task. `send` exists so a long task can report
  // progress; without a cap it becomes a second, unchosen reply stream — and the user has no
  // way to tell which message is the answer.
  const MAX_SENDS = Number(process.env.PI_RT_SEND_MAX ?? 3);
  const MAX_SEND_CHARS = Number(process.env.PI_RT_SEND_CHARS ?? 600);
  let sendCount = 0;
  let sendWindowThread = "";
  let sender: ((text: string) => Promise<void>) | null = null;
  let fileSender: ((path: string, caption?: string) => Promise<void>) | null = null;
  let sessionChatId = "default";
  const IMAGE_EXT = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"];
  // `.svg` is intentionally a *file*, not an image: chats do not render it, and pretending it is
  // an image hides that. It still needs to be sendable — diagrams and plots are often SVG.
  const FILE_EXT = [".pdf", ".txt", ".md", ".csv", ".json", ".zip", ".log", ".html", ".svg", ".yaml", ".yml"];
  const MAX_MEDIA_BYTES = Number(process.env.PI_RT_SEND_MAX_BYTES ?? 4 * 1024 * 1024);

  const server = createServer((request, response) => {
    const url = request.url ?? "/";
    void (async () => {
      try {
        if (request.method === "GET" && url === "/health") {
          json(response, 200, { ok: true, running: isRunning(), scope: currentScope, notes: deps.notes.read(currentScope).length });
          return;
        }

        if (request.method === "POST" && url === "/notes/read") {
          const notes = deps.notes.read(currentScope);
          if (notes.length === 0) {
            json(response, 200, { text: "（还没有共享便签）" });
            return;
          }
          const text = notes.map((note) => `- ${note.key}: ${note.value}（${note.by}）`).join("\n");
          json(response, 200, { text });
          return;
        }

        // The channel adapter registers the sender for the message it is currently answering,
        // and resets the quota. One sender at a time is correct here: tasks are serialised per
        // thread, and a proactive message must go to the conversation that asked for it.
        if (request.method === "POST" && url === "/send/session") {
          const body = await readJson(request);
          const thread = String(body.thread ?? "");
          if (!thread) {
            json(response, 400, { error: "thread 必填" });
            return;
          }
          sendWindowThread = thread;
          sendCount = 0;
          sender = deps.sendText ?? null;
          json(response, 200, { ok: Boolean(sender), thread });
          return;
        }

        if (request.method === "POST" && url === "/send") {
          const body = await readJson(request);
          const rawPath = String(body.path ?? "").trim();

          // A file send: the agent names a path, the runtime decides whether that path may leave
          // the container. Everything is confined to the workspace and to a size/type allowlist,
          // because a "send this file" tool with no rules is a data-exfiltration tool.
          if (rawPath) {
            if (!fileSender) {
              json(response, 409, { error: "当前通道不支持发送文件" });
              return;
            }
            if (sendCount >= MAX_SENDS) {
              json(response, 429, { error: `本次任务最多主动发送 ${MAX_SENDS} 条，已用完` });
              return;
            }
            // Compare by relative path, not by string prefix: on Windows the resolved path is
            // `C:\workspace\...`, so a prefix check against "/workspace/" rejects everything.
            const workspaceRoot = process.env.PI_RT_WORKSPACE ?? "/workspace";
            const resolved = path.resolve(workspaceRoot, rawPath);
            const relative = path.relative(workspaceRoot, resolved);
            if (relative.startsWith("..") || path.isAbsolute(relative)) {
              json(response, 403, { error: `只能发送 ${workspaceRoot} 里的文件` });
              return;
            }
            const ext = path.extname(resolved).toLowerCase();
            if (![...IMAGE_EXT, ...FILE_EXT].includes(ext)) {
              json(response, 400, { error: `不支持的文件类型 ${ext || "(无扩展名)"}` });
              return;
            }
            let size = 0;
            try {
              size = statSync(resolved).size;
            } catch {
              json(response, 404, { error: `文件不存在：${rawPath}` });
              return;
            }
            if (size > MAX_MEDIA_BYTES) {
              json(response, 413, { error: `文件过大（${size} 字节，上限 ${MAX_MEDIA_BYTES}）` });
              return;
            }
            // 同一文件在同一会话的重复投递（重试、重连补发、双 worker 竞争）只允许一次
            const fileHash = createHash("sha256").update(readFileSync(resolved)).digest("hex").slice(0, 32);
            const fileKey = outboundKey({ chatId: sessionChatId, kind: "file", fileHash });
            if (outbound.seenRecently(fileKey)) {
              json(response, 200, { ok: true, kind: "file", duplicate: true, bytes: size, remaining: MAX_SENDS - sendCount });
              return;
            }
            await fileSender(resolved, body.caption ? String(body.caption) : undefined);
            outbound.record({ key: fileKey, chatId: sessionChatId, kind: "file", preview: path.basename(resolved) });
            sendCount += 1;
            json(response, 200, { ok: true, kind: "file", bytes: size, remaining: MAX_SENDS - sendCount });
            return;
          }

          const text = String(body.text ?? "").trim();
          if (!text) {
            json(response, 400, { error: "text 或 path 必填" });
            return;
          }
          if (text.length > MAX_SEND_CHARS) {
            json(response, 400, { error: `消息过长（上限 ${MAX_SEND_CHARS} 字符），请只发结论` });
            return;
          }
          const target = body.thread ? String(body.thread) : sendWindowThread;
          if (target && target !== sendWindowThread) {
            json(response, 403, { error: "只能发往当前会话" });
            return;
          }
          if (!sender) {
            json(response, 409, { error: "没有可用的发送通道" });
            return;
          }
          if (sendCount >= MAX_SENDS) {
            // Refuse instead of silently dropping: the model should know it hit the cap.
            json(response, 429, { error: `本次任务最多主动发送 ${MAX_SENDS} 条，已用完` });
            return;
          }
          // 文本同样去重：重试或重连补发不该让用户看到两遍同样的话
          const textKey = outboundKey({ chatId: sessionChatId, kind: "text", text });
          if (outbound.seenRecently(textKey)) {
            json(response, 200, { ok: true, kind: "text", duplicate: true, remaining: MAX_SENDS - sendCount });
            return;
          }
          await sender(text);
          outbound.record({ key: textKey, chatId: sessionChatId, kind: "text", preview: text });
          sendCount += 1;
          json(response, 200, { ok: true, remaining: MAX_SENDS - sendCount });
          return;
        }

        // Self-modification requests: validate, store as pending, tell the user how to approve.
        // Nothing is applied here — the approval reply is what triggers `apply`.
        if (request.method === "POST" && url === "/proposal") {
          if (!deps.proposals) {
            json(response, 503, { error: "自改通道未启用" });
            return;
          }
          const body = await readJson(request);
          const thread = sendWindowThread || "default";
          const rationale = String(body.rationale ?? "").trim();
          if (!rationale) {
            json(response, 400, { error: "必须写理由（rationale），否则用户无法判断该不该批" });
            return;
          }

          const kind = String(body.kind ?? "persona");
          const requested =
            kind === "mcp"
              ? deps.proposals.requestMcp({
                  thread,
                  rationale,
                  server: {
                    name: String(body.name ?? ""),
                    command: String(body.command ?? ""),
                    args: Array.isArray(body.args) ? body.args.map(String) : undefined,
                    env: body.env && typeof body.env === "object" ? (body.env as Record<string, string>) : undefined,
                    exposure: body.exposure ? String(body.exposure) : undefined,
                    description: body.description ? String(body.description) : undefined,
                  },
                })
              : deps.proposals.request({
                  thread,
                  rationale,
                  path: String(body.path ?? ""),
                  content: String(body.content ?? ""),
                });

          if (!requested.ok) {
            json(response, 400, { error: requested.reason });
            return;
          }

          const proposal = requested.proposal;
          const isMcp = proposal.path.startsWith("mcp:");
          const what = isMcp ? `给自装上 MCP server「${proposal.path.slice(4)}」` : `修改 ${proposal.path}`;
          const messageParts = [`我想${what}。`, `理由：${proposal.rationale}`];

          // For an MCP server the approval decision is really "may this command run on every turn
          // from now on", so the command line is part of the message, not a detail behind it.
          if (isMcp) {
            const described = describeMcpEntry(proposal.after);
            messageParts.push(`要运行的命令：\`${described.commandLine}\``);
            if (described.downloads) {
              messageParts.push("⚠️ 这会从网络下载第三方代码并在容器里运行，能读到 /data 下的记忆库。");
            }
          }

          messageParts.push("回复「同意」我就改，回复「拒绝」保持原样（30 分钟内有效）。");
          const message = messageParts.join("\n");
          if (sender) await sender(message);
          json(response, 200, { ok: true, id: proposal.id, status: proposal.status, preview: message });
          return;
        }

        if (request.method === "POST" && (url === "/lock" || url === "/unlock" || url === "/locks")) {
          if (!deps.locks) {
            json(response, 503, { error: "锁服务未启用" });
            return;
          }
          const body = await readJson(request);
          if (url === "/locks") {
            json(response, 200, { locks: deps.locks.list() });
            return;
          }
          const owner = String(body.owner ?? "child");
          if (url === "/unlock") {
            json(response, 200, { released: deps.locks.release({ path: String(body.path ?? ""), owner }) });
            return;
          }
          const result = deps.locks.acquire({
            path: String(body.path ?? ""),
            owner,
            reason: body.reason ? String(body.reason) : null,
            ttlMinutes: body.ttlMinutes ? Number(body.ttlMinutes) : undefined,
          });
          if (!result.ok) {
            // 409 with the holder is the useful answer: the child can wait, or pick another file.
            json(response, 409, {
              error: `${result.heldBy.path} 已被 ${result.heldBy.owner} 锁定（到 ${result.heldBy.expiresAt}）`,
              heldBy: result.heldBy,
            });
            return;
          }
          json(response, 200, { ok: true, lock: result.lock });
          return;
        }

        if (request.method === "POST" && url === "/notes") {
          const body = await readJson(request);
          const key = String(body.key ?? "").trim();
          const value = String(body.value ?? "").trim();
          if (!key || !value) {
            json(response, 400, { error: "key 和 value 必填" });
            return;
          }
          deps.notes.write(currentScope, key, value, String(body.by ?? "child"));
          json(response, 200, { ok: true, scope: currentScope });
          return;
        }

        // Dynamic orchestration: the runtime decides task by task instead of splitting once.
        // Same session binding and quota as the orchestrate path, because both speak to the user.
        if (request.method === "POST" && url === "/memory") {
          if (!deps.memory) {
            json(response, 501, { error: "记忆 CRUD 未启用" });
            return;
          }
          const body = await readJson(request);
          const action = String(body.action ?? "");
          try {
            if (action === "create") {
              const key = String(body.key ?? "").trim();
              const content = String(body.content ?? "").trim();
              if (!key || !content) {
                json(response, 400, { error: "key 与 content 必填" });
                return;
              }
              const result = deps.memory.create({
                key,
                content,
                category: body.category ? String(body.category) : undefined,
                importance: body.importance === undefined ? undefined : Number(body.importance),
                thread: body.thread ? String(body.thread) : null,
              });
              json(response, 200, { ok: true, ...result });
              return;
            }
            if (action === "update") {
              const ok = deps.memory.update({
                id: Number(body.id),
                content: body.content === undefined ? undefined : String(body.content),
                importance: body.importance === undefined ? undefined : Number(body.importance),
              });
              json(response, ok ? 200 : 404, { ok });
              return;
            }
            if (action === "delete") {
              const ok = deps.memory.remove({ id: Number(body.id) });
              json(response, ok ? 200 : 404, { ok });
              return;
            }
            if (action === "get") {
              const row = deps.memory.get(Number(body.id));
              json(response, row ? 200 : 404, { ok: Boolean(row), row });
              return;
            }
            if (action === "list") {
              const rows = deps.memory.list({ limit: Number(body.limit ?? 20), category: body.category ? String(body.category) : undefined });
              json(response, 200, { ok: true, rows });
              return;
            }
            json(response, 400, { error: "action 必须是 create/update/delete/get/list" });
          } catch (error) {
            json(response, 500, { error: error instanceof Error ? error.message : String(error) });
          }
          return;
        }

        if (request.method === "POST" && url === "/orchestrate") {
          const body = await readJson(request);
          const goal = String(body.goal ?? "").trim();
          if (!goal) {
            json(response, 400, { error: "goal 必填" });
            return;
          }
          if (goal.length > 4_000) {
            json(response, 400, { error: "goal 过长（上限 4000 字符）" });
            return;
          }
          if (isRunning()) {
            json(response, 409, { error: "已有任务在跑，稍后再试" });
            return;
          }

          runningSince = Date.now();
          const thread = deps.defaultThread ?? "default";
          const count = Math.min(Math.max(Number(body.count ?? 3), 2), 5);

          // 派发即返回：模型不必等在 tool_result 上几分钟，用户也能继续说话。
          // PI_RT_ORCHESTRATE_ASYNC=0 回到同步实现（回滚开关）。
          if (process.env.PI_RT_ORCHESTRATE_ASYNC !== "0") {
            const runId = `orch_${Date.now().toString(36)}`;
            const targetThread = sendWindowThread || thread;
            const sep = targetThread.indexOf(":");
            const channel = sep > 0 ? targetThread.slice(0, sep) : "api";
            const chatId = sep > 0 ? targetThread.slice(sep + 1) : targetThread;
            // 派发时锁住当前会话的发送函数，避免后续其它会话调用 setSession 覆盖汇报目标。
            const reportSender = sender ?? deps.sendText ?? null;
            const runController = new AbortController();
            activeRun = { id: runId, thread: targetThread, controller: runController };
            orchestrationRecords.create({ id: runId, thread: targetThread, channel, chatId, goal });
            deps.recordEvent?.("orchestration_start", { runId, goal: goal.slice(0, 120), count });
            const deliverReport = async (text: string, status: "done" | "failed" | "stopped") => {
              try {
                deps.onOrchestrationReport?.({ runId, thread: targetThread, text, status });
              } catch {
                /* best-effort history write */
              }
              if (reportSender) {
                try {
                  await reportSender(text);
                } catch {
                  /* stream/channel may have closed; record stays in DB */
                }
              }
            };
            void (async () => {
              const runThread = `${targetThread}#${runId}`;
              const artifactDir = deps.workspace ? path.join(deps.workspace, "runs", runId) : undefined;
              try {
                const seedsOut = await deps.runChild({
                  prompt: buildSeedPrompt(goal, count),
                  thread: runThread,
                  index: 0,
                  signal: runController.signal,
                });
                if (runController.signal.aborted) {
                  orchestrationRecords.finish(runId, "stopped", { error: "用户要求停止" });
                  return;
                }
                const seeds = parseSeeds(seedsOut, count);
                if (seeds.length === 0) {
                  log(`orchestrate ${runId} parseSeeds empty; raw=${String(seedsOut ?? "").replace(/\s+/g, " ").slice(0, 240)}`);
                  orchestrationRecords.finish(runId, "failed", { error: "拆分失败：模型没有返回可用的初始任务列表" });
                  await deliverReport(`编排 ${runId} 拆分失败：模型没有返回可用的任务列表。`, "failed");
                  return;
                }
                const run = await orchestrate(
                  seeds,
                  {
                    log: (message) => log(message),
                    record: (type, payload) => {
                      log(`${type} ${JSON.stringify(payload).slice(0, 200)}`);
                      deps.recordEvent?.(type, payload);
                    },
                    runChild: async ({ prompt, thread: childThread, task, signal }) =>
                      deps.runChild({ prompt, thread: childThread, index: 1, role: task.role, signal }),
                  },
                  {
                    parentThread: runThread,
                    maxSteps: Number(body.maxSteps ?? 8),
                    // 预留动态追补（followUps）额度，避免初始种子一进来就把 maxTasks 占满。
                    maxTasks: Math.min(Math.max(count + 3, 4), 10),
                    concurrency: Number(body.concurrency ?? 2),
                    artifactDir,
                    signal: runController.signal,
                  },
                );
                if (runController.signal.aborted) {
                  orchestrationRecords.finish(runId, "stopped", { error: "用户要求停止" });
                  return;
                }
                const fallbackDigest = formatFallbackDigest(goal, run);
                let finalReport = fallbackDigest;
                if (deps.synthesize && run.results.length > 0) {
                  try {
                    const synthOut = await deps.synthesize({
                      goal,
                      prompt: buildSynthPrompt(goal, run),
                      thread: `${runThread}#synth`,
                      signal: runController.signal,
                    });
                    if (synthOut.trim()) finalReport = synthOut.trim();
                  } catch (synthError) {
                    if (runController.signal.aborted) {
                      orchestrationRecords.finish(runId, "stopped", { error: "用户要求停止" });
                      return;
                    }
                    log(`orchestrate ${runId} synth failed, fallback to digest: ${synthError instanceof Error ? synthError.message : String(synthError)}`);
                  }
                }
                if (artifactDir) {
                  try {
                    mkdirSync(artifactDir, { recursive: true });
                    writeFileSync(path.join(artifactDir, "REPORT.md"), `${finalReport}\n`, "utf8");
                  } catch {
                    /* artifact write is best-effort */
                  }
                }
                orchestrationRecords.finish(runId, "done", { summary: finalReport });
                deps.recordEvent?.("orchestration_done", {
                  runId,
                  done: run.summary.done,
                  total: run.summary.total,
                  synthesized: finalReport !== fallbackDigest,
                  artifactDir: artifactDir ?? null,
                });
                await deliverReport(finalReport, "done");
              } catch (error) {
                if (runController.signal.aborted) {
                  orchestrationRecords.finish(runId, "stopped", { error: "用户要求停止" });
                  return;
                }
                const message = error instanceof Error ? error.message : String(error);
                orchestrationRecords.finish(runId, "failed", { error: message });
                deps.recordEvent?.("orchestration_failed", { runId, error: message.slice(0, 200) });
                await deliverReport(`编排 ${runId} 失败：${message.slice(0, 200)}`, "failed");
              } finally {
                if (activeRun?.id === runId) activeRun = null;
                runningSince = null;
              }
            })();
            log(`orchestrate dispatched ${runId} count=${count}`);
            json(response, 202, { status: "dispatched", runId, count, hint: "跑完会主动汇报，不必等" });
            return;
          }
          try {
            const seedsOut = await deps.runChild({ prompt: buildSeedPrompt(goal, count), thread, index: 0 });
            const seeds = parseSeeds(seedsOut, count);
            if (seeds.length === 0) {
              json(response, 200, { digest: "拆分失败：模型没有返回可用的初始任务列表。", tasks: [] });
              return;
            }

            const run = await orchestrate(
              seeds,
              {
                log: (message) => log(message),
                record: (type, payload) => {
                  log(`${type} ${JSON.stringify(payload).slice(0, 200)}`);
                  deps.recordEvent?.(type, payload);
                },
                runChild: async ({ prompt, thread: childThread, task }) =>
                  deps.runChild({ prompt, thread: childThread, index: 1, role: task.role }),
              },
              {
                parentThread: thread,
                maxSteps: Number(body.maxSteps ?? 8),
                maxTasks: count,
                concurrency: Number(body.concurrency ?? 2),
              },
            );

            const digest = [
              `目标：${goal}`,
              "",
              `### 编排结果（${run.summary.done}/${run.summary.total} 完成，${run.summary.steps} 步，停止原因：${run.summary.stop}）`,
              ...run.results.map((item) => `\n#### ${item.title}\n${item.output.slice(0, 1_200)}`),
            ].join("\n");

            log(`orchestrate done ${run.summary.done}/${run.summary.total}`);
            json(response, 200, { digest, summary: run.summary, tasks: run.tasks.map((task) => ({ id: task.id, status: task.status, role: task.role })) });
          } catch (error) {
            json(response, 500, { error: error instanceof Error ? error.message : String(error) });
          } finally {
            runningSince = null;
          }
          return;
        }

        json(response, 404, { error: "not found" });
      } catch (error) {
        json(response, 500, { error: error instanceof Error ? error.message : String(error) });
      }
    })();
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const actual = (server.address() as { port: number }).port;
      resolve({
        port: actual,
        setSession: (thread, sendText, sendFile) => {
          sessionChatId = thread;
          sendWindowThread = thread;
          sendCount = 0;
          sender = sendText;
          fileSender = sendFile ?? null;
        },
        abortOrchestration: (thread) => {
          if (!activeRun) return false;
          if (thread && activeRun.thread !== thread) return false;
          const target = activeRun;
          activeRun = null;
          runningSince = null;
          orchestrationRecords.finish(target.id, "stopped", { error: "用户要求停止" });
          target.controller.abort(new Error("用户要求停止"));
          return true;
        },
        close: () =>
          new Promise<void>((done) =>
            server.close(() => {
              if (ownsOutbound) {
                try {
                  outbound.close();
                } catch {
                  /* already closed */
                }
              }
              if (ownsOrchestrations) {
                try {
                  orchestrationRecords.close();
                } catch {
                  /* already closed */
                }
              }
              done();
            }),
          ),
      });
    });
  });
}
