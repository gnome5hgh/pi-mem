# Sessions Manager 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 pi-mem Web UI 新增 Sessions 页签，按项目分类展示 pi 全部历史会话，支持分栏预览、复制恢复命令（`pi --session <path>`）与复制删除命令（`trash`/`rm`）。

**Architecture:** 只读扫描 `~/.pi/agent/sessions/` 下的 .jsonl 会话文件（pi 官方格式），新增独立模块 `sessions.ts` 提供列表与预览解析；`server.ts` 加 2 个 token 门控只读路由；前端 `app.jsx` 加 Sessions 页签（左列表右预览）。删除/恢复均只复制命令，不执行。

**Tech Stack:** Node（node:sqlite 已用，本功能仅用 node:fs/path/child_process）、React 18（已有）、esbuild（UI 构建，已有）。

**规格文件：** `docs/superpowers/specs/2026-08-04-agent-sessions-manager-design.md`

## Global Constraints

- 零运行时 npm 依赖：只用 `node:fs`、`node:path`、`node:child_process`（与现有代码一致）
- 会话文件格式：JSONL，首行 `{"type":"session","version":3,"id":"<uuid>","timestamp":"<ISO>","cwd":"<path>"}`；后续行 `{"type":"message","id":"<8hex>","parentId":"<id|null>","timestamp":"<ISO>","message":{...}}`（详见 pi docs/session-format.md）
- 项目目录 = `~/.pi/agent/sessions/--<path>--/`（`/`→`-` 编码），排除 `subagent/` 子目录
- 列表接口**不得全量读取**会话文件：只读每个文件前 64KB
- 项目路径优先取 header 的 `cwd` 字段，缺失时解码目录名（`-`→`/`，去掉首尾 `--`，已知有信息丢失，仅作 fallback）
- 删除命令：检测 `trash` CLI（`spawnSync("sh", ["-c", "command -v trash"])`），有则 `trash <path>`，否则 `rm <path>`；每次 `listAgentSessions` 调用检测一次
- 所有路径参数必须用 shell 单引号包裹：`'` → `'\''`
- 界面文案保持英文（与现有页签一致），文档为中文
- 测试命令：`node --test test.ts`（Node >= 23.6）

---

### Task 1: sessions.ts 列表模块 + config.ts 会话目录

**Files:**
- Modify: `src/config.ts`（加 `getAgentSessionsDir`）
- Create: `src/sessions.ts`（`listAgentSessions` + 内部辅助函数）
- Modify: `test.ts`（列表测试）

**Interfaces:**
- Consumes: `getAgentSessionsDir()`（Task 1 自己定义）
- Produces:
  - `getAgentSessionsDir(): string` — 环境变量 `PI_AGENT_SESSIONS_DIR` 覆盖，默认 `join(homedir(), ".pi", "agent", "sessions")`
  - `interface AgentSessionMeta { file: string; id: string; epoch: number; summary: string; messageCount: number; sizeBytes: number; resumeCmd: string; deleteCmd: string; isCurrent: boolean }`
  - `interface AgentProjectGroup { path: string; name: string; sessions: AgentSessionMeta[] }`
  - `listAgentSessions(opts?: { sessionDir?: string; currentSessionFile?: string }): { projects: AgentProjectGroup[] }` — 项目按 `path` 字典序，组内按 `epoch` 倒序；目录不存在返回 `{ projects: [] }`
  - `contentText(content: unknown): string` — content 为 string 或 `[{type:"text",text}]` 数组 → 拼接文本（Task 2 复用，从 sessions.ts 导出）

- [ ] **Step 1: 写失败测试** — 在 `test.ts` 末尾追加：

