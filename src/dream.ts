import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { PI_CLI, piArgs, piEnv } from "./config.ts";
import type { RuntimeConfig } from "./config.ts";
import type { ToolErrorSample } from "./db.ts";
import type { FeedbackRow } from "./feedback.ts";
import { similarity } from "./memory.ts";
import type { MemoryRow, MemoryStore } from "./memory.ts";
import { PiRpc } from "./rpc.ts";
import { detectSecret } from "./secrets.ts";
import type { ShortStateRow } from "./short-state.ts";

/**
 * Offline memory consolidation ("Agent Dream").
 *
 * `distill.ts` handles fast, per-thread extraction from raw conversation events. Over weeks of
 * real use, active memories still accumulate cross-key duplicates, stale relative dates
 * ("next Friday"), expired one-off events, and cold low-value rows that crowd the prompt budget.
 *
 * Dream runs asynchronously during idle periods (or via CLI / `/dream`) with a global view of
 * the memory bank:
 *   1. Orient      — snapshot active + contested memories, recent badcase drafts & high-use short state.
 *   2. Consolidate — ask an isolated, tool-less model call for a bounded JSON consolidation plan.
 *   3. Validate    — enforce ID allowlists, same-subject isolation, secret guard, single-touch lock,
 *                    and per-run operation caps before touching SQLite.
 *   4. Apply       — mutate atomically via `MemoryStore` (never hard-deleting; keeping superseded /
 *                    invalidated chains intact) and record an audit row in `dream_runs`.
 */

export type DreamTrigger = "auto" | "manual" | "cli";
export type DreamRunStatus = "running" | "ok" | "skipped" | "failed";

export type DreamMergeOp = {
  op: "merge";
  keep_id: number;
  drop_ids: number[];
  content: string;
  importance?: number;
  reason: string;
};

export type DreamRewriteOp = {
  op: "rewrite";
  target_id: number;
  content: string;
  importance?: number;
  reason: string;
};

export type DreamRetireOp = {
  op: "retire";
  target_id: number;
  reason: string;
};

export type DreamReweightOp = {
  op: "reweight";
  target_id: number;
  importance: number;
  reason: string;
};

export type DreamResolveOp = {
  op: "resolve";
  key: string;
  keep_id: number;
  reason: string;
};

export type DreamLessonOp = {
  op: "lesson";
  key: string;
  trigger: string;
  anti_pattern: string;
  strategy: string;
  importance?: number;
  evidence_feedback_ids?: number[];
  evidence_tool?: string;
  reason: string;
};

export type DreamOp =
  | DreamMergeOp
  | DreamRewriteOp
  | DreamRetireOp
  | DreamReweightOp
  | DreamResolveOp
  | DreamLessonOp;

/** Canonical single-line format for procedural lesson memories. */
export function formatLessonContent(trigger: string, antiPattern: string, strategy: string): string {
  const clean = (s: string) => s.replace(/\s+/g, " ").trim();
  return `[场景] ${clean(trigger)}｜[反模式] ${clean(antiPattern)}｜[策略] ${clean(strategy)}`;
}

export type DreamPlan = {
  summary: string;
  ops: DreamOp[];
  insights: string[];
};

export type DreamConfig = {
  /** Master switch for automatic idle dream passes. Manual `/dream` and CLI always work. */
  enabled: boolean;
  /** Minimum hours elapsed since the last successful non-dry-run dream. */
  intervalHours: number;
  /** Minimum new/updated memories since the last dream before auto-dream fires again. */
  minNewMemories: number;
  /** Do not waste an auto-dream call when the active+contested bank is smaller than this. */
  minActive: number;
  /** Hard safety cap on mutations per dream pass so a rogue response cannot wipe memory. */
  maxOpsPerRun: number;
};

export type DreamRunRow = {
  id: number;
  trigger: DreamTrigger;
  dryRun: boolean;
  status: DreamRunStatus;
  memoriesIn: number;
  merged: number;
  rewritten: number;
  retired: number;
  reweighted: number;
  resolved: number;
  lessons: number;
  rejected: number;
  summary: string | null;
  planJson: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
};

export type DreamAppliedOp = {
  op: DreamOp;
  applied: boolean;
  detail: string;
};

export type DreamResult = {
  runId: number | null;
  trigger: DreamTrigger;
  dryRun: boolean;
  status: "ok" | "skipped" | "failed";
  memoriesIn: number;
  applied: DreamAppliedOp[];
  rejected: Array<{ op: unknown; why: string }>;
  summary: string;
  insights: string[];
  skipReason?: string;
  error?: string;
};

export type DreamCommand =
  | { kind: "run"; dryRun: boolean }
  | { kind: "status" };

const nowIso = (): string => new Date().toISOString();

export function dreamConfigFromEnv(env: Record<string, string | undefined> = process.env): DreamConfig {
  const rawEnabled = String(env.PI_RT_DREAM ?? "true").trim().toLowerCase();
  const enabled = rawEnabled !== "false" && rawEnabled !== "0" && rawEnabled !== "off";
  const num = (value: string | undefined, fallback: number, min: number) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
  };
  return {
    enabled,
    intervalHours: num(env.PI_RT_DREAM_INTERVAL_HOURS, 24, 1),
    minNewMemories: num(env.PI_RT_DREAM_MIN_NEW_MEMORIES, 5, 1),
    minActive: num(env.PI_RT_DREAM_MIN_ACTIVE, 5, 1),
    maxOpsPerRun: num(env.PI_RT_DREAM_MAX_OPS, 20, 1),
  };
}

