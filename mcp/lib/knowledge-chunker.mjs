/**
 * Structured semantic chunker for Tree-Agent's document knowledge base.
 *
 * Pipeline (zero external dependencies):
 *   1. Parse Markdown/plain text into typed blocks via a single-pass state machine:
 *      heading / fenced code / GFM table / list / blockquote / paragraph.
 *      Code fences are opaque — `# comments` or `|---|` inside code are never misparsed.
 *   2. Maintain a heading hierarchy stack (H1..H6) so every block carries its exact
 *      `headingPath` / `sectionPath` breadcrumb, and orphan headings never become empty chunks.
 *   3. Bind short lead-in descriptions (e.g. "配置示例如下：") to immediately following
 *      code / table / list blocks so protected blocks keep their semantic anchor.
 *   4. Assemble Parent chunks (large context windows for LLM backfill, never crossing heading
 *      boundaries) and Child chunks inside each Parent (small retrieval units with breadcrumb
 *      injection for embedding & lexical recall).
 *   5. Protect code blocks and tables: keep them atomic whenever they fit, and fall back to
 *      boundary-safe splitting (function/blank-line + re-fenced code; row-wise + repeated table
 *      header) with zero sliding-window overlap on structured blocks.
 */

export const CHUNK_CHARS = 600;
export const CHUNK_OVERLAP = 80;

export const DEFAULT_PARENT_CHARS = 1200;
export const DEFAULT_CHILD_CHARS = 360;
export const DEFAULT_CHILD_OVERLAP = 60;
export const DEFAULT_CODE_PROTECT_CHARS = 850;
export const DEFAULT_TABLE_PROTECT_CHARS = 850;

const HEADING_RE = /^(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/;
const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const LIST_ITEM_RE = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/;
const BLOCKQUOTE_RE = /^[ \t]*>[ \t]?/;
const CODE_DECL_RE =
  /^[ \t]*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\b|class\b|interface\b|type\b|def\b|func\b|struct\b|impl\b|enum\b|const\s+\w+\s*=\s*(?:async\s+)?\()/;

function isTableSep(line) {
  return TABLE_SEP_RE.test(line) && line.includes("|") && line.includes("-");
}

function looksLikeTableRow(line) {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.includes("|")) return false;
  // Require at least two cells (either `a | b` or `| a |`)
  const parts = trimmed.replace(/^\|/, "").replace(/\|$/, "").split("|");
  return parts.length >= 2;
}

function isLeadInParagraph(text) {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 120) return false;
  if (/[：:]$/.test(trimmed)) return true;
  if (/(?:如下|以下|示例|例子|格式|参数|字段|表格|代码|命令|配置|说明)[。：:]?$/.test(trimmed)) {
    return true;
  }
  return false;
}

/**
 * Single-pass FSM parser turning Markdown/text into structured semantic blocks.
 *
 * @param {string} rawText
 * @returns {Array<
 *   | { type: "heading"; level: number; title: string; text: string }
 *   | { type: "code"; lang: string; fence: string; body: string; text: string; leadIn?: string }
 *   | { type: "table"; headerLine: string; sepLine: string; rows: string[]; text: string; leadIn?: string }
 *   | { type: "list"; items: string[]; text: string; leadIn?: string }
 *   | { type: "blockquote"; text: string }
 *   | { type: "paragraph"; text: string }
 * >}
 */
