// src/sessions.ts
// pi agent 会话文件只读访问：列表摘要 + 预览解析。零依赖（node:fs/path/child_process）。
import { readdirSync, openSync, readSync, closeSync, statSync, existsSync, readFileSync } from "node:fs";
import { join, basename } from "node:path";
import { spawnSync } from "node:child_process";
import { getAgentSessionsDir, getDataDir } from "./config.ts";

export interface AgentSessionMeta {
  file: string;
  id: string;
  epoch: number;
  summary: string;
  messageCount: number;
  sizeBytes: number;
  resumeCmd: string;
  deleteCmd: string;
  isCurrent: boolean;
}

export interface AgentProjectGroup {
  path: string;
  name: string;
  sessions: AgentSessionMeta[];
}

const LIST_CHUNK_BYTES = 64 * 1024; // 列表只读每文件前 64KB
const SUMMARY_MAX = 120;

export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((c): c is { type: string; text: string } => c && typeof c === "object" && (c as { type?: string }).type === "text" && typeof (c as { text?: unknown }).text === "string")
      .map((c) => c.text)
      .join("\n");
  }
  return "";
}

function shellQuote(p: string): string {
  return `'${p.replace(/'/g, `'\\''`)}'`;
}

function hasTrashCli(): boolean {
  try {
    return spawnSync("sh", ["-c", "command -v trash"], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

function hasSqlite3Cli(): boolean {
  try {
    return spawnSync("sh", ["-c", "command -v sqlite3"], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

// 单条记忆（总结）的删除命令：按主键 id 精确删除，无需路径转义（整数）；
// FTS 索引由 sessions_ad 触发器自动同步。
export function buildMemoryDeleteCmd(id: number, dbPath: string): string {
  return `sqlite3 ${shellQuote(dbPath)} "PRAGMA busy_timeout=5000; DELETE FROM sessions WHERE id=${id};"`;
}
// 删除命令 = 删会话文件 + 清理 mem.db 中该会话的记忆（总结 + 观察）。
// 用户复制 rm 命令时本能预期"痕迹都消失"；记忆存于独立数据库，必须一并删除。
// SQL 字符串内单引号转义为 ''；外层双引号内无需转义（不经过 shell 的单引号层）。
export function buildDeleteCmd(file: string, useTrash: boolean, useSqlite3: boolean, dbPath: string): string {
  const rmCmd = (useTrash ? "trash " : "rm ") + shellQuote(file);
  if (!useSqlite3) return rmCmd; // 无 sqlite3 CLI：仅删文件，记忆保留（文档注明）
  const esc = file.replace(/'/g, "''");
  const sql = `PRAGMA busy_timeout=5000; DELETE FROM sessions WHERE session_file='${esc}'; DELETE FROM observations WHERE session_file='${esc}';`;
  return `${rmCmd} && sqlite3 ${shellQuote(dbPath)} "${sql}"`;
}

function safeParse(line: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(line);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// 读文件前 64KB（足够覆盖 header + 早期消息；数出的行数是近似值）。
function readHead(file: string): string | null {
  try {
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(LIST_CHUNK_BYTES);
      const n = readSync(fd, buf, 0, LIST_CHUNK_BYTES, 0);
      return buf.toString("utf8", 0, n);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function extractSummary(lines: string[]): string {
  for (const line of lines.slice(1)) {
    const entry = safeParse(line);
    if (!entry || entry.type !== "message") continue;
    const msg = entry.message as Record<string, unknown> | undefined;
    if (!msg || msg.role !== "user") continue;
    const text = contentText(msg.content).trim();
    if (text) return text.slice(0, SUMMARY_MAX);
  }
  return "";
}

// 目录名 "--Users-x--" 解码回路径（`-`→`/`；路径中原本的 `-` 无法还原，仅作 fallback）。
function decodeDirName(name: string): string {
  const inner = name.replace(/^--/, "").replace(/--$/, "");
  return inner.replace(/-/g, "/");
}

function scanSessionFile(file: string, useTrash: boolean, useSqlite3: boolean, dbPath: string, currentSessionFile?: string): { meta: AgentSessionMeta; headerCwd: string } | null {
  const head = readHead(file);
  if (head === null) return null;
  const lines = head.split("\n");
  const header = safeParse(lines[0] ?? "");
  if (!header || header.type !== "session") return null; // 坏文件：首行不是 session header
  const ts = typeof header.timestamp === "string" ? header.timestamp : "";
  const parsed = ts ? Date.parse(ts) : NaN;
  let epoch = Number.isFinite(parsed) ? parsed : 0;
  if (!Number.isFinite(parsed)) {
    try { epoch = statSync(file).mtimeMs; } catch { epoch = 0; }
  }
  let sizeBytes = 0;
  try { sizeBytes = statSync(file).size; } catch { /* ignore */ }
  return {
    meta: {
      file,
      id: typeof header.id === "string" ? header.id : "",
      epoch,
      summary: extractSummary(lines),
      messageCount: lines.length - 1, // 近似：64KB 内行数（含可能的半行）
      sizeBytes,
      resumeCmd: `pi --session ${shellQuote(file)}`,
      deleteCmd: buildDeleteCmd(file, useTrash, useSqlite3, dbPath),
      isCurrent: file === currentSessionFile,
    },
    headerCwd: typeof header.cwd === "string" ? header.cwd : "",
  };
}

export function listAgentSessions(opts: { sessionDir?: string; currentSessionFile?: string } = {}): { projects: AgentProjectGroup[] } {
  const root = opts.sessionDir ?? getAgentSessionsDir();
  if (!existsSync(root)) return { projects: [] };
  const useTrash = hasTrashCli(); // 每次 listAgentSessions 调用检测一次（spec 全局约束）
  const dbPath = join(getDataDir(), "mem.db");
  const useSqlite3 = hasSqlite3Cli() && existsSync(dbPath); // 检测一次；db 不存在则跳过记忆清理
  const projects: AgentProjectGroup[] = [];
  for (const dirEntry of readdirSync(root, { withFileTypes: true })) {
    if (!dirEntry.isDirectory() || dirEntry.name === "subagent") continue;
    const dir = join(root, dirEntry.name);
    let headerCwd = "";
    const sessions: AgentSessionMeta[] = [];
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".jsonl")) continue;
      const file = join(dir, f);
      const scanned = scanSessionFile(file, useTrash, useSqlite3, dbPath, opts.currentSessionFile);
      if (!scanned) continue;
      if (!headerCwd && scanned.headerCwd) headerCwd = scanned.headerCwd;
      sessions.push(scanned.meta);
    }
    if (sessions.length === 0) continue;
    sessions.sort((a, b) => b.epoch - a.epoch);
    const path = headerCwd || decodeDirName(dirEntry.name);
    projects.push({ path, name: basename(path) || path, sessions });
  }
  projects.sort((a, b) => a.path.localeCompare(b.path));
  return { projects };
}

export interface PreviewEntry {
  role: "user" | "assistant" | "tool" | "tool-result";
  epoch: number;
  text?: string;
  model?: string;
  toolName?: string;
  args?: string;
  output?: string;
}

function entryEpoch(entry: Record<string, unknown>): number {
  const ts = typeof entry.timestamp === "string" ? entry.timestamp : "";
  const parsed = ts ? Date.parse(ts) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

// 逐行解析：跳过非 message 条目（header/compaction/custom…）与损坏行。
// 线性顺序即可——预览是浏览用途，不重建树结构。
export function buildPreview(file: string): { file: string; entries: PreviewEntry[] } {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new Error("session file not found");
  }
  const entries: PreviewEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const entry = safeParse(line);
    if (!entry || entry.type !== "message") continue;
    const msg = entry.message as Record<string, unknown> | undefined;
    if (!msg || typeof msg.role !== "string") continue;
    const epoch = entryEpoch(entry);
    switch (msg.role) {
      case "user": {
        const t = contentText(msg.content).trim();
        if (t) entries.push({ role: "user", epoch, text: t });
        break;
      }
      case "assistant": {
        const textParts: string[] = [];
        const tools: Array<{ name: string; args: string }> = [];
        for (const block of Array.isArray(msg.content) ? (msg.content as Array<Record<string, unknown>>) : []) {
          if (block.type === "text" && typeof block.text === "string") textParts.push(block.text);
          else if (block.type === "toolCall" && typeof block.name === "string") {
            tools.push({ name: block.name, args: JSON.stringify(block.arguments ?? {}).slice(0, 200) });
          }
          // thinking 块跳过
        }
        if (textParts.length > 0) {
          entries.push({ role: "assistant", epoch, text: textParts.join("\n"), model: typeof msg.model === "string" ? msg.model : undefined });
        }
        for (const t of tools) entries.push({ role: "tool", epoch, toolName: t.name, args: t.args });
        break;
      }
      case "toolResult": {
        const t = contentText(msg.content).trim().slice(0, 300);
        if (t) entries.push({ role: "tool-result", epoch, toolName: typeof msg.toolName === "string" ? msg.toolName : "tool", output: t });
        break;
      }
      case "bashExecution": {
        entries.push({ role: "tool", epoch, toolName: "bash", args: String(msg.command ?? "").slice(0, 200) });
        break;
      }
      default:
        break;
    }
  }
  return { file, entries };
}
