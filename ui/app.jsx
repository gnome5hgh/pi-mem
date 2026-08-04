import { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { createApi } from "./api.js";
import { useEventSource } from "./sse.js";

// ---------- small helpers ----------

function fmtTime(epoch) {
  return new Date(epoch).toLocaleString();
}

function ErrorBanner({ msg }) {
  return <div className="err" style={{ padding: "12px" }}>Error: {msg}</div>;
}

function ProjectSelect({ projects, value, onChange }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} title="Project filter">
      <option value="all">all projects</option>
      {projects.map((p) => <option key={p} value={p}>{p}</option>)}
    </select>
  );
}

function Pager({ offset, limit, total, onChange }) {
  const pages = Math.max(1, Math.ceil(total / limit));
  const page = Math.floor(offset / limit) + 1;
  return (
    <div className="pager">
      <button disabled={page <= 1} onClick={() => onChange(Math.max(0, offset - limit))}>‹ Prev</button>
      <span className="muted">{page} / {pages} · {total} rows</span>
      <button disabled={page >= pages} onClick={() => onChange(offset + limit)}>Next ›</button>
    </div>
  );
}

function Field({ label, text }) {
  if (!text) return null;
  return (
    <div className="field">
      <div className="flabel">{label}</div>
      <pre>{text}</pre>
    </div>
  );
}

// Shared paginated fetch for the list tabs.
function usePaged(api, path, project, limit) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [offset, setOffset] = useState(0);
  useEffect(() => {
    let alive = true;
    setData(null);
    setError(null);
    api.get(path, { project: project === "all" ? undefined : project, offset, limit })
      .then((d) => { if (alive) setData(d); })
      .catch((e) => { if (alive) setError(String(e)); });
    return () => { alive = false; };
  }, [api, path, project, offset, limit]);
  return { data, error, offset, setOffset };
}

// ---------- tabs ----------

