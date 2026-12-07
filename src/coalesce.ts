import type { Incoming } from "./gateway.ts";
import { ATTACHMENT_FOOTER } from "./inbound.ts";

/**
 * Inbound message coalescing (debounce) for IM channels.
 *
 * Why this exists: in QQ (OneBot) and Feishu, sending multiple images at once — or sending images
 * followed immediately by an instruction — arrives as separate events 0.5–3s apart. Without a
 * short debounce window, the first image immediately locks the thread as `busy` and starts a turn
 * with no instruction, while the second image and the actual prompt bounce off with
 * "上一条还在处理，这条我先记下排队，处理完马上回你。".
 *
 * The window is adaptive:
 * - attachment-only messages (no user caption yet) wait `attachmentWindowMs` (default 3.5s) for
 *   sibling images or an immediately following instruction;
 * - once any real text is present (or for plain-text bursts), the shorter `textWindowMs` (default
 *   1.5s) applies so normal chat stays responsive;
 * - `maxWaitMs` (default 12s) caps the total hold from the first message in a batch.
 */

export type CoalesceConfig = {
  /** Debounce window for text messages (ms). Set 0 to disable coalescing. */
  textWindowMs: number;
  /** Debounce window when buffered messages only contain attachments (ms). */
  attachmentWindowMs: number;
  /** Hard cap from the first message in a batch (ms). */
  maxWaitMs: number;
};

export const DEFAULT_COALESCE_CONFIG: CoalesceConfig = {
  textWindowMs: 1_500,
  attachmentWindowMs: 3_500,
  maxWaitMs: 12_000,
};

export function coalesceConfigFromEnv(env: Record<string, string | undefined> = process.env): CoalesceConfig {
  const readMs = (key: string, fallback: number): number => {
    const raw = env[key];
    if (raw === undefined || raw.trim() === "") return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  };
  const textWindowMs = readMs("PI_RT_DEBOUNCE_MS", DEFAULT_COALESCE_CONFIG.textWindowMs);
  if (textWindowMs === 0) {
    return { textWindowMs: 0, attachmentWindowMs: 0, maxWaitMs: 0 };
  }
  const attachmentWindowMs = Math.max(
    textWindowMs,
    readMs("PI_RT_DEBOUNCE_ATTACHMENT_MS", DEFAULT_COALESCE_CONFIG.attachmentWindowMs),
  );
  const maxWaitMs = Math.max(
    attachmentWindowMs,
    readMs("PI_RT_DEBOUNCE_MAX_MS", DEFAULT_COALESCE_CONFIG.maxWaitMs),
  );
  return { textWindowMs, attachmentWindowMs, maxWaitMs };
}

const ATTACHMENT_LINE = /^\[(图片|文件|附件失败)\]\s+/;

function splitAttachmentText(text: string): { attachments: string[]; body: string } {
  const attachments: string[] = [];
  const bodyLines: string[] = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (ATTACHMENT_LINE.test(trimmed)) {
      attachments.push(trimmed);
    } else if (trimmed === ATTACHMENT_FOOTER) {
      // Dropped here and re-emitted once at the end of the merged attachment block.
    } else {
      bodyLines.push(line);
    }
  }
  return { attachments, body: bodyLines.join("\n").trim() };
}

/** True when a message only carries saved/failed attachment headers without user instruction text. */
export function isAttachmentOnlyText(text: string): boolean {
  const parsed = splitAttachmentText(text);
  return parsed.attachments.length > 0 && parsed.body.length === 0;
}

/**
 * Merge consecutive message texts from the same speaker into one prompt.
 *
 * Attachment headers are grouped at the top with a single footer instead of repeating the
 * boilerplate N times; user text segments follow in arrival order.
 */
export function mergeMessageTexts(texts: string[]): string {
  if (texts.length === 0) return "";
  if (texts.length === 1) return texts[0].trim();

  const attachments: string[] = [];
  const seenAttachments = new Set<string>();
  const bodies: string[] = [];

  for (const raw of texts) {
    const { attachments: items, body } = splitAttachmentText(raw);
    for (const item of items) {
      if (!seenAttachments.has(item)) {
        seenAttachments.add(item);
        attachments.push(item);
      }
    }
    if (body) bodies.push(body);
  }

  if (attachments.length > 0) {
    const header = `${attachments.join("\n")}\n${ATTACHMENT_FOOTER}`;
    return bodies.length > 0 ? `${header}\n\n${bodies.join("\n")}` : header;
  }
  return bodies.join("\n");
}

/** Merge a non-empty list of consecutive Incoming messages from the same speaker/chat. */
export function mergeIncoming(items: Incoming[]): Incoming {
  if (items.length === 0) throw new Error("mergeIncoming requires at least one message");
  if (items.length === 1) return items[0];

  const first = items[0];
  const last = items[items.length - 1];
  const mentions = [...new Set(items.flatMap((item) => item.mentions ?? []))];

  return {
    ...first,
    displayName: last.displayName || first.displayName,
    text: mergeMessageTexts(items.map((item) => item.text)),
    addressed: items.some((item) => item.addressed),
    mentions: mentions.length > 0 ? mentions : first.mentions,
    timestamp: last.timestamp ?? first.timestamp,
    messageId: first.messageId,
  };
}