export function parseStructuredBlocks(rawText) {
  const normalized = String(rawText ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!normalized.trim()) return [];

  const lines = normalized.split("\n");
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Skip blank lines
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 1) Fenced code block (opaque: headings/tables inside are ignored)
    const fenceMatch = line.match(FENCE_OPEN_RE);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const fenceChar = fence[0];
      const fenceLen = fence.length;
      const lang = fenceMatch[2].trim();
      const bodyLines = [];
      i += 1;
      const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      while (i < lines.length && !closeRe.test(lines[i])) {
        bodyLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // consume closing fence
      const body = bodyLines.join("\n");
      const text = `${fence}${lang}\n${body}\n${fence}`;
      blocks.push({ type: "code", lang, fence, body, text });
      continue;
    }

    // 2) ATX heading
    const headingMatch = line.match(HEADING_RE);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const title = headingMatch[2].trim();
      blocks.push({ type: "heading", level, title, text: `${"#".repeat(level)} ${title}` });
      i += 1;
      continue;
    }

    // 3) GFM table: header row + separator line + body rows
    if (i + 1 < lines.length && looksLikeTableRow(line) && isTableSep(lines[i + 1])) {
      const headerLine = line.trim();
      const sepLine = lines[i + 1].trim();
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && looksLikeTableRow(lines[i])) {
        // Stop if a new heading or fence starts unexpectedly
        if (HEADING_RE.test(lines[i]) || FENCE_OPEN_RE.test(lines[i])) break;
        rows.push(lines[i].trim());
        i += 1;
      }
      const text = [headerLine, sepLine, ...rows].join("\n");
      blocks.push({ type: "table", headerLine, sepLine, rows, text });
      continue;
    }

    // 4) Blockquote
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines = [];
      while (i < lines.length && BLOCKQUOTE_RE.test(lines[i])) {
        quoteLines.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: "blockquote", text: quoteLines.join("\n").trim() });
      continue;
    }

    // 5) List block (keeps item boundaries intact, including indented continuation lines)
    if (LIST_ITEM_RE.test(line)) {
      const items = [];
      let current = [line];
      i += 1;
      while (i < lines.length) {
        const next = lines[i];
        if (!next.trim()) {
          // Allow single blank line between loose list items if next non-blank is also a list item
          if (i + 1 < lines.length && LIST_ITEM_RE.test(lines[i + 1])) {
            i += 1;
            continue;
          }
          break;
        }
        if (FENCE_OPEN_RE.test(next) || HEADING_RE.test(next)) break;
        if (i + 1 < lines.length && looksLikeTableRow(next) && isTableSep(lines[i + 1])) break;
        if (LIST_ITEM_RE.test(next)) {
          items.push(current.join("\n").trimEnd());
          current = [next];
          i += 1;
          continue;
        }
        // Indented continuation belonging to current list item
        if (/^[ \t]{2,}/.test(next)) {
          current.push(next);
          i += 1;
          continue;
        }
        break;
      }
      items.push(current.join("\n").trimEnd());
      blocks.push({ type: "list", items, text: items.join("\n") });
      continue;
    }

    // 6) Paragraph: accumulate consecutive plain text lines until a blank line or structural block
    const paraLines = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (!cur.trim()) break;
      if (FENCE_OPEN_RE.test(cur) || HEADING_RE.test(cur) || BLOCKQUOTE_RE.test(cur) || LIST_ITEM_RE.test(cur)) {
        break;
      }
      // Lookahead: if this line is the header of a table starting right here, stop paragraph before it
      if (i + 1 < lines.length && looksLikeTableRow(cur) && isTableSep(lines[i + 1])) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }
    const text = paraLines.join("\n").trim();
    if (text) blocks.push({ type: "paragraph", text });
  }

  return bindLeadIns(blocks);
}

/**
 * Attach short introductory paragraphs (ending in `:` / `：` etc.) to the immediately following
 * code/table/list block so protected blocks stay coupled with their semantic description.
 */
function bindLeadIns(blocks) {
  const result = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const cur = blocks[i];
    const next = blocks[i + 1];
    if (
      cur.type === "paragraph" &&
      next &&
      (next.type === "code" || next.type === "table" || next.type === "list") &&
      isLeadInParagraph(cur.text)
    ) {
      result.push({
        ...next,
        leadIn: cur.text,
        text: `${cur.text}\n${next.text}`,
      });
      i += 1;
      continue;
    }
    result.push(cur);
  }
  return result;
}

/**
 * Group blocks into heading sections while maintaining an H1..H6 hierarchy stack.
 * Empty parent headings only update the stack and never emit orphan empty sections.
 */
export function groupIntoSections(blocks) {
  const stack = [];
  const sections = [];
  let current = null;

  const ensureSection = () => {
    if (!current) {
      current = {
        headingPath: stack.map((item) => item.title),
        sectionPath: stack.map((item) => item.title).join(" > "),
        headingLine: stack.length > 0 ? `${"#".repeat(stack[stack.length - 1].level)} ${stack[stack.length - 1].title}` : "",
        blocks: [],
      };
    }
    return current;
  };

  const flush = () => {
    if (current && current.blocks.length > 0) {
      sections.push(current);
    }
    current = null;
  };

  for (const block of blocks) {
    if (block.type === "heading") {
      flush();
      while (stack.length > 0 && stack[stack.length - 1].level >= block.level) {
        stack.pop();
      }
      stack.push({ level: block.level, title: block.title });
      continue;
    }
    ensureSection().blocks.push(block);
  }
  flush();
  return sections;
}