/**
 * Parse IM slash commands for manual dream control:
 * - `/dream`                          → run consolidation
 * - `/dream --dry-run` / `/dream 预览` → preview only (no DB writes)
 * - `/dream status` / `/dream 历史`    → inspect recent dream runs
 */
export function isDreamCommand(text: string): DreamCommand | null {
  const trimmed = String(text ?? "").trim();
  const match = /^\/dream(?:\s+(.*))?$/i.exec(trimmed);
  if (!match) return null;
  const arg = (match[1] ?? "").trim().toLowerCase();
  if (!arg) return { kind: "run", dryRun: false };
  if (/^(status|history|log|状态|历史)$/.test(arg)) return { kind: "status" };
  if (/^(--dry-run|dry-run|dryrun|preview|预览)$/.test(arg)) return { kind: "run", dryRun: true };
  return null;
}

/**
 * AutoDream dual-threshold gate:
 * requires enough elapsed time AND enough new/updated memories (and zero active user turns).
 */
export function shouldDream(input: {
  config: DreamConfig;
  lastRunAt: string | null;
  activeCount: number;
  newCount: number;
  busyCount: number;
  nowMs?: number;
}): { due: boolean; reason: string } {
  const { config, lastRunAt, activeCount, newCount, busyCount } = input;
  const nowMs = input.nowMs ?? Date.now();

  if (!config.enabled) return { due: false, reason: "自动整理已关闭（PI_RT_DREAM=0）" };
  if (busyCount > 0) return { due: false, reason: `当前有 ${busyCount} 个活跃对话，延后整理` };
  if (activeCount < config.minActive) {
    return { due: false, reason: `记忆量不足（${activeCount}/${config.minActive} 条）` };
  }

  if (!lastRunAt) {
    return { due: true, reason: `首次整理就绪（当前 ${activeCount} 条记忆）` };
  }

  const lastMs = Date.parse(lastRunAt);
  const elapsedHours = Number.isFinite(lastMs) ? (nowMs - lastMs) / 3_600_000 : Infinity;
  if (elapsedHours < config.intervalHours) {
    const left = Math.max(0.1, config.intervalHours - elapsedHours);
    return { due: false, reason: `冷却中（距下次整理约 ${left.toFixed(1)} 小时）` };
  }

  if (newCount < config.minNewMemories) {
    return { due: false, reason: `新增记忆不足（${newCount}/${config.minNewMemories} 条）` };
  }

  return {
    due: true,
    reason: `距上次 ${elapsedHours.toFixed(1)}h 且新增 ${newCount} 条记忆，达到整理阈值`,
  };
}

/** Persistent audit trail and cross-process mutex for dream runs (`dream_runs` in runtime.db). */
export class DreamStore {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    this.db = new DatabaseSync(path.join(dataDir, "runtime.db"));
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS dream_runs (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        trigger     TEXT NOT NULL,
        dry_run     INTEGER NOT NULL DEFAULT 0,
        status      TEXT NOT NULL,
        memories_in INTEGER NOT NULL DEFAULT 0,
        merged      INTEGER NOT NULL DEFAULT 0,
        rewritten   INTEGER NOT NULL DEFAULT 0,
        retired     INTEGER NOT NULL DEFAULT 0,
        reweighted  INTEGER NOT NULL DEFAULT 0,
        resolved    INTEGER NOT NULL DEFAULT 0,
        lessons     INTEGER NOT NULL DEFAULT 0,
        rejected    INTEGER NOT NULL DEFAULT 0,
        summary     TEXT,
        plan_json   TEXT,
        error       TEXT,
        started_at  TEXT NOT NULL,
        finished_at TEXT
      );
    `);
    this.ensureColumn("dream_runs", "lessons", "INTEGER NOT NULL DEFAULT 0");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_dream_status ON dream_runs(status, started_at);");
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name);
    if (!columns.includes(column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  /**
   * Claim a dream run slot atomically across processes (e.g. Feishu + QQ sharing runtime.db).
   * Returns the new run id, or `null` if another fresh dream run is already in progress.
   */
  tryStart(trigger: DreamTrigger, dryRun: boolean, memoriesIn: number, staleMinutes = 15): number | null {
    const ts = nowIso();
    const staleCutoff = new Date(Date.now() - staleMinutes * 60_000).toISOString();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Recover crashed runs so a killed container never locks out future dreams permanently.
      this.db
        .prepare(
          "UPDATE dream_runs SET status = 'failed', error = '进程中断或超时', finished_at = ? WHERE status = 'running' AND started_at < ?",
        )
        .run(ts, staleCutoff);

      const running = this.db
        .prepare("SELECT id FROM dream_runs WHERE status = 'running' LIMIT 1")
        .get() as { id: number } | undefined;
      if (running) {
        this.db.exec("ROLLBACK");
        return null;
      }

      const result = this.db
        .prepare(
          `INSERT INTO dream_runs (trigger, dry_run, status, memories_in, started_at)
           VALUES (?, ?, 'running', ?, ?)`,
        )
        .run(trigger, dryRun ? 1 : 0, memoriesIn, ts);
      const id = Number(result.lastInsertRowid);
      this.db.exec("COMMIT");
      return id;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  finish(
    id: number,
    update: {
      status: Exclude<DreamRunStatus, "running">;
      merged?: number;
      rewritten?: number;
      retired?: number;
      reweighted?: number;
      resolved?: number;
      lessons?: number;
      rejected?: number;
      summary?: string | null;
      planJson?: string | null;
      error?: string | null;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE dream_runs
            SET status = ?,
                merged = ?,
                rewritten = ?,
                retired = ?,
                reweighted = ?,
                resolved = ?,
                lessons = ?,
                rejected = ?,
                summary = ?,
                plan_json = ?,
                error = ?,
                finished_at = ?
          WHERE id = ?`,
      )
      .run(
        update.status,
        update.merged ?? 0,
        update.rewritten ?? 0,
        update.retired ?? 0,
        update.reweighted ?? 0,
        update.resolved ?? 0,
        update.lessons ?? 0,
        update.rejected ?? 0,
        update.summary ?? null,
        update.planJson ?? null,
        update.error ?? null,
        nowIso(),
        id,
      );
  }

  lastSuccess(): DreamRunRow | null {
    const row = this.db
      .prepare("SELECT * FROM dream_runs WHERE status = 'ok' AND dry_run = 0 ORDER BY id DESC LIMIT 1")
      .get() as Record<string, unknown> | undefined;
    return row ? toDreamRunRow(row) : null;
  }

  recent(limit = 10): DreamRunRow[] {
    const rows = this.db
      .prepare("SELECT * FROM dream_runs ORDER BY id DESC LIMIT ?")
      .all(Math.max(1, Math.min(50, limit))) as Array<Record<string, unknown>>;
    return rows.map(toDreamRunRow);
  }

  close(): void {
    this.db.close();
  }
}

