// test.ts — node:test regression tests for the web UI additions.
// Run: node --test test.ts   (zero dependencies; Node >= 23.6 for node:sqlite)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import http from "node:http";
import { MemStore } from "./store.ts";
import { startMemWebServer } from "./server.ts";

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), "pimem-test-"));
  return { dir, store: new MemStore(join(dir, "mem.db")) };
}

async function withServer(seed, fn) {
  const { dir, store } = makeStore();
  const uiDir = join(dir, "ui");
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, "index.html"), '<html><body><div id="root"></div><script src="/bundle.js"></script></body></html>');
  writeFileSync(join(uiDir, "bundle.js"), "console.log('bundle');");
  if (seed) seed(store);
  const handle = await startMemWebServer({ store, uiDir, port: 0 });
  try {
    const u = new URL(handle.url);
    const api = {
      base: `${u.protocol}//${u.host}`,
      token: u.searchParams.get("session"),
    };
    await fn({ store, handle, api });
  } finally {
    handle.close();
    store.close();
  }
}

// ---------- store ----------

test("addObservation/addSession return the inserted camelCase rows", () => {
  const { store } = makeStore();
  const obs = store.addObservation({ project: "p", sessionFile: "s", toolName: "Bash", args: "{}", output: "out", isError: true });
  assert.equal(obs.project, "p");
  assert.equal(obs.toolName, "Bash");
  assert.equal(obs.isError, 1);
  assert.ok(obs.id > 0 && Number.isFinite(obs.createdAtEpoch));
  const sess = store.addSession({ project: "p", sessionFile: "s", request: "q", investigated: "", learned: "", completed: "", nextSteps: "", model: "m" });
  assert.equal(sess.request, "q");
  assert.equal(sess.nextSteps, "");
  assert.equal(typeof sess.model, "string");
  store.close();
});

test("listObservations/listSessions page, filter by project, and count totals", () => {
  const { store } = makeStore();
  for (let i = 0; i < 5; i++) {
    store.addObservation({ project: "a", sessionFile: "s", toolName: "Bash", args: "", output: `obs${i}`, isError: false });
    store.addObservation({ project: "b", sessionFile: "s", toolName: "Read", args: "", output: `obsb${i}`, isError: false });
  }
  const all = store.listObservations({ limit: 3 });
  assert.equal(all.total, 10);
  assert.equal(all.items.length, 3);
  const pa = store.listObservations({ project: "a", limit: 100 });
  assert.equal(pa.total, 5);
  assert.ok(pa.items.every((o) => o.project === "a"));
  const sess = store.listSessions({ limit: 1 });
  assert.equal(sess.total, 0); // no sessions seeded
  store.close();
});

test("getProjects / getProjectStats aggregate both tables", () => {
  const { store } = makeStore();
  store.addObservation({ project: "a", sessionFile: "s", toolName: "Bash", args: "", output: "", isError: false });
  store.addSession({ project: "b", sessionFile: "s", request: "q", investigated: "", learned: "", completed: "", nextSteps: "", model: "m" });
  assert.deepEqual(store.getProjects(), ["a", "b"]);
  const stats = store.getProjectStats();
  assert.deepEqual(stats, [
    { project: "a", observations: 1, sessions: 0 },
    { project: "b", observations: 0, sessions: 1 },
  ]);
  store.close();
});

test("getTimeline merges and sorts by epoch desc", () => {
  const { store } = makeStore();
  store.addObservation({ project: "a", sessionFile: "s", toolName: "Bash", args: "", output: "obs", isError: false });
  store.addSession({ project: "a", sessionFile: "s", request: "sess", investigated: "", learned: "", completed: "", nextSteps: "", model: "m" });
  const items = store.getTimeline({});
  assert.equal(items.length, 2);
  assert.equal(items[0].kind, "session"); // newest epoch first (session stamped after obs)
  const kinds = new Set(items.map((t) => t.kind));
  assert.deepEqual(kinds, new Set(["observation", "session"]));
  store.close();
});

