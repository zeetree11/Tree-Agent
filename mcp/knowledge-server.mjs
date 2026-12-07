#!/usr/bin/env node
/**
 * MCP server for the document knowledge base.
 *
 * Reads the same SQLite file the runtime uses, sharing the exact same structured parent-child
 * chunking and small-to-big retrieval modules in `mcp/lib/`, so a document ingested by the CLI
 * is immediately searchable from chat without a sync step.
 *
 * Write access is limited to `knowledge_add`, and it only touches `knowledge_parents` /
 * `knowledge_chunks`. The memory tables are not reachable from here — a document must never be
 * able to masquerade as something the user said.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chunkDocument, chunkText } from "./lib/knowledge-chunker.mjs";
import {
  addDocument,
  formatKnowledgeHits,
  listDocuments,
  openKnowledgeDb,
  searchDocuments,
} from "./lib/knowledge-store.mjs";

const LOCAL_DB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "data", "runtime.db");
const DB_PATH = process.env.PI_RT_DB ?? (existsSync("/data") ? "/data/runtime.db" : LOCAL_DB);
const PROTOCOL_VERSION = "2024-11-05";

export { chunkDocument, chunkText };

const TOOLS = [
  {
    name: "knowledge_search",
    description:
      "在文档知识库里检索。用于用户问到的资料、手册、规范、你之前导入过的文档内容；" +
      "和 memory_search 的区别：知识库是文档原文，记忆是关于用户的结论。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "要查找的内容。" },
        limit: { type: "integer", minimum: 1, maximum: 10, description: "返回段数，默认 5。" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "knowledge_list",
    description: "列出知识库里已导入的文档。添加新文档前先看一眼，避免重复导入。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "knowledge_add",
    description:
      "把一段文本导入知识库（按 source 去重，同名会覆盖）。适合用户粘贴的长文档、规范、笔记。" +
      "不要用它记用户偏好或身份信息，那些属于记忆。",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "文档名，例如 feishu-api.md。" },
        text: { type: "string", description: "文档正文。" },
      },
      required: ["source", "text"],
      additionalProperties: false,
    },
  },
];

async function search(query, limit = 5) {
  const trimmed = String(query ?? "").trim();
  if (!trimmed) throw new Error("查询为空");
  const db = openKnowledgeDb(DB_PATH);
  try {
    const hits = await searchDocuments(db, trimmed, { limit: Math.min(Math.max(Number(limit), 1), 10) });
    return formatKnowledgeHits(hits, trimmed);
  } finally {
    db.close();
  }
}

async function add(source, text) {
  const name = String(source ?? "").trim();
  const body = String(text ?? "").trim();
  if (!name || !body) throw new Error("source 和 text 必填");
  if (body.length > 200_000) throw new Error("单次导入上限 20 万字符，请拆分");
  const db = openKnowledgeDb(DB_PATH);
  try {
    const result = await addDocument(db, name, body);
    return `已导入 ${result.source}：${result.parents} 父块 / ${result.chunks} 子块（模型 ${result.model}）`;
  } finally {
    db.close();
  }
}

function list() {
  const db = openKnowledgeDb(DB_PATH);
  try {
    const rows = listDocuments(db);
    if (rows.length === 0) return "（知识库还是空的）";
    return rows
      .map((row) => {
        const shape = row.parents > 0 ? `${row.parents} 父块 / ${row.chunks} 子块` : `${row.chunks} 段`;
        return `- ${row.source}: ${shape}，${row.chars} 字符`;
      })
      .join("\n");
  } finally {
    db.close();
  }
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const fail = (id, message) => send({ jsonrpc: "2.0", id, error: { code: -32603, message } });

async function handle(message) {
  const { id, method, params } = message;
  if (method === "initialize") {
    reply(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: "knowledge", version: "1.1.0" },
    });
    return;
  }
  if (method === "notifications/initialized" || method === "initialized") return;
  if (method === "ping") return reply(id, {});
  if (method === "tools/list") return reply(id, { tools: TOOLS });

  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments ?? {};
    try {
      let text = "";
      if (name === "knowledge_search") text = await search(args.query, args.limit);
      else if (name === "knowledge_list") text = list();
      else if (name === "knowledge_add") text = await add(args.source, args.text);
      else {
        fail(id, `未知工具：${name}`);
        return;
      }
      reply(id, { content: [{ type: "text", text }], isError: false });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      reply(id, { content: [{ type: "text", text: `${name} 失败：${reason}` }], isError: true });
    }
    return;
  }
  if (typeof id !== "undefined") fail(id, `未知方法：${method}`);
}

// Guard stdin loop so tests can safely import `chunkText` / `chunkDocument` without hanging
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let buffer = "";
  let queue = Promise.resolve();
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) {
        try {
          const message = JSON.parse(line);
          queue = queue.then(() =>
            handle(message).catch((error) => {
              if (message?.id !== undefined) fail(message.id, error.message);
            }),
          );
        } catch {
          /* ignore malformed line */
        }
      }
      index = buffer.indexOf("\n");
    }
  });
}
