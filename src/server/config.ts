import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ApiProviderId,
  ArenaConfig,
  ArenaMode,
  ProviderConfig,
  ProviderStatus,
  ReasoningEffort,
  TokenUsage,
} from "../shared/types.js";

export const API_PROVIDERS: ApiProviderId[] = ["anthropic", "openai", "xai", "gemini"];

export const ENV_VAR_BY_PROVIDER: Record<ApiProviderId, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  xai: "XAI_API_KEY",
  gemini: "GEMINI_API_KEY",
};

export const DEFAULT_CONFIG: ArenaConfig = {
  providers: {
    anthropic: { model: "claude-opus-5-5", effort: "high", enabled: true, maxTokens: 24576 },
    openai: { model: "gpt-6.2-sol", effort: "high", enabled: true, maxTokens: 24576 },
    xai: { model: "grok-4.7", effort: "high", enabled: false, maxTokens: 24576 },
    gemini: { model: "gemini-4-neon", effort: "high", enabled: true, maxTokens: 24576 },
  },
  includeNativeGemini: true,
  defaultJudgeProvider: "anthropic",
  defaultMode: "grounded",
  defaultRunReactions: true,
  maxToolTurns: 4,
  pythonTimeoutMs: 20_000,
  blindByDefault: true,
  allowUnsandboxedPython: false,
};

/**
 * Rough USD per 1M tokens for transparent local ledger estimates.
 * Matches longest prefix; unknown models fall back to a conservative mid-tier estimate.
 */
const PRICE_TABLE: Array<{ prefix: string; inputPerM: number; outputPerM: number }> = [
  { prefix: "claude-opus-5", inputPerM: 4, outputPerM: 20 },
  { prefix: "claude-opus-4", inputPerM: 15, outputPerM: 75 },
  { prefix: "claude-fable", inputPerM: 8, outputPerM: 40 },
  { prefix: "claude-sonnet-5", inputPerM: 2, outputPerM: 10 },
  { prefix: "claude-sonnet", inputPerM: 3, outputPerM: 15 },
  { prefix: "claude-haiku", inputPerM: 1, outputPerM: 5 },
  { prefix: "gpt-6.2-astra", inputPerM: 8, outputPerM: 40 },
  { prefix: "gpt-6.2-sol", inputPerM: 2, outputPerM: 10 },
  { prefix: "gpt-6", inputPerM: 2, outputPerM: 10 },
  { prefix: "gpt-5-mini", inputPerM: 0.25, outputPerM: 2 },
  { prefix: "gpt-5-nano", inputPerM: 0.05, outputPerM: 0.4 },
  { prefix: "gpt-5", inputPerM: 2.5, outputPerM: 15 },
  { prefix: "gpt-4.1-mini", inputPerM: 0.4, outputPerM: 1.6 },
  { prefix: "gpt-4.1", inputPerM: 2, outputPerM: 8 },
  { prefix: "o3", inputPerM: 2, outputPerM: 8 },
  { prefix: "o4-mini", inputPerM: 1.1, outputPerM: 4.4 },
  { prefix: "grok-4.7", inputPerM: 2, outputPerM: 6 },
  { prefix: "grok-4-fast", inputPerM: 0.5, outputPerM: 2 },
  { prefix: "grok-4", inputPerM: 2, outputPerM: 6 },
  { prefix: "grok-3-mini", inputPerM: 0.3, outputPerM: 0.5 },
  { prefix: "grok-3", inputPerM: 3, outputPerM: 15 },
  { prefix: "gemini-4-neon", inputPerM: 4, outputPerM: 20 },
  { prefix: "gemini-4-carbon", inputPerM: 2, outputPerM: 10 },
  { prefix: "gemini-4-argon", inputPerM: 1.5, outputPerM: 7.5 },
  { prefix: "gemini-4-hydrogen", inputPerM: 1.5, outputPerM: 7.5 },
  { prefix: "gemini-3.8-flash", inputPerM: 0.3, outputPerM: 2.5 },
  { prefix: "gemini-2.5-pro", inputPerM: 1.25, outputPerM: 10 },
  { prefix: "gemini-2.5-flash", inputPerM: 0.15, outputPerM: 0.6 },
];

