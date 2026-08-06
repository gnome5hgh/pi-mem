// src/summarize.ts
import type { MemStore, SessionSummary } from "./store.ts";
import { log } from "./config.ts";

export interface SummaryDeps {
  store: MemStore;
  project: string;
  sessionFile: string;
  summaryModel: string;
  getConversationText: () => string;
  callLLM: (prompt: string, model: string) => Promise<{
    request: string;
    investigated: string;
    learned: string;
    completed: string;
    nextSteps: string;
    worthSaving: boolean;
    skipReason: string;
  }>;
}

let inFlight: Promise<SessionSummary | null> | null = null;

export function buildSummaryPrompt(
  observations: Array<{ toolName: string; output: string }>,
  conversationText: string,
): string {
  const obsText = observations
    .map((o) => `- [${o.toolName}] ${o.output}`)
    .join("\n");
  return [
    "Summarize this pi coding session for future resumption.",
    "Output ONLY a JSON object with keys: request, investigated, learned, completed, next_steps.",
    "request: what the user asked. investigated: what was explored. learned: key facts/decisions. completed: what finished. next_steps: what remains.",
    "Also include worth_saving: true if this exchange contains reusable knowledge, decisions, or progress worth remembering for future sessions; worth_saving: false with a skip_reason if it is only chit-chat, greetings, one-off Q&A, or inconclusive debugging.",
    "",
    "Tool observations:",
    obsText || "(none)",
    "",
    "Conversation:",
    conversationText || "(none)",
  ].join("\n");
}

export async function runSummarization(deps: SummaryDeps): Promise<SessionSummary | null> {
  if (inFlight) return null; // serialize: skip if another summarization is running
  const task = doSummarize(deps).finally(() => {
    inFlight = null;
  });
  inFlight = task;
  return task;
}

async function doSummarize(deps: SummaryDeps): Promise<SessionSummary | null> {
  const { store, project, sessionFile, summaryModel, getConversationText, callLLM } = deps;
  try {
    // last summary time for this session: MAX(created_at_epoch) over the
    // session's summary rows. One indexed query, no cap — the previous
    // getRecentSessions(project, 1000) scan reverted the cursor to 0 once a
    // project had more than 1000 sessions and re-summarized everything.
    const lastSummary = store.getLastSummaryTime(sessionFile);
    const observations = store.getObservationsSince(sessionFile, lastSummary);
    const conversationText = getConversationText();
    if (observations.length === 0 && !conversationText.trim()) {
      return null; // nothing new to summarize
    }
    const summarizeStart = Date.now();
    const prompt = buildSummaryPrompt(
      observations.map((o) => ({ toolName: o.toolName, output: o.output ?? "" })),
      conversationText,
    );
    const result = await callLLM(prompt, summaryModel);
    if (!result.worthSaving) {
      // Not worth remembering: skip the insert, but still clean this round's
      // observations so worthless residue does not linger in Activity/Search.
      store.deleteObservationsBefore(sessionFile, summarizeStart);
      log("info", "summary skipped (not worth saving)", { sessionFile, reason: result.skipReason });
      return null;
    }
    // The inserted row (from store.addSession's RETURNING) doubles as the SSE
    // broadcast payload — the caller reports it to the web UI.
    const row = store.addSession({
      project,
      sessionFile,
      request: result.request,
      investigated: result.investigated,
      learned: result.learned,
      completed: result.completed,
      nextSteps: result.nextSteps,
      model: summaryModel || "current",
      // Session epoch == summarizeStart, so the next run's cursor (max session
      // epoch) equals this run's cleanup cutoff: observations written during
      // the LLM call (epoch > summarizeStart) survive cleanup AND are picked
      // up by the next run. No orphaned observations.
      createdAtEpoch: summarizeStart,
    });
    store.deleteObservationsBefore(sessionFile, summarizeStart);
    return row;
  } catch (err) {
    log("error", "summarization failed, observations kept for retry", { sessionFile, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}