test("deleteSessionsByIds removes rows and FTS index syncs", () => {
  const { store } = makeStore();
  const a = store.addSession({ project: "p", sessionFile: "s1", request: "hello world", investigated: "", learned: "", completed: "", nextSteps: "", model: "m" });
  const b = store.addSession({ project: "p", sessionFile: "s2", request: "hello world", investigated: "", learned: "", completed: "", nextSteps: "", model: "m" });
  assert.equal(store.listSessions({}).total, 2);
  assert.equal(store.deleteSessionsByIds([]), 0);
  assert.equal(store.deleteSessionsByIds([a.id]), 1);
  assert.equal(store.listSessions({}).total, 1);
  // FTS 触发器同步：删除后搜索不再命中该条
  const hits = store.searchFts("hello", { allProjects: true, limit: 10 });
  assert.ok(hits.every((h) => h.kind !== "session" || h.id !== a.id));
  assert.ok(hits.some((h) => h.kind === "session" && h.id === b.id));
  store.close();
});

test("deleteOrphanObservations removes only rows older than maxAgeDays", () => {
  const { store } = makeStore();
  store.addObservation({ project: "p", sessionFile: "s", toolName: "Bash", args: "", output: "fresh", isError: false });
  // maxAgeDays=0: cutoff=now，所有已插入观察的 epoch <= cutoff，全部删除
  assert.equal(store.deleteOrphanObservations(0), 1);
  assert.equal(store.listObservations({}).total, 0);
  store.addObservation({ project: "p", sessionFile: "s", toolName: "Bash", args: "", output: "fresh2", isError: false });
  // 极大 maxAge：cutoff 远在过去，不删任何
  assert.equal(store.deleteOrphanObservations(1e9), 0);
  assert.equal(store.listObservations({}).total, 1);
  store.close();
});

// ---------- server ----------

test("server token-gates all routes", async () => {
  await withServer(null, async ({ handle, api }) => {
    const noToken = await fetch(`${api.base}/api/stats`);
    assert.equal(noToken.status, 403);
    const ok = await fetch(`${api.base}/api/stats?session=${api.token}`);
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.ok, true);
    assert.equal(typeof body.data.observations, "number");
  });
});

test("server serves index.html with token baked into the script src", async () => {
  await withServer(null, async ({ handle, api }) => {
    const res = await fetch(`${api.base}/?session=${api.token}`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes(`/bundle.js?session=${api.token}`), "script src should carry the session token");
  });
});

test("server settings GET/POST round-trip with validation", async () => {
  await withServer(null, async ({ handle, api }) => {
    const q = `session=${api.token}`;
    const post = await fetch(`${api.base}/api/settings?${q}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ webEnabled: true, enabled: false }),
    });
    assert.equal(post.status, 200);
    const saved = (await post.json()).data;
    assert.equal(saved.webEnabled, true);
    assert.equal(saved.enabled, false);
    const bad = await fetch(`${api.base}/api/settings?${q}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ webPort: 999 }),
    });
    assert.equal(bad.status, 400);
  });
});

test("server /api/search returns hits and empty on blank query", async () => {
  await withServer((store) => {
    store.addObservation({ project: "p", sessionFile: "s", toolName: "Bash", args: "", output: "auth token rotated", isError: false });
  }, async ({ handle, api }) => {
    const q = `session=${api.token}`;
    const hit = await fetch(`${api.base}/api/search?${q}&q=auth`);
    const data = (await hit.json()).data;
    assert.ok(Array.isArray(data.hits) && data.hits.length >= 1);
    const empty = await fetch(`${api.base}/api/search?${q}&q=`);
    assert.deepEqual((await empty.json()).data.hits, []);
  });
});

