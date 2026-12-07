import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { hashEmbed, HASH_MODEL, vectorToBlob } from "../mcp/lib/embed.mjs";
import { addDocument, openKnowledgeDb } from "../mcp/lib/knowledge-store.mjs";
import {
  CHUNK_CHARS,
  KnowledgeStore,
  chunkDocument,
  chunkText,
  formatHits,
  parseStructuredBlocks,
  splitCodeBlock,
  splitTableBlock,
} from "../src/knowledge.ts";

let pass = 0;
let fail = 0;
function check(name, ok, detail = "") {
  if (ok) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name} ${detail}`);
  }
}

// 1) backward-compatible flat chunkText()
{
  check("short text is one chunk", chunkText("很短的一段话").length === 1);
  check("empty yields nothing", chunkText("   ").length === 0);

  const long = "句子一。".repeat(400); // 1600 chars
  const chunks = chunkText(long);
  check("long text splits", chunks.length >= 2, String(chunks.length));
  check(
    "chunks respect size",
    chunks.every((chunk) => chunk.length <= CHUNK_CHARS + 20),
    `max ${Math.max(...chunks.map((c) => c.length))}`,
  );
  check(
    "chunks cover the text",
    chunks.join("").replace(/\s/g, "").length >= long.replace(/\s/g, "").length * 0.95,
  );
  check(
    "splits on sentence boundary",
    chunks[0].endsWith("。") || chunks[0].endsWith("\n"),
    JSON.stringify(chunks[0].slice(-6)),
  );

  const para = `${"a".repeat(500)}\n\n${"b".repeat(500)}`;
  const paraChunks = chunkText(para);
  check("prefers paragraph break", paraChunks[0].length <= 520, String(paraChunks[0].length));
}

// 2) structured FSM parsing: code fences, nested fences, tables, lead-in binding
{
  const md = [
    "# 运维手册",
    "",
    "## 部署命令",
    "",
    "启动容器命令如下：",
    "```bash",
    "# 这不是 Markdown 标题",
    "| 这也不是 | 表格 |",
    "| --- | --- |",
    "docker run -d --name pi-rt pi-runtime:latest",
    "```",
    "",
    "嵌套围栏示例：",
    "````markdown",
    "```ts",
    "export const x = 1;",
    "```",
    "````",
    "",
    "参数说明如下：",
    "| 参数 | 默认值 | 说明 |",
    "| --- | --- | --- |",
    "| PI_RT_SANDBOX | safe | 沙箱模式 |",
    "| PI_RT_DREAM | 1 | 开启离线巩固 |",
  ].join("\n");

  const blocks = parseStructuredBlocks(md);
  const headings = blocks.filter((b) => b.type === "heading");
  const codes = blocks.filter((b) => b.type === "code");
  const tables = blocks.filter((b) => b.type === "table");

  check("ignores # comments inside code fences", headings.length === 2, String(headings.length));
  check("parses both normal and nested code fences", codes.length === 2, String(codes.length));
  check("binds lead-in sentence to code block", codes[0]?.leadIn === "启动容器命令如下：", codes[0]?.leadIn);
  check("nested fence keeps inner backticks intact", codes[1]?.body.includes("export const x = 1;"), codes[1]?.body);
  check("ignores pipe lines inside code fences and parses real table", tables.length === 1, String(tables.length));
  check("binds lead-in sentence to table block", tables[0]?.leadIn === "参数说明如下：", tables[0]?.leadIn);
  check("table captures all body rows", tables[0]?.rows.length === 2, String(tables[0]?.rows.length));
}