export function estimateCostUsd(model: string, inputTokens: number, outputTokens: number): number {
  const lower = model.toLowerCase();
  const match = PRICE_TABLE.find((p) => lower.startsWith(p.prefix));
  const inputRate = match?.inputPerM ?? 3;
  const outputRate = match?.outputPerM ?? 15;
  return (inputTokens / 1_000_000) * inputRate + (outputTokens / 1_000_000) * outputRate;
}

export function zeroUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 };
}

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    estimatedCostUsd: a.estimatedCostUsd + b.estimatedCostUsd,
  };
}

export function resolveDataDir(cliDataDir?: string): string {
  const dir =
    cliDataDir ||
    process.env.ARENA_DATA_DIR ||
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), ".gemini", "config", "plugin-data", "arena");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (val) result[key] = val;
  }
  return result;
}

export function getDotEnvPath(dataDir: string): string {
  return path.join(dataDir, ".env");
}

export function getConfigPath(dataDir: string): string {
  return path.join(dataDir, "config.json");
}

export function loadDotEnvMap(dataDir: string): Record<string, string> {
  const envPath = getDotEnvPath(dataDir);
  if (!fs.existsSync(envPath)) return {};
  try {
    return parseDotEnv(fs.readFileSync(envPath, "utf8"));
  } catch {
    return {};
  }
}

export function getApiKey(
  dataDir: string,
  provider: ApiProviderId
): { key: string | null; source: "env" | "dotenv" | "missing" } {
  const varName = ENV_VAR_BY_PROVIDER[provider];
  const fromEnv = process.env[varName]?.trim();
  if (fromEnv) return { key: fromEnv, source: "env" };
  const dot = loadDotEnvMap(dataDir)[varName]?.trim();
  if (dot) return { key: dot, source: "dotenv" };
  return { key: null, source: "missing" };
}

/**
 * Persists user-provided API keys into `${PLUGIN_DATA}/.env` with chmod 0600.
 * Never returns key values.
 */
export function saveApiKeys(
  dataDir: string,
  updates: Partial<Record<ApiProviderId, string>>
): { saved: ApiProviderId[]; cleared: ApiProviderId[] } {
  const existing = loadDotEnvMap(dataDir);
  const saved: ApiProviderId[] = [];
  const cleared: ApiProviderId[] = [];

  for (const provider of API_PROVIDERS) {
    if (!(provider in updates)) continue;
    const varName = ENV_VAR_BY_PROVIDER[provider];
    const value = (updates[provider] ?? "").trim();
    if (value === "__CLEAR__") {
      delete existing[varName];
      cleared.push(provider);
    } else if (value.length > 0) {
      existing[varName] = value;
      saved.push(provider);
    }
  }

  const lines = [
    "# Antigravity Model Arena API keys (mode 0600 — never committed)",
    ...Object.entries(existing).map(([k, v]) => `${k}=${JSON.stringify(v)}`),
    "",
  ];
  const envPath = getDotEnvPath(dataDir);
  fs.writeFileSync(envPath, lines.join("\n"), { mode: 0o600 });
  try {
    fs.chmodSync(envPath, 0o600);
  } catch {
    // ignore on platforms without chmod
  }
  return { saved, cleared };
}