test("server SSE delivers broadcast frames", async () => {
  await withServer(null, async ({ store, handle, api }) => {
    // Use node:http (not fetch) so req.destroy() deterministically releases the
    // SSE socket on teardown — a pooled fetch connection would keep the test
    // runner alive until the next keepalive tick.
    const frames = await new Promise((resolve, reject) => {
      let acc = "";
      const req = http.get(`${api.base}/events?session=${api.token}`, (res) => {
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          acc += chunk;
          if (acc.includes("event: connected") && acc.includes("event: initial_load")) {
            const obs = store.addObservation({ project: "p", sessionFile: "s", toolName: "Bash", args: "", output: "live", isError: false });
            handle.broadcast("observation", obs);
          }
          if (acc.includes("event: observation")) {
            req.destroy();
            resolve(acc);
          }
        });
      });
      req.on("error", reject);
      setTimeout(() => reject(new Error("SSE timeout")), 6000);
    });
    assert.ok(frames.includes("event: connected"));
    assert.ok(frames.includes("event: initial_load"));
    assert.ok(frames.includes("event: observation"));
  });
});

// ---------- agent sessions ----------

import { listAgentSessions, buildPreview, buildDeleteCmd, buildMemoryDeleteCmd } from "./sessions.ts";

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
  assert.equal(a.sessions[0].deleteCmd.startsWith("rm '"), true);
  assert.ok(a.sessions[0].deleteCmd.includes(a.sessions[0].file), "delete cmd contains the file path");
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

test("buildDeleteCmd combines rm + memory cleanup, falls back without sqlite3", () => {
  const file = "/x/y/2026-01-01.jsonl";
  const db = "/data/mem.db";
  const full = buildDeleteCmd(file, false, true, db);
  assert.equal(full, `rm '/x/y/2026-01-01.jsonl' && sqlite3 '/data/mem.db' "PRAGMA busy_timeout=5000; DELETE FROM sessions WHERE session_file='/x/y/2026-01-01.jsonl'; DELETE FROM observations WHERE session_file='/x/y/2026-01-01.jsonl';"`);
  assert.equal(buildDeleteCmd(file, true, false, db), `trash '/x/y/2026-01-01.jsonl'`);
  // 路径含单引号：SQL 字符串内转义为 ''
  const quote = buildDeleteCmd("/o'brien/s.jsonl", false, true, db);
  assert.ok(quote.includes("session_file='/o''brien/s.jsonl'"), "SQL single-quote escaping");
});

test("buildMemoryDeleteCmd targets a single summary by id", () => {
  const cmd = buildMemoryDeleteCmd(42, "/data/mem.db");
  assert.equal(cmd, `sqlite3 '/data/mem.db' "PRAGMA busy_timeout=5000; DELETE FROM sessions WHERE id=42;"`);
});

test("listAgentSessions marks current session and fallback-decodes dir name", () => {
  const dir = makeSessionDir({
    "--work-a--/2026-01-01T00-00-00-000Z_u1.jsonl": hdr("/work/a", "2026-01-01T00:00:00.000Z") + "\n",
    // header 无 cwd：必须 fallback 解码目录名。注意：pi 编码目录名时去掉路径首 `/`（migrations.js），
    // 故 "--work-b--" 解码为 "work/b"，前导斜杠不可还原（有损 fallback）。
    "--work-b--/2026-01-02T00-00-00-000Z_u2.jsonl": '{"type":"session","version":3,"id":"uuid2","timestamp":"2026-01-02T00:00:00.000Z"}\n',
  });
  const file = join(dir, "--work-a--", "2026-01-01T00-00-00-000Z_u1.jsonl");
  const { projects } = listAgentSessions({ sessionDir: dir, currentSessionFile: file });
  assert.equal(projects[0].sessions[0].isCurrent, true);
  const b = projects.find((p) => p.path === "work/b");
  assert.ok(b, "fallback dir-name decode");
});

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