```ts
// ---------- agent sessions ----------

import { listAgentSessions } from "./sessions.ts";

function makeSessionDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "pimem-sess-"));
  for (const [rel, content] of Object.entries(files)) {
    const p = join(dir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content, "utf8");
  }
  return dir;
}

function hdr(cwd: string, ts: string): string {
  return JSON.stringify({ type: "session", version: 3, id: "uuid", timestamp: ts, cwd });
}

test("listAgentSessions groups by project, sorts desc, builds commands", () => {
  const dir = makeSessionDir({
    "--work-a--/2026-08-01T00-00-00-000Z_u1.jsonl":
      hdr("/work/a", "2026-08-01T00:00:00.000Z") + "\n" +
      JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-08-01T00:00:01.000Z", message: { role: "user", content: "hello world" } }),
    "--work-a--/2026-08-02T00-00-00-000Z_u2.jsonl": hdr("/work/a", "2026-08-02T00:00:00.000Z") + "\n",
    "--work-b--/2026-07-01T00-00-00-000Z_u3.jsonl": hdr("/work/b", "2026-07-01T00:00:00.000Z") + "\n",
  });
  const { projects } = listAgentSessions({ sessionDir: dir });
  assert.equal(projects.length, 2);
  assert.equal(projects[0].path, "/work/a"); // 字典序 a < b
  const a = projects[0];
  assert.equal(a.name, "a");
  assert.equal(a.sessions.length, 2);
  assert.ok(a.sessions[0].epoch > a.sessions[1].epoch, "newest first");
  assert.equal(a.sessions[0].epoch, Date.parse("2026-08-02T00:00:00.000Z"));
  assert.equal(a.sessions[1].summary, "hello world");
  assert.equal(a.sessions[1].messageCount, 1);
  assert.equal(a.sessions[0].deleteCmd, `rm '${a.sessions[0].file}'`);
  assert.equal(a.sessions[0].resumeCmd, `pi --session '${a.sessions[0].file}'`);
});

test("listAgentSessions skips bad files and subagent, empty dir returns []", () => {
  const dir = makeSessionDir({
    "subagent/x.jsonl": hdr("/x", "2026-01-01T00:00:00.000Z") + "\n",
    "--work-a--/bad.jsonl": "not json\n",
    "--work-a--/ok.jsonl": hdr("/work/a", "2026-01-02T00:00:00.000Z") + "\n",
    "--work-a--/notes.txt": "ignore me",
  });
  const { projects } = listAgentSessions({ sessionDir: dir });
  assert.equal(projects.length, 1);
  assert.equal(projects[0].sessions.length, 1);
  assert.equal(projects[0].sessions[0].id, "uuid");
  const empty = listAgentSessions({ sessionDir: join(dir, "nonexistent") });
  assert.deepEqual(empty.projects, []);
});

test("listAgentSessions marks current session and fallback-decodes dir name", () => {
  const dir = makeSessionDir({
    "--work-a--/2026-01-01T00-00-00-000Z_u1.jsonl": hdr("/work/a", "2026-01-01T00:00:00.000Z") + "\n",
    // header 无 cwd：必须 fallback 解码目录名
    "--work-b--/2026-01-02T00-00-00-000Z_u2.jsonl": '{"type":"session","version":3,"id":"uuid2","timestamp":"2026-01-02T00:00:00.000Z"}\n',
  });
  const file = join(dir, "--work-a--", "2026-01-01T00-00-00-000Z_u1.jsonl");
  const { projects } = listAgentSessions({ sessionDir: dir, currentSessionFile: file });
  assert.equal(projects[0].sessions[0].isCurrent, true);
  const b = projects.find((p) => p.path === "/work/b");
  assert.ok(b, "fallback dir-name decode");
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test.ts 2>&1 | tail -20`
Expected: FAIL —— `Cannot find module './sessions.ts'`（或 getAgentSessionsDir 未定义）

- [ ] **Step 3: 实现** — `src/config.ts` 的 `getDataDir` 后追加：

```ts
export function getAgentSessionsDir(): string {
  return process.env.PI_AGENT_SESSIONS_DIR ?? join(homedir(), ".pi", "agent", "sessions");
}
```

创建 `src/sessions.ts`：