// 3) heading hierarchy stack + no orphan headings + breadcrumb injection + parent boundaries
{
  const md = [
    "# 系统架构",
    "",
    "## 存储层",
    "",
    "### SQLite WAL",
    "SQLite WAL 模式支持单写多读，适合 1.7 GB 内存机器常驻运行。",
    "",
    "### Qdrant 影子索引",
    "当语料超过万级时，可通过环境变量切换到 Qdrant 向量库。",
    "",
    "## 安全边界",
    "fetch 工具强制逐跳检查重定向目标，禁止访问内网 IP。",
  ].join("\n");

  const doc = chunkDocument(md, { source: "arch.md" });
  check("no orphan empty parent for empty H1/H2", doc.parents.length === 3, String(doc.parents.length));
  check(
    "H1 > H2 > H3 breadcrumb preserved",
    doc.parents[0]?.sectionPath === "系统架构 > 存储层 > SQLite WAL",
    doc.parents[0]?.sectionPath,
  );
  check(
    "sibling H3 pops previous H3 cleanly",
    doc.parents[1]?.sectionPath === "系统架构 > 存储层 > Qdrant 影子索引",
    doc.parents[1]?.sectionPath,
  );
  check(
    "new H2 pops both H3 and old H2",
    doc.parents[2]?.sectionPath === "系统架构 > 安全边界",
    doc.parents[2]?.sectionPath,
  );
  check(
    "child embedText carries source + heading breadcrumb",
    doc.children[0]?.embedText.startsWith("[arch.md > 系统架构 > 存储层 > SQLite WAL]\n"),
    doc.children[0]?.embedText.slice(0, 60),
  );
  check(
    "child rawText stays clean without breadcrumb prefix",
    !doc.children[0]?.rawText.startsWith("[arch.md"),
    doc.children[0]?.rawText.slice(0, 40),
  );
  check(
    "parents never mix content across headings",
    !doc.parents[0]?.text.includes("Qdrant") && !doc.parents[1]?.text.includes("SQLite WAL"),
  );
}

// 4) code block protection (atomic + oversized declaration-safe re-fenced splitting)
{
  const mediumCode = [
    "```ts",
    "export function claimTask(db: DatabaseSync, id: number) {",
    "  const row = db.prepare('UPDATE tasks SET status = \"running\" WHERE id = ? AND status = \"queued\"').run(id);",
    "  return Number(row.changes) === 1;",
    "}",
    "```",
  ].join("\n");

  const doc = chunkDocument(`## 任务锁\n\n实现代码：\n${mediumCode}`, {
    source: "locks.md",
    childMaxChars: 140,
    codeProtectChars: 400,
  });
  const codeChildren = doc.children.filter((c) => c.blockType === "code");
  check("medium code block stays atomic even when > childMaxChars", codeChildren.length === 1, String(codeChildren.length));
  check("atomic code child keeps lead-in and complete fences", codeChildren[0]?.rawText.includes("实现代码：") && codeChildren[0]?.rawText.endsWith("```"));

  const bigCodeBody = [
    "export function alphaStep(input: string) {",
    "  const cleaned = input.trim();",
    "  return cleaned.split(',').map((x) => x.trim()).filter(Boolean);",
    "}",
    "",
    "export function betaStep(items: string[]) {",
    "  const unique = [...new Set(items)];",
    "  return unique.sort((a, b) => a.localeCompare(b));",
    "}",
    "",
    "export function gammaStep(sorted: string[]) {",
    "  return sorted.map((item, idx) => `${idx + 1}. ${item}`).join('\\n');",
    "}",
  ].join("\n");
  const bigCodeSlices = splitCodeBlock(
    { type: "code", lang: "ts", fence: "```", body: bigCodeBody, text: `\`\`\`ts\n${bigCodeBody}\n\`\`\`` },
    220,
  );
  check("oversized code splits into multiple slices", bigCodeSlices.length >= 2, String(bigCodeSlices.length));
  check(
    "every split code slice has valid opening and closing fences",
    bigCodeSlices.every((s) => s.startsWith("```ts\n") && s.endsWith("\n```")),
    JSON.stringify(bigCodeSlices),
  );
  check(
    "split code preserves all functions without losing lines",
    bigCodeSlices.join("\n").includes("alphaStep") &&
      bigCodeSlices.join("\n").includes("betaStep") &&
      bigCodeSlices.join("\n").includes("gammaStep"),
  );
  check(
    "no duplicate function definitions (zero overlap on code)",
    bigCodeSlices.filter((s) => s.includes("export function betaStep")).length === 1,
  );
}