test("server /api/sessions routes: token-gated, list, preview, errors", async () => {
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
    const noToken = await fetch(`${base}/api/sessions`);
    assert.equal(noToken.status, 403);
    const list = await fetch(`${base}/api/sessions?session=${token}`);
    assert.equal(list.status, 200);
    const body = await list.json();
    assert.equal(body.ok, true);
    assert.equal(body.data.projects.length, 1);
    assert.equal(body.data.projects[0].sessions[0].isCurrent, false);
    const sessionFile = body.data.projects[0].sessions[0].file;
    handle.setCurrentSessionFile(sessionFile);
    const list2 = await (await fetch(`${base}/api/sessions?session=${token}`)).json();
    assert.equal(list2.data.projects[0].sessions[0].isCurrent, true);
    const prev2 = await fetch(`${base}/api/sessions/preview?session=${token}&file=${encodeURIComponent(sessionFile)}`);
    assert.equal(prev2.status, 200);
    const pbody = await prev2.json();
    assert.equal(pbody.data.entries.length, 0); // 只有 header，无 message
    const missing = await fetch(`${base}/api/sessions/preview?session=${token}&file=${encodeURIComponent(join(sessDir, "nope.jsonl"))}`);
    assert.equal(missing.status, 404);
    const noFile = await fetch(`${base}/api/sessions/preview?session=${token}`);
    assert.equal(noFile.status, 400);
    // 路径穿越防护：sessions 目录之外的真实文件必须 404（存在性检查不会拦，因为文件存在）
    const outside = join(dir, "secret.txt");
    writeFileSync(outside, "secret data");
    const traversal = await fetch(`${base}/api/sessions/preview?session=${token}&file=${encodeURIComponent(outside)}`);
    assert.equal(traversal.status, 404);
  } finally {
    handle.close();
    store.close();
    if (prev === undefined) delete process.env.PI_AGENT_SESSIONS_DIR;
    else process.env.PI_AGENT_SESSIONS_DIR = prev;
  }
});

// ---------- llm ----------

import { parseSummary, extractJSON } from "./llm.ts";

test("parseSummary defaults worthSaving to true and reads skip_reason", () => {
  // 字段缺失 → 默认保存
  const minimal = parseSummary('{"request":"q","learned":"l"}');
  assert.equal(minimal.worthSaving, true);
  assert.equal(minimal.skipReason, "");
  // 显式 false + 理由
  const skip = parseSummary('{"worth_saving":false,"skip_reason":"chit-chat","request":"hi"}');
  assert.equal(skip.worthSaving, false);
  assert.equal(skip.skipReason, "chit-chat");
  // 非 JSON → 默认保存
  const garbage = parseSummary("no json here");
  assert.equal(garbage.worthSaving, true);
  assert.equal(garbage.request, "");
  // worth_saving 类型非法 → 默认 true
  const bad = parseSummary('{"worth_saving":"yes","request":"q"}');
  assert.equal(bad.worthSaving, true);
});

test("extractJSON pulls the first JSON object or throws", () => {
  const obj = extractJSON('prefix text {"a":1} suffix');
  assert.deepEqual(obj, { a: 1 });
  assert.throws(() => extractJSON("no braces"), /no JSON/);
  assert.throws(() => extractJSON('{"a":'), /JSON/);
});

// ---------- summarize ----------

import { runSummarization, buildSummaryPrompt } from "./summarize.ts";

test("buildSummaryPrompt asks for worth_saving", () => {
  const prompt = buildSummaryPrompt([], "hello");
  assert.ok(prompt.includes("worth_saving"), "prompt must ask for worth_saving");
  assert.ok(prompt.includes("skip_reason"), "prompt must ask for skip_reason");
});

test("runSummarization skips writing when worthSaving is false, cleans observations", async () => {
  const { store } = makeStore();
  store.addObservation({ project: "p", sessionFile: "s", toolName: "Bash", args: "", output: "noise", isError: false });
  const row = await runSummarization({
    store,
    project: "p",
    sessionFile: "s",
    summaryModel: "",
    getConversationText: () => "hi",
    callLLM: async () => ({ request: "q", investigated: "", learned: "", completed: "", nextSteps: "", worthSaving: false, skipReason: "chit-chat" }),
  });
  assert.equal(row, null, "skipped summary must not insert a row");
  assert.equal(store.listSessions({}).total, 0);
  assert.equal(store.listObservations({}).total, 0, "observations must still be cleaned");
  store.close();
});