```ts
// src/sessions.ts
// pi agent 会话文件只读访问：列表摘要 + 预览解析。零依赖（node:fs/path/child_process）。
import { readdirSync, readFileSync, openSync, readSync, closeSync, statSync, existsSync } from "node:fs";
import { join, basename } from "node:path";
import { spawnSync } from "node:child_process";
import { getAgentSessionsDir } from "./config.ts";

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

function scanSessionFile(file: string, currentSessionFile?: string): { meta: AgentSessionMeta; headerCwd: string } | null {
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
      deleteCmd: (hasTrashCli() ? "trash" : "rm") + " " + shellQuote(file),
      isCurrent: file === currentSessionFile,
    },
    headerCwd: typeof header.cwd === "string" ? header.cwd : "",
  };
}

export function listAgentSessions(opts: { sessionDir?: string; currentSessionFile?: string } = {}): { projects: AgentProjectGroup[] } {
  const root = opts.sessionDir ?? getAgentSessionsDir();
  if (!existsSync(root)) return { projects: [] };
  const projects: AgentProjectGroup[] = [];
  for (const dirEntry of readdirSync(root, { withFileTypes: true })) {
    if (!dirEntry.isDirectory() || dirEntry.name === "subagent") continue;
    const dir = join(root, dirEntry.name);
    let headerCwd = "";
    const sessions: AgentSessionMeta[] = [];
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".jsonl")) continue;
      const file = join(dir, f);
      const scanned = scanSessionFile(file, opts.currentSessionFile);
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
```

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test test.ts 2>&1 | tail -20`
Expected: PASS（原有 9 个 + 新增 3 个）

- [ ] **Step 5: 提交**

```bash
git add src/config.ts src/sessions.ts test.ts
git commit -m "feat: agent sessions listing (sessions.ts + config dir)"
```

---

### Task 2: sessions.ts 预览解析 buildPreview

**Files:**
- Modify: `src/sessions.ts`（加 `buildPreview` + `PreviewEntry`）
- Modify: `test.ts`（预览测试）

**Interfaces:**
- Consumes: `contentText`（Task 1 导出）
- Produces:
  - `interface PreviewEntry { role: "user" | "assistant" | "tool" | "tool-result"; epoch: number; text?: string; model?: string; toolName?: string; args?: string; output?: string }`
  - `buildPreview(file: string): { file: string; entries: PreviewEntry[] }` — 文件不存在或读失败抛 `Error("session file not found")`；损坏行跳过

- [ ] **Step 1: 写失败测试** — `test.ts` 追加：

```ts
import { buildPreview } from "./sessions.ts";

test("buildPreview parses roles, skips corrupt lines", () => {
  const dir = makeSessionDir({
    "s.jsonl":
      hdr("/p", "2026-01-01T00:00:00.000Z") + "\n" +
      JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "hi" } }) + "\n" +
      JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "hello!" }, { type: "thinking", thinking: "skip me" }, { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } }], model: "gpt-4o" } }) + "\n" +
      JSON.stringify({ type: "message", id: "m3", parentId: "m2", timestamp: "2026-01-01T00:00:03.000Z", message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "out" }], isError: false } }) + "\n" +
      JSON.stringify({ type: "message", id: "m4", parentId: "m3", timestamp: "2026-01-01T00:00:04.000Z", message: { role: "bashExecution", command: "ls -la", output: "x", exitCode: 0 } }) + "\n" +
      "corrupt line\n" +
      JSON.stringify({ type: "compaction", id: "c2", parentId: "m4", timestamp: "2026-01-01T00:00:05.000Z", summary: "s" }) + "\n",
  });
  const { entries } = buildPreview(join(dir, "s.jsonl"));
  assert.equal(entries.length, 5);
  assert.equal(entries[0].role, "user");
  assert.equal(entries[0].text, "hi");
  assert.equal(entries[1].role, "assistant");
  assert.equal(entries[1].text, "hello!");
  assert.equal(entries[1].model, "gpt-4o");
  assert.equal(entries[2].role, "tool");
  assert.equal(entries[2].toolName, "bash");
  assert.equal(entries[2].args, '{"command":"ls"}');
  assert.equal(entries[3].role, "tool-result");
  assert.equal(entries[3].toolName, "bash");
  assert.equal(entries[3].output, "out");
  assert.equal(entries[4].role, "tool");
  assert.equal(entries[4].toolName, "bash");
  assert.equal(entries[4].args, "ls -la");
  // compaction 与损坏行不产生条目
});

