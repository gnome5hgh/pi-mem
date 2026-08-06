// src/index.ts
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { platform } from "node:os";
import { MemStore } from "./store.ts";
import { loadConfig, saveConfig, log, getWebPort, getState, saveState } from "./config.ts";
import { runSummarization } from "./summarize.ts";
import { runPrune, resolvePruneTargets } from "./prune.ts";
import { buildInjection } from "./inject.ts";
import { buildFtsMatch, formatHits } from "./search.ts";
import { listAgentSessions } from "./sessions.ts";
import { callSummaryLLM, callLLMJSON } from "./llm.ts";
import { startMemWebServer, resolveUiDir, type MemWebHandle } from "./server.ts";

let store: MemStore | null = null;
let lastSummarizeSession: string | null = null;
// ToolExecutionEndEvent has no `args` field — only tool_execution_start carries args.
// We capture args at start and match them by toolCallId at end.
const pendingArgs = new Map<string, unknown>();
// Post-shutdown guard: after session_shutdown, no further observations are
// recorded until the next session_start resets this flag.
let sessionEnded = false;
// Current agent session file, surfaced to the web server's agent-sessions API
// as the `isCurrent` marker.
let currentSessionFile: string | undefined;
// Web UI server handle + /reload-safe registry: on reload the module is
// re-evaluated in the same process, so a fresh instance closes the previous
// one's listener instead of leaking the port.
let web: MemWebHandle | null = null;
const g = globalThis as unknown as { __piMemWeb?: MemWebHandle };