// ---------- prune ----------

import { runPrune, buildPrunePrompt, extractDecisions, extractBaseline, resolvePruneTargets, compactSummary, PRUNE_CHAR_BUDGET } from "./prune.ts";

function seedSessions(store: MemStore, n: number, prefix: string): Array<{ id: number }> {
  const ids: Array<{ id: number }> = [];
  for (let i = 0; i < n; i++) {
    const s = store.addSession({ project: "p", sessionFile: `s${i}`, request: `${prefix} request ${i}`, investigated: "", learned: `${prefix} learned ${i}`.repeat(20), completed: "", nextSteps: "", model: "m" });
    ids.push({ id: s.id });
  }
  return ids;
}

test("compactSummary formats id/date/truncated fields", () => {
  const { store } = makeStore();
  const s = store.addSession({ project: "p", sessionFile: "s", request: "r".repeat(300), investigated: "", learned: "l".repeat(500), completed: "", nextSteps: "", model: "m" });
  const c = compactSummary(s);
  assert.ok(c.startsWith(`id=${s.id} date=`), "starts with id and date");
  assert.ok(c.includes("request="), "contains request");
  assert.ok(c.length < 500, "compact output is bounded");
  store.close();
});

test("buildPrunePrompt lists ids and appends baseline", () => {
  const items = [
    { id: 1, date: "2026-08-01", request: "fix auth", learned: "used JWT" },
    { id: 2, date: "2026-08-02", request: "migrate db", learned: "moved to sqlite" },
  ];
  const p1 = buildPrunePrompt(items, null);
  assert.ok(p1.includes("id=1") && p1.includes("id=2"));
  assert.ok(!p1.includes("baseline-"), "no baseline section when null");
  const p2 = buildPrunePrompt(items, "baseline-123");
  assert.ok(p2.includes("baseline-123"), "baseline carried into prompt");
});

test("extractDecisions validates ids and reasons", () => {
  assert.deepEqual(extractDecisions({ deletions: [{ id: 1, reason: "superseded" }, { id: "x", reason: "bad" }, { id: 3, reason: 42 }] }), [
    { id: 1, reason: "superseded" },
  ]);
  // null/non-object entries are skipped, not batch-voiding
  assert.deepEqual(extractDecisions({ deletions: [{ id: 1, reason: "good" }, null, { id: 2, reason: "good2" }] }), [
    { id: 1, reason: "good" },
    { id: 2, reason: "good2" },
  ]);
  assert.deepEqual(extractDecisions({}), []);
  assert.deepEqual(extractDecisions(null), []);
  assert.deepEqual(extractDecisions("garbage"), []);
});

test("extractBaseline falls back to previous baseline", () => {
  assert.equal(extractBaseline({ baseline: "b1" }, "old"), "b1");
  assert.equal(extractBaseline({ baseline: "" }, "old"), "old");
  assert.equal(extractBaseline({}, "old"), "old");
  assert.equal(extractBaseline(null, "old"), "old");
});

test("resolvePruneTargets: current project vs all", () => {
  const { store } = makeStore();
  store.addSession({ project: "a", sessionFile: "s", request: "q", investigated: "", learned: "", completed: "", nextSteps: "", model: "m" });
  store.addSession({ project: "b", sessionFile: "s", request: "q", investigated: "", learned: "", completed: "", nextSteps: "", model: "m" });
  assert.deepEqual(resolvePruneTargets(store, "/work/a", false), ["a"]);
  assert.deepEqual(resolvePruneTargets(store, "/work/a", true), ["a", "b"]);
  store.close();
});

