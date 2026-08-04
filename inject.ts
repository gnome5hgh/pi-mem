// src/inject.ts
import type { MemStore, SessionSummary, SearchHit } from "./store.ts";
import { buildFtsMatch } from "./search.ts";

export interface InjectDeps {
  store: MemStore;
  project: string;
  prompt: string;
  maxSummaries: number;
  maxObservations: number;
}

const MAX_TOTAL = 2000;

export function buildInjection(deps: InjectDeps): { content: string } | null {
  const { store, project, prompt, maxSummaries, maxObservations } = deps;
  const sections: string[] = [];

  const summaries: SessionSummary[] = store.getRecentSessions(project, maxSummaries);
  if (summaries.length > 0) {
    const lines = summaries.map((s) => {
      const date = new Date(s.createdAtEpoch).toISOString().slice(0, 10);
      const extra = s.nextSteps ? ` (next steps: ${s.nextSteps.slice(0, 80)})` : "";
      return `- ${date}: ${s.request?.slice(0, 120) ?? ""}${extra}`;
    });
    sections.push("Recent sessions for this project:\n" + lines.join("\n"));
  }

  const match = buildFtsMatch(prompt);
  let related: SearchHit[] = [];
  if (match) {
    related = store.searchFts(match, { project, limit: maxObservations });
  }
  const lines = related
    .filter((h) => h.kind === "observation")
    .map((h) => {
      const date = new Date(h.createdAtEpoch).toISOString().slice(0, 10);
      return `- ${date}: ${h.text.slice(0, 150)}`;
    });
  // Slice BEFORE the emptiness guard: searchFts clamps its limit to >= 1, so
  // with maxObservations = 0 the lines are non-empty while `kept` is empty —
  // guarding on `lines` would push a dangling "Related past work:" header with
  // zero bullets. Guarding on the sliced result keeps positive caps identical
  // and drops the section entirely when the cap admits nothing.
  const kept = lines.slice(0, maxObservations);
  if (kept.length > 0) {
    sections.push("Related past work:\n" + kept.join("\n"));
  }

  if (sections.length === 0) return null;
  let content = "Memory from past pi sessions (reference only):\n" + sections.join("\n\n");
  if (content.length > MAX_TOTAL) {
    content = content.slice(0, MAX_TOTAL) + "\n...[truncated]";
  }
  return { content };
}