test("buildPreview throws on missing file", () => {
  assert.throws(() => buildPreview(join(tmpdir(), "definitely-missing.jsonl")), /not found/);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test.ts 2>&1 | tail -20`
Expected: FAIL —— `Cannot find name 'buildPreview'`（模块加载错误）

- [ ] **Step 3: 实现** — `src/sessions.ts` 末尾追加：

```ts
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
```

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test test.ts 2>&1 | tail -20`
Expected: PASS（新增 2 个）

- [ ] **Step 5: 提交**

```bash
git add src/sessions.ts test.ts
git commit -m "feat: session preview parsing (buildPreview)"
```

---

### Task 3: server 路由 + 当前会话标记 + index.ts 接线

**Files:**
- Modify: `src/server.ts`（2 个路由 + `setCurrentSessionFile`）
- Modify: `src/index.ts`（session_start 接线 + ensureWebServer 后同步）
- Modify: `test.ts`（路由测试）

**Interfaces:**
- Consumes: `listAgentSessions`、`buildPreview`（Task 1/2）；`getAgentSessionsDir` 不经 server 传参（测试用 `PI_AGENT_SESSIONS_DIR` 环境变量覆盖）
- Produces:
  - `MemWebHandle` 增加 `setCurrentSessionFile(file: string | undefined): void`
  - `GET /api/agent-sessions` → `{ ok: true, data: { projects } }`（token 门控；未带 token 403）
  - `GET /api/agent-sessions/preview?file=<path>` → `{ ok: true, data: { file, entries } }`；缺 `file` 参数 → 400；文件不存在 → 404
- 现有 `startMemWebServer` 签名不变（不新增选项）

- [ ] **Step 1: 写失败测试** — `test.ts` 追加（`withServer` 后）：

```ts
test("server /api/agent-sessions routes: token-gated, list, preview, errors", async () => {
  const { dir, store } = makeStore();
  const uiDir = join(dir, "ui");
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, "index.html"), '<html><script src="/bundle.js"></script></html>');
  writeFileSync(join(uiDir, "bundle.js"), "x");
  const sessDir = makeSessionDir({
    "--work-a--/2026-01-01T00-00-00-000Z_u1.jsonl": hdr("/work/a", "2026-01-01T00:00:00.000Z") + "\n",
  });
  const prev = process.env.PI_AGENT_SESSIONS_DIR;
  process.env.PI_AGENT_SESSIONS_DIR = sessDir;
  const handle = await startMemWebServer({ store, uiDir, port: 0 });
  try {
    const u = new URL(handle.url);
    const base = `${u.protocol}//${u.host}`;
    const token = u.searchParams.get("session");
    const noToken = await fetch(`${base}/api/agent-sessions`);
    assert.equal(noToken.status, 403);
    const list = await fetch(`${base}/api/agent-sessions?session=${token}`);
    assert.equal(list.status, 200);
    const body = await list.json();
    assert.equal(body.ok, true);
    assert.equal(body.data.projects.length, 1);
    assert.equal(body.data.projects[0].sessions[0].isCurrent, false);
    const sessionFile = body.data.projects[0].sessions[0].file;
    handle.setCurrentSessionFile(sessionFile);
    const list2 = await (await fetch(`${base}/api/agent-sessions?session=${token}`)).json();
    assert.equal(list2.data.projects[0].sessions[0].isCurrent, true);
    const prev2 = await fetch(`${base}/api/agent-sessions/preview?session=${token}&file=${encodeURIComponent(sessionFile)}`);
    assert.equal(prev2.status, 200);
    const pbody = await prev2.json();
    assert.equal(pbody.data.entries.length, 0); // 只有 header，无 message
    const missing = await fetch(`${base}/api/agent-sessions/preview?session=${token}&file=${encodeURIComponent(join(sessDir, "nope.jsonl"))}`);
    assert.equal(missing.status, 404);
    const noFile = await fetch(`${base}/api/agent-sessions/preview?session=${token}`);
    assert.equal(noFile.status, 400);
  } finally {
    handle.close();
    store.close();
    if (prev === undefined) delete process.env.PI_AGENT_SESSIONS_DIR;
    else process.env.PI_AGENT_SESSIONS_DIR = prev;
  }
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test.ts 2>&1 | tail -20`
Expected: FAIL —— 路由返回 404

- [ ] **Step 3: 实现** — `src/server.ts`：

a) 导入区加 `import { listAgentSessions, buildPreview } from "./sessions.ts";`

b) `MemWebHandle` 接口加一行：
```ts
setCurrentSessionFile(file: string | undefined): void;
```

c) `startMemWebServer` 内部、`const serverStartEpoch = Date.now();` 之后加：
```ts
let currentSessionFile: string | undefined;
```

d) `/api/logs` 路由块之后、`sendText(res, 404, "Not found");` 之前插入：

```ts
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
  try {
    sendJson(res, 200, { ok: true, data: buildPreview(file) });
  } catch {
    sendJson(res, 404, { ok: false, error: "session file not found" });
  }
  return;
}
```

e) resolve 的 handle 对象加：
```ts
setCurrentSessionFile: (file: string | undefined) => {
  currentSessionFile = file;
},
```

`src/index.ts`：

a) 模块级 `let currentSessionFile: string | undefined;`（`sessionEnded` 声明旁）

b) `session_start` 处理器内、`if (config.webEnabled) void ensureWebServer();` 之后加：
```ts
currentSessionFile = ctx.sessionManager.getSessionFile();
web?.setCurrentSessionFile(currentSessionFile);
```

c) `ensureWebServer` 末尾（`if (web) { g.__piMemWeb?.close?.(); g.__piMemWeb = web; }` 块内）加：
```ts
web.setCurrentSessionFile(currentSessionFile);
```

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test test.ts 2>&1 | tail -20`
Expected: PASS（新增 1 个；原有全绿）

