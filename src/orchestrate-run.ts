import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Orchestrator, route, type Role, type Task } from "./orchestrator.ts";

/**
 * Wire the scheduler to real execution.
 *
 * The scheduler knows *what* to run next; this module knows *how* to run it — one child per task,
 * on its own thread, with the existing task/event plumbing so every dispatch is auditable after
 * the fact. Keeping the two apart is why the scheduler is testable without a model: `runChild` is
 * injected here and mocked in tests.
 *
 * Thread naming matters: children get `<parent>#o<taskId>`, so their events cannot be mistaken for
 * the parent's, and their memory scope stays separate — the same isolation rule `fanout` uses.
 */
export type SeedTask = {
  id: string;
  title: string;
  prompt: string;
  deps?: string[];
  role?: Role;
};

export type OrchestrateDeps = {
  /** Run one child and return its text. Reject to trigger the scheduler's retry path. */
  runChild: (input: { prompt: string; thread: string; task: Task; signal?: AbortSignal }) => Promise<string>;
  /** Optional programmatic hook to propose follow-up tasks after a child completes. */
  planFollowUps?: (input: {
    task: Task;
    output: string;
    artifactPath?: string;
  }) => Promise<Array<Omit<Task, "status" | "attempts">>> | Array<Omit<Task, "status" | "attempts">>;
  log?: (message: string) => void;
  /** Records one event per scheduler decision, so a run can be replayed from the event log. */
  record?: (type: string, payload: Record<string, unknown>) => void;
};

export type OrchestrateResultItem = {
  id: string;
  title: string;
  role: Role;
  output: string;
  ok: boolean;
  error?: string;
  artifactPath?: string;
};

export type OrchestrateResult = {
  tasks: Task[];
  summary: ReturnType<Orchestrator["summary"]>;
  /** Completed task results, with optional artifact file paths for pass-by-reference synthesis. */
  results: OrchestrateResultItem[];
  /** Failed task records so the synthesizer can report missing pieces honestly. */
  failures: Array<{ id: string; title: string; role: Role; error: string }>;
  artifactDir?: string;
};

export type OrchestrateOptions = {
  parentThread: string;
  maxSteps?: number;
  maxTasks?: number;
  concurrency?: number;
  deadlineMs?: number;
  maxAttempts?: number;
  signal?: AbortSignal;
  /** When set, full child outputs are persisted to `<artifactDir>/<id>.md` (filesystem blackboard). */
  artifactDir?: string;
};

const FOLLOWUP_TOKEN = /<!--\s*followup:\s*(\{[\s\S]*?\})\s*-->/gi;

/**
 * Extract optional `<!--followup: {"id":"...","title":"...","prompt":"..."}-->` directives
 * emitted by a child task, stripping them from the visible output.
 */
export function parseFollowUps(
  text: string,
  parentTaskId: string,
): { cleaned: string; followUps: Array<Omit<Task, "status" | "attempts">> } {
  const followUps: Array<Omit<Task, "status" | "attempts">> = [];
  const cleaned = String(text ?? "").replace(FOLLOWUP_TOKEN, (_match, rawJson: string) => {
    try {
      const item = JSON.parse(rawJson);
      const prompt = String(item?.prompt ?? item?.task ?? item?.description ?? "").trim();
      if (!prompt) return "";
      const id =
        String(item?.id ?? `${parentTaskId}-f${followUps.length + 1}`)
          .trim()
          .replace(/[^\w-]/g, "-")
          .slice(0, 32) || `${parentTaskId}-f${followUps.length + 1}`;
      const title = String(item?.title ?? item?.name ?? id).trim().slice(0, 40) || id;
      const deps = Array.isArray(item?.deps) ? item.deps.map(String).filter(Boolean) : [parentTaskId];
      const role: Role = isRole(item?.role) ? item.role : route({ title, prompt });
      followUps.push({ id, title, prompt, role, deps });
    } catch {
      /* ignore malformed followup directive */
    }
    return "";
  });
  return { cleaned: cleaned.replace(/\n{3,}/g, "\n\n").trim(), followUps };
}

function isRole(value: unknown): value is Role {
  return value === "researcher" || value === "coder" || value === "writer" || value === "verifier" || value === "worker";
}

function safeFileName(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48) || "task";
}

