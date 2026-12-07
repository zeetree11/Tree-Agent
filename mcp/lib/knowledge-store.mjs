/**
 * Shared SQLite storage & small-to-big (parent-child) retrieval engine for the document
 * knowledge base.
 *
 * Used by both `src/knowledge.ts` (CLI / Web inspect / runtime) and `mcp/knowledge-server.mjs`
 * (MCP tools), guaranteeing identical chunking, schema migration, and retrieval behavior.
 *
 * Schema evolution is strictly additive and idempotent:
 *   - `knowledge_parents` stores large semantic sections (heading-bounded, code/table intact)
 *     returned to the LLM during backfill.
 *   - `knowledge_chunks` stores small embedded child chunks linked to `knowledge_parents(id)`
 *     via `parent_id`, plus `section_path`, `block_type`, and `embed_text`.
 *   - Pre-existing legacy rows (`parent_id IS NULL`) remain readable and searchable without
 *     forced re-ingestion.
 */
import { DatabaseSync } from "node:sqlite";
import { blobToVector, cosine, embedText, vectorToBlob } from "./embed.mjs";
import { chunkDocument } from "./knowledge-chunker.mjs";

const MIGRATION_COLUMNS = [
  ["parent_id", "INTEGER"],
  ["section_path", "TEXT NOT NULL DEFAULT ''"],
  ["block_type", "TEXT NOT NULL DEFAULT 'text'"],
  ["embed_text", "TEXT"],
];

/** Tokenise for lightweight lexical boosting: latin words + CJK bigrams (matches src/hybrid.ts). */
function tokenize(text) {
  const tokens = [];
  for (const word of String(text ?? "").toLowerCase().split(/[^a-z0-9_\u4e00-\u9fa5]+/)) {
    if (!word) continue;
    if (/^[a-z0-9_]+$/.test(word)) {
      tokens.push(word);
      // Also split snake_case identifiers so `knowledge_parents` matches `parents`
      if (word.includes("_")) {
        for (const sub of word.split("_")) {
          if (sub.length >= 2) tokens.push(sub);
        }
      }
      continue;
    }
    if (word.length === 1) tokens.push(word);
    for (let i = 0; i < word.length - 1; i += 1) tokens.push(word.slice(i, i + 2));
  }
  return tokens;
}

function lexicalCoverage(queryTokenSet, docText) {
  if (queryTokenSet.size === 0) return 0;
  const docSet = new Set(tokenize(docText));
  if (docSet.size === 0) return 0;
  let matched = 0;
  for (const token of queryTokenSet) {
    if (docSet.has(token)) matched += 1;
  }
  return matched / queryTokenSet.size;
}