// 5) table block protection (atomic + oversized row-wise split with repeated headers)
{
  const headerLine = "| 环境变量 | 默认值 | 用途说明 |";
  const sepLine = "| --- | --- | --- |";
  const rows = Array.from(
    { length: 12 },
    (_, idx) => `| PI_RT_FLAG_${idx + 1} | value_${idx + 1} | 控制第 ${idx + 1} 项运行时治理策略与超时阈值 |`,
  );
  const bigTableText = [headerLine, sepLine, ...rows].join("\n");

  const tableSlices = splitTableBlock(
    { type: "table", headerLine, sepLine, rows, text: bigTableText, leadIn: "配置项清单：" },
    320,
  );
  check("oversized table splits into multiple row batches", tableSlices.length >= 3, String(tableSlices.length));
  check(
    "every table slice repeats header and separator",
    tableSlices.every((s) => s.includes(headerLine) && s.includes(sepLine)),
    JSON.stringify(tableSlices.map((s) => s.split("\n").slice(0, 3))),
  );
  check("first table slice keeps lead-in", tableSlices[0].startsWith("配置项清单：\n"));
  check(
    "all 12 table rows preserved exactly once (zero overlap on tables)",
    rows.every((row) => tableSlices.filter((s) => s.includes(row)).length === 1),
  );

  // Oversized table inside chunkDocument also respects parentMaxChars without losing rows
  const tableDoc = chunkDocument(`# 配置\n\n配置项清单：\n${bigTableText}`, {
    source: "env.md",
    parentMaxChars: 420,
    childMaxChars: 240,
    tableProtectChars: 300,
  });
  check("oversized table splits safely across parents", tableDoc.parents.length >= 2, String(tableDoc.parents.length));
  check(
    "every table child repeats header",
    tableDoc.children.filter((c) => c.blockType === "table").every((c) => c.rawText.includes(headerLine)),
  );
  check(
    "every row reachable via children",
    rows.every((row) => tableDoc.children.some((c) => c.rawText.includes(row))),
  );
}

