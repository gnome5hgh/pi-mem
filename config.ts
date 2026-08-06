import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync, existsSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";

export interface PiMemConfig {
  summaryModel: string;
  maxSummariesInjected: number;
  maxObservationsInjected: number;
  enabled: boolean;
  webPort: number;
  webEnabled: boolean;
  pruneIntervalDays: number;
}

const DEFAULTS: PiMemConfig = {
  summaryModel: "",
  maxSummariesInjected: 5,
  maxObservationsInjected: 5,
  enabled: true,
  webPort: 37702,
  webEnabled: false,
  pruneIntervalDays: 0,
};

export function getDataDir(): string {
  return process.env.PI_MEM_DATA_DIR ?? join(homedir(), ".pi-mem");
}

export function getAgentSessionsDir(): string {
  return process.env.PI_AGENT_SESSIONS_DIR ?? join(homedir(), ".pi", "agent", "sessions");
}

export function loadConfig(): PiMemConfig {
  const dir = getDataDir();
  const path = join(dir, "settings.json");
  if (!existsSync(path)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, JSON.stringify(DEFAULTS, null, 2), "utf8");
    return { ...DEFAULTS };
  }
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<PiMemConfig>;
    return {
      summaryModel: typeof raw.summaryModel === "string" ? raw.summaryModel : DEFAULTS.summaryModel,
      maxSummariesInjected: typeof raw.maxSummariesInjected === "number" ? raw.maxSummariesInjected : DEFAULTS.maxSummariesInjected,
      maxObservationsInjected: typeof raw.maxObservationsInjected === "number" ? raw.maxObservationsInjected : DEFAULTS.maxObservationsInjected,
      enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULTS.enabled,
      webPort: typeof raw.webPort === "number" && Number.isInteger(raw.webPort) && raw.webPort >= 1024 && raw.webPort <= 65535 ? raw.webPort : DEFAULTS.webPort,
      webEnabled: typeof raw.webEnabled === "boolean" ? raw.webEnabled : DEFAULTS.webEnabled,
      pruneIntervalDays: typeof raw.pruneIntervalDays === "number" && Number.isInteger(raw.pruneIntervalDays) && raw.pruneIntervalDays >= 0 ? raw.pruneIntervalDays : DEFAULTS.pruneIntervalDays,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveConfig(config: PiMemConfig): void {
  const dir = getDataDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "settings.json"), JSON.stringify(config, null, 2), "utf8");
}

// Web server port precedence: PI_MEM_WEB_PORT env > settings.webPort > 37702.
export function getWebPort(): number {
  const env = Number(process.env.PI_MEM_WEB_PORT);
  if (Number.isInteger(env) && env >= 1024 && env <= 65535) return env;
  return loadConfig().webPort;
}

export interface PiMemState {
  lastPruneEpoch: number;
}

export function getState(): PiMemState {
  try {
    const raw = JSON.parse(readFileSync(join(getDataDir(), "state.json"), "utf8")) as Partial<PiMemState>;
    return { lastPruneEpoch: typeof raw.lastPruneEpoch === "number" ? raw.lastPruneEpoch : 0 };
  } catch {
    return { lastPruneEpoch: 0 };
  }
}

export function saveState(state: PiMemState): void {
  const dir = getDataDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "state.json"), JSON.stringify(state, null, 2), "utf8");
}

export function log(level: "info" | "error" | "warn", msg: string, data?: unknown): void {
  try {
    const dir = getDataDir();
    mkdirSync(join(dir, "logs"), { recursive: true });
    const line = `[${new Date().toISOString()}] [${level}] ${msg}${data !== undefined ? " " + JSON.stringify(data) : ""}\n`;
    appendFileSync(join(dir, "logs", "pi-mem.log"), line, "utf8");
  } catch {
    // logging must never throw
  }
}
