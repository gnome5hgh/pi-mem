// Fetch helper: injects the session token, unwraps {ok, data} responses.
export function createApi(token) {
  async function request(path, { qs, method, body } = {}) {
    const params = new URLSearchParams({ session: token });
    if (qs) for (const [k, v] of Object.entries(qs)) if (v !== undefined && v !== "") params.set(k, v);
    const url = `${path}?${params.toString()}`;
    const res = await fetch(url, {
      method: method || "GET",
      headers: method === "POST" ? { "Content-Type": "application/json" } : undefined,
      body: method === "POST" ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try { json = await res.json(); } catch { /* non-JSON body */ }
    if (!res.ok || !json || json.ok !== true) {
      throw new Error((json && json.error) || `HTTP ${res.status}`);
    }
    return json.data;
  }
  return {
    get: (path, qs) => request(path, { qs }),
    post: (path, body) => request(path, { method: "POST", body }),
  };
}