function toDreamRunRow(row: Record<string, unknown>): DreamRunRow {
  return {
    id: Number(row.id),
    trigger: String(row.trigger) as DreamTrigger,
    dryRun: Boolean(row.dry_run),
    status: String(row.status) as DreamRunStatus,
    memoriesIn: Number(row.memories_in ?? 0),
    merged: Number(row.merged ?? 0),
    rewritten: Number(row.rewritten ?? 0),
    retired: Number(row.retired ?? 0),
    reweighted: Number(row.reweighted ?? 0),
    resolved: Number(row.resolved ?? 0),
    lessons: Number(row.lessons ?? 0),
    rejected: Number(row.rejected ?? 0),
    summary: row.summary == null ? null : String(row.summary),
    planJson: row.plan_json == null ? null : String(row.plan_json),
    error: row.error == null ? null : String(row.error),
    startedAt: String(row.started_at),
    finishedAt: row.finished_at == null ? null : String(row.finished_at),
  };
}

const DREAM_SYSTEM_PROMPT = `你是个人 Agent 的离线记忆巩固引擎（Dream Consolidator）。
现在系统处于空闲时段，请你以全局视角审视全部已有记忆、近期纠错与工具失败记录，做「去重合并、时间归一化、过期清理、冷记忆降权、冲突裁决、反模式/策略教训提炼」。

# 严格原则（宁缺毋滥）
1. 只能操作下方列出的真实 ID，禁止编造 ID，也禁止编造原记忆里没有的新事实。
2. 禁止跨主体合并：merge 里的 keep_id 和所有 drop_ids 必须属于同一个 subject（例如不能把 Rick 和 member:张三 的记忆合在一起）。
3. 同一条记忆 ID 在本次方案里最多出现一次，避免前后矛盾。
4. 严禁写入任何密码、API Key、Token 等凭据。
5. 如果记忆库已经很干净且无新教训可提炼，ops 请直接返回空数组 []，不要为了凑数强行改动。
6. 提炼 lesson（反模式与策略）必须有真实依据：每条 lesson 必须引用下方列出的真实纠错编号 evidence_feedback_ids 或真实失败工具名 evidence_tool，禁止凭空编造教训；若已有类似 lesson 记忆，请用 rewrite 改写旧 ID，而不是新建重复 key。

# 允许的 6 种操作（op）
1. merge — 合并跨 key 的语义重复/碎片记忆（同 subject）：
   {"op":"merge","keep_id":12,"drop_ids":[19,25],"content":"合并后的精炼表述（≤60汉字）","importance":4,"reason":"三条都表达同一偏好"}
2. rewrite — 修正相对时间或精简冗长表述（例：依据 created_at 把"下周五开会"写成"2026-12-04 开会"）：
   {"op":"rewrite","target_id":8,"content":"改写后的自包含表述（≤60汉字）","importance":3,"reason":"相对时间转绝对日期"}
3. retire — 作废明显过期的一次性事件或已被更新事实取代的过时条目（不是物理删除，仅标 invalidated）：
   {"op":"retire","target_id":31,"reason":"2026-01 的一次性行程早已结束"}
4. reweight — 调整重要度（1-5）：长期未命中(used=0 且超过 30 天)的低价值条目降权，或核心长期原则提权：
   {"op":"reweight","target_id":15,"importance":2,"reason":"冷门细节降权"}
5. resolve — 仅当「争议记忆」已有更明确或更新的证据可判定胜出项时裁决：
   {"op":"resolve","key":"user_editor","keep_id":42,"reason":"较新且更具体的记录"}
6. lesson — 从「近期用户纠错」或「近期工具失败记录」中提炼可复用的反模式与应对策略（供后续相似任务按需注入）：
   {"op":"lesson","key":"lesson_fetch_spa_fallback","trigger":"抓取 SPA 动态渲染或需登录页面","anti_pattern":"直接用 fetch 抓取空壳 HTML 并误判页面无内容","strategy":"优先切到 browser_open/browser_read 读取渲染后正文","importance":4,"evidence_tool":"mcp__fetch__fetch","evidence_feedback_ids":[3],"reason":"纠错#3 与 fetch 失败均因动态渲染"}

# 输出格式
只输出一个合法 JSON 对象，不要解释、不要 markdown 代码块：
{
  "summary": "一句话总结本次整理结论",
  "ops": [],
  "insights": ["可选：从近期纠错或高频短期状态中观察到的1-2条建议，供主人参考"]
}`;