function writeArtifact(artifactDir: string, task: Task, output: string): string {
  mkdirSync(artifactDir, { recursive: true });
  const file = path.join(artifactDir, `${safeFileName(task.id)}.md`);
  const content = [
    `# ${task.title}`,
    "",
    `- id: ${task.id}`,
    `- role: ${task.role}`,
    `- deps: ${task.deps.length > 0 ? task.deps.join(", ") : "(none)"}`,
    `- updated_at: ${new Date().toISOString()}`,
    "",
    output.trim(),
    "",
  ].join("\n");
  writeFileSync(file, content, "utf8");
  return file;
}

/**
 * Remove unknown dep ids, self-deps, and cycles so the DAG scheduler can never deadlock.
 */
export function sanitizeDeps(seeds: SeedTask[]): Array<SeedTask & { deps: string[] }> {
  const known = new Set(seeds.map((s) => s.id));
  const map = new Map<string, string[]>();
  for (const seed of seeds) {
    const filtered = (seed.deps ?? []).filter((dep) => dep !== seed.id && known.has(dep));
    map.set(seed.id, [...new Set(filtered)]);
  }

  // DFS cycle elimination: drop back-edges so every task becomes reachable.
  const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=visited
  const visit = (id: string) => {
    state.set(id, 1);
    const clean: string[] = [];
    for (const dep of map.get(id) ?? []) {
      const s = state.get(dep) ?? 0;
      if (s === 1) continue; // back-edge → cycle, drop it
      clean.push(dep);
      if (s === 0) visit(dep);
    }
    map.set(id, clean);
    state.set(id, 2);
  };
  for (const seed of seeds) {
    if ((state.get(seed.id) ?? 0) === 0) visit(seed.id);
  }

  return seeds.map((seed) => ({ ...seed, deps: map.get(seed.id) ?? [] }));
}

function buildDepContext(
  task: Task,
  byId: Map<string, Task>,
  artifacts: Map<string, string>,
): string {
  if (task.deps.length === 0) return task.prompt;
  const blocks: string[] = ["## 前置依赖任务结果"];
  for (const depId of task.deps) {
    const dep = byId.get(depId);
    if (!dep || dep.status !== "done") continue;
    const raw = (dep.result ?? "").trim();
    const preview = raw.length > 600 ? `${raw.slice(0, 600)}…（原文 ${raw.length} 字符）` : raw;
    const file = artifacts.get(depId);
    blocks.push(`### ${dep.title} (${dep.id} · ${dep.role})`);
    if (file) blocks.push(`完整产物文件：${file}（需要细节可直接 read 该文件）`);
    blocks.push(preview || "（无文本输出）");
    blocks.push("");
  }
  blocks.push("## 你的任务");
  blocks.push(task.prompt);
  return blocks.join("\n");
}