export default function (pi: ExtensionAPI) {
  // ---------- lifecycle ----------
  pi.on("session_start", (_event, ctx) => {
    try {
      sessionEnded = false;
      if (!store) store = new MemStore();
      // Auto-start the web UI when webEnabled is set; `/mem web` works regardless.
      const config = loadConfig();
      if (config.webEnabled) void ensureWebServer();
      if (config.pruneIntervalDays > 0) {
        const state = getState();
        const due = state.lastPruneEpoch === 0 || Date.now() - state.lastPruneEpoch >= config.pruneIntervalDays * 24 * 60 * 60 * 1000;
        if (due && store) {
          const project = store.getProjectName(ctx.cwd);
          void (async () => {
            try {
              const res = await runPrune({
                store: store!,
                project,
                callLLM: (prompt) => callLLMJSON(ctx, loadConfig().summaryModel, prompt),
              });
              saveState({ lastPruneEpoch: Date.now() });
              log("info", "auto prune done", { project, deleted: res.deleted, orphanObservationsDeleted: res.orphanObservationsDeleted });
            } catch (err) {
              log("error", "auto prune failed", { project, error: err instanceof Error ? err.message : String(err) });
            }
          })();
        }
      }
      currentSessionFile = ctx.sessionManager.getSessionFile();
      web?.setCurrentSessionFile(currentSessionFile);
    } catch (err) {
      log("error", "failed to open store", { error: err instanceof Error ? err.message : String(err) });
    }
  });

  pi.on("session_shutdown", (_event, ctx) => {
    try {
      sessionEnded = true;
      pendingArgs.clear();
      if (web) {
        try { web.close(); } catch { /* ignore */ }
        web = null;
        g.__piMemWeb = undefined;
      }
      if (store && lastSummarizeSession !== ctx.sessionManager.getSessionFile()) {
        void triggerSummarize(ctx); // best-effort fallback
      }
    } catch {
      // ignore
    }
  });

  // ---------- tool arg capture ----------
  pi.on("tool_execution_start", (event, _ctx) => {
    try {
      pendingArgs.set(event.toolCallId, event.args);
    } catch {
      // ignore
    }
  });

  // ---------- observation recording ----------
  pi.on("tool_execution_end", (event, ctx) => {
    try {
      if (!store || sessionEnded) return;
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile) return;
      const project = store.getProjectName(ctx.cwd);
      // args live on tool_execution_start, not tool_execution_end.
      // Retrieve them from the pending map by toolCallId.
      const rawArgs = pendingArgs.get(event.toolCallId);
      pendingArgs.delete(event.toolCallId);
      const args = JSON.stringify(rawArgs ?? {}).slice(0, 2048);
      const output = extractResultText(event.result).slice(0, 2048);
      const obs = store.addObservation({
        project,
        sessionFile,
        toolName: event.toolName,
        args,
        output,
        isError: !!event.isError,
      });
      if (web) web.broadcast("observation", obs);
    } catch (err) {
      log("error", "observation recording failed", { error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---------- summarization ----------
  pi.on("agent_settled", (_event, ctx) => {
    try {
      void triggerSummarize(ctx);
    } catch (err) {
      log("error", "summarize trigger failed", { error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---------- context injection ----------
  pi.on("before_agent_start", (event, ctx) => {
    try {
      if (!store) return;
      const config = loadConfig();
      if (!config.enabled) return;
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile) return;
      const project = store.getProjectName(ctx.cwd);
      const injection = buildInjection({
        store,
        project,
        prompt: event.prompt ?? "",
        maxSummaries: config.maxSummariesInjected,
        maxObservations: config.maxObservationsInjected,
      });
      if (injection) {
        return {
          message: {
            customType: "pi-mem-memory",
            content: injection.content,
            display: true,
          },
        };
      }
    } catch (err) {
      log("error", "injection failed", { error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---------- mem_search tool ----------
  pi.registerTool({
    name: "mem_search",
    label: "Memory Search",
    description:
      "Search pi-mem cross-session memory (past session summaries and tool observations) for this project. Use when the user asks about previous work, project history, past decisions, or things done in earlier sessions.",
    promptGuidelines: [
      "Use mem_search when the user asks about previous work, project history, past decisions, or tasks from earlier sessions.",
      "Keep mem_search queries to 2-4 key terms for best FTS5 recall.",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "Search keywords (2-4 terms recommended)" }),
      scope: Type.Optional(Type.String({ description: "project (default) or all" })),
      limit: Type.Optional(Type.Integer({ description: "Max results, default 5, max 20" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      try {
        if (!store) throw new Error("pi-mem store not available");
        const project = store.getProjectName(ctx.cwd);
        const match = buildFtsMatch(params.query);
        if (!match) return { content: [{ type: "text", text: "Empty query." }], details: {} };
        const hits = store.searchFts(match, {
          project,
          allProjects: params.scope === "all",
          limit: Math.min(params.limit ?? 5, 20),
        });
        return {
          content: [{ type: "text", text: formatHits(hits) }],
          details: { hits },
        };
      } catch (err) {
        throw new Error(`mem_search failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  });

  // ---------- /mem commands ----------
  pi.registerCommand("mem", {
    description: "pi-mem memory: search | status | clear [project|all] | disable | enable | prune [all] | web [off]",
    // Sub-command auto-completion for "/mem <prefix>" (structure-compatible with
    // AutocompleteItem from @earendil-works/pi-tui; not imported to avoid a
    // runtime dependency on that package).
    getArgumentCompletions: (prefix: string): Array<{ value: string; label?: string }> | null => {
      const items = [
        { value: "sessions", label: "sessions — pick a past session to resume" },
        { value: "search", label: "search <keywords> — FTS search memory" },
        { value: "status", label: "status — show store stats" },
        { value: "clear", label: "clear [all] — clear project memory" },
        { value: "prune", label: "prune — LLM-review and delete wrong/outdated memories (current project)" },
        { value: "prune all", label: "prune all — LLM-review and delete wrong/outdated memories (all projects)" },
        { value: "disable", label: "disable — turn off auto injection" },
        { value: "enable", label: "enable — turn on auto injection" },
        { value: "web", label: "web [off] — start/stop web UI" },
      ];
      const filtered = items.filter((i) => i.value.startsWith(prefix));
      return filtered.length > 0 ? filtered : null;
    },
    handler: async (args, ctx) => {
      const [sub, ...rest] = (args ?? "").trim().split(/\s+/);
      switch (sub) {
        case "search": {
          const query = rest.join(" ");
          const match = buildFtsMatch(query);
          if (!store || !match) {
            ctx.ui.notify("Provide search terms: /mem search <keywords>", "warning");
            return;
          }
          const project = store.getProjectName(ctx.cwd);
          const hits = store.searchFts(match, { project, limit: 10 });
          ctx.ui.notify(formatHits(hits).slice(0, 1500), "info");
          return;
        }
        case "sessions": {
          // 在 TUI 内选择历史会话并直接切换恢复（无需浏览器/复制命令）。
          // 复用 sessions.ts 的扫描（项目分组 + 摘要 + 时间，排除 subagent）。
          if (!store) { ctx.ui.notify("pi-mem store not available", "error"); return; }
          const currentFile = ctx.sessionManager.getSessionFile();
          const { projects } = listAgentSessions({ currentSessionFile: currentFile });
          const labels: string[] = [];
          const files: string[] = [];
          for (const p of projects) {
            for (const s of p.sessions) {
              const date = new Date(s.epoch).toISOString().slice(0, 16).replace("T", " ");
              labels.push(`${date} | ${p.name} | ${(s.summary || "(no summary)").slice(0, 60)}${s.isCurrent ? " (current)" : ""}`);
              files.push(s.file);
            }
          }
          if (labels.length === 0) { ctx.ui.notify("No sessions to resume.", "info"); return; }
          const choice = await ctx.ui.select("Resume session:", labels);
          if (!choice) return;
          const file = files[labels.indexOf(choice)];
          if (!file || file === currentFile) {
            ctx.ui.notify("This is already the current session.", "info");
            return;
          }
          await ctx.switchSession(file, {
            withSession: async (newCtx) => {
              newCtx.ui.notify("Session resumed.", "info");
            },
          });
          return;
        }
        case "status": {
          if (!store) { ctx.ui.notify("pi-mem store not available", "error"); return; }
          const s = store.stats();
          const project = store.getProjectName(ctx.cwd);
          ctx.ui.notify(
            `pi-mem: ${project} | sessions: ${s.sessions} | db: ${(s.dbBytes / 1024).toFixed(1)}KB`,
            "info",
          );
          return;
        }
        case "clear": {
          if (!store) { ctx.ui.notify("pi-mem store not available", "error"); return; }
          const target = rest[0] || "this project";
          const ok = await ctx.ui.confirm("Clear memory", `Clear pi-mem memory for ${target}?`);
          if (!ok) return;
          store.clearProject(rest[0] === "all" ? "all" : rest[0] || undefined);
          ctx.ui.notify(`Cleared memory for ${target}`, "info");
          return;
        }
        case "prune": {
          if (!store) { ctx.ui.notify("pi-mem store not available", "error"); return; }
          if (rest[0] !== undefined && rest[0] !== "all") {
            ctx.ui.notify("Usage: /mem prune [all]", "info");
            return;
          }
          const all = rest[0] === "all";
          const projects = resolvePruneTargets(store, ctx.cwd, all);
          if (projects.length === 0) {
            ctx.ui.notify("Nothing to prune.", "info");
            return;
          }
          ctx.ui.notify(`Pruning memory for: ${projects.join(", ")} (LLM review, deleted items are backed up)`, "info");
          const summary: string[] = [];
          let anySuccess = false;
          for (const project of projects) {
            try {
              const res = await runPrune({
                store,
                project,
                callLLM: (prompt) => callLLMJSON(ctx, loadConfig().summaryModel, prompt),
              });
              for (const r of res.reasons) log("info", "pruned summary", { project, id: r.id, reason: r.reason });
              if (res.backedUpTo) log("info", "prune backup written", { path: res.backedUpTo });
              summary.push(`${project}: deleted ${res.deleted} summary(s)${res.orphanObservationsDeleted ? ` + ${res.orphanObservationsDeleted} orphan observation(s)` : ""}`);
              anySuccess = true;
            } catch (err) {
              log("error", "prune failed", { project, error: err instanceof Error ? err.message : String(err) });
              summary.push(`${project}: FAILED (see log)`);
            }
          }
          if (anySuccess) saveState({ lastPruneEpoch: Date.now() });
          ctx.ui.notify(`Prune done. ${summary.join("; ")}`, summary.some((s) => s.includes("FAILED")) ? "warning" : "info");
          return;
        }
        case "disable": {
          const config = loadConfig();
          config.enabled = false;
          saveConfig(config);
          ctx.ui.notify("pi-mem injection disabled (tools and commands still work)", "info");
          return;
        }
        case "enable": {
          const config = loadConfig();
          config.enabled = true;
          saveConfig(config);
          ctx.ui.notify("pi-mem injection enabled", "info");
          return;
        }
        case "web": {
          if (rest[0] === "off") {
            if (web) {
              try { web.close(); } catch { /* ignore */ }
              web = null;
              g.__piMemWeb = undefined;
            }
            ctx.ui.notify("pi-mem web server stopped", "info");
            return;
          }
          await ensureWebServer();
          if (!web) {
            ctx.ui.notify("pi-mem web server failed to start (see log)", "error");
            return;
          }
          try {
            const plat = platform();
            const res = plat === "darwin"
              ? await pi.exec("open", [web.url])
              : plat === "win32"
                ? await pi.exec("cmd", ["/c", "start", "", web.url])
                : await pi.exec("xdg-open", [web.url]);
            if (res.code !== 0) throw new Error(res.stderr || "open failed");
            ctx.ui.notify(`pi-mem web UI opened (${web.url})`, "info");
          } catch {
            ctx.ui.notify(`pi-mem web UI: open manually ${web.url}`, "info");
          }
          return;
        }
        default:
          ctx.ui.notify("Usage: /mem search <kw> | sessions | status | clear [all] | disable | enable | prune [all] | web [off]", "info");
      }
    },
  });
}

// ---------- helpers ----------

async function ensureWebServer(): Promise<void> {
  if (web) return;
  const s = store;
  if (!s) { log("error", "web server: store not ready"); return; }
  const uiDir = resolveUiDir();
  if (!uiDir) { log("error", "web server: ui directory not found (run `npm install && npm run build` in ui/)"); return; }
  const attempt = (port: number) => startMemWebServer({ store: s, uiDir, port, host: "127.0.0.1" });
  try {
    web = await attempt(getWebPort());
  } catch (err) {
    // Fixed port taken (e.g. another pi session): fall back to an ephemeral port.
    if (err instanceof Error && /EADDRINUSE/.test(err.message)) {
      try {
        web = await attempt(0);
      } catch (err2) {
        log("error", "web server fallback failed", { error: err2 instanceof Error ? err2.message : String(err2) });
      }
    } else {
      log("error", "web server start failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (web) {
    // /reload hygiene: close a previous instance's listener if the module was re-evaluated.
    g.__piMemWeb?.close?.();
    g.__piMemWeb = web;
    web.setCurrentSessionFile(currentSessionFile);
  }
}

function extractResultText(result: unknown): string {
  try {
    if (typeof result === "string") return result;
    if (Array.isArray(result)) {
      return result
        .filter((c): c is { type?: string; text?: string } => c && typeof c === "object")
        .map((c) => (typeof c.text === "string" ? c.text : ""))
        .join("\n");
    }
    // pi tool results are { content: [{ type: "text", text: "..." }], details: {...} }
    if (result && typeof result === "object" && "content" in result && Array.isArray((result as Record<string, unknown>).content)) {
      return ((result as Record<string, unknown>).content as Array<Record<string, unknown>>)
        .filter((c) => c && typeof c.text === "string")
        .map((c) => c.text as string)
        .join("\n");
    }
  } catch {
    // fall through
  }
  return "";
}

async function triggerSummarize(ctx: ExtensionContext): Promise<void> {
  if (!store) return;
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (!sessionFile) return;
  lastSummarizeSession = sessionFile;
  const config = loadConfig();
  const project = store.getProjectName(ctx.cwd);
  const sm = ctx.sessionManager;
  const conversationText = buildConversationText(sm);
  const inserted = await runSummarization({
    store,
    project,
    sessionFile,
    summaryModel: config.summaryModel,
    getConversationText: () => conversationText,
    callLLM: (prompt, model) => callSummaryLLM(ctx, model, prompt),
  });
  if (inserted && web) web.broadcast("session", inserted);
}

function buildConversationText(sm: { getEntries(): Array<{ type?: string; message?: { role?: string; content?: unknown } }> }): string {
  const lines: string[] = [];
  let count = 0;
  for (const entry of sm.getEntries()) {
    if (entry.type !== "message" || !entry.message) continue;
    const role = entry.message.role;
    if (role !== "user" && role !== "assistant") continue;
    const text = extractResultText(entry.message.content);
    if (!text.trim()) continue;
    lines.push(`${role === "user" ? "User" : "Assistant"}: ${text.slice(0, 500)}`);
    if (++count >= 100) break;
  }
  return lines.join("\n");
}
