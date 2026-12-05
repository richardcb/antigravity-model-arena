import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ApiProviderId,
  ArenaConfig,
  ArenaMode,
  ExaStatus,
  ProviderConfig,
  ProviderStatus,
  ReasoningEffort,
  TokenUsage,
} from "../shared/types.js";

export const API_PROVIDERS: ApiProviderId[] = ["anthropic", "openai", "xai", "gemini"];

export const EXA_API_KEY_ENV = "EXA_API_KEY";

export type KeySlotId = ApiProviderId | "exa";

export const ENV_VAR_BY_PROVIDER: Record<ApiProviderId, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  xai: "XAI_API_KEY",
  gemini: "GEMINI_API_KEY",
};

const ENV_VAR_BY_KEY_SLOT: Record<KeySlotId, string> = {
  ...ENV_VAR_BY_PROVIDER,
  exa: EXA_API_KEY_ENV,
};

const KEY_SLOTS: KeySlotId[] = [...API_PROVIDERS, "exa"];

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
  blindAssistant: true,
  allowUnsandboxedPython: false,
  stragglerGraceSeconds: 0,
  exaEnabled: false,
};

/** Date the price table below was collected from the vendors' public pricing pages. */
export const PRICES_AS_OF = "2026-11-30";

export interface ModelPrice {
  /** Model ID (exact rows) or family prefix (prefix rows). */
  model: string;
  /** "exact" rows match the ID (optionally with a dated snapshot or -latest suffix); "prefix" rows match any ID starting with `model`. */
  match: "exact" | "prefix";
  inputPerM: number;
  outputPerM: number;
  /** USD per 1M cached-input tokens, when the vendor publishes one. */
  cachedInputPerM?: number;
}

/** Generic fallback for models not in the table. A guess: check `lookupModelPrice(m).known` before trusting it. */
export const DEFAULT_PRICE = { inputPerM: 3, outputPerM: 15 } as const;

/** Cached-input price as a fraction of the input price, used when a row has no cachedInputPerM. */
export const DEFAULT_CACHED_INPUT_FACTOR = {
  anthropic: 0.1,
  openai: 0.1,
  xai: 0.25,
  gemini: 0.1,
} as const;

/** Anthropic prompt-cache write surcharge relative to base input price. */
export const ANTHROPIC_CACHE_WRITE_FACTOR = 1.25;

const exact = (model: string, inputPerM: number, outputPerM: number, cachedInputPerM?: number): ModelPrice => ({
  model,
  match: "exact",
  inputPerM,
  outputPerM,
  ...(cachedInputPerM !== undefined ? { cachedInputPerM } : {}),
});

/**
 * USD per 1M tokens, collected from vendor pricing pages (see PRICES_AS_OF).
 * Lookup: longest matching row wins, so exact IDs beat family prefixes.
 */
export const PRICE_TABLE: ModelPrice[] = [
  // Anthropic
  exact("claude-opus-5-5", 4, 20, 0.2),
  exact("claude-opus-5", 5, 25),
  exact("claude-fable-5-2", 8, 40, 0.2),
  exact("claude-fable-5-1", 10, 50),
  exact("claude-fable-5", 10, 50),
  exact("claude-sonnet-5-5", 2, 10, 0.1),
  // claude-haiku-5-5 is 0.50/2.50 above 100k prompt tokens; tiers are not modelled.
  exact("claude-haiku-5-5", 0.1, 0.5),
  exact("claude-haiku-4-5", 1, 5),
  exact("claude-opus-4-5", 5, 25),
  exact("claude-opus-4-6", 5, 25),
  exact("claude-opus-4-7", 5, 25),
  exact("claude-opus-4-8", 5, 25),
  { model: "claude-sonnet-4", match: "prefix", inputPerM: 3, outputPerM: 15 },
  // OpenAI
  exact("gpt-6.2-sol", 2, 10, 0.1),
  exact("gpt-6.2-astra", 8, 40, 0.4),
  exact("gpt-6-sol", 2, 10),
  exact("gpt-6-astra", 10, 50),
  exact("gpt-6.1-terra", 1, 5),
  exact("gpt-6-luna", 0.1, 0.5),
  exact("gpt-5.6-sol", 4, 20),
  exact("gpt-5.6-terra", 2, 12),
  exact("gpt-5.6-luna", 0.2, 1.2),
  exact("gpt-5.5", 5, 30),
  exact("gpt-5.4", 2.5, 15),
  exact("gpt-5", 1.25, 10),
  exact("gpt-5-mini", 0.25, 2),
  // xAI
  exact("grok-4.7", 2, 6),
  exact("grok-4.20-0309-non-reasoning", 1.25, 2.5, 0.2),
  // Google
  exact("gemini-4-neon", 3, 15, 0.15),
  exact("gemini-4-carbon", 4, 20, 0.2),
  exact("gemini-4-argon", 4, 20),
  exact("gemini-4-hydrogen", 1.5, 7.5),
  // gemini-3.8-flash is scheduled to rise to 1.5/7.5 on 2027-01-01.
  exact("gemini-3.8-flash", 0.75, 3.75),
];

export interface ModelPriceLookup {
  /** False when the model is not in the table and the generic default was used. */
  known: boolean;
  inputPerM: number;
  outputPerM: number;
  cachedInputPerM?: number;
  /** The table row that matched, if any. */
  matched?: string;
}

