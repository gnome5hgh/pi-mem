// src/prune.ts
import type { MemStore, SessionSummary } from "./store.ts";
import { truncateOutput } from "./store.ts";
import { getDataDir, log } from "./config.ts";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";

export interface PruneDecision {
  id: number;
  reason: string;
}

export interface PruneResult {
  project: string;
  deleted: number;
  orphanObservationsDeleted: number;
  reasons: PruneDecision[];
  backedUpTo: string | null;
}

export const PRUNE_CHAR_BUDGET = 60_000;
export const PRUNE_BATCH_SIZE = 30;
export const ORPHAN_OBSERVATION_MAX_AGE_DAYS = 30;

// One-line compact form of a summary for the LLM reviewer: id + date +
// truncated request/learned (the fields that carry the knowledge).
export function compactSummary(s: SessionSummary): string {
  const date = new Date(s.createdAtEpoch).toISOString().slice(0, 10);
  const request = truncateOutput(s.request ?? "", 120);
  const learned = truncateOutput(s.learned ?? "", 300);
  return `id=${s.id} date=${date} request=${request} learned=${learned}`;
}

export function buildPrunePrompt(
  items: Array<{ id: number; date: string; request: string; learned: string }>,
  baseline: string | null,
): string {
  const list = items
    .map((i) => `- id=${i.id} | ${i.date} | request: ${i.request} | learned: ${i.learned}`)
    .join("\n");
  return [
    "You are reviewing a project's memory summaries (chronologically ordered, oldest first).",
    "Mark summaries that are now WRONG or USELESS for deletion:",
    "1. ERROR: contradicted by a newer summary (e.g. approach A was replaced by approach B).",
    "2. OUTDATED: superseded or obsolete information (stale versions, reverted decisions).",
    "3. REDUNDANT: content duplicated by a newer summary (keep the newest one).",
    "Output ONLY a JSON object: {\"deletions\": [{\"id\": <numeric id>, \"reason\": \"<short why>\"}], \"baseline\": \"<condensed list of still-valid knowledge from these items, for comparison against later batches>\"}",
    baseline ? `Still-valid knowledge from earlier batches:\n${baseline}` : "",
    "Summaries (oldest first):",
    list,
  ]
    .filter((l) => l !== "")
    .join("\n");
}

export function extractDecisions(res: unknown): PruneDecision[] {
  try {
    const obj = res as { deletions?: unknown };
    if (!obj || !Array.isArray(obj.deletions)) return [];
    const out: PruneDecision[] = [];
    for (const d of obj.deletions) {
      if (!d || typeof d !== "object") continue;
      const dd = d as { id?: unknown; reason?: unknown };
      if (typeof dd.id === "number" && typeof dd.reason === "string") {
        out.push({ id: dd.id, reason: dd.reason });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function extractBaseline(res: unknown, fallback: string | null): string | null {
  try {
    const obj = res as { baseline?: unknown };
    if (obj && typeof obj.baseline === "string" && obj.baseline.trim()) return obj.baseline;
  } catch {
    // fall through
  }
  return fallback;
}

export function resolvePruneTargets(store: MemStore, cwd: string, all: boolean): string[] {
  return all ? store.getProjects() : [store.getProjectName(cwd)];
}

export async function runPrune(deps: {
  store: MemStore;
  project: string;
  callLLM: (prompt: string) => Promise<unknown>;
}): Promise<PruneResult> {
  const { store, project, callLLM } = deps;
  // 1. collect every summary for the project, ascending by epoch
  const all: SessionSummary[] = [];
  let offset = 0;
  for (;;) {
    const page = store.listSessions({ project, offset, limit: 50 });
    all.push(...page.items);
    if (offset + page.items.length >= page.total) break;
    offset += page.items.length;
  }
  all.sort((a, b) => a.createdAtEpoch - b.createdAtEpoch || a.id - b.id);

  if (all.length === 0) {
    // Nothing to review: still sweep orphan observations, skip the LLM call.
    const orphanObservationsDeleted = store.deleteOrphanObservations(ORPHAN_OBSERVATION_MAX_AGE_DAYS);
    return { project, deleted: 0, orphanObservationsDeleted, reasons: [], backedUpTo: null };
  }

  // 2. LLM review: single full pass when compact input fits the budget,
  // otherwise ascending batches carrying a rolling baseline of still-valid
  // knowledge so cross-batch contradictions stay visible.
  const items = all.map((s) => ({
    id: s.id,
    date: new Date(s.createdAtEpoch).toISOString().slice(0, 10),
    request: truncateOutput(s.request ?? "", 120),
    learned: truncateOutput(s.learned ?? "", 300),
  }));
  const decisions: PruneDecision[] = [];
  let baseline: string | null = null;
  const totalChars = items.map((i) => `- id=${i.id} | ${i.date} | request: ${i.request} | learned: ${i.learned}`).join("\n").length;
  const reviewBatch = async (batch: typeof items, bl: string | null): Promise<string | null> => {
    const res = await callLLM(buildPrunePrompt(batch, bl)).catch((err) => {
      log("error", "prune batch LLM call failed", { project, error: err instanceof Error ? err.message : String(err) });
      return null;
    });
    if (res === null) return bl; // batch failed: keep previous baseline, delete nothing
    decisions.push(...extractDecisions(res));
    return extractBaseline(res, bl);
  };
  if (totalChars <= PRUNE_CHAR_BUDGET) {
    await reviewBatch(items, null);
  } else {
    for (let i = 0; i < items.length; i += PRUNE_BATCH_SIZE) {
      baseline = await reviewBatch(items.slice(i, i + PRUNE_BATCH_SIZE), baseline);
    }
  }

  // 3. backup before deleting — decisions are scoped to the fetched rows
  // (LLM ids are globally sequential; an id from another project or a row
  // inserted after the fetch must never reach the delete) and deduped.
  const deletable = new Set(all.map((s) => s.id));
  const targets = decisions.filter((d) => deletable.has(d.id));
  const ids = new Set(targets.map((d) => d.id));
  const backedUpTo = backupRows(all, ids);

  // 4. delete + 5. orphan observations
  const deleted = store.deleteSessionsByIds([...ids]);
  const orphanObservationsDeleted = store.deleteOrphanObservations(ORPHAN_OBSERVATION_MAX_AGE_DAYS);
  return { project, deleted, orphanObservationsDeleted, reasons: decisions, backedUpTo };
}

function backupRows(all: SessionSummary[], ids: Set<number>): string | null {
  if (ids.size === 0) return null;
  const dir = join(getDataDir(), "backups");
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const path = join(dir, `prune-${stamp}.json`);
  const rows = all.filter((s) => ids.has(s.id));
  writeFileSync(path, JSON.stringify({ createdAt: new Date().toISOString(), rows }, null, 2), "utf8");
  return path;
}