/**
 * Split plain text on natural sentence/paragraph boundaries with overlap.
 * Guarantees forward progress even when overlap >= maxChars.
 */
export function splitPlainText(text, maxChars = DEFAULT_CHILD_CHARS, overlap = DEFAULT_CHILD_OVERLAP) {
  const normalized = String(text ?? "").replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];

  const safeOverlap = Math.max(0, Math.min(overlap, maxChars - 1));
  const out = [];
  let start = 0;

  while (start < normalized.length) {
    let end = Math.min(normalized.length, start + maxChars);
    if (end < normalized.length) {
      const window = normalized.slice(start, end);
      const boundary = Math.max(
        window.lastIndexOf("\n\n"),
        window.lastIndexOf("。"),
        window.lastIndexOf("！"),
        window.lastIndexOf("？"),
        window.lastIndexOf("!"),
        window.lastIndexOf("?"),
        window.lastIndexOf("；"),
        window.lastIndexOf(";"),
        window.lastIndexOf("\n"),
      );
      if (boundary > maxChars * 0.5) {
        end = start + boundary + 1;
      } else {
        // Fallback to whitespace boundary for English text before hard cut
        const space = window.lastIndexOf(" ");
        if (space > maxChars * 0.6) end = start + space + 1;
      }
    }
    const piece = normalized.slice(start, end).trim();
    if (piece) out.push(piece);
    if (end >= normalized.length) break;

    let nextStart = Math.max(end - safeOverlap, start + 1);
    // Align overlap start to a cleaner boundary if close
    if (nextStart > start + 1 && safeOverlap > 0) {
      const prefix = normalized.slice(nextStart, end);
      const cleanBreak = prefix.search(/[。！？!?\n]/);
      if (cleanBreak >= 0 && cleanBreak < Math.floor(safeOverlap * 0.45)) {
        nextStart = nextStart + cleanBreak + 1;
      }
    }
    start = Math.max(nextStart, start + 1);
  }
  return out;
}