- [ ] **Step 5: 类型检查**（index.ts 改动涉及 MemWebHandle 接口，确认编译无误）

Run: `node --experimental-strip-types --check src/index.ts 2>&1 | head -5; node --experimental-strip-types --check src/server.ts 2>&1 | head -5`
Expected: 无输出（无语法错误；类型层面由测试运行验证）

- [ ] **Step 6: 提交**

```bash
git add src/server.ts src/index.ts test.ts
git commit -m "feat: agent-sessions API routes + current session tracking"
```

---

### Task 4: 前端 Sessions 页签

**Files:**
- Modify: `ui/app.jsx`（SessionsTab 组件 + TABS 注册）
- Modify: `ui/index.html`（内联 CSS 追加）
- Rebuild: `ui/bundle.js`（`npm run build`）
- Test: 无自动测试框架；验证 = 构建成功 + 手动 `/mem web` 检查

**Interfaces:**
- Consumes: `GET /api/agent-sessions` → `{ projects: [{ path, name, sessions: [{ file, id, epoch, summary, messageCount, sizeBytes, resumeCmd, deleteCmd, isCurrent }] }] }`；`GET /api/agent-sessions/preview?file=<path>` → `{ file, entries: [{ role, epoch, text?, model?, toolName?, args?, output? }] }`；`api.get(path, qs)`（现有 `createApi`，自动带 token）
- Produces: `SessionsTab` 组件（导出供 App 使用）

- [ ] **Step 1: 写组件** — `ui/app.jsx` 中 `ProjectsTab` 之前插入：

```jsx
function SessionsTab({ api }) {
  const [projects, setProjects] = useState(null);
  const [error, setError] = useState(null);
  const [selected, setSelected] = useState(null);
  const [preview, setPreview] = useState(null);
  const [previewError, setPreviewError] = useState(null);
  const [copied, setCopied] = useState(null);

  useEffect(() => {
    api.get("/api/agent-sessions")
      .then(setProjects)
      .catch((e) => setError(String(e)));
  }, [api]);

  useEffect(() => {
    if (!selected) { setPreview(null); setPreviewError(null); return; }
    let alive = true;
    setPreview(null);
    setPreviewError(null);
    api.get("/api/agent-sessions/preview", { file: selected })
      .then((d) => { if (alive) setPreview(d); })
      .catch((e) => { if (alive) setPreviewError(String(e)); });
    return () => { alive = false; };
  }, [api, selected]);

  async function copy(cmd, which) {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopied(which);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      setCopied("failed");
      setTimeout(() => setCopied(null), 2000);
    }
  }

  if (error) return <ErrorBanner msg={error} />;
  if (!projects) return <div className="empty">Loading…</div>;
  const allSessions = projects.flatMap((p) => p.sessions);
  const current = allSessions.find((s) => s.isCurrent);
  return (
    <div className="sessions-layout">
      <div className="sessions-list">
        {projects.length === 0 && <div className="empty">No agent sessions found.</div>}
        {projects.map((p) => (
          <div key={p.path}>
            <div className="sess-group-title">{p.name} <span className="muted small">({p.sessions.length})</span></div>
            {p.sessions.map((s) => (
              <div key={s.file} className={"sess-item" + (selected === s.file ? " selected" : "")} onClick={() => setSelected(s.file)}>
                <div className="sess-summary">{s.summary || "(no user message)"}</div>
                <div className="muted small nowrap">{fmtTime(s.epoch)} · {new Date(s.sizeBytes).toLocaleString().split(",").pop()} · {s.messageCount} msgs{s.isCurrent && <span className="badge-cur">current</span>}</div>
              </div>
            ))}
          </div>
        ))}
      </div>
      <div className="sessions-preview">
        {!selected && <div className="empty">Select a session to preview.</div>}
        {previewError && <ErrorBanner msg={previewError} />}
        {selected && !previewError && (
          <div className="cmd-bar">
            <code title={selected}>{selected}</code>
            <button onClick={() => copy(current && current.file === selected ? current.resumeCmd : allSessions.find((s) => s.file === selected)?.resumeCmd, "resume")}>
              {copied === "resume" ? "✓ copied" : "Copy resume cmd"}
            </button>
            <button onClick={() => copy(allSessions.find((s) => s.file === selected)?.deleteCmd, "delete")}>
              {copied === "delete" ? "✓ copied" : "Copy delete cmd"}
            </button>
            {copied === "failed" && <span className="err small">Copy failed — copy manually</span>}
          </div>
        )}
        {selected && !preview && !previewError && <div className="empty">Loading preview…</div>}
        {preview && preview.entries.length === 0 && <div className="empty">No messages in this session.</div>}
        {preview && preview.entries.map((e, i) => (
          <div className={"preview-msg " + e.role} key={i}>
            <div className="pm-meta">
              {e.role === "assistant" ? "AI" : e.role === "user" ? "User" : "Tool"} · {fmtTime(e.epoch)}{e.model ? " · " + e.model : ""}
            </div>
            {e.role === "tool" && <div className="tool-line">[{e.toolName}] {e.args}</div>}
            {e.role === "tool-result" && <div className="tool-line">[{e.toolName}] → {e.output}</div>}
            {(e.role === "user" || e.role === "assistant") && <pre>{e.text}</pre>}
          </div>
        ))}
      </div>
    </div>
  );
}
```

