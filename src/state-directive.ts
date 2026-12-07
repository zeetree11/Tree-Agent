export type StateDirective = { key: string; value: string; ttl?: string };

export type RejectedStateDirective = { raw: string; reason: string };

/**
 * Extract short-state directives from an assistant reply.
 *
 * A tool call would be cleaner, but it requires an extension round-trip through pi's RPC. A
 * directive is a control token the model can emit with the tools it already has, and it is
 * parsed deterministically on our side — so the write is atomic with the reply and never
 * depends on a second model turn.
 *
 * Syntax:
 *   Single key: `<!--state: deploy_port=8080; ttl=7d-->`
 *   Multi key:  `<!--state: drill=字节41题; idx=20; ttl=12h-->`
 *
 * Malformed directives are left untouched in `cleaned` (never half-parsed) AND returned in
 * `rejected` so callers can record an explicit rejection event instead of losing them silently.
 */
const STATE_TAG = /<!--\s*state:\s*([\s\S]*?)-->/gi;
const KEY_PATTERN = /^[a-z0-9][a-z0-9_.:-]{0,63}$/i;
const TTL_PATTERN = /^ttl\s*=\s*([0-9]+\s*[a-z]+)$/i;

export function extractStateDirectives(text: string): {
  directives: StateDirective[];
  rejected: RejectedStateDirective[];
  cleaned: string;
} {
  const directives: StateDirective[] = [];
  const rejected: RejectedStateDirective[] = [];

  const cleaned = (text ?? "").replace(STATE_TAG, (match, body: string) => {
    const parts = String(body)
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean);

    if (parts.length === 0) {
      rejected.push({ raw: match, reason: "空指令" });
      return match;
    }

    let ttl: string | undefined;
    const pairs: Array<{ key: string; value: string }> = [];

    for (const part of parts) {
      const ttlMatch = part.match(TTL_PATTERN);
      if (ttlMatch) {
        ttl = ttlMatch[1].replace(/\s+/g, "");
        continue;
      }
      const eq = part.indexOf("=");
      if (eq === -1) {
        rejected.push({ raw: match, reason: `缺少等号：${part.slice(0, 40)}` });
        return match;
      }
      const rawKey = part.slice(0, eq).trim();
      const rawValue = part.slice(eq + 1).trim();
      if (!KEY_PATTERN.test(rawKey)) {
        rejected.push({ raw: match, reason: `非法键名：${rawKey.slice(0, 40)}` });
        return match;
      }
      if (!rawValue) {
        rejected.push({ raw: match, reason: `键 ${rawKey} 缺少值` });
        return match;
      }
      pairs.push({ key: rawKey.toLowerCase(), value: rawValue });
    }

    if (pairs.length === 0) {
      rejected.push({ raw: match, reason: "只有 ttl，没有状态键值对" });
      return match;
    }

    for (const pair of pairs) {
      directives.push({ key: pair.key, value: pair.value, ttl });
    }
    return "";
  });

  // Collapse the blank line the removed directive leaves behind.
  return {
    directives,
    rejected,
    cleaned: cleaned.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim(),
  };
}
