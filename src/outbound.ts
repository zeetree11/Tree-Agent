/**
 * Outbound idempotency + a small record of what the agent actually sent.
 *
 * Two problems this closes:
 *
 * 1. **Duplicate delivery.** A message can be produced twice (retry, reconnect flush, two workers
 *    racing). Inbound has a dedupe key; outbound had none, so the same file or text could land in
 *    the chat twice.
 * 2. **The agent cannot answer "did you send that?".** Its own actions live in the event log, which
 *    it never sees, so when a delayed file reappeared it looked at the filesystem, found nothing,
 *    and asserted "I didn't send it" — a confident false statement. Keeping the last few outbound
 *    items lets the prompt carry `recentlySent`, so the honest answer is "I have no record of that"
 *    instead of a fabricated denial.
 */
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export type OutboundKind = "text" | "file";

export type OutboundRow = {
  key: string;
  chat_id: string;
  kind: OutboundKind;
  preview: string;
  created_at: string;
};

export function outboundKey(input: { chatId: string; kind: OutboundKind; text?: string; fileHash?: string }): string {
  const material = input.kind === "file" ? `file:${input.fileHash ?? ""}` : `text:${input.text ?? ""}`;
  return createHash("sha256").update(`${input.chatId}|${material}`).digest("hex").slice(0, 32);
}

export class OutboundLog {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS outbound_messages (
        key         TEXT PRIMARY KEY,
        chat_id     TEXT NOT NULL,
        kind        TEXT NOT NULL,
        preview     TEXT NOT NULL,
        created_at  TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_outbound_created ON outbound_messages(created_at);
    `);
  }

  /** True when the same (chat, content) was already sent inside the window. */
  seenRecently(key: string, windowMinutes = 10): boolean {
    const cutoff = new Date(Date.now() - windowMinutes * 60_000).toISOString();
    const row = this.db.prepare("SELECT 1 FROM outbound_messages WHERE key = ? AND created_at > ?").get(key, cutoff);
    return Boolean(row);
  }

  record(input: { key: string; chatId: string; kind: OutboundKind; preview: string }): void {
    this.db
      .prepare(
        `INSERT INTO outbound_messages (key, chat_id, kind, preview, created_at) VALUES (?,?,?,?,?)
         ON CONFLICT(key) DO UPDATE SET created_at = excluded.created_at`,
      )
      .run(input.key, input.chatId, input.kind, input.preview.slice(0, 200), new Date().toISOString());
  }

  /** Most recent sends, for the prompt block that keeps the agent from denying its own actions. */
  recent(limit = 3, windowMinutes = 120): OutboundRow[] {
    const cutoff = new Date(Date.now() - windowMinutes * 60_000).toISOString();
    return this.db
      .prepare("SELECT * FROM outbound_messages WHERE created_at > ? ORDER BY created_at DESC LIMIT ?")
      .all(cutoff, limit) as OutboundRow[];
  }

  close(): void {
    this.db.close();
  }
}

/** One short block for the prompt; empty when nothing was sent recently. */
export function formatRecentOutbound(rows: OutboundRow[]): string {
  if (rows.length === 0) return "";
  const lines = rows.map((row) => {
    const time = row.created_at.slice(11, 16);
    const what = row.kind === "file" ? `文件 ${row.preview}` : `消息「${row.preview.slice(0, 40)}」`;
    return `- ${time} ${what}`;
  });
  return [
    "## 你最近发出的内容（宿主记录，以此为准）",
    ...lines,
    "如果用户提到你没印象的发送，先核这里：不在列表里就说“我这边没有发送记录”，不要断言“我没发”。",
  ].join("\n");
}