export function buildDreamPrompt(input: {
  active: MemoryRow[];
  contested: MemoryRow[];
  feedbackDrafts?: FeedbackRow[];
  toolErrors?: ToolErrorSample[];
  shortStates?: ShortStateRow[];
  today?: string;
  maxChars?: number;
  maxOps?: number;
}): string {
  const today = input.today ?? nowIso().slice(0, 10);
  const maxChars = input.maxChars ?? 14_000;
  const maxOps = input.maxOps ?? 20;

  const formatRow = (row: MemoryRow): string => {
    const created = row.created_at.slice(0, 10);
    const updated = row.updated_at.slice(0, 10);
    const lastUsed = row.last_used_at ? row.last_used_at.slice(0, 10) : "never";
    return `[ID:${row.id} | subject:${row.subject} | ${row.category} | key:${row.key} | imp:${row.importance} | used:${row.use_count} | created:${created} | updated:${updated} | last_used:${lastUsed}] ${row.content}`;
  };

  const activeLines: string[] = [];
  let used = 0;
  for (const row of input.active) {
    const line = formatRow(row);
    if (used + line.length > maxChars) break;
    activeLines.push(line);
    used += line.length + 1;
  }

  const contestedLines = input.contested.map(formatRow);

  const sections: string[] = [
    DREAM_SYSTEM_PROMPT,
    "",
    `# 当前日期：${today}（单次最多输出 ${maxOps} 条 ops）`,
    "",
    `# 活跃记忆（共 ${input.active.length} 条，展示 ${activeLines.length} 条）`,
    activeLines.length > 0 ? activeLines.join("\n") : "（无）",
  ];

  if (contestedLines.length > 0) {
    sections.push("", `# 争议记忆（${contestedLines.length} 条，仅在有把握时 resolve）`, contestedLines.join("\n"));
  }

  const drafts = (input.feedbackDrafts ?? []).slice(0, 8);
  if (drafts.length > 0) {
    sections.push(
      "",
      "# 近期用户纠错草稿（可据此提炼 lesson 或 insights，禁止编造未出现的问题）",
      ...drafts.map(
        (row) =>
          `- #${row.id} 纠错：「${row.correction.slice(0, 100)}」｜原问：「${row.userText.slice(0, 60)}」｜原错答：「${row.agentReply.replace(/\s+/g, " ").slice(0, 80)}」`,
      ),
    );
  }

  const toolErrors = (input.toolErrors ?? []).slice(0, 8);
  if (toolErrors.length > 0) {
    sections.push(
      "",
      "# 近期工具失败记录（可据此提炼 lesson，必须引用真实工具名）",
      ...toolErrors.map((err) => {
        const parts = [`工具=${err.tool}`, `失败次数=${err.count}`];
        if (err.sampleTaskPrompt) parts.push(`任务=「${err.sampleTaskPrompt.slice(0, 60)}」`);
        if (err.sampleArgs) parts.push(`参数=${err.sampleArgs.slice(0, 80)}`);
        if (err.sampleError) parts.push(`报错=${err.sampleError.slice(0, 100)}`);
        return `- ${parts.join("｜")}`;
      }),
    );
  }

  const hotStates = (input.shortStates ?? []).filter((row) => row.use_count >= 2).slice(0, 8);
  if (hotStates.length > 0) {
    sections.push(
      "",
      "# 高频短期状态（只读参考，若适合晋升长期记忆可在 insights 里提示）",
      ...hotStates.map((row) => `- ${row.key} = ${row.value.slice(0, 80)} (used=${row.use_count})`),
    );
  }

  return sections.join("\n");
}

/** Parse a model reply into a DreamPlan, tolerating prose wrappers and code fences. */
export function parseDreamPlan(raw: string): DreamPlan | null {
  const cleaned = String(raw ?? "")
    .replace(/```(?:json)?/gi, "")
    .replace(/```/g, "")
    .trim();
  if (!cleaned) return null;

  const tryObject = (candidate: string): DreamPlan | null => {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray(parsed.ops)) {
        return {
          summary: typeof parsed.summary === "string" ? parsed.summary.trim() : "",
          ops: parsed.ops,
          insights: Array.isArray(parsed.insights)
            ? parsed.insights.filter((item: unknown): item is string => typeof item === "string" && item.trim().length > 0).map((s: string) => s.trim()).slice(0, 5)
            : [],
        };
      }
      if (Array.isArray(parsed)) {
        return { summary: "", ops: parsed, insights: [] };
      }
    } catch {
      return null;
    }
    return null;
  };

  // Direct parse first
  const direct = tryObject(cleaned);
  if (direct) return direct;

  // Scan balanced `{...}` candidates from the text
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < cleaned.length; j++) {
      const ch = cleaned[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          const parsed = tryObject(cleaned.slice(i, j + 1));
          if (parsed) return parsed;
          break;
        }
      }
    }
  }

  return null;
}