/** Open the SQLite knowledge tables with WAL + idempotent parent-child schema migrations. */
export function openKnowledgeDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_parents (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      source       TEXT NOT NULL,
      parent_no    INTEGER NOT NULL,
      section_path TEXT NOT NULL DEFAULT '',
      text         TEXT NOT NULL,
      has_code     INTEGER NOT NULL DEFAULT 0,
      has_table    INTEGER NOT NULL DEFAULT 0,
      created_at   TEXT NOT NULL
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_chunks (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      source          TEXT NOT NULL,
      chunk_no        INTEGER NOT NULL,
      text            TEXT NOT NULL,
      embedding       BLOB,
      embedding_model TEXT,
      created_at      TEXT NOT NULL,
      parent_id       INTEGER,
      section_path    TEXT NOT NULL DEFAULT '',
      block_type      TEXT NOT NULL DEFAULT 'text',
      embed_text      TEXT
    );
  `);

  // Safe additive migration for databases created before parent-child chunking
  const existingCols = new Set(
    db.prepare("PRAGMA table_info(knowledge_chunks)").all().map((col) => String(col.name)),
  );
  for (const [name, ddl] of MIGRATION_COLUMNS) {
    if (!existingCols.has(name)) {
      db.exec(`ALTER TABLE knowledge_chunks ADD COLUMN ${name} ${ddl};`);
    }
  }

  db.exec("CREATE INDEX IF NOT EXISTS idx_knowledge_source ON knowledge_chunks(source);");
  db.exec("CREATE INDEX IF NOT EXISTS idx_knowledge_parent_id ON knowledge_chunks(parent_id);");
  db.exec("CREATE INDEX IF NOT EXISTS idx_knowledge_parents_source ON knowledge_parents(source);");
  return db;
}

/**
 * Ingest a document with structured parent-child chunking.
 *
 * Embeds all child chunks before mutating SQLite, then atomically swaps the old document's
 * parents and children inside a single `BEGIN IMMEDIATE` transaction so a mid-flight embedding
 * error can never wipe out existing knowledge.
 */
export async function addDocument(db, source, text, options = {}) {
  const name = String(source ?? "").trim();
  if (!name) throw new Error("source 为空");

  const doc = chunkDocument(text, { ...options, source: name });
  if (doc.children.length === 0) throw new Error("文档没有内容");

  const embedFn = options.embed ?? embedText;
  const embeddedChildren = [];
  let model = "";
  for (const child of doc.children) {
    const embedded = await embedFn(child.embedText);
    model = embedded.model;
    embeddedChildren.push({ child, embedded });
  }

  const createdAt = new Date().toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM knowledge_chunks WHERE source = ?").run(name);
    db.prepare("DELETE FROM knowledge_parents WHERE source = ?").run(name);

    const insertParent = db.prepare(
      `INSERT INTO knowledge_parents (source, parent_no, section_path, text, has_code, has_table, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const parentIdByNo = new Map();
    for (const parent of doc.parents) {
      const info = insertParent.run(
        name,
        parent.parentNo,
        parent.sectionPath,
        parent.text,
        parent.hasCode ? 1 : 0,
        parent.hasTable ? 1 : 0,
        createdAt,
      );
      parentIdByNo.set(parent.parentNo, Number(info.lastInsertRowid));
    }

    const insertChild = db.prepare(
      `INSERT INTO knowledge_chunks
         (source, chunk_no, text, embedding, embedding_model, created_at, parent_id, section_path, block_type, embed_text)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const { child, embedded } of embeddedChildren) {
      const parentId = parentIdByNo.get(child.parentNo) ?? null;
      insertChild.run(
        name,
        child.chunkNo,
        child.rawText,
        vectorToBlob(embedded.vector),
        embedded.model,
        createdAt,
        parentId,
        child.sectionPath,
        child.blockType,
        child.embedText,
      );
    }

    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* already rolled back */
    }
    throw error;
  }

  return {
    source: name,
    parents: doc.parents.length,
    chunks: doc.children.length,
    model,
  };
}

/**
 * Small-to-big retrieval:
 *   1. Match against small embedded child chunks (cosine + exact lexical token boost).
 *   2. Group hits by `parent_id`, deduplicating multiple child hits from the same parent.
 *   3. Backfill the full parent block text (falling back to child text for legacy rows).
 */
export async function searchDocuments(db, query, options = {}) {
  const trimmed = String(query ?? "").trim();
  if (!trimmed) return [];

  const limit = Math.min(Math.max(Number(options.limit ?? 5), 1), 20);
  const minScore = options.minScore ?? 0.08;
  const embedFn = options.embed ?? embedText;
  const { vector, model } = await embedFn(trimmed);
  const queryTokenSet = new Set(tokenize(trimmed));

  const rows = db
    .prepare(
      `SELECT
         c.id,
         c.source,
         c.chunk_no,
         c.text,
         c.embedding,
         c.embedding_model,
         c.parent_id,
         c.section_path,
         c.block_type,
         c.embed_text,
         p.parent_no AS parent_no,
         p.section_path AS parent_section_path,
         p.text AS parent_text
       FROM knowledge_chunks c
       LEFT JOIN knowledge_parents p ON c.parent_id = p.id
       WHERE c.embedding IS NOT NULL AND c.embedding_model = ?`,
    )
    .all(model);

  const childHits = [];
  for (const row of rows) {
    const stored = blobToVector(row.embedding ?? null);
    if (!stored || stored.length !== vector.length) continue;
    const vecScore = cosine(vector, stored);
    const searchable = String(row.embed_text ?? row.text ?? "");
    const lex = lexicalCoverage(queryTokenSet, searchable);

    if (vecScore < minScore && lex < 0.5) continue;
    const score =
      vecScore >= minScore
        ? Math.min(1, vecScore + 0.25 * lex)
        : Math.min(1, Math.max(vecScore, 0.35 * lex));

    childHits.push({ row, score });
  }

  childHits.sort((a, b) => b.score - a.score);

  // Deduplicate & aggregate by parent (small-to-big backfill)
  const parentGroups = new Map();
  for (const { row, score } of childHits) {
    const hasParent = row.parent_id !== null && row.parent_id !== undefined && row.parent_text != null;
    const groupKey = hasParent ? `p:${row.parent_id}` : `c:${row.id}`;
    const existing = parentGroups.get(groupKey);
    if (existing) {
      existing.hitCount += 1;
      continue;
    }
    parentGroups.set(groupKey, {
      id: hasParent ? Number(row.parent_id) : Number(row.id),
      parentId: hasParent ? Number(row.parent_id) : null,
      source: String(row.source),
      chunkNo: hasParent ? Number(row.parent_no) : Number(row.chunk_no),
      text: hasParent ? String(row.parent_text) : String(row.text),
      sectionPath: String(hasParent ? row.parent_section_path || row.section_path || "" : row.section_path || ""),
      matchedText: String(row.text),
      matchedBlockType: String(row.block_type || "text"),
      bestScore: score,
      hitCount: 1,
      model: String(row.embedding_model),
    });
  }

  const results = [];
  for (const group of parentGroups.values()) {
    const multiHitBonus = group.hitCount > 1 ? Math.min(0.08, 0.03 * Math.log2(group.hitCount)) : 0;
    results.push({
      id: group.id,
      parentId: group.parentId,
      source: group.source,
      chunkNo: group.chunkNo,
      text: group.text,
      score: Math.min(1, group.bestScore + multiHitBonus),
      model: group.model,
      sectionPath: group.sectionPath,
      matchedText: group.matchedText,
      matchedBlockType: group.matchedBlockType,
      matchedChildren: group.hitCount,
    });
  }

  return results.sort((a, b) => b.score - a.score).slice(0, limit);
}

export function listDocuments(db) {
  const childRows = db
    .prepare(
      `SELECT source, COUNT(*) chunks, SUM(LENGTH(text)) child_chars
         FROM knowledge_chunks GROUP BY source ORDER BY source`,
    )
    .all();
  const parentRows = db
    .prepare(
      `SELECT source, COUNT(*) parents, SUM(LENGTH(text)) parent_chars
         FROM knowledge_parents GROUP BY source`,
    )
    .all();

  const parentMap = new Map(
    parentRows.map((row) => [
      String(row.source),
      { parents: Number(row.parents), chars: Number(row.parent_chars) },
    ]),
  );

  return childRows.map((row) => {
    const source = String(row.source);
    const parentInfo = parentMap.get(source);
    return {
      source,
      parents: parentInfo?.parents ?? 0,
      chunks: Number(row.chunks),
      chars: parentInfo ? parentInfo.chars : Number(row.child_chars),
    };
  });
}

export function removeDocument(db, source) {
  const name = String(source);
  db.exec("BEGIN IMMEDIATE");
  try {
    const c = db.prepare("DELETE FROM knowledge_chunks WHERE source = ?").run(name);
    const p = db.prepare("DELETE FROM knowledge_parents WHERE source = ?").run(name);
    db.exec("COMMIT");
    return Number(c.changes) > 0 || Number(p.changes) > 0;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* already rolled back */
    }
    throw error;
  }
}

export function knowledgeStats(db) {
  const documents = listDocuments(db).length;
  const chunks = Number(db.prepare("SELECT COUNT(*) n FROM knowledge_chunks").get().n);
  const parents = Number(db.prepare("SELECT COUNT(*) n FROM knowledge_parents").get().n);
  const models = db
    .prepare("SELECT DISTINCT embedding_model m FROM knowledge_chunks WHERE embedding_model IS NOT NULL")
    .all()
    .map((row) => String(row.m));
  return { documents, parents, chunks, models };
}

/** Render parent-backfilled hits with source + heading breadcrumb so quotes stay traceable. */
export function formatKnowledgeHits(hits, query) {
  if (hits.length === 0) return `知识库里没有和「${query}」相关的内容。`;
  return [
    `## 知识库命中（${hits.length} 段，query: ${query}）`,
    ...hits.map((hit) => {
      const pathPart = hit.sectionPath ? ` · ${hit.sectionPath}` : "";
      return `\n### ${hit.source} #${hit.chunkNo}${pathPart}（相关度 ${hit.score.toFixed(2)}）\n${hit.text}`;
    }),
  ].join("\n");
}