// Dated snapshots: Anthropic uses -YYYYMMDD, OpenAI -YYYY-MM-DD; some vendors also publish -latest aliases.
const SNAPSHOT_SUFFIX = /^-(\d{8}|\d{4}-\d{2}-\d{2}|latest)$/;

function rowMatches(row: ModelPrice, lower: string): boolean {
  if (row.match === "prefix") return lower.startsWith(row.model);
  return lower === row.model || (lower.startsWith(row.model) && SNAPSHOT_SUFFIX.test(lower.slice(row.model.length)));
}

export function lookupModelPrice(model: string): ModelPriceLookup {
  const lower = model.toLowerCase();
  let best: ModelPrice | undefined;
  for (const row of PRICE_TABLE) {
    if (!rowMatches(row, lower)) continue;
    if (!best || row.model.length > best.model.length) best = row;
  }
  if (!best) return { known: false, inputPerM: DEFAULT_PRICE.inputPerM, outputPerM: DEFAULT_PRICE.outputPerM };
  return {
    known: true,
    inputPerM: best.inputPerM,
    outputPerM: best.outputPerM,
    ...(best.cachedInputPerM !== undefined ? { cachedInputPerM: best.cachedInputPerM } : {}),
    matched: best.model,
  };
}

export type PricedProvider = keyof typeof DEFAULT_CACHED_INPUT_FACTOR;

/**
 * Fraction of the normal input price charged for cached-input tokens: derived from the
 * row's cachedInputPerM when present, otherwise the provider's default factor.
 */
export function cachedInputFactor(model: string, provider: PricedProvider): number {
  const price = lookupModelPrice(model);
  if (price.known && price.cachedInputPerM !== undefined && price.inputPerM > 0) {
    return price.cachedInputPerM / price.inputPerM;
  }
  return DEFAULT_CACHED_INPUT_FACTOR[provider];
}

/** Input tokens as full-price-equivalent tokens: cached reads discounted, Anthropic cache writes surcharged. */
export function effectiveInputTokens(
  model: string,
  provider: PricedProvider,
  uncachedTokens: number,
  cachedTokens: number,
  cacheWriteTokens = 0,
): number {
  return (
    Math.max(0, uncachedTokens) +
    Math.round(cachedTokens * cachedInputFactor(model, provider)) +
    Math.round(cacheWriteTokens * ANTHROPIC_CACHE_WRITE_FACTOR)
  );
}

export function estimateCostUsd(model: string, inputTokens: number, outputTokens: number): number {
  const price = lookupModelPrice(model);
  return (inputTokens / 1_000_000) * price.inputPerM + (outputTokens / 1_000_000) * price.outputPerM;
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

export function getExaKey(dataDir: string): { key: string | null; source: "env" | "dotenv" | "missing" } {
  const fromEnv = process.env[EXA_API_KEY_ENV]?.trim();
  if (fromEnv) return { key: fromEnv, source: "env" };
  const dot = loadDotEnvMap(dataDir)[EXA_API_KEY_ENV]?.trim();
  if (dot) return { key: dot, source: "dotenv" };
  return { key: null, source: "missing" };
}

export function getExaStatus(dataDir: string): ExaStatus {
  const keyInfo = getExaKey(dataDir);
  const cfg = loadConfig(dataDir);
  return {
    configured: keyInfo.key !== null,
    source: keyInfo.source,
    enabled: cfg.exaEnabled === true,
  };
}

/**
 * Persists user-provided API keys into `${PLUGIN_DATA}/.env` with chmod 0600.
 * Never returns key values.
 */
export function saveApiKeys(
  dataDir: string,
  updates: Partial<Record<KeySlotId, string>>
): { saved: KeySlotId[]; cleared: KeySlotId[] } {
  const existing = loadDotEnvMap(dataDir);
  const saved: KeySlotId[] = [];
  const cleared: KeySlotId[] = [];

  for (const slot of KEY_SLOTS) {
    if (!(slot in updates)) continue;
    const varName = ENV_VAR_BY_KEY_SLOT[slot];
    const value = (updates[slot] ?? "").trim();
    if (value === "__CLEAR__") {
      delete existing[varName];
      cleared.push(slot);
    } else if (value.length > 0) {
      existing[varName] = value;
      saved.push(slot);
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
    // Blind unless the user has explicitly turned it off.
    blindAssistant: typeof raw.blindAssistant === "boolean" ? raw.blindAssistant : base.blindAssistant !== false,
    // Strictly opt-in: only the literal boolean true enables it. A partial update that
    // does not mention the field (e.g. the pane saving models) keeps the current value.
    allowUnsandboxedPython:
      raw.allowUnsandboxedPython === undefined
        ? base.allowUnsandboxedPython === true
        : raw.allowUnsandboxedPython === true,
    stragglerGraceSeconds:
      raw.stragglerGraceSeconds === undefined
        ? base.stragglerGraceSeconds ?? 0
        : typeof raw.stragglerGraceSeconds === "number" &&
          Number.isFinite(raw.stragglerGraceSeconds) &&
          raw.stragglerGraceSeconds > 0
        ? Math.min(600, Math.floor(raw.stragglerGraceSeconds))
        : 0,
    exaEnabled: raw.exaEnabled === undefined ? base.exaEnabled === true : raw.exaEnabled === true,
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