function splitCodeBlockParts(block, maxChars = DEFAULT_CODE_PROTECT_CHARS) {
  if (block.text.length <= maxChars) {
    return [{ type: "code", lang: block.lang, fence: block.fence, body: block.body, text: block.text, leadIn: block.leadIn }];
  }

  const fence = block.fence || "```";
  const lang = block.lang || "";
  const headerOverhead = `${fence}${lang}\n\n${fence}`.length;
  const leadOverhead = block.leadIn ? block.leadIn.length + 1 : 0;
  const bodyBudget = Math.max(120, maxChars - headerOverhead);
  const firstBudget = Math.max(120, maxChars - headerOverhead - leadOverhead);

  // Step 1: divide body into logical segments at blank lines or top-level declarations
  const lines = block.body.split("\n");
  const segments = [];
  let current = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (current.length > 0 && (CODE_DECL_RE.test(line) || (line.trim() === "" && current.join("\n").length >= bodyBudget * 0.5))) {
      segments.push(current.join("\n"));
      current = line.trim() === "" ? [] : [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) segments.push(current.join("\n"));

  // Step 2: if any single segment exceeds bodyBudget, split it strictly on line boundaries
  const boundedSegments = [];
  for (const seg of segments) {
    if (seg.length <= bodyBudget) {
      boundedSegments.push(seg);
      continue;
    }
    const segLines = seg.split("\n");
    let buf = [];
    let bufLen = 0;
    for (const segLine of segLines) {
      const addLen = (buf.length > 0 ? 1 : 0) + segLine.length;
      if (buf.length > 0 && bufLen + addLen > bodyBudget) {
        boundedSegments.push(buf.join("\n"));
        buf = [segLine];
        bufLen = segLine.length;
      } else {
        buf.push(segLine);
        bufLen += addLen;
      }
    }
    if (buf.length > 0) boundedSegments.push(buf.join("\n"));
  }

  // Step 3: greedily pack segments into code slices, each re-fenced cleanly
  const pieces = [];
  let acc = [];
  let accLen = 0;
  for (const seg of boundedSegments) {
    const limit = pieces.length === 0 ? firstBudget : bodyBudget;
    const addLen = (acc.length > 0 ? 2 : 0) + seg.length;
    if (acc.length > 0 && accLen + addLen > limit) {
      pieces.push(acc.join("\n\n"));
      acc = [seg];
      accLen = seg.length;
    } else {
      acc.push(seg);
      accLen += addLen;
    }
  }
  if (acc.length > 0) pieces.push(acc.join("\n\n"));

  return pieces.map((body, idx) => {
    const leadIn = idx === 0 ? block.leadIn : undefined;
    const fenced = `${fence}${lang}\n${body}\n${fence}`;
    return {
      type: "code",
      lang,
      fence,
      body,
      leadIn,
      text: leadIn ? `${leadIn}\n${fenced}` : fenced,
    };
  });
}

/**
 * Protect a code block: keep atomic if <= maxChars; otherwise split along top-level
 * declarations / blank lines / line boundaries and re-wrap every slice with its fence.
 * Never applies sliding-window overlap.
 */
export function splitCodeBlock(block, maxChars = DEFAULT_CODE_PROTECT_CHARS) {
  return splitCodeBlockParts(block, maxChars).map((part) => part.text);
}

function splitTableBlockParts(block, maxChars = DEFAULT_TABLE_PROTECT_CHARS) {
  if (block.text.length <= maxChars || block.rows.length === 0) {
    return [{
      type: "table",
      headerLine: block.headerLine,
      sepLine: block.sepLine,
      rows: block.rows,
      leadIn: block.leadIn,
      text: block.text,
    }];
  }

  const headerPrefix = `${block.headerLine}\n${block.sepLine}`;
  const leadPrefix = block.leadIn ? `${block.leadIn}\n` : "";

  const slices = [];
  let batch = [];
  let batchLen = 0;

  const flushBatch = () => {
    if (batch.length === 0) return;
    const leadIn = slices.length === 0 ? block.leadIn : undefined;
    const prefix = leadIn ? `${leadPrefix}${headerPrefix}` : headerPrefix;
    slices.push({
      type: "table",
      headerLine: block.headerLine,
      sepLine: block.sepLine,
      rows: [...batch],
      leadIn,
      text: `${prefix}\n${batch.join("\n")}`,
    });
    batch = [];
    batchLen = 0;
  };

  for (const row of block.rows) {
    const prefixLen = (slices.length === 0 ? leadPrefix.length : 0) + headerPrefix.length;
    const addLen = 1 + row.length;
    if (batch.length > 0 && prefixLen + batchLen + addLen > maxChars) {
      flushBatch();
    }
    batch.push(row);
    batchLen += addLen;
  }
  flushBatch();

  return slices;
}

/**
 * Protect a Markdown table: keep atomic if <= maxChars; otherwise split row-wise and
 * repeat the table header + separator row in every slice. Never applies character overlap.
 */
export function splitTableBlock(block, maxChars = DEFAULT_TABLE_PROTECT_CHARS) {
  return splitTableBlockParts(block, maxChars).map((part) => part.text);
}

/**
 * Split a list block strictly on list-item boundaries, preserving its lead-in on each piece.
 */
function splitListBlockParts(block, maxChars = DEFAULT_CHILD_CHARS) {
  if (block.text.length <= maxChars) {
    return [{ type: "list", items: block.items, leadIn: block.leadIn, text: block.text }];
  }

  const leadPrefix = block.leadIn ? `${block.leadIn}\n` : "";
  const slices = [];
  let batch = [];
  let batchLen = 0;

  const flushBatch = () => {
    if (batch.length === 0) return;
    slices.push({
      type: "list",
      items: [...batch],
      leadIn: block.leadIn,
      text: `${leadPrefix}${batch.join("\n")}`,
    });
    batch = [];
    batchLen = 0;
  };

  for (const item of block.items) {
    if (item.length + leadPrefix.length > maxChars && batch.length === 0) {
      const subParts = splitPlainText(item, Math.max(120, maxChars - leadPrefix.length), 0);
      for (const part of subParts) {
        slices.push({
          type: "list",
          items: [part],
          leadIn: block.leadIn,
          text: `${leadPrefix}${part}`,
        });
      }
      continue;
    }
    const addLen = (batch.length > 0 ? 1 : 0) + item.length;
    if (batch.length > 0 && leadPrefix.length + batchLen + addLen > maxChars) {
      flushBatch();
    }
    batch.push(item);
    batchLen += addLen;
  }
  flushBatch();
  return slices;
}

/**
 * Expand any oversized block so no single unit exceeds parentMaxChars while preserving
 * code fences and table headers, keeping structured sub-fields consistent.
 */
function normalizeBlocksForParent(blocks, parentMaxChars, overlap) {
  const units = [];
  for (const block of blocks) {
    if (block.text.length <= parentMaxChars) {
      units.push(block);
      continue;
    }
    if (block.type === "code") {
      units.push(...splitCodeBlockParts(block, parentMaxChars));
      continue;
    }
    if (block.type === "table") {
      units.push(...splitTableBlockParts(block, parentMaxChars));
      continue;
    }
    if (block.type === "list") {
      units.push(...splitListBlockParts(block, parentMaxChars));
      continue;
    }
    for (const slice of splitPlainText(block.text, parentMaxChars, overlap)) {
      units.push({ type: block.type, text: slice });
    }
  }
  return units;
}

/** Build breadcrumb prefix injected into `embedText` (not `rawText`). */
export function buildBreadcrumbPrefix(source, sectionPath) {
  const parts = [];
  if (source && String(source).trim()) parts.push(String(source).trim());
  if (sectionPath && String(sectionPath).trim()) parts.push(String(sectionPath).trim());
  if (parts.length === 0) return "";
  return `[${parts.join(" > ")}]\n`;
}

/**
 * Split a Parent's blocks into small Child chunks for high-precision retrieval.
 *
 * - Code blocks and tables are emitted as standalone protected children (never merged with
 *   unrelated paragraphs and never given sliding-window overlap).
 * - Adjacent plain paragraphs/blockquotes are packed up to `childMaxChars`; oversized ones
 *   split on sentence boundaries with `childOverlap`.
 */
function buildChildrenForParent(parentBlocks, options) {
  const {
    source,
    sectionPath,
    headingPath,
    childMaxChars,
    childOverlap,
    codeProtectChars,
    tableProtectChars,
    listProtectChars,
  } = options;

  const prefix = buildBreadcrumbPrefix(source, sectionPath);
  const children = [];
  let textBuf = [];
  let textBufLen = 0;

  const pushChild = (rawText, blockType) => {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    children.push({
      rawText: trimmed,
      embedText: prefix ? `${prefix}${trimmed}` : trimmed,
      blockType,
      headingPath,
      sectionPath,
    });
  };

  const flushTextBuf = () => {
    if (textBuf.length === 0) return;
    const joined = textBuf.join("\n\n");
    textBuf = [];
    textBufLen = 0;
    for (const piece of splitPlainText(joined, childMaxChars, childOverlap)) {
      pushChild(piece, "text");
    }
  };

  for (const block of parentBlocks) {
    if (block.type === "code") {
      flushTextBuf();
      const slices = splitCodeBlock(block, codeProtectChars);
      for (const slice of slices) pushChild(slice, "code");
      continue;
    }
    if (block.type === "table") {
      flushTextBuf();
      const slices = splitTableBlock(block, tableProtectChars);
      for (const slice of slices) pushChild(slice, "table");
      continue;
    }
    if (block.type === "list") {
      flushTextBuf();
      const slices = splitListBlockParts(block, listProtectChars).map((p) => p.text);
      for (const slice of slices) pushChild(slice, "list");
      continue;
    }

    // Plain paragraph or blockquote: pack small adjacent paragraphs together
    const addLen = (textBuf.length > 0 ? 2 : 0) + block.text.length;
    if (textBuf.length > 0 && textBufLen + addLen > childMaxChars) {
      flushTextBuf();
    }
    if (block.text.length > childMaxChars) {
      flushTextBuf();
      for (const piece of splitPlainText(block.text, childMaxChars, childOverlap)) {
        pushChild(piece, "text");
      }
    } else {
      const nextAddLen = (textBuf.length > 0 ? 2 : 0) + block.text.length;
      textBuf.push(block.text);
      textBufLen += nextAddLen;
    }
  }
  flushTextBuf();
  return children;
}

/**
 * Full structured Parent-Child chunking pipeline.
 *
 * @param {string} text
 * @param {{
 *   source?: string;
 *   parentMaxChars?: number;
 *   childMaxChars?: number;
 *   childOverlap?: number;
 *   codeProtectChars?: number;
 *   tableProtectChars?: number;
 * }} [options]
 * @returns {{
 *   parents: Array<{
 *     parentNo: number;
 *     headingPath: string[];
 *     sectionPath: string;
 *     text: string;
 *     hasCode: boolean;
 *     hasTable: boolean;
 *     children: Array<{
 *       chunkNo: number;
 *       parentNo: number;
 *       blockType: string;
 *       headingPath: string[];
 *       sectionPath: string;
 *       rawText: string;
 *       embedText: string;
 *     }>;
 *   }>;
 *   children: Array<{
 *     chunkNo: number;
 *     parentNo: number;
 *     blockType: string;
 *     headingPath: string[];
 *     sectionPath: string;
 *     rawText: string;
 *     embedText: string;
 *   }>;
 * }}
 */
export function chunkDocument(text, options = {}) {
  const source = options.source ?? "";
  const parentMaxChars = Math.max(200, options.parentMaxChars ?? DEFAULT_PARENT_CHARS);
  const childMaxChars = Math.max(100, Math.min(options.childMaxChars ?? DEFAULT_CHILD_CHARS, parentMaxChars));
  const childOverlap = Math.max(0, options.childOverlap ?? DEFAULT_CHILD_OVERLAP);
  const codeProtectChars = Math.max(
    childMaxChars,
    Math.min(options.codeProtectChars ?? DEFAULT_CODE_PROTECT_CHARS, parentMaxChars),
  );
  const tableProtectChars = Math.max(
    childMaxChars,
    Math.min(options.tableProtectChars ?? DEFAULT_TABLE_PROTECT_CHARS, parentMaxChars),
  );
  const listProtectChars = Math.max(
    childMaxChars,
    Math.min(options.listProtectChars ?? Math.max(childMaxChars, 480), parentMaxChars),
  );

  const blocks = parseStructuredBlocks(text);
  if (blocks.length === 0) return { parents: [], children: [] };

  const sections = groupIntoSections(blocks);
  const parents = [];
  const allChildren = [];
  let globalChildNo = 0;

  for (const section of sections) {
    const headingOverhead = section.headingLine ? section.headingLine.length + 2 : 0;
    const effectiveParentBudget = Math.max(200, parentMaxChars - headingOverhead);
    const units = normalizeBlocksForParent(section.blocks, effectiveParentBudget, childOverlap);

    // Pack units within the same heading section into Parent chunks (never crossing headings)
    const parentGroups = [];
    let group = [];
    let groupLen = 0;
    for (const unit of units) {
      const addLen = (group.length > 0 ? 2 : 0) + unit.text.length;
      if (group.length > 0 && groupLen + addLen > effectiveParentBudget) {
        parentGroups.push(group);
        group = [unit];
        groupLen = unit.text.length;
      } else {
        group.push(unit);
        groupLen += addLen;
      }
    }
    if (group.length > 0) parentGroups.push(group);

    for (const parentBlocks of parentGroups) {
      const parentNo = parents.length;
      const bodyText = parentBlocks.map((b) => b.text).join("\n\n").trim();
      const parentText = section.headingLine ? `${section.headingLine}\n\n${bodyText}` : bodyText;
      const hasCode = parentBlocks.some((b) => b.type === "code");
      const hasTable = parentBlocks.some((b) => b.type === "table");

      const rawChildren = buildChildrenForParent(parentBlocks, {
        source,
        sectionPath: section.sectionPath,
        headingPath: section.headingPath,
        childMaxChars,
        childOverlap,
        codeProtectChars,
        tableProtectChars,
        listProtectChars,
      });

      const parentChildren = rawChildren.map((child) => {
        const numbered = {
          chunkNo: globalChildNo,
          parentNo,
          blockType: child.blockType,
          headingPath: child.headingPath,
          sectionPath: child.sectionPath,
          rawText: child.rawText,
          embedText: child.embedText,
        };
        globalChildNo += 1;
        allChildren.push(numbered);
        return numbered;
      });

      parents.push({
        parentNo,
        headingPath: section.headingPath,
        sectionPath: section.sectionPath,
        text: parentText,
        hasCode,
        hasTable,
        children: parentChildren,
      });
    }
  }

  return { parents, children: allChildren };
}

/**
 * Backward-compatible flat chunker returning string chunks.
 * Uses the structured semantic parser so headings, code fences and tables stay intact.
 */
export function chunkText(text, chars = CHUNK_CHARS, overlap = CHUNK_OVERLAP) {
  const normalized = String(text ?? "").replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];
  if (normalized.length <= chars) return [normalized];

  const { children } = chunkDocument(normalized, {
    parentMaxChars: Math.max(chars * 2, DEFAULT_PARENT_CHARS),
    childMaxChars: chars,
    childOverlap: overlap,
    codeProtectChars: chars,
    tableProtectChars: chars,
    listProtectChars: chars,
  });
  return children.map((c) => c.rawText);
}