// 6) end-to-end KnowledgeStore: small-child retrieval + large-parent backfill + deduplication
{
  const dir = mkdtempSync(path.join(tmpdir(), "pi-knowledge-"));
  const store = new KnowledgeStore(dir);

  const manual = [
    "# 飞书通道指南",
    "",
    "## 长连接接入",
    "飞书通道使用 WSClient 纯出站长连接，不需要公网 IP、域名、HTTPS 证书或 ICP 备案。事件订阅直接选择长连接即可。",
    "",
    "启动前必须确认环境变量和目录权限，容器内以 UID 10001 运行，权限不对会导致启动报 EACCES 错误。",
    "",
    "权限修复命令如下：",
    "```bash",
    "chown -R 10001:10001 /srv/pi-rt/data2",
    "docker restart pi-rt",
    "```",
    "",
    "## 故障排查表",
    "常见报错速查：",
    "| 现象 | 根因 | 处理方式 |",
    "| --- | --- | --- |",
    "| EACCES mkdir /data/pi | 宿主机目录属主不是 10001 | 执行 chown 10001:10001 |",
    "| No API key found | 漏拷贝 pi/auth.json | 整体复制 data/pi 目录 |",
  ].join("\n");

  const added = await store.add("feishu.md", manual, {
    parentMaxChars: 900,
    childMaxChars: 140,
    codeProtectChars: 300,
    tableProtectChars: 300,
  });
  check("add reports parents and children", added.parents >= 2 && added.chunks > added.parents, JSON.stringify(added));
  check("model recorded", added.model.length > 0, added.model);

  // Query matches the small code child -> should backfill the ENTIRE parent section (prose + code)
  const codeHits = await store.search("chown 10001 data2", { limit: 3 });
  check("search returns hits for code identifier", codeHits.length > 0, String(codeHits.length));
  check(
    "backfills full parent containing both prose and code block",
    codeHits[0]?.text.includes("WSClient 纯出站长连接") && codeHits[0]?.text.includes("chown -R 10001:10001"),
    codeHits[0]?.text.slice(0, 120),
  );
  check(
    "hit carries heading sectionPath and matchedText",
    codeHits[0]?.sectionPath === "飞书通道指南 > 长连接接入" && Boolean(codeHits[0]?.matchedText),
    JSON.stringify({ sectionPath: codeHits[0]?.sectionPath, blockType: codeHits[0]?.matchedBlockType }),
  );
  check("hit carries source and position", codeHits[0]?.source === "feishu.md" && typeof codeHits[0]?.chunkNo === "number");

  // Multi-child hit inside same parent deduplicates to one parent hit
  const multiHits = await store.search("飞书 长连接 10001 EACCES chown", { limit: 5 });
  const parentIds = multiHits.map((h) => h.parentId);
  check("same parent is deduplicated across multiple child hits", new Set(parentIds).size === parentIds.length, JSON.stringify(parentIds));
  const connHit = multiHits.find((h) => h.sectionPath === "飞书通道指南 > 长连接接入");
  check("tracks matchedChildren count >= 2 when multiple children match", (connHit?.matchedChildren ?? 0) >= 2, String(connHit?.matchedChildren));

  // Table query hits table section and returns complete table
  const tableHits = await store.search("No API key found auth.json", { limit: 2 });
  check(
    "table search hits troubleshooting section with intact table",
    tableHits[0]?.sectionPath === "飞书通道指南 > 故障排查表" && tableHits[0]?.text.includes("| 现象 | 根因 | 处理方式 |"),
    tableHits[0]?.sectionPath,
  );

  // re-ingest replaces instead of duplicating (both parents and children)
  const beforeChunks = store.stats().chunks;
  const beforeParents = store.stats().parents;
  await store.add("feishu.md", "完全不同的内容，讲的是别的事。");
  check("re-ingest replaces chunks", store.stats().chunks < beforeChunks, `${beforeChunks} -> ${store.stats().chunks}`);
  check("re-ingest replaces parents", store.stats().parents < beforeParents, `${beforeParents} -> ${store.stats().parents}`);
  check("one document listed", store.list().length === 1, String(store.list().length));

  const other = await store.add("qq.md", "OneBot v11 用 WebSocket 收消息，HTTP 发消息。");
  check("second document added", store.list().length === 2, other.source);

  const qqHits = await store.search("怎么发消息", { limit: 2 });
  check("search finds the right document", qqHits[0]?.source === "qq.md", qqHits[0]?.source);

  check("remove works", store.remove("qq.md") === true);
  check("removed doc is gone", store.list().length === 1);
  check("removing twice is false", store.remove("qq.md") === false);

  const empty = await store.search("完全不存在的话题xyzzy", { limit: 3 });
  check("unrelated query returns few/none", empty.length <= 1, String(empty.length));

  const rendered = formatHits(codeHits, "chown 10001");
  check("format includes source", rendered.includes("feishu.md"));
  check("format includes heading breadcrumb", rendered.includes("飞书通道指南 > 长连接接入"));
  check("format includes query", rendered.includes("chown 10001"));

  store.close();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows handle */ }
}

