// src/server.ts
// Zero-dependency in-process HTTP server serving the pi-mem web UI.
// Patterned after pi-web-access's curator-server.ts: node:http, SSE, and
// ?session=<token> gating. No pi runtime imports — independently testable.
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve, sep } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { MemStore, Observation, SessionSummary } from "./store.ts";
import { loadConfig, saveConfig, getDataDir, getAgentSessionsDir, log, type PiMemConfig } from "./config.ts";
import { buildFtsMatch } from "./search.ts";
import { listAgentSessions, buildPreview, buildMemoryDeleteCmd } from "./sessions.ts";

export interface MemWebHandle {
  url: string;
  port: number;
  close(): void;
  broadcast(type: "observation" | "session", data: Observation | SessionSummary): void;
  setCurrentSessionFile(file: string | undefined): void;
}

export interface StartMemWebServerOptions {
  store: MemStore;
  uiDir: string;
  port?: number; // default 37702; caller retries with port 0 (ephemeral) on EADDRINUSE
  host?: string; // default "127.0.0.1"
}

const DEFAULT_PORT = 37702;
const MAX_BODY_SIZE = 64 * 1024;
const SSE_RING_CAP = 100;
const SSE_KEEPALIVE_MS = 15000;

// Installed layout: server.ts sits beside ui/ in the extension dir.
// Repo quick-test layout (`pi -e src/index.ts`): ui/ is one level up.
export function resolveUiDir(): string | null {
  const candidates: string[] = [];
  try {
    candidates.push(join(import.meta.dirname, "ui"));
    candidates.push(fileURLToPath(new URL("../ui/", import.meta.url)));
  } catch {
    // import.meta.dirname unavailable — fall back to the URL form only
    candidates.push(fileURLToPath(new URL("../ui/", import.meta.url)));
  }
  for (const dir of candidates) {
    if (existsSync(join(dir, "index.html"))) return dir;
  }
  return null;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

function sendText(res: ServerResponse, status: number, text: string, contentType = "text/plain; charset=utf-8"): void {
  res.writeHead(status, { "Content-Type": contentType, "Cache-Control": "no-store" });
  res.end(text);
}

function parseJSONBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let body = "";
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_SIZE) {
        req.destroy();
        reject(new Error("Request body too large"));
        return;
      }
      body += chunk.toString();
    });
    req.on("end", () => {
      try {
        resolve(body.length > 0 ? JSON.parse(body) : {});
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

async function parseBodyOrSend(req: IncomingMessage, res: ServerResponse): Promise<unknown | null> {
  try {
    return await parseJSONBody(req);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Invalid body";
    sendJson(res, message === "Request body too large" ? 413 : 400, { ok: false, error: message });
    return null;
  }
}

function parsePaging(url: URL): { project?: string; offset: number; limit: number } {
  const project = url.searchParams.get("project")?.trim() || undefined;
  const offset = Number(url.searchParams.get("offset") ?? "0");
  const limit = Number(url.searchParams.get("limit") ?? "50");
  return {
    project,
    offset: Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : 0,
    limit: Number.isFinite(limit) && limit >= 1 ? Math.min(Math.floor(limit), 200) : 50,
  };
}

// Settings POST is whitelist-validated: ignore unknown keys, type-check present
// ones, and clamp numeric ranges.
function sanitizeSettings(body: unknown): { ok: true; config: PiMemConfig } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Invalid body" };
  }
  const config = loadConfig();
  const src = body as Record<string, unknown>;
  if ("summaryModel" in src && typeof src.summaryModel !== "string") {
    return { ok: false, error: "summaryModel must be a string" };
  }
  if ("maxSummariesInjected" in src) {
    if (typeof src.maxSummariesInjected !== "number" || !Number.isInteger(src.maxSummariesInjected)) {
      return { ok: false, error: "maxSummariesInjected must be an integer" };
    }
    config.maxSummariesInjected = Math.min(Math.max(src.maxSummariesInjected, 0), 50);
  }
  if ("maxObservationsInjected" in src) {
    if (typeof src.maxObservationsInjected !== "number" || !Number.isInteger(src.maxObservationsInjected)) {
      return { ok: false, error: "maxObservationsInjected must be an integer" };
    }
    config.maxObservationsInjected = Math.min(Math.max(src.maxObservationsInjected, 0), 50);
  }
  if ("enabled" in src && typeof src.enabled !== "boolean") {
    return { ok: false, error: "enabled must be a boolean" };
  }
  if ("webEnabled" in src && typeof src.webEnabled !== "boolean") {
    return { ok: false, error: "webEnabled must be a boolean" };
  }
  if ("webPort" in src) {
    if (typeof src.webPort !== "number" || !Number.isInteger(src.webPort) || src.webPort < 1024 || src.webPort > 65535) {
      return { ok: false, error: "webPort must be an integer between 1024 and 65535" };
    }
    config.webPort = src.webPort;
  }
  if (typeof src.summaryModel === "string") config.summaryModel = src.summaryModel;
  if (typeof src.maxSummariesInjected === "number") config.maxSummariesInjected = Math.min(Math.max(src.maxSummariesInjected, 0), 50);
  if (typeof src.maxObservationsInjected === "number") config.maxObservationsInjected = Math.min(Math.max(src.maxObservationsInjected, 0), 50);
  if (typeof src.enabled === "boolean") config.enabled = src.enabled;
  if (typeof src.webEnabled === "boolean") config.webEnabled = src.webEnabled;
  if (typeof src.webPort === "number") config.webPort = src.webPort;
  return { ok: true, config };
}

export function startMemWebServer(opts: StartMemWebServerOptions): Promise<MemWebHandle> {
  const { store, uiDir } = opts;
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? DEFAULT_PORT;
  const token = randomUUID();
  const sseClients = new Set<ServerResponse>();
  const ring: Array<{ type: string; data: unknown }> = [];
  const serverStartEpoch = Date.now();
  let currentSessionFile: string | undefined;

  // index.html is token-gated like every other route, but the browser's
  // <script src="/bundle.js"> request carries no query string — so bake the
  // token into the served HTML's script tag (and the CSS href if one is added).
  const indexHtml = readFileSync(join(uiDir, "index.html"), "utf8").replace(
    "/bundle.js\"",
    `/bundle.js?session=${token}"`,
  );

  function writeFrame(res: ServerResponse, type: string, data: unknown): boolean {
    if (res.writableEnded || !res.socket || res.socket.destroyed) return false;
    try {
      res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    } catch {
      return false;
    }
  }

  function broadcast(type: "observation" | "session", data: Observation | SessionSummary): void {
    ring.push({ type, data });
    if (ring.length > SSE_RING_CAP) ring.splice(0, ring.length - SSE_RING_CAP);
    for (const res of [...sseClients]) {
      if (!writeFrame(res, type, data)) sseClients.delete(res);
    }
  }

  function isAuthed(url: URL): boolean {
    const provided = url.searchParams.get("session") ?? "";
    if (provided.length === 0) return false;
    const a = Buffer.from(provided);
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  const server = http.createServer(async (req, res) => {
    const method = req.method || "GET";
    let url: URL;
    try {
      url = new URL(req.url || "/", `http://${req.headers.host || host}`);
    } catch {
      sendText(res, 400, "Bad request");
      return;
    }

    try {
      if (!isAuthed(url)) {
        sendText(res, 403, "Invalid session");
        return;
      }

      // ----- static assets -----
      if (method === "GET" && url.pathname === "/") {
        sendText(res, 200, indexHtml, "text/html; charset=utf-8");
        return;
      }
      if (method === "GET" && url.pathname === "/bundle.js") {
        try {
          const bundle = readFileSync(join(uiDir, "bundle.js"));
          sendText(res, 200, bundle, "application/javascript; charset=utf-8");
        } catch {
          sendText(res, 404, "bundle.js not found — run `npm install && npm run build` in ui/");
        }
        return;
      }

      // ----- SSE live stream -----
      if (method === "GET" && url.pathname === "/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.flushHeaders();
        if (res.socket) res.socket.setNoDelay(true);
        sseClients.add(res);
        writeFrame(res, "connected", { ok: true, since: serverStartEpoch });
        let initial: unknown;
        try {
          initial = {
            projects: store.getProjects(),
            stats: store.stats(),
            recentSessions: store.listSessions({ limit: 20 }).items,
            recentObservations: store.listObservations({ limit: 20 }).items,
          };
        } catch {
          initial = {
            projects: [],
            stats: { observations: 0, sessions: 0, dbBytes: 0 },
            recentSessions: [],
            recentObservations: [],
          };
        }
        writeFrame(res, "initial_load", initial);
        for (const frame of ring) {
          if (!writeFrame(res, frame.type, frame.data)) break;
        }
        try { res.write(":keepalive\n\n"); } catch { /* ignore */ }
        const keep = setInterval(() => {
          try { res.write(":keepalive\n\n"); } catch { /* ignore */ }
        }, SSE_KEEPALIVE_MS);
        req.on("close", () => {
          clearInterval(keep);
          sseClients.delete(res);
        });
        return;
      }

      // ----- JSON API -----
      if (url.pathname === "/api/stats" && method === "GET") {
        const stats = store.stats();
        const projects = store.getProjects().length;
        sendJson(res, 200, { ok: true, data: { ...stats, projects } });
        return;
      }
      if (url.pathname === "/api/projects" && method === "GET") {
        sendJson(res, 200, { ok: true, data: store.getProjectStats() });
        return;
      }
      if (url.pathname === "/api/observations" && method === "GET") {
        const p = parsePaging(url);
        const data = store.listObservations(p);
        sendJson(res, 200, { ok: true, data: { ...data, offset: p.offset, limit: p.limit } });
        return;
      }
      if (url.pathname === "/api/sessions" && method === "GET") {
        const p = parsePaging(url);
        const data = store.listSessions(p);
        // 每条总结附带单条删除命令（sqlite3 by id），供 Summaries 页“Copy delete cmd”使用。
        const dbPath = join(getDataDir(), "mem.db");
        const items = data.items.map((s) => ({ ...s, deleteCmd: buildMemoryDeleteCmd(s.id, dbPath) }));
        sendJson(res, 200, { ok: true, data: { ...data, items, offset: p.offset, limit: p.limit } });
        return;
      }
      if (url.pathname === "/api/search" && method === "GET") {
        const q = (url.searchParams.get("q") ?? "").trim();
        const hits = q.length > 0 ? store.searchFts(buildFtsMatch(q), {
          project: url.searchParams.get("project")?.trim() || undefined,
          allProjects: !url.searchParams.has("project"),
          limit: Math.min(Math.max(Number(url.searchParams.get("limit") ?? "20"), 1), 50),
        }) : [];
        sendJson(res, 200, { ok: true, data: { hits } });
        return;
      }
      if (url.pathname === "/api/timeline" && method === "GET") {
        const p = parsePaging(url);
        const items = store.getTimeline(p);
        sendJson(res, 200, { ok: true, data: { items, offset: p.offset, limit: p.limit } });
        return;
      }
      if (url.pathname === "/api/settings" && method === "GET") {
        sendJson(res, 200, { ok: true, data: loadConfig() });
        return;
      }
      if (url.pathname === "/api/settings" && method === "POST") {
        const body = await parseBodyOrSend(req, res);
        if (body === null) return;
        const result = sanitizeSettings(body);
        if (!result.ok) {
          sendJson(res, 400, { ok: false, error: result.error });
          return;
        }
        saveConfig(result.config);
        sendJson(res, 200, { ok: true, data: result.config });
        return;
      }
      if (url.pathname === "/api/logs" && method === "GET") {
        const lines = Number(url.searchParams.get("lines") ?? "200");
        const n = Number.isFinite(lines) && lines >= 1 ? Math.min(Math.floor(lines), 5000) : 200;
        const logPath = join(getDataDir(), "logs", "pi-mem.log");
        const logLines = existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n") : [];
        sendJson(res, 200, { ok: true, data: { lines: logLines.slice(Math.max(0, logLines.length - n)) } });
        return;
      }
      if (url.pathname === "/api/agent-sessions" && method === "GET") {
        const data = listAgentSessions({ currentSessionFile });
        sendJson(res, 200, { ok: true, data });
        return;
      }
      if (url.pathname === "/api/agent-sessions/preview" && method === "GET") {
        const file = url.searchParams.get("file")?.trim() || "";
        if (!file) {
          sendJson(res, 400, { ok: false, error: "file parameter required" });
          return;
        }
        // 路径包含性校验：file 参数来自客户端，即使 API 有 token 门控也限制在
        // agent sessions 目录内，防路径穿越（spec 边界与错误处理）。
        const resolved = resolve(file);
        const root = resolve(getAgentSessionsDir());
        if (resolved !== root && !resolved.startsWith(root + sep)) {
          sendJson(res, 404, { ok: false, error: "session file not found" });
          return;
        }
        try {
          sendJson(res, 200, { ok: true, data: buildPreview(resolved) });
        } catch {
          sendJson(res, 404, { ok: false, error: "session file not found" });
        }
        return;
      }

      sendText(res, 404, "Not found");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // DB locked by another pi process: readable message instead of a crash.
      const status = /SQLITE_BUSY|database is locked/i.test(message) ? 503 : 500;
      sendJson(res, status, { ok: false, error: message });
    }
  });

  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      reject(new Error(`pi-mem web server: ${err.message}`));
    };
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("pi-mem web server: invalid address"));
        return;
      }
      const url = `http://${host}:${addr.port}/?session=${token}`;
      log("info", "web server started", { url });
      resolve({
        url,
        port: addr.port,
        close: () => {
          for (const res of sseClients) {
            try { res.end(); } catch { /* ignore */ }
          }
          sseClients.clear();
          try { server.close(); } catch { /* ignore */ }
          if (typeof (server as unknown as { closeAllConnections?: () => void }).closeAllConnections === "function") {
            (server as unknown as { closeAllConnections: () => void }).closeAllConnections();
          }
          log("info", "web server stopped", { url });
        },
        broadcast,
        setCurrentSessionFile: (file: string | undefined) => {
          currentSessionFile = file;
        },
      });
    });
  });
}
