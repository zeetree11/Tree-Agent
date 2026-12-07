import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import {
  CHUNK_CHARS,
  CHUNK_OVERLAP,
  DEFAULT_CHILD_CHARS,
  DEFAULT_CHILD_OVERLAP,
  DEFAULT_CODE_PROTECT_CHARS,
  DEFAULT_PARENT_CHARS,
  DEFAULT_TABLE_PROTECT_CHARS,
  buildBreadcrumbPrefix,
  chunkDocument,
  chunkText,
  groupIntoSections,
  parseStructuredBlocks,
  splitCodeBlock,
  splitPlainText,
  splitTableBlock,
} from "../mcp/lib/knowledge-chunker.mjs";
import {
  addDocument,
  formatKnowledgeHits,
  knowledgeStats,
  listDocuments,
  openKnowledgeDb,
  removeDocument,
  searchDocuments,
} from "../mcp/lib/knowledge-store.mjs";

/**
 * Document knowledge base — the "RAG" half that memories deliberately are not.
 *
 * The split matters:
 *
 * - memories answer *"what do I know about this person"* — structured rows, exact scoping, every
 *   claim tied to an event. Retrieval there is a filter, not a similarity search.
 * - knowledge answers *"what does this document say"* — structured documents, parsed into heading
 *   sections with code/table block protection, embedded as small child chunks and backfilled as
 *   large parent blocks.
 *
 * Keeping them apart means a document can never be mistaken for something the user said, and a
 * memory can never be buried by a long PDF.
 */
export {
  CHUNK_CHARS,
  CHUNK_OVERLAP,
  DEFAULT_CHILD_CHARS,
  DEFAULT_CHILD_OVERLAP,
  DEFAULT_CODE_PROTECT_CHARS,
  DEFAULT_PARENT_CHARS,
  DEFAULT_TABLE_PROTECT_CHARS,
  buildBreadcrumbPrefix,
  chunkDocument,
  chunkText,
  groupIntoSections,
  parseStructuredBlocks,
  splitCodeBlock,
  splitPlainText,
  splitTableBlock,
};

export type Chunk = { source: string; index: number; text: string };

export type ChunkBlockType = "text" | "code" | "table" | "list";

export type ChunkOptions = {
  source?: string;
  parentMaxChars?: number;
  childMaxChars?: number;
  childOverlap?: number;
  codeProtectChars?: number;
  tableProtectChars?: number;
  listProtectChars?: number;
};

export type ChildChunkDraft = {
  chunkNo: number;
  parentNo: number;
  blockType: ChunkBlockType;
  headingPath: string[];
  sectionPath: string;
  rawText: string;
  embedText: string;
};

export type ParentChunkDraft = {
  parentNo: number;
  headingPath: string[];
  sectionPath: string;
  text: string;
  hasCode: boolean;
  hasTable: boolean;
  children: ChildChunkDraft[];
};

export type KnowledgeHit = {
  id: number;
  parentId?: number | null;
  source: string;
  chunkNo: number;
  text: string;
  score: number;
  model: string;
  sectionPath?: string;
  matchedText?: string;
  matchedBlockType?: string;
  matchedChildren?: number;
};

export class KnowledgeStore {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    this.db = openKnowledgeDb(path.join(dataDir, "runtime.db"));
  }

  /**
   * Ingest a document: chunk into heading-aware parent/child blocks with code & table protection,
   * embed all child chunks, then atomically replace any previous version for the same source.
   */
  async add(
    source: string,
    text: string,
    options: ChunkOptions = {},
  ): Promise<{ source: string; parents: number; chunks: number; model: string }> {
    return addDocument(this.db, source, text, options);
  }

  /** Small-to-big search: match small child chunks, deduplicate by parent, backfill large parent blocks. */
  async search(
    query: string,
    options: { limit?: number; minScore?: number } = {},
  ): Promise<KnowledgeHit[]> {
    return searchDocuments(this.db, query, options) as Promise<KnowledgeHit[]>;
  }

  list(): Array<{ source: string; parents: number; chunks: number; chars: number }> {
    return listDocuments(this.db);
  }

  remove(source: string): boolean {
    return removeDocument(this.db, source);
  }

  stats(): { documents: number; parents: number; chunks: number; models: string[] } {
    return knowledgeStats(this.db);
  }

  close(): void {
    this.db.close();
  }
}

/** Render hits as the block a model reads: source + heading path first, so quotes stay checkable. */
export function formatHits(hits: KnowledgeHit[], query: string): string {
  return formatKnowledgeHits(hits, query);
}