test("runPrune deletes judged summaries, backs up, leaves recent observations", async () => {
  const { store } = makeStore();
  const seeded = seedSessions(store, 3, "full");
  store.addObservation({ project: "p", sessionFile: "orphan", toolName: "Bash", args: "", output: "recent", isError: false });
  // Point getDataDir() at a temp dir so backups never pollute ~/.pi-mem.
  const prev = process.env.PI_MEM_DATA_DIR;
  process.env.PI_MEM_DATA_DIR = mkdtempSync(join(tmpdir(), "pimem-prune-"));
  try {
    const res = await runPrune({
      store,
      project: "p",
      callLLM: async () => ({ deletions: [{ id: seeded[0].id, reason: "superseded" }], baseline: "still valid" }),
    });
    assert.equal(res.deleted, 1);
    assert.equal(res.reasons.length, 1);
    assert.equal(res.reasons[0].reason, "superseded");
    assert.equal(store.listSessions({ project: "p" }).total, 2);
    // 备份文件存在且包含被删记录
    assert.ok(res.backedUpTo, "backup file path returned");
    const fs = await import("node:fs");
    const backup = JSON.parse(fs.readFileSync(res.backedUpTo!, "utf8"));
    assert.equal(backup.rows.length, 1);
    assert.equal(backup.rows[0].id, seeded[0].id);
    // 近期观察不受 30 天阈值影响（孤儿清理的阈值语义由 Task 1 的 maxAgeDays 测试覆盖）
    assert.equal(store.listObservations({ project: "p" }).total, 1, "recent observation untouched");
  } finally {
    if (prev === undefined) delete process.env.PI_MEM_DATA_DIR;
    else process.env.PI_MEM_DATA_DIR = prev;
  }
  store.close();
});

test("runPrune ignores deletions targeting rows outside the fetched project", async () => {
  const { store } = makeStore();
  store.addSession({ project: "a", sessionFile: "s1", request: "q", investigated: "", learned: "la", completed: "", nextSteps: "", model: "m" });
  const b = store.addSession({ project: "b", sessionFile: "s2", request: "q", investigated: "", learned: "lb", completed: "", nextSteps: "", model: "m" });
  const res = await runPrune({
    store,
    project: "a",
    callLLM: async () => ({ deletions: [{ id: b.id, reason: "wrong-project" }], baseline: "b1" }),
  });
  assert.equal(res.deleted, 0, "cross-project id must not be deleted");
  assert.equal(res.backedUpTo, null, "no backup for un-deletable rows");
  assert.equal(store.listSessions({ project: "b" }).total, 1, "project b's summary untouched");
  assert.equal(store.listSessions({ project: "a" }).total, 1);
  store.close();
});

test("runPrune empty project: skips the LLM call, no throw", async () => {
  const { store } = makeStore();
  const res = await runPrune({
    store,
    project: "p",
    callLLM: async () => {
      throw new Error("should not be called");
    },
  });
  assert.equal(res.deleted, 0);
  assert.equal(res.orphanObservationsDeleted, 0);
  assert.deepEqual(res.reasons, []);
  assert.equal(res.backedUpTo, null);
  store.close();
});

test("runPrune failed batch LLM call: no throw, nothing deleted, baseline preserved", async () => {
  const { store } = makeStore();
  // 造超预算数据：250 条 ≈ 87.8K 字符 > PRUNE_CHAR_BUDGET
  seedSessions(store, 250, "big");
  // Point getDataDir() at a temp dir so backups never pollute ~/.pi-mem.
  const prev = process.env.PI_MEM_DATA_DIR;
  process.env.PI_MEM_DATA_DIR = mkdtempSync(join(tmpdir(), "pimem-prune-"));
  const prompts: string[] = [];
  let calls = 0;
  try {
    const res = await runPrune({
      store,
      project: "p",
      callLLM: async (p) => {
        prompts.push(p);
        calls += 1;
        if (calls === 2) throw new Error("llm down");
        return { deletions: [], baseline: "b1-keep" };
      },
    });
    assert.equal(res.deleted, 0);
    assert.equal(res.reasons.length, 0);
    assert.equal(res.backedUpTo, null);
  } finally {
    if (prev === undefined) delete process.env.PI_MEM_DATA_DIR;
    else process.env.PI_MEM_DATA_DIR = prev;
  }
  assert.ok(calls >= 3, "later batches still run after a failed batch");
  assert.ok(prompts[2].includes("b1-keep"), "failed batch keeps the previous baseline");
  store.close();
});