/** Validate raw model ops against the live snapshot before any DB write happens. */
export function validateDreamOps(
  rawOps: unknown[],
  context: {
    activeById: Map<number, MemoryRow>;
    contestedByKey: Map<string, MemoryRow[]>;
    maxOps: number;
    feedbackIds?: Set<number>;
    errorTools?: Set<string>;
    existingLessons?: MemoryRow[];
    maxLessons?: number;
  },
): { accepted: DreamOp[]; rejected: Array<{ op: unknown; why: string }> } {
  const accepted: DreamOp[] = [];
  const rejected: Array<{ op: unknown; why: string }> = [];
  const touchedIds = new Set<number>();
  const touchedKeys = new Set<string>();
  const touchedLessonKeys = new Set<string>();
  const maxLessons = Math.max(1, context.maxLessons ?? 5);
  let lessonCount = 0;

  for (const raw of rawOps) {
    if (accepted.length >= context.maxOps) {
      rejected.push({ op: raw, why: `超出单次整理上限（${context.maxOps}）` });
      continue;
    }
    if (!raw || typeof raw !== "object") {
      rejected.push({ op: raw, why: "操作项不是对象" });
      continue;
    }
    const item = raw as Record<string, unknown>;
    const opType = String(item.op ?? "").trim();
    const reason = typeof item.reason === "string" && item.reason.trim() ? item.reason.trim().slice(0, 120) : "Dream 离线整理";

    if (opType === "merge") {
      const keepId = Number(item.keep_id);
      const dropIds = Array.isArray(item.drop_ids)
        ? [...new Set(item.drop_ids.map((v) => Number(v)).filter((v) => Number.isInteger(v)))]
        : [];
      const content = typeof item.content === "string" ? item.content.trim() : "";
      const keep = context.activeById.get(keepId);
      if (!Number.isInteger(keepId) || !keep) {
        rejected.push({ op: raw, why: `merge keep_id #${item.keep_id} 不存在或非活跃` });
        continue;
      }
      if (dropIds.length === 0 || dropIds.includes(keepId)) {
        rejected.push({ op: raw, why: "merge drop_ids 为空或包含 keep_id" });
        continue;
      }
      if (content.length < 2 || content.length > 160) {
        rejected.push({ op: raw, why: "merge content 为空或超过 160 字符" });
        continue;
      }
      if (detectSecret(content).sensitive) {
        rejected.push({ op: raw, why: "merge content 疑似包含凭据，已拦截" });
        continue;
      }
      const allIds = [keepId, ...dropIds];
      if (allIds.some((id) => touchedIds.has(id))) {
        rejected.push({ op: raw, why: "merge 包含本轮已处理过的记忆 ID" });
        continue;
      }
      let badDrop: string | null = null;
      for (const dropId of dropIds) {
        const dropRow = context.activeById.get(dropId);
        if (!dropRow) {
          badDrop = `drop_id #${dropId} 不存在或非活跃`;
          break;
        }
        if (dropRow.subject !== keep.subject) {
          badDrop = `禁止跨主体合并（#${keepId} ${keep.subject} vs #${dropId} ${dropRow.subject}）`;
          break;
        }
      }
      if (badDrop) {
        rejected.push({ op: raw, why: badDrop });
        continue;
      }
      const importance =
        typeof item.importance === "number" && Number.isFinite(item.importance)
          ? Math.max(1, Math.min(5, Math.round(item.importance)))
          : undefined;
      for (const id of allIds) touchedIds.add(id);
      accepted.push({ op: "merge", keep_id: keepId, drop_ids: dropIds, content, importance, reason });
      continue;
    }

    if (opType === "rewrite") {
      const targetId = Number(item.target_id);
      const target = context.activeById.get(targetId);
      const content = typeof item.content === "string" ? item.content.trim() : "";
      if (!Number.isInteger(targetId) || !target) {
        rejected.push({ op: raw, why: `rewrite target_id #${item.target_id} 不存在或非活跃` });
        continue;
      }
      if (touchedIds.has(targetId)) {
        rejected.push({ op: raw, why: `rewrite target_id #${targetId} 本轮已被其他操作处理` });
        continue;
      }
      if (content.length < 2 || content.length > 160) {
        rejected.push({ op: raw, why: "rewrite content 为空或超过 160 字符" });
        continue;
      }
      if (detectSecret(content).sensitive) {
        rejected.push({ op: raw, why: "rewrite content 疑似包含凭据，已拦截" });
        continue;
      }
      const importance =
        typeof item.importance === "number" && Number.isFinite(item.importance)
          ? Math.max(1, Math.min(5, Math.round(item.importance)))
          : undefined;
      if (content === target.content && (importance === undefined || importance === target.importance)) {
        rejected.push({ op: raw, why: `rewrite #${targetId} 与原文无实质变化` });
        continue;
      }
      touchedIds.add(targetId);
      accepted.push({ op: "rewrite", target_id: targetId, content, importance, reason });
      continue;
    }

    if (opType === "retire") {
      const targetId = Number(item.target_id);
      const target = context.activeById.get(targetId);
      if (!Number.isInteger(targetId) || !target) {
        rejected.push({ op: raw, why: `retire target_id #${item.target_id} 不存在或非活跃` });
        continue;
      }
      if (touchedIds.has(targetId)) {
        rejected.push({ op: raw, why: `retire target_id #${targetId} 本轮已被其他操作处理` });
        continue;
      }
      touchedIds.add(targetId);
      accepted.push({ op: "retire", target_id: targetId, reason });
      continue;
    }

    if (opType === "reweight") {
      const targetId = Number(item.target_id);
      const target = context.activeById.get(targetId);
      const importance = Number(item.importance);
      if (!Number.isInteger(targetId) || !target) {
        rejected.push({ op: raw, why: `reweight target_id #${item.target_id} 不存在或非活跃` });
        continue;
      }
      if (touchedIds.has(targetId)) {
        rejected.push({ op: raw, why: `reweight target_id #${targetId} 本轮已被其他操作处理` });
        continue;
      }
      if (!Number.isFinite(importance) || importance < 1 || importance > 5) {
        rejected.push({ op: raw, why: `reweight importance 非法: ${item.importance}` });
        continue;
      }
      const rounded = Math.round(importance);
      if (rounded === target.importance) {
        rejected.push({ op: raw, why: `reweight #${targetId} 重要度未变化（仍为 ${rounded}）` });
        continue;
      }
      touchedIds.add(targetId);
      accepted.push({ op: "reweight", target_id: targetId, importance: rounded, reason });
      continue;
    }

    if (opType === "resolve") {
      const key = typeof item.key === "string" ? item.key.trim().toLowerCase() : "";
      const keepId = Number(item.keep_id);
      const group = context.contestedByKey.get(key);
      if (!key || !group || group.length === 0) {
        rejected.push({ op: raw, why: `resolve key "${key}" 没有待裁决的争议记忆` });
        continue;
      }
      if (touchedKeys.has(key)) {
        rejected.push({ op: raw, why: `resolve key "${key}" 本轮已处理` });
        continue;
      }
      if (!Number.isInteger(keepId) || !group.some((row) => row.id === keepId)) {
        rejected.push({ op: raw, why: `resolve keep_id #${item.keep_id} 不在 ${key} 的争议行中` });
        continue;
      }
      touchedKeys.add(key);
      accepted.push({ op: "resolve", key, keep_id: keepId, reason });
      continue;
    }

    if (opType === "lesson") {
      if (lessonCount >= maxLessons) {
        rejected.push({ op: raw, why: `单次 lesson 提炼已达上限（${maxLessons}）` });
        continue;
      }
      const rawKey = typeof item.key === "string" ? item.key.trim().toLowerCase() : "";
      const normalizedKey = rawKey.replace(/[^a-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "");
      const key = normalizedKey ? (normalizedKey.startsWith("lesson_") ? normalizedKey : `lesson_${normalizedKey}`) : "";
      const trigger = typeof item.trigger === "string" ? item.trigger.trim() : "";
      const antiPattern = typeof item.anti_pattern === "string" ? item.anti_pattern.trim() : "";
      const strategy = typeof item.strategy === "string" ? item.strategy.trim() : "";

      if (!key || key.length < 9 || key.length > 64) {
        rejected.push({ op: raw, why: `lesson key 非法或过短/过长: "${rawKey}"` });
        continue;
      }
      if (touchedLessonKeys.has(key)) {
        rejected.push({ op: raw, why: `lesson key "${key}" 本轮重复` });
        continue;
      }
      if (trigger.length < 2 || trigger.length > 60) {
        rejected.push({ op: raw, why: "lesson trigger 为空或超过 60 字符" });
        continue;
      }
      if (antiPattern.length < 4 || antiPattern.length > 120) {
        rejected.push({ op: raw, why: "lesson anti_pattern 过短或超过 120 字符" });
        continue;
      }
      if (strategy.length < 4 || strategy.length > 120) {
        rejected.push({ op: raw, why: "lesson strategy 过短或超过 120 字符" });
        continue;
      }

      const formatted = formatLessonContent(trigger, antiPattern, strategy);
      if (detectSecret(formatted).sensitive) {
        rejected.push({ op: raw, why: "lesson 内容疑似包含凭据，已拦截" });
        continue;
      }

      // Grounding check: every lesson must cite at least one real feedback draft ID or observed failing tool.
      const allowedFeedback = context.feedbackIds ?? new Set<number>();
      const allowedTools = context.errorTools ?? new Set<string>();
      const rawFeedbackIds = Array.isArray(item.evidence_feedback_ids)
        ? [...new Set(item.evidence_feedback_ids.map((v) => Number(v)).filter((v) => Number.isInteger(v)))]
        : [];
      const validFeedbackIds = rawFeedbackIds.filter((id) => allowedFeedback.has(id));
      const rawTool = typeof item.evidence_tool === "string" ? item.evidence_tool.trim() : "";
      const validTool = rawTool && allowedTools.has(rawTool) ? rawTool : undefined;

      if (validFeedbackIds.length === 0 && !validTool) {
        rejected.push({
          op: raw,
          why: "lesson 缺少有效依据（必须引用本次提供的真实纠错 #id 或工具失败名）",
        });
        continue;
      }

      // Prevent near-duplicate lessons under a brand-new key; same key is allowed (versioned overwrite).
      const existingLessons = context.existingLessons ?? [];
      const dup = existingLessons.find(
        (row) => row.key !== key && similarity(formatted, row.content) >= 0.8,
      );
      if (dup) {
        rejected.push({
          op: raw,
          why: `lesson 与已有教训 #${dup.id} (${dup.key}) 高度重复，请改用 rewrite 或同 key 更新`,
        });
        continue;
      }

      const importance =
        typeof item.importance === "number" && Number.isFinite(item.importance)
          ? Math.max(1, Math.min(5, Math.round(item.importance)))
          : 4;

      touchedLessonKeys.add(key);
      lessonCount += 1;
      accepted.push({
        op: "lesson",
        key,
        trigger,
        anti_pattern: antiPattern,
        strategy,
        importance,
        ...(validFeedbackIds.length > 0 ? { evidence_feedback_ids: validFeedbackIds } : {}),
        ...(validTool ? { evidence_tool: validTool } : {}),
        reason,
      });
      continue;
    }

    rejected.push({ op: raw, why: `未知操作类型: ${opType || "(空)"}` });
  }

  return { accepted, rejected };
}

async function runModelComplete(cfg: RuntimeConfig, prompt: string): Promise<string> {
  const baseArgs = piArgs(cfg);
  const rpcArgs = [
    ...baseArgs.filter((arg, i) => arg !== "--exclude-tools" && baseArgs[i - 1] !== "--exclude-tools"),
    "--exclude-tools",
    "read,bash,write,edit,mcp__*",
  ];

  const rpc = new PiRpc({
    cliPath: PI_CLI,
    cwd: cfg.workspace,
    args: rpcArgs,
    env: piEnv(cfg),
    commandTimeoutMs: 120_000,
  });

  let raw = "";
  rpc.on("record", (record) => {
    if (record.type === "message_update") {
      const event = record.assistantMessageEvent;
      if (event?.type === "text_delta" && typeof event.delta === "string") raw += event.delta;
    }
  });

  try {
    rpc.start();
    await rpc.prompt(prompt, 240_000);
    return raw;
  } finally {
    await rpc.dispose();
  }
}

export async function runDream(
  deps: {
    memory: MemoryStore;
    dreamStore: DreamStore;
    cfg: RuntimeConfig;
    feedbackDrafts?: () => FeedbackRow[];
    toolErrors?: () => ToolErrorSample[];
    shortStates?: () => ShortStateRow[];
    /** Injectable model completion hook for deterministic unit tests. */
    complete?: (prompt: string) => Promise<string>;
    onStatus?: (message: string) => void;
  },
  options: {
    trigger: DreamTrigger;
    dryRun?: boolean;
    config?: DreamConfig;
    today?: string;
  },
): Promise<DreamResult> {
  const dryRun = Boolean(options.dryRun);
  const config = options.config ?? dreamConfigFromEnv();
  const active = deps.memory.active();
  const contested = deps.memory.contested();
  const memoriesIn = active.length + contested.length;
  const feedbackDrafts = deps.feedbackDrafts ? deps.feedbackDrafts() : [];
  const toolErrors = deps.toolErrors ? deps.toolErrors() : [];

  if (memoriesIn === 0 && feedbackDrafts.length === 0 && toolErrors.length === 0) {
    return {
      runId: null,
      trigger: options.trigger,
      dryRun,
      status: "skipped",
      memoriesIn: 0,
      applied: [],
      rejected: [],
      summary: "当前没有任何活跃或争议记忆，跳过整理。",
      insights: [],
      skipReason: "记忆库为空",
    };
  }

  const runId = deps.dreamStore.tryStart(options.trigger, dryRun, memoriesIn);
  if (runId === null) {
    return {
      runId: null,
      trigger: options.trigger,
      dryRun,
      status: "skipped",
      memoriesIn,
      applied: [],
      rejected: [],
      summary: "已有另一轮记忆整理正在进行中，跳过本次触发。",
      insights: [],
      skipReason: "并发锁占用",
    };
  }

  const activeById = new Map(active.map((row) => [row.id, row]));
  const contestedByKey = new Map<string, MemoryRow[]>();
  for (const row of contested) {
    const list = contestedByKey.get(row.key) ?? [];
    list.push(row);
    contestedByKey.set(row.key, list);
  }
  const existingLessons = active.filter((row) => row.category === "lesson");
  const feedbackIds = new Set(feedbackDrafts.map((row) => row.id));
  const errorTools = new Set(toolErrors.map((err) => err.tool));

  try {
    const shortStates = deps.shortStates ? deps.shortStates() : [];
    const prompt = buildDreamPrompt({
      active,
      contested,
      feedbackDrafts,
      toolErrors,
      shortStates,
      today: options.today,
      maxOps: config.maxOpsPerRun,
    });

    deps.onStatus?.(
      `[dream #${runId}] 盘点 ${active.length} 条活跃 + ${contested.length} 条争议记忆（纠错 ${feedbackDrafts.length} / 工具失败 ${toolErrors.length}）${dryRun ? "（预览模式）" : ""}…`,
    );

    const raw = deps.complete ? await deps.complete(prompt) : await runModelComplete(deps.cfg, prompt);
    const plan = parseDreamPlan(raw);
    if (!plan) {
      const error = `Dream 输出无法解析为合法 JSON：${raw.slice(0, 180)}`;
      deps.dreamStore.finish(runId, { status: "failed", error });
      return {
        runId,
        trigger: options.trigger,
        dryRun,
        status: "failed",
        memoriesIn,
        applied: [],
        rejected: [],
        summary: error,
        insights: [],
        error,
      };
    }

    const { accepted, rejected } = validateDreamOps(plan.ops, {
      activeById,
      contestedByKey,
      maxOps: config.maxOpsPerRun,
      feedbackIds,
      errorTools,
      existingLessons,
    });

    const applied: DreamAppliedOp[] = [];
    let merged = 0;
    let rewritten = 0;
    let retired = 0;
    let reweighted = 0;
    let resolved = 0;
    let lessons = 0;

    for (const op of accepted) {
      const tag = `[dream #${runId}] ${op.reason}`;
      if (op.op === "merge") {
        const ok = dryRun
          ? true
          : deps.memory.consolidateMerge(op.keep_id, op.drop_ids, op.content, op.importance, tag);
        if (ok) merged++;
        applied.push({
          op,
          applied: ok,
          detail: `合并 #${op.drop_ids.join(",#")} → #${op.keep_id}：「${op.content}」`,
        });
      } else if (op.op === "rewrite") {
        const ok = dryRun ? true : deps.memory.rewrite(op.target_id, op.content, tag, op.importance);
        if (ok) rewritten++;
        applied.push({
          op,
          applied: ok,
          detail: `改写 #${op.target_id} → 「${op.content}」`,
        });
      } else if (op.op === "retire") {
        const ok = dryRun ? true : deps.memory.retire(op.target_id, tag);
        if (ok) retired++;
        const before = activeById.get(op.target_id)?.content ?? "";
        applied.push({
          op,
          applied: ok,
          detail: `作废 #${op.target_id}（${before.slice(0, 32)}）：${op.reason}`,
        });
      } else if (op.op === "reweight") {
        const ok = dryRun ? true : deps.memory.reweight(op.target_id, op.importance, tag);
        if (ok) reweighted++;
        const before = activeById.get(op.target_id)?.importance ?? "?";
        applied.push({
          op,
          applied: ok,
          detail: `调权 #${op.target_id}（${before} → ${op.importance}）：${op.reason}`,
        });
      } else if (op.op === "resolve") {
        const ok = dryRun ? true : deps.memory.resolve(op.key, op.keep_id);
        if (ok) resolved++;
        applied.push({
          op,
          applied: ok,
          detail: `裁决争议 ${op.key}：保留 #${op.keep_id}（${op.reason}）`,
        });
      } else if (op.op === "lesson") {
        const content = formatLessonContent(op.trigger, op.anti_pattern, op.strategy);
        const evidenceParts: string[] = [];
        if (op.evidence_feedback_ids?.length) {
          evidenceParts.push(`feedback:${op.evidence_feedback_ids.map((id) => `#${id}`).join(",")}`);
        }
        if (op.evidence_tool) {
          evidenceParts.push(`tool:${op.evidence_tool}`);
        }
        const written = dryRun
          ? { id: 0, replacedId: null }
          : deps.memory.recordLesson({
              key: op.key,
              content,
              importance: op.importance,
              reason: op.reason,
              note: tag,
              evidenceQuote: evidenceParts.join("; "),
            });
        const ok = written.id !== null;
        if (ok) lessons++;
        const actionVerb = written.replacedId ? "更新教训" : "沉淀教训";
        applied.push({
          op,
          applied: ok,
          detail: `${actionVerb} ${op.key}：「${op.trigger}」→ ${op.strategy}（依据 ${evidenceParts.join(" / ")}）`,
        });
      }
    }

    const summary =
      plan.summary ||
      (applied.length === 0
        ? "记忆库状态良好，无需改动。"
        : `${dryRun ? "计划" : "完成"}整理：合并 ${merged}、改写 ${rewritten}、作废 ${retired}、调权 ${reweighted}、裁决 ${resolved}、教训 ${lessons}`);

    deps.dreamStore.finish(runId, {
      status: "ok",
      merged,
      rewritten,
      retired,
      reweighted,
      resolved,
      lessons,
      rejected: rejected.length,
      summary,
      planJson: JSON.stringify({ summary, ops: accepted, insights: plan.insights }),
    });

    return {
      runId,
      trigger: options.trigger,
      dryRun,
      status: "ok",
      memoriesIn,
      applied,
      rejected,
      summary,
      insights: plan.insights,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deps.dreamStore.finish(runId, { status: "failed", error: message.slice(0, 500) });
    return {
      runId,
      trigger: options.trigger,
      dryRun,
      status: "failed",
      memoriesIn,
      applied: [],
      rejected: [],
      summary: `整理失败：${message}`,
      insights: [],
      error: message,
    };
  }
}

export function formatDreamReport(result: DreamResult): string {
  if (result.status === "skipped") {
    return `Dream 跳过：${result.skipReason ?? result.summary}`;
  }
  if (result.status === "failed") {
    return `Dream 失败（#${result.runId ?? "-"}）：${result.error ?? result.summary}`;
  }

  const prefix = result.dryRun ? "Dream 预览（未写入数据库）" : "Dream 记忆整理完成";
  const lines: string[] = [
    `${prefix}（#${result.runId}，审视 ${result.memoriesIn} 条记忆）`,
    `结论：${result.summary}`,
  ];

  if (result.applied.length > 0) {
    lines.push("", result.dryRun ? "拟执行变更：" : "已执行变更：");
    for (const item of result.applied) {
      const mark = item.applied ? "•" : "✗";
      lines.push(`${mark} ${item.detail}`);
    }
  } else {
    lines.push("变更：无（现有记忆已足够干净）");
  }

  if (result.rejected.length > 0) {
    lines.push(`已拦截不合规建议：${result.rejected.length} 条`);
  }

  if (result.insights.length > 0) {
    lines.push("", "观察与建议：");
    for (const tip of result.insights) lines.push(`- ${tip}`);
  }

  return lines.join("\n");
}

export function formatDreamHistory(
  runs: DreamRunRow[],
  gate?: { due: boolean; reason: string },
): string {
  const lines: string[] = [];
  if (gate) {
    lines.push(`自动整理状态：${gate.due ? "已达阈值（待空闲触发）" : "未到触发条件"} — ${gate.reason}`);
  }
  if (runs.length === 0) {
    lines.push("暂无 Dream 整理记录。可发送 /dream 或 /dream 预览 手动触发。");
    return lines.join("\n");
  }
  lines.push("最近整理记录：");
  for (const run of runs) {
    const ts = run.startedAt.slice(0, 16).replace("T", " ");
    const mode = run.dryRun ? "预览" : "落库";
    const counts = `合并${run.merged}/改写${run.rewritten}/作废${run.retired}/调权${run.reweighted}/裁决${run.resolved}/教训${run.lessons}`;
    lines.push(`#${run.id} [${ts}] ${run.trigger}/${mode} ${run.status} (${counts}) ${run.summary ?? run.error ?? ""}`.trim());
  }
  return lines.join("\n");
}