/** Scoped per (channel, chatId, speaker) so two people in a group never get merged together. */
export function coalesceKey(message: Pick<Incoming, "channel" | "chatId" | "externalId">): string {
  return `${message.channel}:${message.chatId}::${message.externalId}`;
}

export type CoalescedBatch<TMeta> = {
  message: Incoming;
  /** Number of raw inbound messages merged into this turn. */
  count: number;
  /** Milliseconds elapsed between the first message in the batch and flush. */
  waitedMs: number;
  meta: TMeta;
};

type PendingBatch<TMeta> = {
  key: string;
  thread: string;
  firstAt: number;
  items: Incoming[];
  messageIds: Set<string>;
  meta: TMeta;
  timer: ReturnType<typeof setTimeout> | null;
};

export class MessageCoalescer<TMeta = undefined> {
  private readonly config: CoalesceConfig;
  private readonly onFlush: (batch: CoalescedBatch<TMeta>) => void | Promise<void>;
  private readonly onError?: (error: unknown) => void;
  private readonly now: () => number;
  private readonly pending = new Map<string, PendingBatch<TMeta>>();

  constructor(options: {
    config?: Partial<CoalesceConfig>;
    onFlush: (batch: CoalescedBatch<TMeta>) => void | Promise<void>;
    onError?: (error: unknown) => void;
    now?: () => number;
  }) {
    const base = { ...DEFAULT_COALESCE_CONFIG, ...options.config };
    this.config =
      base.textWindowMs <= 0
        ? { textWindowMs: 0, attachmentWindowMs: 0, maxWaitMs: 0 }
        : {
            textWindowMs: base.textWindowMs,
            attachmentWindowMs: Math.max(base.textWindowMs, base.attachmentWindowMs),
            maxWaitMs: Math.max(base.attachmentWindowMs, base.maxWaitMs),
          };
    this.onFlush = options.onFlush;
    this.onError = options.onError;
    this.now = options.now ?? (() => Date.now());
  }

  /** Whether this speaker currently has a buffered batch waiting to flush. */
  hasPending(message: Pick<Incoming, "channel" | "chatId" | "externalId">): boolean {
    return this.pending.has(coalesceKey(message));
  }

  /** Total number of pending batches across all chats. */
  pendingCount(): number {
    return this.pending.size;
  }

  /** Push one incoming message into the debounce buffer (or flush immediately if disabled). */
  push(message: Incoming, meta: TMeta): void {
    if (this.config.textWindowMs <= 0) {
      this.emit({ message, count: 1, waitedMs: 0, meta });
      return;
    }

    const key = coalesceKey(message);
    const thread = `${message.channel}:${message.chatId}`;
    const currentNow = this.now();
    let batch = this.pending.get(key);

    if (!batch) {
      batch = {
        key,
        thread,
        firstAt: currentNow,
        items: [],
        messageIds: new Set<string>(),
        meta,
        timer: null,
      };
      this.pending.set(key, batch);
    }

    if (message.messageId) {
      if (batch.messageIds.has(message.messageId)) return;
      batch.messageIds.add(message.messageId);
    }

    batch.items.push(message);
    batch.meta = meta;

    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }

    const attachmentOnly = batch.items.every((item) => isAttachmentOnlyText(item.text));
    const windowMs = attachmentOnly ? this.config.attachmentWindowMs : this.config.textWindowMs;
    const elapsed = Math.max(0, currentNow - batch.firstAt);
    const remainingCap = Math.max(0, this.config.maxWaitMs - elapsed);
    const delay = Math.min(windowMs, remainingCap);

    if (delay <= 0) {
      this.flushKey(key);
      return;
    }

    batch.timer = setTimeout(() => this.flushKey(key), delay);
    batch.timer.unref?.();
  }

  /** Flush one pending key immediately if present. */
  flushKey(key: string): boolean {
    const batch = this.pending.get(key);
    if (!batch) return false;
    this.pending.delete(key);
    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    const waitedMs = Math.max(0, this.now() - batch.firstAt);
    const merged = mergeIncoming(batch.items);
    this.emit({ message: merged, count: batch.items.length, waitedMs, meta: batch.meta });
    return true;
  }

  /** Flush all pending batches immediately. */
  flushAll(): void {
    for (const key of [...this.pending.keys()]) this.flushKey(key);
  }

  /** Drop any pending batches on a thread (e.g. when the user sends a stop command). Returns dropped message count. */
  cancelThread(thread: string): number {
    let dropped = 0;
    for (const [key, batch] of this.pending) {
      if (batch.thread !== thread) continue;
      if (batch.timer) clearTimeout(batch.timer);
      dropped += batch.items.length;
      this.pending.delete(key);
    }
    return dropped;
  }

  /** Cancel all timers without flushing (for graceful shutdown). */
  clear(): void {
    for (const batch of this.pending.values()) {
      if (batch.timer) clearTimeout(batch.timer);
    }
    this.pending.clear();
  }

  private emit(batch: CoalescedBatch<TMeta>): void {
    try {
      const result = this.onFlush(batch);
      if (result && typeof (result as Promise<void>).catch === "function") {
        (result as Promise<void>).catch((error) => this.onError?.(error));
      }
    } catch (error) {
      this.onError?.(error);
    }
  }
}