function ActivityTab({ events, initial, connected, project }) {
  const visible = project === "all" ? events : events.filter((e) => e.project === project);
  return (
    <div>
      <div className="banner">
        Raw tool observations are deleted after each summarization round, so this live feed shows only
        recent, unsummarized activity. The durable history lives in <strong>Summaries</strong> / <strong>Timeline</strong>.
        {!connected && <span className="muted"> (disconnected — reconnecting…)</span>}
      </div>
      {visible.length === 0 && (
        <div className="empty">
          No live events yet{initial ? (initial.recentSessions?.length ? " — recent summaries below (SSE replay)" : "") : ""}.
        </div>
      )}
      {visible.map((e, i) => (
        <div className="tl-row" key={e.kind + e.id + "-" + i}>
          <span className={e.kind === "session" ? "badge badge-k" : e.isError ? "badge badge-err" : "badge badge-ok"}>
            {e.kind === "session" ? "session" : e.toolName}
          </span>
          <span className="tlt">{fmtTime(e.kind === "session" ? e.createdAtEpoch : e.createdAtEpoch)}</span>
          <span className="tltx">
            {e.kind === "session"
              ? <strong>{e.request || "(summary)"}</strong>
              : <code>[{e.toolName}] {e.output}</code>}
            <span className="muted small"> · {e.project}</span>
          </span>
        </div>
      ))}
      {initial && visible.length === 0 && (
        <div>
          {initial.recentSessions && initial.recentSessions.length > 0 && (
            <div>
              <div className="muted small" style={{ margin: "10px 0 4px" }}>Recent summaries</div>
              {initial.recentSessions.map((s) => (
                <div className="tl-row" key={"s" + s.id}>
                  <span className="badge badge-k">session</span>
                  <span className="tlt">{fmtTime(s.createdAtEpoch)}</span>
                  <span className="tltx"><strong>{s.request || "(summary)"}</strong><span className="muted small"> · {s.project}</span></span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ObservationsTab({ api, project }) {
  const limit = 50;
  const { data, error, offset, setOffset } = usePaged(api, "/api/observations", project, limit);
  if (error) return <ErrorBanner msg={error} />;
  if (!data) return <div className="empty">Loading…</div>;
  if (data.items.length === 0) return <div className="empty">No observations.</div>;
  return (
    <div>
      <table className="grid">
        <thead>
          <tr><th>Time</th><th>Tool</th><th>Args</th><th>Output</th><th>Project</th></tr>
        </thead>
        <tbody>
          {data.items.map((o) => (
            <tr key={o.id}>
              <td className="nowrap muted small">{fmtTime(o.createdAtEpoch)}</td>
              <td><span className={o.isError ? "badge badge-err" : "badge badge-ok"}>{o.toolName}</span></td>
              <td><code>{o.args}</code></td>
              <td><pre>{o.output}</pre></td>
              <td>{o.project}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <Pager offset={offset} limit={limit} total={data.total} onChange={setOffset} />
    </div>
  );
}

function SummariesTab({ api, project }) {
  const limit = 20;
  const { data, error, offset, setOffset } = usePaged(api, "/api/sessions", project, limit);
  const [expanded, setExpanded] = useState({});
  if (error) return <ErrorBanner msg={error} />;
  if (!data) return <div className="empty">Loading…</div>;
  if (data.items.length === 0) return <div className="empty">No summaries yet.</div>;
  return (
    <div>
      {data.items.map((s) => {
        const open = !!expanded[s.id];
        return (
          <div className="card" key={s.id}>
            <div className="card-head" onClick={() => setExpanded({ ...expanded, [s.id]: !open })}>
              <strong>{s.request || "(no request)"}</strong>
              <span className="muted small nowrap">{fmtTime(s.createdAtEpoch)} · {s.project} · {s.model}</span>
            </div>
            {open && (
              <div className="card-body">
                <Field label="investigated" text={s.investigated} />
                <Field label="learned" text={s.learned} />
                <Field label="completed" text={s.completed} />
                <Field label="next_steps" text={s.nextSteps} />
                <div className="muted small">{s.sessionFile}</div>
              </div>
            )}
          </div>
        );
      })}
      <Pager offset={offset} limit={limit} total={data.total} onChange={setOffset} />
    </div>
  );
}

function SearchTab({ api, project }) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState([]);
  const [searched, setSearched] = useState(false);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);
  async function doSearch(e) {
    if (e) e.preventDefault();
    if (!q.trim() || loading) return;
    setLoading(true);
    setError(null);
    try {
      const data = await api.get("/api/search", { q: q.trim(), project: project === "all" ? undefined : project, limit: 50 });
      setHits(data.hits);
      setSearched(true);
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }
  return (
    <div>
      <form className="search-bar" onSubmit={doSearch}>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="FTS5 full-text search, 2–4 concrete terms works best (e.g. auth token)" />
        <button type="submit" disabled={loading}>{loading ? "…" : "Search"}</button>
      </form>
      {error && <ErrorBanner msg={error} />}
      {searched && hits.length === 0 && <div className="empty">No matches.</div>}
      {hits.map((h) => (
        <div className="tl-row" key={h.kind + h.id}>
          <span className={h.kind === "session" ? "badge badge-k" : "badge badge-ok"}>{h.kind}</span>
          <span className="tlt">{fmtTime(h.createdAtEpoch)}</span>
          <span className="tltx"><code>{h.text}</code><span className="muted small"> · {h.project}</span></span>
        </div>
      ))}
    </div>
  );
}

function TimelineTab({ api, project }) {
  const limit = 30;
  const [items, setItems] = useState([]);
  const [offset, setOffset] = useState(0);
  const [error, setError] = useState(null);
  useEffect(() => {
    let alive = true;
    setError(null);
    api.get("/api/timeline", { project: project === "all" ? undefined : project, offset, limit })
      .then((d) => { if (alive) setItems(d.items); })
      .catch((e) => { if (alive) setError(String(e)); });
    return () => { alive = false; };
  }, [api, project, offset, limit]);
  if (error) return <ErrorBanner msg={error} />;
  return (
    <div>
      <div className="banner">
        Merged chronological feed of summaries + recent observations. Raw observations are cleaned up after
        each summary, so the durable record here is the session summaries.
      </div>
      {items.length === 0 && <div className="empty">Nothing yet.</div>}
      {items.map((t) => (
        <div className="tl-row" key={t.kind + t.id}>
          <span className={t.kind === "session" ? "badge badge-k" : t.isError ? "badge badge-err" : "badge badge-ok"}>{t.kind}</span>
          <span className="tlt">{fmtTime(t.epoch)}</span>
          <span className="tltx">
            {t.kind === "session"
              ? <strong>{t.request || "(summary)"}</strong>
              : <code>[{t.toolName}] {t.output}</code>}
            <span className="muted small"> · {t.project}</span>
          </span>
        </div>
      ))}
      <div className="pager">
        <button disabled={offset <= 0} onClick={() => setOffset(Math.max(0, offset - limit))}>‹ Prev</button>
        <span className="muted">page {Math.floor(offset / limit) + 1}</span>
        <button disabled={items.length < limit} onClick={() => setOffset(offset + limit)}>Next ›</button>
      </div>
    </div>
  );
}

function SessionsTab({ api }) {
  const [projects, setProjects] = useState(null);
  const [error, setError] = useState(null);
  const [selected, setSelected] = useState(null);
  const [preview, setPreview] = useState(null);
  const [previewError, setPreviewError] = useState(null);
  const [copied, setCopied] = useState(null);

  useEffect(() => {
    let alive = true;
    api.get("/api/agent-sessions")
      .then((d) => { if (alive) setProjects(d.projects); })
      .catch((e) => { if (alive) setError(String(e)); });
    return () => { alive = false; };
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
                <div className="muted small nowrap">{fmtTime(s.epoch)} · {(s.sizeBytes / 1024).toFixed(0) + " KB"} · {s.messageCount} msgs{s.isCurrent && <span className="badge-cur">current</span>}</div>
              </div>
            ))}
          </div>
        ))}
      </div>
      <div className="sessions-preview">
        {!selected && <div className="empty">Select a session to preview.</div>}
        {previewError && <ErrorBanner msg={previewError} />}
        {selected && (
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

function ProjectsTab({ api }) {
  const [rows, setRows] = useState([]);
  const [error, setError] = useState(null);
  useEffect(() => {
    api.get("/api/projects")
      .then(setRows)
      .catch((e) => setError(String(e)));
  }, [api]);
  if (error) return <ErrorBanner msg={error} />;
  if (rows.length === 0) return <div className="empty">No projects recorded.</div>;
  return (
    <table className="grid">
      <thead><tr><th>Project</th><th>Observations</th><th>Summaries</th></tr></thead>
      <tbody>
        {rows.map((p) => (
          <tr key={p.project}>
            <td>{p.project}</td>
            <td>{p.observations}</td>
            <td>{p.sessions}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function SettingsTab({ api }) {
  const [cfg, setCfg] = useState(null);
  const [saved, setSaved] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    api.get("/api/settings")
      .then(setCfg)
      .catch((e) => setError(String(e)));
  }, [api]);
  async function save(e) {
    e.preventDefault();
    setError(null);
    try {
      const d = await api.post("/api/settings", cfg);
      setCfg(d);
      setSaved(`Saved ${new Date().toLocaleTimeString()}`);
    } catch (err) {
      setError(String(err));
    }
  }
  if (error && !cfg) return <ErrorBanner msg={error} />;
  if (!cfg) return <div className="empty">Loading…</div>;
  const set = (k, v) => setCfg({ ...cfg, [k]: v });
  return (
    <form className="settings-form" onSubmit={save}>
      <label>enabled (auto injection)<input type="checkbox" checked={!!cfg.enabled} onChange={(e) => set("enabled", e.target.checked)} /></label>
      <label>webEnabled (auto-start web UI)<input type="checkbox" checked={!!cfg.webEnabled} onChange={(e) => set("webEnabled", e.target.checked)} /></label>
      <label>summaryModel<input value={cfg.summaryModel || ""} onChange={(e) => set("summaryModel", e.target.value)} placeholder="empty = current session model" /></label>
      <label>maxSummariesInjected<input type="number" min="0" max="50" value={cfg.maxSummariesInjected} onChange={(e) => set("maxSummariesInjected", Number(e.target.value))} /></label>
      <label>maxObservationsInjected<input type="number" min="0" max="50" value={cfg.maxObservationsInjected} onChange={(e) => set("maxObservationsInjected", Number(e.target.value))} /></label>
      <label>webPort<input type="number" min="1024" max="65535" value={cfg.webPort} onChange={(e) => set("webPort", Number(e.target.value))} /></label>
      <div className="save-row">
        <button type="submit">Save</button>
        {saved && <span className="ok small">{saved}</span>}
        {error && <span className="err small">{error}</span>}
      </div>
    </form>
  );
}

function LogsTab({ api }) {
  const [lines, setLines] = useState([]);
  const [auto, setAuto] = useState(false);
  const [error, setError] = useState(null);
  async function load() {
    try {
      const d = await api.get("/api/logs", { lines: 300 });
      setLines(d.lines);
    } catch (e) {
      setError(String(e));
    }
  }
  useEffect(() => { load(); }, [api]);
  useEffect(() => {
    if (!auto) return;
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  }, [auto, api]);
  if (error && lines.length === 0) return <ErrorBanner msg={error} />;
  return (
    <div>
      <div style={{ display: "flex", gap: 12, alignItems: "center", marginBottom: 8 }}>
        <button onClick={load}>Refresh</button>
        <label className="muted small"><input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> auto-refresh 2s</label>
      </div>
      <pre className="log">{lines.length ? lines.join("\n") : "(no log lines yet)"}</pre>
    </div>
  );
}

// ---------- app ----------

const TABS = [
  ["activity", "Activity"],
  ["observations", "Observations"],
  ["sessions", "Summaries"],
  ["agent-sessions", "Sessions"],
  ["search", "Search"],
  ["timeline", "Timeline"],
  ["projects", "Projects"],
  ["settings", "Settings"],
  ["logs", "Logs"],
];

export default function App() {
  const token = useMemo(() => new URLSearchParams(window.location.search).get("session") || "", []);
  const api = useMemo(() => createApi(token), [token]);
  const { connected, initial, events } = useEventSource(token);
  const [tab, setTab] = useState("activity");
  const [project, setProject] = useState("all");
  const projects = useMemo(() => (initial && initial.projects) || [], [initial]);

  if (!token) {
    return <div className="empty">Invalid session — open this page from <code>/mem web</code> in pi.</div>;
  }

  return (
    <div className="app">
      <header>
        <h1>pi-mem</h1>
        <span className={"dot " + (connected ? "on" : "off")} title={connected ? "live" : "disconnected"} />
        <ProjectSelect projects={projects} value={project} onChange={setProject} />
        <span className="muted small">port {window.location.port}</span>
      </header>
      <nav>
        {TABS.map(([key, label]) => (
          <button key={key} className={tab === key ? "active" : ""} onClick={() => setTab(key)}>{label}</button>
        ))}
      </nav>
      <main>
        {tab === "activity" && <ActivityTab events={events} initial={initial} connected={connected} project={project} />}
        {tab === "observations" && <ObservationsTab api={api} project={project} />}
        {tab === "sessions" && <SummariesTab api={api} project={project} />}
        {tab === "agent-sessions" && <SessionsTab api={api} />}
        {tab === "search" && <SearchTab api={api} project={project} />}
        {tab === "timeline" && <TimelineTab api={api} project={project} />}
        {tab === "projects" && <ProjectsTab api={api} />}
        {tab === "settings" && <SettingsTab api={api} />}
        {tab === "logs" && <LogsTab api={api} />}
      </main>
    </div>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) createRoot(rootEl).render(<App />);