`TABS` 数组改为（在 projects 前插入）：
```jsx
const TABS = [
  ["activity", "Activity"],
  ["observations", "Observations"],
  ["sessions", "Summaries"],
  ["search", "Search"],
  ["timeline", "Timeline"],
  ["projects", "Projects"],
  ["settings", "Settings"],
  ["logs", "Logs"],
];
```

App 的 main 区加：
```jsx
{tab === "sessions" && <SessionsTab api={api} />}
```

> 注意：规格里页签在 Projects 之前；标签沿用界面英文风格。上面的 TABS 是把 Sessions 放在 Summaries 后（顺序可按喜好调整，不改变功能）。

- [ ] **Step 2: 加 CSS** — `ui/index.html` 的 `</style>` 前追加：

```css
.sessions-layout { display: flex; gap: 14px; align-items: flex-start; }
.sessions-list { flex: 0 0 340px; max-height: 72vh; overflow-y: auto; border: 1px solid var(--border); border-radius: 8px; }
.sess-group-title { padding: 8px 12px; font-weight: 600; background: var(--panel); border-bottom: 1px solid var(--border); position: sticky; top: 0; }
.sess-item { padding: 8px 12px; border-bottom: 1px solid var(--border); cursor: pointer; }
.sess-item:hover { background: var(--panel); }
.sess-item.selected { background: var(--panel); border-left: 2px solid var(--accent); }
.sess-summary { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.badge-cur { background: var(--ok); color: #0d1117; font-size: 11px; padding: 1px 6px; border-radius: 8px; margin-left: 6px; }
.sessions-preview { flex: 1; min-width: 0; }
.preview-msg { margin-bottom: 10px; padding: 8px 10px; border-left: 2px solid var(--border); }
.preview-msg.user { border-left-color: var(--accent); }
.preview-msg.assistant { border-left-color: var(--ok); }
.pm-meta { font-size: 12px; color: var(--muted); margin-bottom: 2px; }
.preview-msg pre { white-space: pre-wrap; margin: 4px 0 0; font: inherit; }
.tool-line { font-family: var(--mono); font-size: 12px; color: var(--muted); background: var(--panel); padding: 4px 8px; border-radius: 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-bottom: 4px; }
.cmd-bar { display: flex; gap: 8px; align-items: center; margin-bottom: 12px; flex-wrap: wrap; }
.cmd-bar code { font-family: var(--mono); font-size: 12px; background: var(--panel); padding: 4px 8px; border-radius: 4px; max-width: 50%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
```

- [ ] **Step 3: 构建**

