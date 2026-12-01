import type { RunActivity } from "./worker.ts";

/**
 * Low-noise, activity-aware progress pings for genuinely long tasks.
 *
 * Why replace the old 8s/30s/90s fixed strings:
 * 1. An 8s ping interrupts ordinary replies that finish in 9–10s and reads like a canned bot.
 * 2. Fixed scripts ("还在处理（约 30 秒）…") ignore what the agent is actually doing, even though
 *    `runTask` already emits live tool activity.
 * 3. If the model already spoke via `send` or dispatched an async `orchestrate`, a host ping on
 *    top is pure noise.
 */

export const DEFAULT_PROGRESS_DELAYS_MS = [30_000, 90_000];

export function progressEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PI_RT_PROGRESS_PINGS !== "0";
}

export function progressDelaysMs(env: Record<string, string | undefined> = process.env): number[] {
  const raw = env.PI_RT_PROGRESS_MS?.trim();
  if (!raw) return [...DEFAULT_PROGRESS_DELAYS_MS];
  const parsed = raw
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((ms) => Number.isFinite(ms) && ms > 0);
  return parsed.length > 0 ? parsed : [...DEFAULT_PROGRESS_DELAYS_MS];
}

function isMuteTool(name: string): boolean {
  return (
    name === "send" ||
    name === "mcp__spawn__send" ||
    name === "orchestrate" ||
    name === "mcp__spawn__orchestrate"
  );
}

function toolBucket(name: string): "web" | "memory" | "shell" | "file" | "other" {
  if (/memory|knowledge/i.test(name)) return "memory";
  if (/search|fetch/i.test(name)) return "web";
  if (/bash|exec/i.test(name)) return "shell";
  if (/read|write|edit/i.test(name)) return "file";
  return "other";
}

export class ProgressTracker {
  private activeTool: string | null = null;
  private lastTool: string | null = null;
  private toolCalls = 0;
  private sawText = false;
  private muted = false;
  private timers: NodeJS.Timeout[] = [];
  private readonly delays: number[];
  private readonly enabled: boolean;

  constructor(options: { delaysMs?: number[]; enabled?: boolean } = {}) {
    this.delays = options.delaysMs ?? progressDelaysMs();
    this.enabled = options.enabled ?? progressEnabled();
  }

  observe(activity: RunActivity): void {
    if (activity.kind !== "tool") return;
    if (isMuteTool(activity.name)) {
      this.muted = true;
    }
    if (activity.phase === "start") {
      this.activeTool = activity.name;
      this.lastTool = activity.name;
      this.toolCalls += 1;
    } else if (activity.phase === "end") {
      if (this.activeTool === activity.name) this.activeTool = null;
      this.lastTool = activity.name;
    }
  }

  observeText(): void {
    this.sawText = true;
  }

  mute(): void {
    this.muted = true;
  }

  get isMuted(): boolean {
    return this.muted;
  }

  /** Human-readable status line based on real runtime activity rather than canned stopwatch copy. */
  describe(stepIndex = 0): string {
    const secondWave = stepIndex >= 1;
    if (this.activeTool) {
      switch (toolBucket(this.activeTool)) {
        case "web":
          return secondWave ? "资料比较多，还在继续翻查网页…" : "还在查网页资料，稍等一下…";
        case "memory":
          return secondWave ? "还在核对之前的记录和知识库…" : "正在翻查相关记录和文档…";
        case "shell":
          return secondWave ? "命令跑得久了点，还在等输出…" : "命令还在执行中，跑完马上回你…";
        case "file":
          return secondWave ? "文件比较多，还在继续整理…" : "正在看和处理工作区文件…";
        default:
          return secondWave ? "工具还在跑，再等一下…" : "还在调用工具处理中…";
      }
    }
    if (this.sawText) {
      return "正在收尾整理回复…";
    }
    if (this.toolCalls > 0 && this.lastTool) {
      return secondWave ? "查完资料了，还在归纳结论…" : "资料刚查完，正在整理回答…";
    }
    return secondWave ? "还在继续处理中，很快就好…" : "这个问题稍微复杂点，还在整理思路…";
  }

  start(emit: (text: string) => Promise<void> | void): void {
    if (!this.enabled) return;
    this.stop();
    this.timers = this.delays.map((delayMs, index) =>
      setTimeout(() => {
        if (this.muted) return;
        const text = this.describe(index);
        void Promise.resolve(emit(text)).catch(() => {});
      }, delayMs),
    );
  }

  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }
}