test("runPrune rolling baseline: oversized memory goes batch-wise with baseline handoff", async () => {
  const { store } = makeStore();
  // 造超预算数据：每条 learned ~270 字符，250 条 ≈ 87.8K 字符 > PRUNE_CHAR_BUDGET
  seedSessions(store, 250, "big");
  // Point getDataDir() at a temp dir so backups never pollute ~/.pi-mem.
  const prev = process.env.PI_MEM_DATA_DIR;
  process.env.PI_MEM_DATA_DIR = mkdtempSync(join(tmpdir(), "pimem-prune-"));
  const prompts: string[] = [];
  let calls = 0;
  try {
    await runPrune({
      store,
      project: "p",
      callLLM: async (p) => {
        prompts.push(p);
        calls += 1;
        return { deletions: [], baseline: `baseline-${calls}` };
      },
    });
  } finally {
    if (prev === undefined) delete process.env.PI_MEM_DATA_DIR;
    else process.env.PI_MEM_DATA_DIR = prev;
  }
  assert.ok(calls > 1, "must batch when over budget");
  assert.ok(prompts[1].includes("baseline-1"), "second batch receives first batch's baseline");
  // First prompt holds only the first batch (measured 10,574 chars; budget is
  // 60,000), so the "large payload" bound is per-batch, not the whole corpus
  // (measured 87,831 chars ≈ 87.8K).
  assert.ok(prompts[0].length > PRUNE_CHAR_BUDGET / 6, "first prompt carries a large payload");
  store.close();
});

// ---------- config ----------

import { loadConfig, saveConfig, getState, saveState } from "./config.ts";

test("config: pruneIntervalDays validation and state.json round-trip", () => {
  const dir = mkdtempSync(join(tmpdir(), "pimem-cfg-"));
  const prev = process.env.PI_MEM_DATA_DIR;
  process.env.PI_MEM_DATA_DIR = dir;
  try {
    // 文件不存在时创建的默认配置
    const def = loadConfig();
    assert.equal(def.pruneIntervalDays, 0);
    // 非法值回退默认
    saveConfig({ ...def, pruneIntervalDays: -5 });
    assert.equal(loadConfig().pruneIntervalDays, 0);
    saveConfig({ ...def, pruneIntervalDays: 1.5 });
    assert.equal(loadConfig().pruneIntervalDays, 0);
    // 合法值生效
    saveConfig({ ...def, pruneIntervalDays: 3 });
    assert.equal(loadConfig().pruneIntervalDays, 3);
    // state round-trip
    assert.equal(getState().lastPruneEpoch, 0);
    saveState({ lastPruneEpoch: 123 });
    assert.equal(getState().lastPruneEpoch, 123);
    // 损坏的 state.json → 回退默认
    writeFileSync(join(dir, "state.json"), "not json", "utf8");
    assert.equal(getState().lastPruneEpoch, 0);
    // saveState 写入不存在的 data dir：mkdir 路径可用
    const missingDir = join(tmpdir(), `pimem-cfg-missing-${Date.now()}`);
    const prev2 = process.env.PI_MEM_DATA_DIR;
    process.env.PI_MEM_DATA_DIR = missingDir;
    try {
      saveState({ lastPruneEpoch: 456 });
      assert.equal(getState().lastPruneEpoch, 456);
    } finally {
      if (prev2 === undefined) delete process.env.PI_MEM_DATA_DIR;
      else process.env.PI_MEM_DATA_DIR = prev2;
    }
  } finally {
    if (prev === undefined) delete process.env.PI_MEM_DATA_DIR;
    else process.env.PI_MEM_DATA_DIR = prev;
  }
});