const VALID_MODES = new Set<ArenaMode>(["grounded", "tools"]);
const VALID_JUDGE_PROVIDERS = new Set<ApiProviderId>(["anthropic", "openai", "xai"]);
const VALID_EFFORTS = new Set<ReasoningEffort>(["none", "low", "medium", "high"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeProviderConfig(raw: unknown, base: ProviderConfig): ProviderConfig {
  if (!isPlainObject(raw)) return { ...base };
  const model =
    typeof raw.model === "string" && raw.model.trim().length > 0 ? raw.model.trim() : base.model;
  const effort =
    typeof raw.effort === "string" && VALID_EFFORTS.has(raw.effort as ReasoningEffort)
      ? (raw.effort as ReasoningEffort)
      : base.effort;
  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : base.enabled;
  const maxTokens =
    typeof raw.maxTokens === "number" && Number.isFinite(raw.maxTokens) && raw.maxTokens >= 256
      ? Math.min(200_000, Math.floor(raw.maxTokens))
      : base.maxTokens;
  const temperature =
    typeof raw.temperature === "number" &&
    Number.isFinite(raw.temperature) &&
    raw.temperature >= 0 &&
    raw.temperature <= 2
      ? raw.temperature
      : base.temperature;

  const out: ProviderConfig = { model, effort, enabled };
  if (maxTokens !== undefined) out.maxTokens = maxTokens;
  if (temperature !== undefined) out.temperature = temperature;
  return out;
}

export function sanitizeConfig(raw: unknown, base: ArenaConfig): ArenaConfig {
  if (!isPlainObject(raw)) return structuredClone(base);

  const rawProviders = isPlainObject(raw.providers) ? raw.providers : {};
  const maxToolTurns =
    typeof raw.maxToolTurns === "number" && Number.isFinite(raw.maxToolTurns) && raw.maxToolTurns >= 1
      ? Math.min(25, Math.max(1, Math.floor(raw.maxToolTurns)))
      : base.maxToolTurns;
  const pythonTimeoutMs =
    typeof raw.pythonTimeoutMs === "number" &&
    Number.isFinite(raw.pythonTimeoutMs) &&
    raw.pythonTimeoutMs >= 1_000 &&
    raw.pythonTimeoutMs <= 300_000
      ? Math.floor(raw.pythonTimeoutMs)
      : base.pythonTimeoutMs;
  const defaultMode =
    typeof raw.defaultMode === "string" && VALID_MODES.has(raw.defaultMode as ArenaMode)
      ? (raw.defaultMode as ArenaMode)
      : base.defaultMode;
  const defaultJudgeProvider =
    typeof raw.defaultJudgeProvider === "string" &&
    VALID_JUDGE_PROVIDERS.has(raw.defaultJudgeProvider as ApiProviderId)
      ? (raw.defaultJudgeProvider as ApiProviderId)
      : base.defaultJudgeProvider;

  return {
    providers: {
      anthropic: sanitizeProviderConfig(rawProviders.anthropic, base.providers.anthropic),
      openai: sanitizeProviderConfig(rawProviders.openai, base.providers.openai),
      xai: sanitizeProviderConfig(rawProviders.xai, base.providers.xai),
      gemini: sanitizeProviderConfig(rawProviders.gemini, base.providers.gemini),
    },
    includeNativeGemini:
      typeof raw.includeNativeGemini === "boolean" ? raw.includeNativeGemini : base.includeNativeGemini,
    defaultJudgeProvider,
    defaultMode,
    defaultRunReactions:
      typeof raw.defaultRunReactions === "boolean" ? raw.defaultRunReactions : base.defaultRunReactions,
    maxToolTurns,
    pythonTimeoutMs,
    blindByDefault:
      typeof raw.blindByDefault === "boolean" ? raw.blindByDefault : base.blindByDefault,
    // Strictly opt-in: only the literal boolean true enables it.
    allowUnsandboxedPython: raw.allowUnsandboxedPython === true,
  };
}

export function loadConfig(dataDir: string): ArenaConfig {
  const cfgPath = getConfigPath(dataDir);
  if (!fs.existsSync(cfgPath)) return structuredClone(DEFAULT_CONFIG);
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    return sanitizeConfig(raw, DEFAULT_CONFIG);
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

export function saveConfig(dataDir: string, partial: Partial<ArenaConfig>): ArenaConfig {
  const current = loadConfig(dataDir);
  const next = sanitizeConfig(partial, current);
  fs.writeFileSync(getConfigPath(dataDir), JSON.stringify(next, null, 2) + "\n", "utf8");
  return next;
}

export function getProviderStatuses(dataDir: string): ProviderStatus[] {
  const cfg = loadConfig(dataDir);
  const statuses: ProviderStatus[] = API_PROVIDERS.map((provider) => {
    const keyInfo = getApiKey(dataDir, provider);
    return {
      provider,
      configured: keyInfo.key !== null,
      source: keyInfo.source,
      model: cfg.providers[provider].model,
      effort: cfg.providers[provider].effort,
      enabled: cfg.providers[provider].enabled,
    };
  });
  const hasGeminiApiKey = getApiKey(dataDir, "gemini").key !== null && cfg.providers.gemini.enabled;
  statuses.push({
    provider: "gemini-native",
    configured: true,
    source: "native",
    model: hasGeminiApiKey
      ? "Antigravity Gemini (paused — using Gemini API key)"
      : "Antigravity Gemini (native subagent)",
    effort: "high",
    enabled: cfg.includeNativeGemini && !hasGeminiApiKey,
  });
  return statuses;
}
