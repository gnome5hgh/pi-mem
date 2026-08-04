import { useEffect, useState } from "react";

// Subscribe to the pi-mem SSE stream. Reconnects automatically; the browser's
// EventSource re-issues the request on drop.
export function useEventSource(token) {
  const [connected, setConnected] = useState(false);
  const [initial, setInitial] = useState(null);
  const [events, setEvents] = useState([]);

  useEffect(() => {
    setEvents([]);
    setInitial(null);
    setConnected(false);
    const es = new EventSource(`/events?session=${encodeURIComponent(token)}`);
    es.addEventListener("connected", () => setConnected(true));
    es.addEventListener("initial_load", (e) => {
      try { setInitial(JSON.parse(e.data)); } catch { /* malformed frame */ }
    });
    es.addEventListener("observation", (e) => {
      try { setEvents((prev) => [JSON.parse(e.data), ...prev].slice(0, 500)); } catch { /* ignore */ }
    });
    es.addEventListener("session", (e) => {
      try { setEvents((prev) => [JSON.parse(e.data), ...prev].slice(0, 500)); } catch { /* ignore */ }
    });
    es.onerror = () => setConnected(false);
    return () => es.close();
  }, [token]);

  return { connected, initial, events };
}
