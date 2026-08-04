// src/search.ts
import type { SearchHit } from "./store.ts";

// FTS5 Boolean operators (AND/OR/NOT/NEAR) are case-sensitive, uppercase-only
// keywords; if quoted they become required literal terms, so a natural-language
// query like "auth and token" would never match a doc containing "auth token".
// Filter them out as noise words. Every remaining term is quoted, so no FTS5
// operator syntax can ever leak into the MATCH expression (a leading bare NOT
// would otherwise be a syntax error).
const FTS_KEYWORDS = new Set(["and", "or", "not", "near"]);

export function buildFtsMatch(query: string): string {
  const terms = query
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .filter((t) => !FTS_KEYWORDS.has(t.toLowerCase()))
    .map((t) => `"${t.replace(/"/g, "")}"`);
  return terms.join(" AND ");
}

export function formatHits(hits: SearchHit[], maxLen = 200): string {
  if (hits.length === 0) return "(no results)";
  return hits
    .map((h) => {
      // UTC date (YYYY-MM-DD): toISOString() is always UTC, so the rendered
      // date is stable regardless of the viewer's timezone.
      const date = new Date(h.createdAtEpoch).toISOString().slice(0, 10);
      const text = h.text.length > maxLen ? h.text.slice(0, maxLen) + "..." : h.text;
      return `[${h.kind}] ${date} ${h.project}: ${text}`;
    })
    .join("\n");
}