// 7) legacy SQLite schema migration + atomic ingest failure preservation
{
  const dir = mkdtempSync(path.join(tmpdir(), "pi-knowledge-legacy-"));
  const dbPath = path.join(dir, "runtime.db");

  // Simulate pre-upgrade database with old knowledge_chunks table only
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`
    CREATE TABLE knowledge_chunks (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      source          TEXT NOT NULL,
      chunk_no        INTEGER NOT NULL,
      text            TEXT NOT NULL,
      embedding       BLOB,
      embedding_model TEXT,
      created_at      TEXT NOT NULL
    );
  `);
  const legacyText = "历史遗留旧文档：Redis 分布式锁需要配合 Fencing Token 防止旧持锁者覆盖。";
  legacyDb
    .prepare(
      `INSERT INTO knowledge_chunks (source, chunk_no, text, embedding, embedding_model, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run("legacy.md", 0, legacyText, vectorToBlob(hashEmbed(legacyText)), HASH_MODEL, new Date().toISOString());
  legacyDb.close();

  const store = new KnowledgeStore(dir);
  const legacyHits = await store.search("Fencing Token 分布式锁", { limit: 3 });
  check("legacy rows remain searchable after automatic migration", legacyHits.length === 1 && legacyHits[0].source === "legacy.md");
  check("legacy hit falls back to child text cleanly", legacyHits[0]?.parentId === null && legacyHits[0]?.text.includes("Fencing Token"));

  // Atomic ingest: if embed fails mid-way, existing document must NOT be wiped
  const rawDb = openKnowledgeDb(dbPath);
  let threw = false;
  try {
    await addDocument(rawDb, "legacy.md", "# 新版\n\n第一段。\n\n第二段。", {
      embed: async () => {
        throw new Error("simulated embedding outage");
      },
    });
  } catch {
    threw = true;
  }
  rawDb.close();
  check("failed embed throws error", threw);
  const stillThere = await store.search("Fencing Token 分布式锁", { limit: 3 });
  check("failed re-ingest preserves previous document atomically", stillThere.length === 1 && stillThere[0].source === "legacy.md");

  store.close();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows handle */ }
}

// 8) MCP knowledge-server.mjs end-to-end JSON-RPC smoke test
{
  const dir = mkdtempSync(path.join(tmpdir(), "pi-knowledge-mcp-"));
  const dbPath = path.join(dir, "runtime.db");
  const serverPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "mcp", "knowledge-server.mjs");

  const rpcResponses = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverPath], {
      env: { ...process.env, PI_RT_DB: dbPath },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    const responses = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("MCP server timed out"));
    }, 10_000);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      out += chunk;
      let idx = out.indexOf("\n");
      while (idx >= 0) {
        const line = out.slice(0, idx).trim();
        out = out.slice(idx + 1);
        if (line) responses.push(JSON.parse(line));
        idx = out.indexOf("\n");
      }
      if (responses.length >= 4) {
        clearTimeout(timer);
        child.kill();
        resolve(responses);
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "knowledge_add",
        arguments: {
          source: "deploy.md",
          text: "# 部署\n\n## 备份\n\n备份命令：\n```bash\ndocker exec pi-rt node src/cli.ts backup\n```",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "knowledge_list", arguments: {} },
    });
    send({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "knowledge_search", arguments: { query: "backup 备份命令", limit: 3 } },
    });
  });

  const addText = rpcResponses.find((r) => r.id === 2)?.result?.content?.[0]?.text ?? "";
  const listText = rpcResponses.find((r) => r.id === 3)?.result?.content?.[0]?.text ?? "";
  const searchText = rpcResponses.find((r) => r.id === 4)?.result?.content?.[0]?.text ?? "";

  check("MCP knowledge_add reports parent/child counts", addText.includes("父块") && addText.includes("子块"), addText);
  check("MCP knowledge_list shows parent/child summary", listText.includes("deploy.md") && listText.includes("父块"), listText);
  check(
    "MCP knowledge_search backfills full parent with breadcrumb and intact code block",
    searchText.includes("部署 > 备份") && searchText.includes("docker exec pi-rt node src/cli.ts backup"),
    searchText,
  );

  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows handle */ }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