/** Run the loop to completion. Every wave is recorded; the loop always terminates by a bound. */
export async function orchestrate(
  seeds: SeedTask[],
  deps: OrchestrateDeps,
  options: OrchestrateOptions,
): Promise<OrchestrateResult> {
  const log = deps.log ?? (() => {});
  const record = deps.record ?? (() => {});
  const sanitized = sanitizeDeps(seeds);
  const artifacts = new Map<string, string>();

  const orchestrator = new Orchestrator(
    sanitized.map((seed) => ({
      id: seed.id,
      title: seed.title,
      prompt: seed.prompt,
      role: seed.role ?? route(seed),
      deps: seed.deps,
    })),
    {
      maxSteps: options.maxSteps,
      maxTasks: options.maxTasks,
      concurrency: options.concurrency,
      deadlineMs: options.deadlineMs,
      maxAttempts: options.maxAttempts,
    },
  );

  record("orchestrate_start", {
    seeds: sanitized.map((seed) => ({ id: seed.id, deps: seed.deps })),
    bounds: { maxSteps: options.maxSteps ?? 24, maxTasks: options.maxTasks ?? 12 },
  });

  while (!orchestrator.finished() && !options.signal?.aborted) {
    const byId = new Map(orchestrator.all.map((t) => [t.id, t]));
    const wave = await orchestrator.wave(async (task) => {
      if (options.signal?.aborted) throw new Error("aborted");
      const thread = `${options.parentThread}#o${task.id}`;
      log(`→ ${task.id}（${task.role}，第 ${task.attempts + 1} 次）`);
      record("orchestrate_dispatch", {
        id: task.id,
        role: task.role,
        deps: task.deps,
        thread,
        attempt: task.attempts + 1,
      });
      const prompt = buildDepContext(task, byId, artifacts);
      const rawOutput = await deps.runChild({ prompt, thread, task, signal: options.signal });
      const parsed = parseFollowUps(rawOutput, task.id);
      let artifactPath: string | undefined;
      if (options.artifactDir) {
        try {
          artifactPath = writeArtifact(options.artifactDir, task, parsed.cleaned);
          artifacts.set(task.id, artifactPath);
        } catch (error) {
          log(`产物写入失败 ${task.id}：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const extraFollowUps = deps.planFollowUps
        ? await deps.planFollowUps({ task, output: parsed.cleaned, artifactPath })
        : [];
      return { output: parsed.cleaned, followUps: [...parsed.followUps, ...extraFollowUps] };
    });

    if (wave.length === 0) break;

    for (const { task, followUps } of wave) {
      if (task.status === "done") {
        record("orchestrate_result", {
          id: task.id,
          role: task.role,
          chars: (task.result ?? "").length,
          artifactPath: artifacts.get(task.id) ?? null,
        });
        log(`✓ ${task.id}（${(task.result ?? "").length} 字符）`);
        if (followUps.length > 0) {
          record("orchestrate_followup", {
            from: task.id,
            added: followUps.map((f) => ({ id: f.id, role: f.role, deps: f.deps })),
          });
          log(`+ ${task.id} 追加 ${followUps.length} 个后续任务：${followUps.map((f) => f.id).join(", ")}`);
        }
      } else {
        record("orchestrate_error", { id: task.id, error: (task.error ?? "").slice(0, 300), attempts: task.attempts });
        log(`✗ ${task.id}：${task.error ?? "未知"}`);
      }
    }
  }

  const summary = orchestrator.summary();
  record("orchestrate_stop", { ...summary });

  return {
    tasks: orchestrator.all,
    summary,
    artifactDir: options.artifactDir,
    results: orchestrator.all
      .filter((task) => task.status === "done")
      .map((task) => ({
        id: task.id,
        title: task.title,
        role: task.role,
        output: task.result ?? "",
        ok: true,
        artifactPath: artifacts.get(task.id),
      })),
    failures: orchestrator.all
      .filter((task) => task.status === "failed")
      .map((task) => ({
        id: task.id,
        title: task.title,
        role: task.role,
        error: task.error ?? "未知错误",
      })),
  };
}

/** Deterministic fallback digest when model synthesis is disabled or fails. */
export function formatFallbackDigest(goal: string, run: OrchestrateResult): string {
  const lines = [
    `目标：${goal}`,
    "",
    `### 编排结果（${run.summary.done}/${run.summary.total} 完成，${run.summary.steps} 步，停止原因：${run.summary.stop}）`,
    ...run.results.map((item) => {
      const ref = item.artifactPath ? `\n（完整产物：${item.artifactPath}）` : "";
      return `\n#### ${item.title}（${item.role}）${ref}\n${item.output.slice(0, 1_200)}`;
    }),
  ];
  if (run.failures.length > 0) {
    lines.push("", "### 失败任务");
    for (const f of run.failures) lines.push(`- ${f.title} (${f.id}): ${f.error.slice(0, 200)}`);
  }
  return lines.join("\n");
}

/** Build the prompt for the final Synthesizer turn so the user gets a coherent report instead of raw concat. */
export function buildSynthPrompt(goal: string, run: OrchestrateResult): string {
  const sections: string[] = [
    "下面是后台多个子 Agent 执行完毕的结果，请综合整理成一份清晰、直接、去重后的最终汇报给用户。",
    "要求：",
    "1. 先给核心结论，再分要点展开，不要机械照抄每个子任务的原始输出；",
    "2. 如果不同子任务有冲突或分歧，明确指出来；如果有失败的子任务，坦诚说明缺失的部分；",
    "3. 如果某个子任务的预览被截断且你认为关键细节在产物文件里，可以用 read 工具读取对应完整产物文件；",
    "4. 不要调用 orchestrate 或任何写命令，直接输出最终汇报正文。",
    "",
    `## 原始目标\n${goal}`,
    "",
    `## 执行概览\n完成 ${run.summary.done}/${run.summary.total}，共 ${run.summary.steps} 步（停止原因：${run.summary.stop}）`,
  ];
  if (run.artifactDir) sections.push(`完整产物目录：${run.artifactDir}`);
  sections.push("", "## 子任务产出");
  for (const item of run.results) {
    const preview =
      item.output.length > 1_200
        ? `${item.output.slice(0, 1_200)}…（已截断，原文 ${item.output.length} 字符）`
        : item.output;
    sections.push(`\n### ${item.title}（id=${item.id} · 角色=${item.role}）`);
    if (item.artifactPath) sections.push(`完整产物：${item.artifactPath}`);
    sections.push(preview || "（无文本输出）");
  }
  if (run.failures.length > 0) {
    sections.push("", "## 失败的子任务");
    for (const f of run.failures) sections.push(`- ${f.title} (${f.id} · ${f.role})：${f.error.slice(0, 240)}`);
  }
  return sections.join("\n");
}

/**
 * Split one goal into a small DAG of seed tasks (independent tasks run in parallel; dependent tasks
 * declare `deps` so the scheduler runs them after their prerequisites).
 */
export function buildSeedPrompt(goal: string, count: number): string {
  return [
    `把下面这个目标拆成 ${count} 个结构清晰的子任务。`,
    "要求：",
    "1. 能独立并行的任务保持 deps 为空数组 []；若某个任务必须基于前置任务结果（如验证、对比汇总），在 deps 里填前置任务的 id；",
    "2. 每个任务描述要自足清晰，不要写含糊的「接上一步」；",
    "3. 不要调用任何工具，不要寒暄或解释，只输出严格 JSON：",
    `{"tasks":[{"id":"短英文标识","title":"短标题","prompt":"自足的任务描述","deps":[]}]}`,
    "",
    "目标：",
    goal,
  ].join("\n");
}

/** Extract candidate JSON slices: fenced blocks first, then balanced `{...}` / `[...]` spans. */
function jsonCandidates(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const inner = match[1]?.trim();
    if (inner) out.push(inner);
  }
  const stripped = text.replace(/```(?:json)?/gi, "").trim();
  if (stripped) out.push(stripped);

  // Scan balanced `{...}` and `[...]` substrings so leading `[1]` or prose braces do not poison JSON.parse.
  for (let i = 0; i < stripped.length; i++) {
    const open = stripped[i];
    if (open !== "{" && open !== "[") continue;
    const close = open === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < stripped.length; j++) {
      const ch = stripped[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === open) depth += 1;
      else if (ch === close) {
        depth -= 1;
        if (depth === 0) {
          out.push(stripped.slice(i, j + 1));
          break;
        }
      }
    }
  }
  return out;
}

function extractFromList(list: any[], count: number): SeedTask[] {
  const seen = new Set<string>();
  const seeds: SeedTask[] = [];
  for (const item of list.slice(0, count)) {
    const prompt =
      typeof item === "string"
        ? item.trim()
        : item && typeof item === "object"
          ? String(item.prompt ?? item.task ?? item.description ?? item.goal ?? item.content ?? item.instruction ?? "").trim()
          : "";
    if (!prompt) continue;
    let id =
      String((item && typeof item === "object" && item.id) || `t${seeds.length + 1}`)
        .trim()
        .replace(/[^\w-]/g, "-")
        .slice(0, 32) || `t${seeds.length + 1}`;
    while (seen.has(id)) id = `${id}-2`;
    seen.add(id);
    const title = String((item && typeof item === "object" && (item.title ?? item.name ?? item.label)) || id)
      .trim()
      .slice(0, 40);
    const deps =
      item && typeof item === "object" && Array.isArray(item.deps)
        ? item.deps.map((d: unknown) => String(d).trim()).filter(Boolean)
        : [];
    const role = item && typeof item === "object" && isRole(item.role) ? item.role : undefined;
    seeds.push({ id, title: title || id, prompt, deps, role });
  }
  return sanitizeDeps(seeds);
}

/** Recover seed tasks from a model reply. Duplicate ids are suffixed rather than dropped. */
export function parseSeeds(text: string, count: number): SeedTask[] {
  const raw = String(text ?? "").trim();
  if (!raw) return [];

  for (const candidate of jsonCandidates(raw)) {
    try {
      const parsed = JSON.parse(candidate);
      const found = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.tasks)
          ? parsed.tasks
          : Array.isArray(parsed?.subtasks)
            ? parsed.subtasks
            : Array.isArray(parsed?.steps)
              ? parsed.steps
              : Array.isArray(parsed?.items)
                ? parsed.items
                : null;
      if (found && found.length > 0) {
        const seeds = extractFromList(found, count);
        if (seeds.length > 0) return seeds;
      }
    } catch {
      /* try next candidate */
    }
  }
  return [];
}