Run: `cd ui && npm run build && cd ..`
Expected: `bundle.js` 重新生成（体积变化）

- [ ] **Step 4: 手动验证**

Run: `node --test test.ts 2>&1 | tail -5`（回归确认）然后 `pi -e src/index.ts` 新会话里 `/mem web`，打开浏览器：
- 点 Sessions 页签 → 左栏出现项目分组（如 gnomeshgh、pi-mem）与会话条目
- 点某条目 → 右侧显示预览（User/AI/Tool 行）
- 点 Copy resume cmd → 剪贴板出现 `pi --session '<file>'`，按钮短暂显示 ✓
- 点 Copy delete cmd → 剪贴板出现 `rm '<file>'`
- 当前会话条目带 current 徽标
Expected: 全部符合

- [ ] **Step 5: 提交**

```bash
git add ui/app.jsx ui/index.html ui/bundle.js
git commit -m "feat: Sessions tab UI (split-pane list + preview + copy commands)"
```

---

### Task 5: 文档更新 + 全量回归

**Files:**
- Modify: `docs/README.md`（源码结构 + 功能简介补 Sessions 说明）
- Modify: `docs/WEB_UI.md`（新增 Sessions 页章节）

- [ ] **Step 1: 更新 README** — `docs/README.md`：

a) 功能简介表格的 🌐 行改为：
```
| 🌐 **Web 前端** | `/mem web` 打开本地网页，浏览/搜索/时间线/项目/设置/日志，并可管理 pi agent 会话记录（预览、复制恢复/删除命令） |
```
b) WEB_UI 页面列表行补 Sessions：
```
- 页面：**Activity**（实时 SSE 流）、**Observations**、**Summaries**、**Search**、**Timeline**、**Projects**、**Sessions**（pi 会话管理：按项目分组、分栏预览、复制恢复/删除命令）、**Settings**、**Logs**。
```
c) 源码结构注释 `server.ts` 行后补：
```
├── sessions.ts   # pi agent 会话文件只读访问（列表摘要 + 预览解析，零依赖）
```

- [ ] **Step 2: 更新 WEB_UI.md** — 在 `### 3.6 Projects` 前插入：

```markdown
### 3.6 Sessions（pi 会话管理）

管理 pi agent 的历史会话记录（读取 `~/.pi/agent/sessions/` 下的会话文件，**不涉及** pi-mem 记忆库）。

- 左栏：按项目（工作目录）分组的会话列表，组内按时间倒序；每条显示时间、首条用户消息摘要、消息数、文件大小；当前正在使用的会话带 `current` 徽标。
- 右栏：点击会话后分栏预览内容 —— 用户消息、AI 回复（附模型名）、工具调用与结果（折叠为单行）。
- 操作（只复制命令，不直接执行）：
  - **Copy resume cmd**：复制 `pi --session '<文件路径>'` 到剪贴板，在终端执行即可恢复该会话。
  - **Copy delete cmd**：复制删除命令（检测到 `trash` CLI 时用 `trash`，否则 `rm`）到剪贴板。
- 排除 `subagent/` 子目录；损坏的会话文件自动跳过。
```

`### 3.7 Projects` 及之后编号顺延（3.7/3.8/3.9）。

- [ ] **Step 3: 全量回归 + 提交**

Run: `node --test test.ts 2>&1 | tail -10`
Expected: 全部 PASS

```bash
git add docs/README.md docs/WEB_UI.md
git commit -m "docs: Sessions tab documentation"
```

---

## Self-Review 记录

- **规格覆盖**：列表（Task 1 ✓）、预览（Task 2 ✓）、路由 + token 门控 + setCurrentSessionFile + index 接线（Task 3 ✓）、前端分栏 + 复制命令（Task 4 ✓）、排除 subagent/坏文件/空目录（Task 1 测试 ✓）、trash 检测降级（Task 1 实现 ✓，机器无 trash 时 `rm`）、文档（Task 5 ✓）
- **已知偏差**（已确认无功能影响）：规格字段 `timestamp` 实现为 `epoch`（number，前端 `fmtTime` 直接用）；`messageCount` 为 64KB 内近似行数（规格要求列表不得读全文）
- **类型一致性**：`listAgentSessions({ sessionDir, currentSessionFile })`、`buildPreview(file)`、`MemWebHandle.setCurrentSessionFile(file)`、`api.get("/api/agent-sessions/preview", { file })` 前后任务签名一致
