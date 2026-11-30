import {
  addUsage,
  effectiveInputTokens,
  estimateCostUsd,
  getApiKey,
  lookupModelPrice,
  zeroUsage,
} from "./config.js";
import {
  CANDIDATE_TOOL_DEFINITIONS,
  compactMiddle,
  executeCandidateTool,
  type CandidateToolDefinition,
  type ExecuteCandidateToolResult,
} from "./workspace-tools.js";
import type {
  ApiProviderId,
  FinishReason,
  ReasoningEffort,
  TokenUsage,
  ToolTraceEntry,
  TurnMetric,
} from "../shared/types.js";

export type { FinishReason } from "../shared/types.js";

export interface CompletionRequest {
  dataDir: string;
  provider: ApiProviderId;
  model: string;
  effort?: ReasoningEffort;
  systemPrompt: string;
  userPrompt: string;
  maxTokens?: number;
  temperature?: number;
  jsonMode?: boolean;
  toolsEnabled?: boolean;
  workspacePath?: string | null;
  outputDir?: string;
  maxToolTurns?: number;
  pythonTimeoutMs?: number;
  signal?: AbortSignal;
  onTurnProgress?: (info: {
    modelUsed: string;
    usage: TokenUsage;
    toolTrace: ToolTraceEntry[];
    turnMetrics: TurnMetric[];
    durationMs: number;
  }) => void;
}

export interface CompletionResult {
  text: string;
  modelUsed: string;
  usage: TokenUsage;
  toolTrace: ToolTraceEntry[];
  turnMetrics: TurnMetric[];
  /** Raw vendor stop reason of the final turn (orchestration reads this). */
  stopReason?: string;
  /** Normalised finish reason of the final turn. */
  finishReason: FinishReason;
  /**
   * Set when the requested model did not exist and a same-tier model answered
   * instead: the model id that was asked for (`modelUsed` is the one that ran).
   */
  fallbackFrom?: string;
  durationMs: number;
}

/** What a provider loop has accumulated so far; read when the loop throws. */
export interface RunTracker {
  modelUsed: string;
  usage: TokenUsage;
  toolTrace: ToolTraceEntry[];
  turnMetrics: TurnMetric[];
}

function newRunTracker(model: string): RunTracker {
  return { modelUsed: model, usage: zeroUsage(), toolTrace: [], turnMetrics: [] };
}

/**
 * Thrown by runProviderCompletion when a provider call fails. Carries what was
 * already spent and done before the failure (as own properties) so the caller
 * can bill the seat honestly. The original error is kept as `cause`; its
 * `name`, `message`, `status` and `bodyText` are copied so existing checks
 * (AbortError / TimeoutError names, HTTP status) keep working.
 */
export class ProviderRunError extends Error {
  partialUsage: TokenUsage;
  partialModelUsed: string;
  partialToolTrace: ToolTraceEntry[];
  partialTurnMetrics: TurnMetric[];
  status?: number;
  bodyText?: string;

  constructor(
    cause: unknown,
    partial: { usage: TokenUsage; modelUsed: string; toolTrace: ToolTraceEntry[]; turnMetrics: TurnMetric[] },
    message?: string
  ) {
    const causeRec = (cause && typeof cause === "object" ? cause : {}) as {
      name?: unknown;
      message?: unknown;
      status?: unknown;
      bodyText?: unknown;
    };
    super(
      message ?? (typeof causeRec.message === "string" && causeRec.message ? causeRec.message : String(cause)),
      { cause }
    );
    this.name = typeof causeRec.name === "string" && causeRec.name ? causeRec.name : "ProviderRunError";
    this.partialUsage = { ...partial.usage };
    this.partialModelUsed = partial.modelUsed;
    this.partialToolTrace = [...partial.toolTrace];
    this.partialTurnMetrics = [...partial.turnMetrics];
    if (typeof causeRec.status === "number") this.status = causeRec.status;
    if (typeof causeRec.bodyText === "string") this.bodyText = causeRec.bodyText;
  }
}

const ENDPOINTS: Record<ApiProviderId, { chat: string; responses?: string; models: string }> = {
  anthropic: {
    chat: "https://api.anthropic.com/v1/messages",
    models: "https://api.anthropic.com/v1/models",
  },
  openai: {
    chat: "https://api.openai.com/v1/chat/completions",
    responses: "https://api.openai.com/v1/responses",
    models: "https://api.openai.com/v1/models",
  },
  xai: {
    chat: "https://api.x.ai/v1/chat/completions",
    models: "https://api.x.ai/v1/models",
  },
  gemini: {
    chat: "https://generativelanguage.googleapis.com/v1beta/models",
    models: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=200",
  },
};

const modelCache = new Map<ApiProviderId, { fetchedAt: number; models: string[] }>();

function authHeaders(provider: ApiProviderId, apiKey: string): Record<string, string> {
  if (provider === "anthropic") {
    return {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    };
  }
  if (provider === "gemini") {
    return {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    };
  }
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
  };
}

export const PROVIDER_TOOL_OUTPUT_CAP = 16_000;

/**
 * Caps tool output sent back to a model provider while preserving head + tail
 * and an explicit omission marker (never silently slicing off tails or notices).
 */
export function capProviderToolOutput(
  output: string,
  maxChars = PROVIDER_TOOL_OUTPUT_CAP
): string {
  return compactMiddle(output, maxChars);
}

/**
 * Combines a per-request timeout with an optional external AbortSignal deadline.
 */
export function makeFetchSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return external ? AbortSignal.any([timeoutSignal, external]) : timeoutSignal;
}

const TRANSIENT_HTTP_STATUSES = new Set([429, 500, 502, 503, 504, 529]);

/** Longest Retry-After the harness will honour before retrying. */
export const RETRY_AFTER_CAP_MS = 60_000;

/**
 * A dropped connection is retried only when the failed attempt was short: past
 * this, the request had probably started generating (and billing) already.
 */
export const NETWORK_RETRY_MAX_ATTEMPT_MS = 10_000;

/** Nominal backoff before retry 1, 2, 3 (each +/-20% jitter) when no Retry-After is given. */
export const DEFAULT_RETRY_BACKOFF_MS = [2_000, 8_000, 20_000] as const;

export function parseRetryAfterMs(res: Response): number | null {
  const header = res.headers.get("retry-after");
  if (header === null) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(RETRY_AFTER_CAP_MS, Math.max(0, Math.round(seconds * 1000)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(RETRY_AFTER_CAP_MS, Math.max(0, dateMs - Date.now()));
  }
  return null;
}

/**
 * Backoff before retry number `attempt + 1`: roughly 2 s, 8 s, 20 s with +/-20%
 * jitter. `baseDelayMs` scales the schedule (base, 4x base, 10x base) for tests.
 */
export function transientBackoffDelayMs(attempt: number, baseDelayMs?: number): number {
  const schedule =
    baseDelayMs === undefined
      ? DEFAULT_RETRY_BACKOFF_MS
      : ([baseDelayMs, baseDelayMs * 4, baseDelayMs * 10] as const);
  const nominal = schedule[Math.min(Math.max(0, attempt), schedule.length - 1)];
  return Math.max(0, Math.round(nominal * (0.8 + Math.random() * 0.4)));
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface TransientRetryOptions {
  provider: ApiProviderId;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Retries after the first attempt (default 3). */
  maxRetries?: number;
  /** Scales the 2 s / 8 s / 20 s backoff schedule (tests use a few ms). */
  baseDelayMs?: number;
  /** Network errors are retried only if the attempt failed faster than this (default 10 s). */
  networkRetryWindowMs?: number;
}

const NON_RETRYABLE_TIMEOUT_NAMES = new Set([
  "AbortError",
  "TimeoutError",
  "HeadersTimeoutError",
  "BodyTimeoutError",
  "ConnectTimeoutError",
]);

const NON_RETRYABLE_TIMEOUT_CODES = new Set([
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "ETIMEDOUT",
]);

export function isTimeoutOrAbortError(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur && typeof cur === "object"; depth++) {
    const rec = cur as { name?: unknown; code?: unknown; cause?: unknown };
    if (typeof rec.name === "string" && NON_RETRYABLE_TIMEOUT_NAMES.has(rec.name)) {
      return true;
    }
    if (typeof rec.code === "string" && NON_RETRYABLE_TIMEOUT_CODES.has(rec.code)) {
      return true;
    }
    cur = rec.cause;
  }
  return false;
}

/**
 * Performs a provider HTTP request with bounded retry:
 * - 429 / 5xx / 529: retried up to `maxRetries` times, waiting Retry-After (capped
 *   at 60 s) or roughly 2 s, 8 s, 20 s with jitter.
 * - Network errors: retried only when the failed attempt lasted under ~10 s (the
 *   request probably never started generating, so a retry cannot double-bill).
 * - Timeouts and aborts are never retried, and the caller's AbortSignal stops
 *   everything immediately, including a backoff wait.
 */
export async function fetchWithTransientRetry(
  url: string,
  initFactory: (signal: AbortSignal) => RequestInit,
  opts: TransientRetryOptions
): Promise<Response> {
  const maxRetries = opts.maxRetries ?? DEFAULT_RETRY_BACKOFF_MS.length;
  const networkWindowMs = opts.networkRetryWindowMs ?? NETWORK_RETRY_MAX_ATTEMPT_MS;

  for (let attempt = 0; ; attempt++) {
    if (opts.signal?.aborted) {
      throw opts.signal.reason ?? new DOMException("Aborted", "AbortError");
    }

    let res: Response;
    const attemptStarted = Date.now();
    try {
      const fetchSignal = makeFetchSignal(opts.timeoutMs, opts.signal);
      res = await fetch(url, {
        ...initFactory(fetchSignal),
        signal: fetchSignal,
      });
    } catch (err) {
      if (
        opts.signal?.aborted ||
        isTimeoutOrAbortError(err) ||
        attempt >= maxRetries ||
        Date.now() - attemptStarted >= networkWindowMs
      ) {
        throw err;
      }
      await sleepWithAbort(transientBackoffDelayMs(attempt, opts.baseDelayMs), opts.signal);
      continue;
    }

    if (!TRANSIENT_HTTP_STATUSES.has(res.status) || attempt >= maxRetries) {
      return res;
    }

    const retryAfterMs = parseRetryAfterMs(res);
    await res.text().catch(() => "");
    const delayMs = retryAfterMs !== null ? retryAfterMs : transientBackoffDelayMs(attempt, opts.baseDelayMs);
    await sleepWithAbort(delayMs, opts.signal);
  }
}

/**
 * Safely parses a provider JSON response body, rejecting malformed JSON,
 * non-object roots, and HTTP-200 error envelopes.
 */
export async function parseProviderJson<T>(provider: string, res: Response): Promise<T> {
  const raw = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${provider} HTTP ${res.status} returned malformed JSON: ${raw.slice(0, 240)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${provider} HTTP ${res.status} returned unexpected JSON root: ${raw.slice(0, 240)}`);
  }
  const errVal = (parsed as Record<string, unknown>).error;
  if (errVal) {
    let detail: string;
    if (typeof errVal === "string") {
      detail = errVal;
    } else if (
      typeof errVal === "object" &&
      errVal !== null &&
      typeof (errVal as { message?: unknown }).message === "string"
    ) {
      detail = (errVal as { message: string }).message;
    } else {
      detail = JSON.stringify(errVal).slice(0, 300);
    }
    const err = new Error(`${provider} HTTP ${res.status} error: ${detail}`) as Error & {
      status?: number;
      bodyText?: string;
    };
    err.status = res.status;
    err.bodyText = raw;
    throw err;
  }
  return parsed as T;
}

function requireToolOutputDir(req: CompletionRequest): string {
  if (!req.outputDir || !req.outputDir.trim()) {
    throw new Error("outputDir is required when toolsEnabled is true");
  }
  return req.outputDir;
}

/**
 * Live model discovery against each provider's /v1/models endpoint.
 */
export async function discoverProviderModels(
  dataDir: string,
  provider: ApiProviderId,
  forceRefresh = false,
  signal?: AbortSignal
): Promise<{ models: string[]; error?: string }> {
  const cached = modelCache.get(provider);
  if (!forceRefresh && cached && Date.now() - cached.fetchedAt < 5 * 60_000) {
    return { models: cached.models };
  }

  const { key } = getApiKey(dataDir, provider);
  if (!key) {
    return { models: [], error: `API key not configured for ${provider}` };
  }

  try {
    const res = await fetch(ENDPOINTS[provider].models, {
      method: "GET",
      headers: authHeaders(provider, key),
      signal: makeFetchSignal(15_000, signal),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return { models: [], error: `HTTP ${res.status}: ${body.slice(0, 220)}` };
    }
    const json = await parseProviderJson<{
      data?: Array<{ id?: string }>;
      models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
    }>(provider, res);
    let ids: string[];
    if (provider === "gemini") {
      ids = (json.models ?? [])
        .filter((m) => (m.supportedGenerationMethods ?? []).includes("generateContent"))
        .map((m) => String(m.name ?? "").replace(/^models\//, ""))
        .filter((id) => {
          const l = id.toLowerCase();
          return (
            l.startsWith("gemini-") &&
            !l.includes("embedding") &&
            !l.includes("imagen") &&
            !l.includes("tts") &&
            !l.includes("audio") &&
            !l.includes("robotics") &&
            !l.includes("image-generation")
          );
        });
    } else {
      ids = (json.data ?? [])
        .map((m) => m.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0);
    }

    // Filter out non-chat / embedding / tts / whisper / image-only models
    ids = ids.filter((id) => {
      const l = id.toLowerCase();
      if (provider === "anthropic") return l.startsWith("claude");
      if (provider === "openai") {
        return (
          (l.startsWith("gpt-") || l.startsWith("o1") || l.startsWith("o3") || l.startsWith("o4")) &&
          !l.includes("audio") &&
          !l.includes("realtime") &&
          !l.includes("transcribe") &&
          !l.includes("tts") &&
          !l.includes("image") &&
          !l.includes("embedding") &&
          !l.includes("moderation")
        );
      }
      if (provider === "xai") {
        return l.startsWith("grok") && !l.includes("image") && !l.includes("imagine");
      }
      return true;
    });

    ids.sort((a, b) => b.localeCompare(a));
    modelCache.set(provider, { fetchedAt: Date.now(), models: ids });
    return { models: ids };
  } catch (err) {
    return { models: [], error: err instanceof Error ? err.message : String(err) };
  }
}

/** Models the vendors have retired or announced for shutdown: never chosen as a fallback. */
const RETIRED_FALLBACK_MODELS = new Set(["gpt-5", "gemini-2.5-pro", "claude-opus-4"]);

/** Newest-first preference within a family; only orders candidates that already share the requested family. */
const FALLBACK_PREFERENCES: Record<ApiProviderId, string[]> = {
  anthropic: ["claude-opus-5-5", "claude-opus-5", "claude-fable-5-2", "claude-sonnet-5-5"],
  openai: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-sol", "gpt-5.5"],
  xai: ["grok-4.7", "grok-4.6", "grok-4.5", "grok-4"],
  gemini: ["gemini-4-neon", "gemini-4-carbon", "gemini-4-argon", "gemini-4-hydrogen", "gemini-3.8-flash"],
};

const SNAPSHOT_OR_ALIAS_SUFFIX = /-(\d{8}|\d{4}-\d{2}-\d{2}|latest)$/;

function stripSnapshotSuffix(model: string): string {
  return model.trim().toLowerCase().replace(/^models\//, "").replace(SNAPSHOT_OR_ALIAS_SUFFIX, "");
}

/**
 * Family / tier key of a model id: the id with version numbers and dated
 * snapshot suffixes removed, e.g. claude-opus-5-5 -> "claude-opus",
 * gpt-6.2-sol -> "gpt-sol", gpt-5-mini -> "gpt-mini", gemini-3.8-flash -> "gemini-flash",
 * grok-4.7 -> "grok". Models with the same key are the same tier.
 */
export function modelFamilyKey(model: string): string {
  return stripSnapshotSuffix(model)
    .split("-")
    .filter((token) => token && !/^\d+(\.\d+)*$/.test(token))
    .join("-");
}

function isMoreExpensive(candidate: string, requested: string): boolean {
  const req = lookupModelPrice(requested);
  const cand = lookupModelPrice(candidate);
  if (!req.known || !cand.known) return false;
  return cand.inputPerM > req.inputPerM || cand.outputPerM > req.outputPerM;
}

/**
 * Picks a replacement for a model the vendor says does not exist. Only models
 * in the same family / tier as the requested one qualify (a missing Sonnet never
 * becomes an Opus), never one with a higher per-token price when both prices are
 * known, and never a retired model. Returns null when nothing suitable exists.
 */
export function pickBestFallbackModel(
  provider: ApiProviderId,
  models: string[],
  requestedModel?: string
): string | null {
  const requested = requestedModel?.trim();
  if (!requested) return null;
  const requestedLower = requested.toLowerCase();
  const family = modelFamilyKey(requested);
  const candidates = models.filter((m) => {
    const lower = m.toLowerCase();
    return (
      lower !== requestedLower &&
      modelFamilyKey(m) === family &&
      !RETIRED_FALLBACK_MODELS.has(stripSnapshotSuffix(m)) &&
      !isMoreExpensive(m, requested)
    );
  });
  if (!candidates.length) return null;
  const prefs = FALLBACK_PREFERENCES[provider];
  const rank = (m: string) => {
    const idx = prefs.indexOf(stripSnapshotSuffix(m));
    return idx >= 0 ? idx : prefs.length;
  };
  // Stable sort keeps the discovery order (newest id first) among unranked models.
  return [...candidates].sort((a, b) => rank(a) - rank(b))[0];
}

/**
 * True only when an error response says the requested model does not exist:
 * a vendor model_not_found code, a 404 whose body talks about a model, or a
 * 400 saying a model does not exist / was not found. A bare 404 (wrong URL,
 * proxy page) or any other "does not exist" is not a missing model.
 */
export function isModelNotFoundError(status: number, bodyText: string): boolean {
  const lower = bodyText.toLowerCase();
  if (lower.includes("model_not_found")) return true;
  if (!/\bmodels?\b/.test(lower)) return false;
  if (status === 404) return true;
  return status === 400 && /(does not exist|not found|unknown model)/.test(lower);
}

export type AnthropicCacheControl = { type: "ephemeral" };

export interface AnthropicToolDefinition {
  name: string;
  description: string;
  input_schema: CandidateToolDefinition["parameters"];
  cache_control?: AnthropicCacheControl;
}

export interface AnthropicMessage {
  role: "user" | "assistant";
  content: unknown;
}

/**
 * Converts candidate tool definitions to Anthropic tool schemas and optionally
 * attaches an ephemeral cache_control breakpoint to the final tool when non-empty.
 */
export function toAnthropicTools(
  defs: CandidateToolDefinition[],
  withCacheControl = true
): AnthropicToolDefinition[] {
  return defs.map((d, idx) => ({
    name: d.name,
    description: d.description,
    input_schema: d.parameters,
    ...(withCacheControl && idx === defs.length - 1
      ? { cache_control: { type: "ephemeral" as const } }
      : {}),
  }));
}

function toOpenAiTools(defs: CandidateToolDefinition[]) {
  return defs.map((d) => ({
    type: "function",
    function: {
      name: d.name,
      description: d.description,
      parameters: d.parameters,
    },
  }));
}

function toOpenAiResponsesTools(defs: CandidateToolDefinition[]) {
  return defs.map((d) => ({
    type: "function",
    name: d.name,
    description: d.description,
    parameters: d.parameters,
  }));
}

export function makeToolTraceEntry(
  turn: number,
  tool: string,
  args: Record<string, unknown>,
  exec: { ok: boolean; output: string; compacted?: boolean; rawOutputChars?: number; omittedChars?: number },
  durationMs: number
): ToolTraceEntry {
  const entry: ToolTraceEntry = {
    turn,
    tool,
    argsSummary: JSON.stringify(args).slice(0, 120),
    ok: exec.ok,
    durationMs,
  };
  if (exec.compacted) {
    entry.compacted = true;
    if (typeof exec.rawOutputChars === "number") entry.rawOutputChars = exec.rawOutputChars;
    if (typeof exec.omittedChars === "number") entry.omittedChars = exec.omittedChars;
  }
  if (!exec.ok && exec.output) {
    const stderrIdx = exec.output.indexOf("STDERR:");
    const source = stderrIdx >= 0 ? exec.output.slice(stderrIdx) : exec.output;
    entry.error = source.slice(-240);
  }
  return entry;
}

/** Anthropic Messages `stop_reason` -> normalised finish reason. */
export function normalizeAnthropicFinishReason(raw: string | null | undefined): FinishReason {
  switch (raw) {
    case undefined:
    case null:
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "length";
    case "tool_use":
      return "tool_use";
    case "refusal":
      return "blocked";
    default:
      return "other";
  }
}

/** OpenAI Responses `status` + `incomplete_details.reason` -> normalised finish reason. */
export function normalizeOpenAiResponsesFinishReason(
  status: string | null | undefined,
  incompleteReason: string | null | undefined
): FinishReason {
  if (status === "incomplete") {
    if (incompleteReason === "max_output_tokens") return "length";
    if (incompleteReason === "content_filter") return "blocked";
    return "other";
  }
  if (status === undefined || status === null || status === "completed") return "stop";
  return "other";
}

/** Chat Completions (xAI) `finish_reason` -> normalised finish reason. */
export function normalizeChatCompletionsFinishReason(raw: string | null | undefined): FinishReason {
  switch (raw) {
    case undefined:
    case null:
    case "stop":
    case "end_turn":
      return "stop";
    case "length":
    case "max_tokens":
      return "length";
    case "tool_calls":
    case "function_call":
      return "tool_use";
    case "content_filter":
      return "blocked";
    default:
      return "other";
  }
}

const GEMINI_BLOCKED_FINISH_REASONS = new Set([
  "SAFETY",
  "RECITATION",
  "PROHIBITED_CONTENT",
  "BLOCKLIST",
  "SPII",
  "IMAGE_SAFETY",
]);

/** Gemini `finishReason` (and prompt-level `blockReason`) -> normalised finish reason. */
export function normalizeGeminiFinishReason(
  raw: string | null | undefined,
  promptBlockReason?: string | null
): FinishReason {
  if (!raw && promptBlockReason) return "blocked";
  if (raw === undefined || raw === null || raw === "STOP") return "stop";
  if (raw === "MAX_TOKENS") return "length";
  if (GEMINI_BLOCKED_FINISH_REASONS.has(raw)) return "blocked";
  if (raw === "MALFORMED_FUNCTION_CALL") return "malformed";
  return "other";
}

/** A turn that ended normally but carries tool calls is a tool-use turn. */
function withToolUse(finish: FinishReason, hasToolCalls: boolean): FinishReason {
  return hasToolCalls && finish === "stop" ? "tool_use" : finish;
}

/**
 * Parses tool-call arguments that a provider hands over as a JSON string.
 * An empty string means "no arguments". Anything that is not a JSON object is
 * reported as an error instead of silently becoming {}.
 */
export function parseToolCallArguments(
  raw: string | null | undefined
): { args: Record<string, unknown>; error?: string } {
  if (raw === undefined || raw === null || raw.trim() === "") {
    return { args: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { args: {}, error: err instanceof Error ? err.message : String(err) };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { args: {}, error: "arguments must be a JSON object" };
  }
  return { args: parsed as Record<string, unknown> };
}

export const TRUNCATED_TOOL_CALL_MESSAGE =
  "This tool call was not run: your response hit the output-token limit, so the call's arguments were cut off. Resend a shorter call (for example less code or a smaller request).";

export interface ProviderToolCallOutcome {
  exec: ExecuteCandidateToolResult;
  /** False when the harness refused the call without running it. */
  executed: boolean;
}

/**
 * Runs one model-requested tool call, or refuses it without running it when
 * the turn was cut off at the output-token limit (its arguments are incomplete).
 */
export async function runProviderToolCall(
  req: CompletionRequest,
  call: { name: string; args: Record<string, unknown>; argsError?: string },
  opts: { truncated: boolean }
): Promise<ProviderToolCallOutcome> {
  if (opts.truncated) {
    return { exec: { ok: false, output: TRUNCATED_TOOL_CALL_MESSAGE }, executed: false };
  }
  if (call.argsError !== undefined) {
    return {
      exec: {
        ok: false,
        output: `Invalid JSON in tool arguments: ${call.argsError}. Resend the call with valid JSON.`,
      },
      executed: false,
    };
  }
  const exec = await executeCandidateTool({
    toolName: call.name,
    args: call.args,
    workspacePath: req.workspacePath ?? null,
    outputDir: requireToolOutputDir(req),
    pythonTimeoutMs: req.pythonTimeoutMs ?? 20_000,
  });
  return { exec, executed: true };
}

export const DEFAULT_MAX_TOOL_TURNS = 4;

const TOOL_LIMIT_WRAPUP_PROMPT =
  "You have reached the tool-call limit. Write your complete final response now (including ## Alternatives Considered) without calling any more tools.";

export interface ToolTurnEffortContext {
  turn?: number;
  maxToolTurns?: number;
  hasSuccessfulPython?: boolean;
  toolsDisabled: boolean;
}

/**
 * Resolves per-turn reasoning effort in tools mode:
 * - none / low / toolsDisabled -> baseEffort
 * - initial discovery & first follow-up (turn <= 2 before successful run_python) -> "low"
 * - after successful run_python OR from turn 3 onward (non-Python code/doc workspaces)
 *   with tools still enabled -> step down "high" to "medium"
 */
export function resolveToolTurnEffort(
  baseEffort: ReasoningEffort,
  ctx: ToolTurnEffortContext
): ReasoningEffort {
  if (baseEffort === "none" || baseEffort === "low" || ctx.toolsDisabled) {
    return baseEffort;
  }
  const isEarlyExploration =
    !ctx.hasSuccessfulPython && (ctx.turn === undefined || ctx.turn <= 2);
  if (isEarlyExploration) {
    return "low";
  }
  return baseEffort === "high" ? "medium" : baseEffort;
}

export interface GeminiToolTurnContext {
  toolsEnabled: boolean;
  toolsDisabled: boolean;
  turn?: number;
  hasSuccessfulPython?: boolean;
}

/**
 * Caps Gemini maxOutputTokens at 4096 ONLY on Turn 1 initial discovery (when
 * mode: "ANY" forces a tool call so the turn cannot be a final synthesis).
 * From Turn 2 onward (or once Python has succeeded / tools are disabled),
 * preserves baseMaxTokens so early synthesis is never truncated.
 */
export function resolveGeminiTurnMaxOutputTokens(
  baseMaxTokens: number,
  ctx: GeminiToolTurnContext
): number {
  const isInitialDiscovery =
    ctx.toolsEnabled &&
    !ctx.toolsDisabled &&
    !ctx.hasSuccessfulPython &&
    (ctx.turn === undefined ? true : ctx.turn <= 1);
  if (isInitialDiscovery) {
    return Math.min(baseMaxTokens, 4096);
  }
  return baseMaxTokens;
}

/**
 * Resolves Gemini functionCallingConfig for a tool-enabled turn:
 * - toolsDisabled -> mode: "NONE"
 * - Turn 1 initial discovery (before any workspace inspection) -> mode: "ANY"
 * - Turn 2+ (or after successful Python) -> undefined (default "AUTO"), so
 *   both Python and non-Python workspaces can synthesize as soon as ready.
 */
export function resolveGeminiToolConfig(
  ctx: GeminiToolTurnContext
): { functionCallingConfig: { mode: "ANY" | "NONE" } } | undefined {
  if (!ctx.toolsEnabled) {
    return undefined;
  }
  if (ctx.toolsDisabled) {
    return { functionCallingConfig: { mode: "NONE" } };
  }
  if (!ctx.hasSuccessfulPython && (ctx.turn === undefined ? true : ctx.turn <= 1)) {
    return { functionCallingConfig: { mode: "ANY" } };
  }
  return undefined;
}

/**
 * Resolves single-turn grounded-mode reasoning effort.
 * Steps xAI (grok-4.7) down from "high" to "medium" in grounded mode to prevent
 * observed 300s+ single-turn reasoning timeouts while preserving quality.
 */
export function resolveGroundedEffort(
  provider: ApiProviderId,
  baseEffort: ReasoningEffort
): ReasoningEffort {
  if (provider === "xai" && baseEffort === "high") {
    return "medium";
  }
  return baseEffort;
}

/**
 * Grants at most one bonus recovery turn (+1) when run_python fails on a non-final
 * turn of a multi-turn tools run (maxTurns >= 3), keeping the maxToolTurns = 4
 * happy-path budget intact when 0 Python errors occur.
 */
export function shouldGrantToolRecoveryTurn(opts: {
  toolName: string;
  ok: boolean;
  turn: number;
  maxTurns: number;
  recoveryGranted: boolean;
}): boolean {
  return (
    opts.toolName === "run_python" &&
    !opts.ok &&
    !opts.recoveryGranted &&
    opts.maxTurns >= 3 &&
    opts.turn < opts.maxTurns
  );
}

/**
 * OpenAI Responses API requires the literal word "json" inside `input` whenever
 * `text.format.type = "json_object"` is set (even if `instructions` already says JSON).
 */
export function ensureJsonKeywordInInput(input: unknown): unknown {
  if (typeof input === "string") {
    return /\bjson\b/i.test(input) ? input : `${input}\n\nReturn valid JSON.`;
  }
  if (Array.isArray(input)) {
    const serialized = JSON.stringify(input);
    if (/\bjson\b/i.test(serialized)) return input;
    return [...input, { role: "user", content: "Return valid JSON." }];
  }
  return input;
}

function effectiveTurnEffort(
  req: CompletionRequest,
  maxTurns: number,
  hasSuccessfulPython: boolean,
  turn: number
): ReasoningEffort {
  const baseEffort = req.effort ?? "high";
  if (!req.toolsEnabled) {
    return resolveGroundedEffort(req.provider, baseEffort);
  }
  return resolveToolTurnEffort(baseEffort, {
    turn,
    maxToolTurns: maxTurns,
    hasSuccessfulPython,
    toolsDisabled: turn >= maxTurns,
  });
}

/**
 * Maintains a sliding window of at most `maxMessageBreakpoints` (default 2)
 * `cache_control` breakpoints across `messages`, keeping total breakpoints
 * (`tools` 1 + `system` 1 + `messages` <= 2) within Anthropic's limit of 4.
 * Skips attaching a new breakpoint when `canReuseCache` is false or when the
 * reading turn (`turn + 2`) is the final `toolsDisabled` turn (`>= maxTurns`)
 * or beyond, since `tool_choice: none` and effort shifts bust message cache.
 */
export function applyAnthropicMessageCacheBreakpoint(
  messages: AnthropicMessage[],
  toolResults: Array<Record<string, unknown>>,
  turn: number,
  maxTurns: number,
  maxMessageBreakpoints = 2,
  canReuseCache = true
): void {
  if (!toolResults.length || !canReuseCache || turn + 2 >= maxTurns || maxMessageBreakpoints < 1) {
    return;
  }

  const existing: Array<Record<string, unknown>> = [];
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const block of m.content as Array<Record<string, unknown>>) {
      if (block && typeof block === "object" && "cache_control" in block && block.cache_control !== undefined) {
        existing.push(block);
      }
    }
  }

  // Keep at most (maxMessageBreakpoints - 1) prior breakpoints so adding 1 stays <= maxMessageBreakpoints.
  const toPrune = Math.max(0, existing.length - (maxMessageBreakpoints - 1));
  for (let i = 0; i < toPrune; i++) {
    delete existing[i].cache_control;
  }

  toolResults[toolResults.length - 1].cache_control = { type: "ephemeral" };
}

function stripCacheControlFromContent(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  let changed = false;
  const next = content.map((block) => {
    if (
      block &&
      typeof block === "object" &&
      "cache_control" in block &&
      (block as Record<string, unknown>).cache_control !== undefined
    ) {
      changed = true;
      const { cache_control: _ignored, ...rest } = block as Record<string, unknown>;
      return rest;
    }
    return block;
  });
  return changed ? next : content;
}

/**
 * Builds the `messages` array for an Anthropic turn without mutating `messages`
 * or any cached `content` array in place. When `toolsDisabled` is true, strips
 * all `cache_control` breakpoints from the cloned messages (avoiding final-turn
 * cache_creation surcharges on `tool_choice: none` / effort shifts) and appends
 * `TOOL_LIMIT_WRAPUP_PROMPT` to a shallow copy of the final user message.
 */
export function prepareAnthropicTurnMessages(
  messages: AnthropicMessage[],
  toolsDisabled: boolean
): AnthropicMessage[] {
  if (!toolsDisabled || !messages.length) {
    return messages;
  }
  const wrapupBlock = { type: "text", text: TOOL_LIMIT_WRAPUP_PROMPT };
  const lastIdx = messages.length - 1;
  return messages.map((msg, idx) => {
    const cleanedContent = stripCacheControlFromContent(msg.content);
    if (idx !== lastIdx || msg.role !== "user") {
      return cleanedContent === msg.content ? { ...msg } : { ...msg, content: cleanedContent };
    }
    if (Array.isArray(cleanedContent)) {
      return { ...msg, content: [...cleanedContent, wrapupBlock] };
    }
    if (typeof cleanedContent === "string") {
      return { ...msg, content: [{ type: "text", text: cleanedContent }, wrapupBlock] };
    }
    return cleanedContent === msg.content ? { ...msg } : { ...msg, content: cleanedContent };
  });
}

async function runAnthropic(
  req: CompletionRequest,
  apiKey: string,
  model: string,
  tracker: RunTracker = newRunTracker(model)
): Promise<CompletionResult> {
  const started = Date.now();
  const maxTokens = req.maxTokens ?? 16384;
  const maxTurns = req.toolsEnabled ? (req.maxToolTurns ?? DEFAULT_MAX_TOOL_TURNS) : 1;
  let totalUsage = zeroUsage();
  const toolTrace = tracker.toolTrace;
  const turnMetrics = tracker.turnMetrics;

  const messages: AnthropicMessage[] = [
    { role: "user", content: req.userPrompt },
  ];

  const cachedTools = req.toolsEnabled ? toAnthropicTools(CANDIDATE_TOOL_DEFINITIONS, true) : undefined;
  const uncachedTools = req.toolsEnabled ? toAnthropicTools(CANDIDATE_TOOL_DEFINITIONS, false) : undefined;
  let finalText = "";
  let finalStopReason: string | undefined;
  let finalFinishReason: FinishReason = "stop";
  let hasSuccessfulPython = false;
  let effectiveMaxTurns = maxTurns;
  let recoveryGranted = false;

  for (let turn = 1; turn <= effectiveMaxTurns; turn++) {
    const turnStarted = Date.now();
    const toolsDisabled = Boolean(cachedTools && turn >= effectiveMaxTurns);
    const effort = effectiveTurnEffort(req, effectiveMaxTurns, hasSuccessfulPython, turn);
    const turnMaxTokens =
      effort === "high" && maxTokens >= 16384 && (!cachedTools || toolsDisabled)
        ? Math.max(maxTokens, 32768)
        : maxTokens;
    const body: Record<string, unknown> = {
      model,
      max_tokens: turnMaxTokens,
      system: toolsDisabled
        ? [{ type: "text", text: req.systemPrompt }]
        : [{ type: "text", text: req.systemPrompt, cache_control: { type: "ephemeral" } }],
      messages: prepareAnthropicTurnMessages(messages, toolsDisabled),
    };
    if (effort !== "none") {
      body.thinking = { type: "adaptive" };
      body.output_config = { effort };
    } else if (typeof req.temperature === "number") {
      body.temperature = req.temperature;
    }
    if (cachedTools) {
      body.tools = toolsDisabled ? uncachedTools : cachedTools;
      if (toolsDisabled) {
        body.tool_choice = { type: "none" };
      }
    }

    const res = await fetchWithTransientRetry(
      ENDPOINTS.anthropic.chat,
      () => ({
        method: "POST",
        headers: authHeaders("anthropic", apiKey),
        body: JSON.stringify(body),
      }),
      {
        provider: "anthropic",
        timeoutMs: 240_000,
        signal: req.signal,
      }
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      const err = new Error(`Anthropic HTTP ${res.status}: ${errText.slice(0, 400)}`) as Error & {
        status?: number;
        bodyText?: string;
      };
      err.status = res.status;
      err.bodyText = errText;
      throw err;
    }

    const data = await parseProviderJson<{
      content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      };
      stop_reason?: string;
    }>("Anthropic", res);

    const stopReason = typeof data.stop_reason === "string" ? data.stop_reason : undefined;
    finalStopReason = stopReason;

    const uncachedIn = data.usage?.input_tokens ?? 0;
    const cacheReadIn = data.usage?.cache_read_input_tokens ?? 0;
    const cacheWriteIn = data.usage?.cache_creation_input_tokens ?? 0;
    const turnInTok = uncachedIn + cacheReadIn + cacheWriteIn;
    const outTok = data.usage?.output_tokens ?? 0;
    // Account for prompt cache discount on reads and the 1.25x surcharge on writes
    const effectiveInTok = effectiveInputTokens(model, "anthropic", uncachedIn, cacheReadIn, cacheWriteIn);
    totalUsage = addUsage(totalUsage, {
      inputTokens: turnInTok,
      outputTokens: outTok,
      estimatedCostUsd: estimateCostUsd(model, effectiveInTok, outTok),
    });
    tracker.usage = totalUsage;

    const blocks = data.content ?? [];
    const textParts = blocks.filter((b) => b.type === "text" && b.text).map((b) => b.text!);
    const turnText = textParts.join("\n\n");
    const toolUses = blocks.filter((b) => b.type === "tool_use");
    const finishReason = withToolUse(normalizeAnthropicFinishReason(stopReason), toolUses.length > 0);
    finalFinishReason = finishReason;

    if (!toolUses.length || !req.toolsEnabled || turn >= effectiveMaxTurns) {
      finalText = turnText;
      turnMetrics.push({
        turn,
        effort,
        latencyMs: Date.now() - turnStarted,
        inputTokens: turnInTok,
        outputTokens: outTok,
        cacheReadTokens: cacheReadIn,
        cacheCreateTokens: cacheWriteIn,
        toolCalls: 0,
        toolsDisabled,
        ...(stopReason ? { stopReason } : {}),
        finishReason,
      });
      break;
    }

    messages.push({ role: "assistant", content: blocks });
    const toolResults: Array<Record<string, unknown>> = [];

    for (const tu of toolUses) {
      const tStart = Date.now();
      const args = (tu.input ?? {}) as Record<string, unknown>;
      const { exec, executed } = await runProviderToolCall(
        req,
        { name: tu.name ?? "", args },
        { truncated: finishReason === "length" }
      );
      if (executed && tu.name === "run_python" && exec.ok) {
        hasSuccessfulPython = true;
      }
      if (
        executed &&
        shouldGrantToolRecoveryTurn({
          toolName: tu.name ?? "",
          ok: exec.ok,
          turn,
          maxTurns,
          recoveryGranted,
        })
      ) {
        effectiveMaxTurns = maxTurns + 1;
        recoveryGranted = true;
      }
      toolTrace.push(
        makeToolTraceEntry(turn, tu.name ?? "unknown", args, exec, Date.now() - tStart)
      );
      toolResults.push({
        type: "tool_result",
        tool_use_id: tu.id,
        content: capProviderToolOutput(exec.output),
        is_error: !exec.ok,
      });
    }

    if (toolResults.length) {
      const writeEffort = effectiveTurnEffort(req, effectiveMaxTurns, hasSuccessfulPython, turn + 1);
      const readEffort = effectiveTurnEffort(req, effectiveMaxTurns, hasSuccessfulPython, turn + 2);
      applyAnthropicMessageCacheBreakpoint(
        messages,
        toolResults,
        turn,
        effectiveMaxTurns,
        2,
        writeEffort === readEffort
      );
    }
    messages.push({ role: "user", content: toolResults });
    turnMetrics.push({
      turn,
      effort,
      latencyMs: Date.now() - turnStarted,
      inputTokens: turnInTok,
      outputTokens: outTok,
      cacheReadTokens: cacheReadIn,
      cacheCreateTokens: cacheWriteIn,
      toolCalls: toolUses.length,
      toolsDisabled,
      ...(stopReason ? { stopReason } : {}),
      finishReason,
    });
    req.onTurnProgress?.({
      modelUsed: model,
      usage: totalUsage,
      toolTrace: [...toolTrace],
      turnMetrics: [...turnMetrics],
      durationMs: Date.now() - started,
    });
  }

  return {
    text: finalText,
    modelUsed: model,
    usage: totalUsage,
    toolTrace,
    turnMetrics,
    ...(finalStopReason ? { stopReason: finalStopReason } : {}),
    finishReason: finalFinishReason,
    durationMs: Date.now() - started,
  };
}

/**
 * OpenAI Responses API (/v1/responses) — supports reasoning.effort + function tools natively on GPT-6.2/GPT-5/o-series.
 */
async function runOpenAiResponses(
  req: CompletionRequest,
  apiKey: string,
  model: string,
  tracker: RunTracker = newRunTracker(model)
): Promise<CompletionResult> {
  const started = Date.now();
  const maxTokens = req.maxTokens ?? 16384;
  const maxTurns = req.toolsEnabled ? (req.maxToolTurns ?? DEFAULT_MAX_TOOL_TURNS) : 1;
  let totalUsage = zeroUsage();
  const toolTrace = tracker.toolTrace;
  const turnMetrics = tracker.turnMetrics;

  const tools = req.toolsEnabled ? toOpenAiResponsesTools(CANDIDATE_TOOL_DEFINITIONS) : undefined;
  let previousResponseId: string | undefined;
  let nextInput: unknown = req.userPrompt;
  let finalText = "";
  let finalStopReason: string | undefined;
  let finalFinishReason: FinishReason = "stop";
  let hasSuccessfulPython = false;
  let effectiveMaxTurns = maxTurns;
  let recoveryGranted = false;

  for (let turn = 1; turn <= effectiveMaxTurns; turn++) {
    const turnStarted = Date.now();
    const toolsDisabled = Boolean(tools && turn >= effectiveMaxTurns);
    const effort = effectiveTurnEffort(req, effectiveMaxTurns, hasSuccessfulPython, turn);
    let turnInput = nextInput;
    if (toolsDisabled) {
      turnInput = Array.isArray(nextInput)
        ? [...nextInput, { role: "user", content: TOOL_LIMIT_WRAPUP_PROMPT }]
        : `${String(nextInput)}\n\n${TOOL_LIMIT_WRAPUP_PROMPT}`;
    }
    if (req.jsonMode && !req.toolsEnabled) {
      turnInput = ensureJsonKeywordInInput(turnInput);
    }
    const body: Record<string, unknown> = {
      model,
      instructions: req.systemPrompt,
      input: turnInput,
      max_output_tokens: maxTokens,
    };
    if (previousResponseId) {
      body.previous_response_id = previousResponseId;
    }
    if (effort !== "none") {
      body.reasoning = { effort };
    } else if (typeof req.temperature === "number") {
      body.temperature = req.temperature;
    }
    if (req.jsonMode && !req.toolsEnabled) {
      body.text = { format: { type: "json_object" } };
    }
    if (tools) {
      body.tools = tools;
      if (toolsDisabled) {
        body.tool_choice = "none";
      }
    }

    const res = await fetchWithTransientRetry(
      ENDPOINTS.openai.responses!,
      () => ({
        method: "POST",
        headers: authHeaders("openai", apiKey),
        body: JSON.stringify(body),
      }),
      {
        provider: "openai",
        timeoutMs: 240_000,
        signal: req.signal,
      }
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      const err = new Error(`openai HTTP ${res.status}: ${errText.slice(0, 400)}`) as Error & {
        status?: number;
        bodyText?: string;
      };
      err.status = res.status;
      err.bodyText = errText;
      throw err;
    }

    const data = await parseProviderJson<{
      id?: string;
      status?: string;
      error?: { message?: string; code?: string } | string | null;
      incomplete_details?: { reason?: string } | null;
      output_text?: string;
      output?: Array<{
        type: string;
        call_id?: string;
        name?: string;
        arguments?: string;
        content?: Array<{ type: string; text?: string }>;
      }>;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        input_tokens_details?: { cached_tokens?: number };
        output_tokens_details?: { reasoning_tokens?: number };
      };
    }>("openai", res);

    if (data.status === "failed" || data.status === "cancelled") {
      const reason =
        (data.error && typeof data.error === "object" && typeof data.error.message === "string"
          ? data.error.message
          : typeof data.error === "string"
          ? data.error
          : undefined) ??
        data.incomplete_details?.reason ??
        "no details provided";
      throw new Error(`openai response ${data.status}: ${reason}`);
    }

    const stopReason =
      data.status === "incomplete" && data.incomplete_details?.reason
        ? data.incomplete_details.reason
        : typeof data.status === "string"
        ? data.status
        : undefined;
    finalStopReason = stopReason;

    const inTok = data.usage?.input_tokens ?? 0;
    const cachedTok = data.usage?.input_tokens_details?.cached_tokens ?? 0;
    const reasoningTok = data.usage?.output_tokens_details?.reasoning_tokens ?? 0;
    const outTok = data.usage?.output_tokens ?? 0;
    const effectiveIn = effectiveInputTokens(model, "openai", Math.max(0, inTok - cachedTok), cachedTok);
    totalUsage = addUsage(totalUsage, {
      inputTokens: inTok,
      outputTokens: outTok,
      estimatedCostUsd: estimateCostUsd(model, effectiveIn, outTok),
    });
    tracker.usage = totalUsage;

    const outputs = data.output ?? [];
    const textChunks: string[] = [];
    for (const item of outputs) {
      if (item.type === "message" && Array.isArray(item.content)) {
        for (const part of item.content) {
          if ((part.type === "output_text" || part.type === "text") && part.text) {
            textChunks.push(part.text);
          }
        }
      }
    }
    const turnText = textChunks.length ? textChunks.join("\n\n") : data.output_text ?? "";

    const fnCalls = outputs.filter((item) => item.type === "function_call");
    const finishReason = withToolUse(
      normalizeOpenAiResponsesFinishReason(data.status, data.incomplete_details?.reason),
      fnCalls.length > 0
    );
    finalFinishReason = finishReason;
    if (!fnCalls.length || !req.toolsEnabled || turn >= effectiveMaxTurns) {
      finalText = turnText;
      turnMetrics.push({
        turn,
        effort,
        latencyMs: Date.now() - turnStarted,
        inputTokens: inTok,
        outputTokens: outTok,
        reasoningTokens: reasoningTok,
        cacheReadTokens: cachedTok,
        toolCalls: 0,
        toolsDisabled,
        ...(stopReason ? { stopReason } : {}),
        finishReason,
      });
      break;
    }

    previousResponseId = data.id;
    const callOutputs: Array<Record<string, unknown>> = [];
    for (const fc of fnCalls) {
      const tStart = Date.now();
      const { args: parsedArgs, error: argsError } = parseToolCallArguments(fc.arguments);
      const { exec, executed } = await runProviderToolCall(
        req,
        { name: fc.name ?? "", args: parsedArgs, argsError },
        { truncated: finishReason === "length" }
      );
      if (executed && fc.name === "run_python" && exec.ok) {
        hasSuccessfulPython = true;
      }
      if (
        executed &&
        shouldGrantToolRecoveryTurn({
          toolName: fc.name ?? "",
          ok: exec.ok,
          turn,
          maxTurns,
          recoveryGranted,
        })
      ) {
        effectiveMaxTurns = maxTurns + 1;
        recoveryGranted = true;
      }
      toolTrace.push(
        makeToolTraceEntry(turn, fc.name ?? "unknown", parsedArgs, exec, Date.now() - tStart)
      );
      callOutputs.push({
        type: "function_call_output",
        call_id: fc.call_id,
        output: capProviderToolOutput(exec.output),
      });
    }
    nextInput = callOutputs;
    turnMetrics.push({
      turn,
      effort,
      latencyMs: Date.now() - turnStarted,
      inputTokens: inTok,
      outputTokens: outTok,
      reasoningTokens: reasoningTok,
      cacheReadTokens: cachedTok,
      toolCalls: fnCalls.length,
      toolsDisabled,
      ...(stopReason ? { stopReason } : {}),
      finishReason,
    });
    req.onTurnProgress?.({
      modelUsed: model,
      usage: totalUsage,
      toolTrace: [...toolTrace],
      turnMetrics: [...turnMetrics],
      durationMs: Date.now() - started,
    });
  }

  return {
    text: finalText,
    modelUsed: model,
    usage: totalUsage,
    toolTrace,
    turnMetrics,
    ...(finalStopReason ? { stopReason: finalStopReason } : {}),
    finishReason: finalFinishReason,
    durationMs: Date.now() - started,
  };
}

async function runOpenAiCompatible(
  req: CompletionRequest,
  apiKey: string,
  model: string,
  tracker: RunTracker = newRunTracker(model)
): Promise<CompletionResult> {
  const started = Date.now();
  const maxTokens = req.maxTokens ?? 4096;
  const maxTurns = req.toolsEnabled ? (req.maxToolTurns ?? DEFAULT_MAX_TOOL_TURNS) : 1;
  let totalUsage = zeroUsage();
  const toolTrace = tracker.toolTrace;
  const turnMetrics = tracker.turnMetrics;

  const messages: Array<Record<string, unknown>> = [
    { role: "system", content: req.systemPrompt },
    { role: "user", content: req.userPrompt },
  ];

  const tools = req.toolsEnabled ? toOpenAiTools(CANDIDATE_TOOL_DEFINITIONS) : undefined;
  let finalText = "";
  let finalStopReason: string | undefined;
  let finalFinishReason: FinishReason = "stop";
  let hasSuccessfulPython = false;
  let effectiveMaxTurns = maxTurns;
  let recoveryGranted = false;
  const isReasoningOpenAi =
    req.provider === "openai" && /^(o1|o3|o4|gpt-5|gpt-6)/i.test(model);

  for (let turn = 1; turn <= effectiveMaxTurns; turn++) {
    const turnStarted = Date.now();
    const toolsDisabled = Boolean(tools && turn >= effectiveMaxTurns);
    const effort = effectiveTurnEffort(req, effectiveMaxTurns, hasSuccessfulPython, turn);
    const body: Record<string, unknown> = {
      model,
      messages,
    };
    if (req.provider === "openai") {
      body.max_completion_tokens = maxTokens;
      if (effort !== "none" && isReasoningOpenAi) {
        body.reasoning_effort = effort;
      }
    } else {
      body.max_tokens = maxTokens;
      if (effort !== "none") {
        body.reasoning_effort = effort;
      }
    }
    if (typeof req.temperature === "number" && !isReasoningOpenAi && effort === "none") {
      body.temperature = req.temperature;
    }
    if (req.jsonMode && !req.toolsEnabled) {
      body.response_format = { type: "json_object" };
    }
    if (tools) {
      body.tools = tools;
      body.tool_choice = toolsDisabled ? "none" : "auto";
      if (toolsDisabled) {
        messages.push({
          role: "user",
          content: TOOL_LIMIT_WRAPUP_PROMPT,
        });
      }
    }

    const res = await fetchWithTransientRetry(
      ENDPOINTS[req.provider].chat,
      () => ({
        method: "POST",
        headers: authHeaders(req.provider, apiKey),
        body: JSON.stringify(body),
      }),
      {
        provider: req.provider,
        timeoutMs: 280_000,
        signal: req.signal,
      }
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      const err = new Error(`${req.provider} HTTP ${res.status}: ${errText.slice(0, 400)}`) as Error & {
        status?: number;
        bodyText?: string;
      };
      err.status = res.status;
      err.bodyText = errText;
      throw err;
    }

    const data = await parseProviderJson<{
      choices?: Array<{
        finish_reason?: string | null;
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            type: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
        completion_tokens_details?: { reasoning_tokens?: number };
        cost_in_usd_ticks?: number;
      };
    }>(req.provider, res);

    const finishReason = data.choices?.[0]?.finish_reason;
    const stopReason = typeof finishReason === "string" ? finishReason : undefined;
    finalStopReason = stopReason;

    const inTok = data.usage?.prompt_tokens ?? 0;
    const cachedTok = data.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    const reasoningTok = data.usage?.completion_tokens_details?.reasoning_tokens ?? 0;
    const outTok = (data.usage?.completion_tokens ?? 0) + reasoningTok;
    const tickCost =
      typeof data.usage?.cost_in_usd_ticks === "number" && data.usage.cost_in_usd_ticks > 0
        ? data.usage.cost_in_usd_ticks / 1e10
        : estimateCostUsd(model, effectiveInputTokens(model, "xai", Math.max(0, inTok - cachedTok), cachedTok), outTok);
    totalUsage = addUsage(totalUsage, {
      inputTokens: inTok,
      outputTokens: outTok,
      estimatedCostUsd: tickCost,
    });
    tracker.usage = totalUsage;

    const msg = data.choices?.[0]?.message;
    const turnText = typeof msg?.content === "string" ? msg.content : "";

    const toolCalls = msg?.tool_calls ?? [];
    const turnFinishReason = withToolUse(normalizeChatCompletionsFinishReason(stopReason), toolCalls.length > 0);
    finalFinishReason = turnFinishReason;
    if (!toolCalls.length || !req.toolsEnabled || turn >= effectiveMaxTurns) {
      finalText = turnText;
      turnMetrics.push({
        turn,
        effort,
        latencyMs: Date.now() - turnStarted,
        inputTokens: inTok,
        outputTokens: outTok,
        reasoningTokens: reasoningTok,
        cacheReadTokens: cachedTok,
        toolCalls: 0,
        toolsDisabled,
        ...(stopReason ? { stopReason } : {}),
        finishReason: turnFinishReason,
      });
      break;
    }

    messages.push({
      role: "assistant",
      content: null,
      tool_calls: toolCalls,
    });

    for (const tc of toolCalls) {
      const tStart = Date.now();
      const { args: parsedArgs, error: argsError } = parseToolCallArguments(tc.function.arguments);
      const { exec, executed } = await runProviderToolCall(
        req,
        { name: tc.function.name, args: parsedArgs, argsError },
        { truncated: turnFinishReason === "length" }
      );
      if (executed && tc.function.name === "run_python" && exec.ok) {
        hasSuccessfulPython = true;
      }
      if (
        executed &&
        shouldGrantToolRecoveryTurn({
          toolName: tc.function.name,
          ok: exec.ok,
          turn,
          maxTurns,
          recoveryGranted,
        })
      ) {
        effectiveMaxTurns = maxTurns + 1;
        recoveryGranted = true;
      }
      toolTrace.push(
        makeToolTraceEntry(turn, tc.function.name, parsedArgs, exec, Date.now() - tStart)
      );
      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: capProviderToolOutput(exec.output),
      });
    }
    turnMetrics.push({
      turn,
      effort,
      latencyMs: Date.now() - turnStarted,
      inputTokens: inTok,
      outputTokens: outTok,
      reasoningTokens: reasoningTok,
      cacheReadTokens: cachedTok,
      toolCalls: toolCalls.length,
      toolsDisabled,
      ...(stopReason ? { stopReason } : {}),
      finishReason: turnFinishReason,
    });
    req.onTurnProgress?.({
      modelUsed: model,
      usage: totalUsage,
      toolTrace: [...toolTrace],
      turnMetrics: [...turnMetrics],
      durationMs: Date.now() - started,
    });
  }

  return {
    text: finalText,
    modelUsed: model,
    usage: totalUsage,
    toolTrace,
    turnMetrics,
    ...(finalStopReason ? { stopReason: finalStopReason } : {}),
    finishReason: finalFinishReason,
    durationMs: Date.now() - started,
  };
}

/**
 * Filters Gemini model response parts before echoing a tool-calling turn back
 * into `contents`, dropping pure non-thought draft narration while preserving
 * all `functionCall`, `thought`, and `thoughtSignature` parts.
 */
export function filterGeminiToolTurnParts<T extends Record<string, unknown>>(parts: T[]): T[] {
  const kept = parts.filter((p) => Boolean(p.functionCall || p.thought || p.thoughtSignature));
  return kept.length ? kept : parts;
}

interface GeminiResponse {
  candidates?: Array<{
    finishReason?: string;
    content?: {
      role?: string;
      parts?: Array<{
        text?: string;
        thought?: boolean;
        functionCall?: { name: string; args?: Record<string, unknown> };
        [k: string]: unknown;
      }>;
    };
  }>;
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    cachedContentTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
  };
}

function geminiTurnUsage(model: string, data: GeminiResponse) {
  const inputTokens = data.usageMetadata?.promptTokenCount ?? 0;
  const cachedTokens = data.usageMetadata?.cachedContentTokenCount ?? 0;
  const thoughtsTokens = data.usageMetadata?.thoughtsTokenCount ?? 0;
  const outputTokens = (data.usageMetadata?.candidatesTokenCount ?? 0) + thoughtsTokens;
  const effectiveIn = effectiveInputTokens(model, "gemini", Math.max(0, inputTokens - cachedTokens), cachedTokens);
  return {
    inputTokens,
    cachedTokens,
    thoughtsTokens,
    outputTokens,
    costUsd: estimateCostUsd(model, effectiveIn, outputTokens),
  };
}

function toGeminiTools(defs: CandidateToolDefinition[]) {
  return [
    {
      functionDeclarations: defs.map((d) => ({
        name: d.name,
        description: d.description,
        parameters: d.parameters,
      })),
    },
  ];
}

async function runGemini(
  req: CompletionRequest,
  apiKey: string,
  model: string,
  tracker: RunTracker = newRunTracker(model)
): Promise<CompletionResult> {
  const started = Date.now();
  const maxTokens = req.maxTokens ?? 16384;
  const maxTurns = req.toolsEnabled ? (req.maxToolTurns ?? DEFAULT_MAX_TOOL_TURNS) : 1;
  let totalUsage = zeroUsage();
  const toolTrace = tracker.toolTrace;
  const turnMetrics = tracker.turnMetrics;

  const contents: Array<{ role: "user" | "model"; parts: Array<Record<string, unknown>> }> = [
    { role: "user", parts: [{ text: req.userPrompt }] },
  ];

  const tools = req.toolsEnabled ? toGeminiTools(CANDIDATE_TOOL_DEFINITIONS) : undefined;
  const baseEffort = req.effort ?? "high";
  let useThinkingConfig = baseEffort !== "none";
  let finalText = "";
  let finalStopReason: string | undefined;
  let finalFinishReason: FinishReason = "stop";
  let hasSuccessfulPython = false;
  let effectiveMaxTurns = maxTurns;
  let recoveryGranted = false;
  const url = `${ENDPOINTS.gemini.chat}/${encodeURIComponent(model)}:generateContent`;

  for (let turn = 1; turn <= effectiveMaxTurns; turn++) {
    const turnStarted = Date.now();
    const toolsDisabled = Boolean(tools && turn >= effectiveMaxTurns);
    const effort = effectiveTurnEffort(req, effectiveMaxTurns, hasSuccessfulPython, turn);
    const geminiTurnCtx: GeminiToolTurnContext = {
      toolsEnabled: Boolean(req.toolsEnabled),
      toolsDisabled,
      turn,
      hasSuccessfulPython,
    };
    const turnMaxTokens = resolveGeminiTurnMaxOutputTokens(maxTokens, geminiTurnCtx);
    const geminiToolConfig = resolveGeminiToolConfig(geminiTurnCtx);
    const buildBody = (includeThinking: boolean) => {
      const generationConfig: Record<string, unknown> = {
        maxOutputTokens: turnMaxTokens,
      };
      if (includeThinking && effort !== "none") {
        generationConfig.thinkingConfig = { thinkingLevel: effort.toUpperCase() };
      } else if (typeof req.temperature === "number") {
        generationConfig.temperature = req.temperature;
      }
      if (req.jsonMode && !req.toolsEnabled) {
        generationConfig.responseMimeType = "application/json";
      }

      const body: Record<string, unknown> = {
        systemInstruction: { parts: [{ text: req.systemPrompt }] },
        contents,
        generationConfig,
      };
      if (tools) {
        body.tools = tools;
        if (geminiToolConfig) {
          body.toolConfig = geminiToolConfig;
        }
      }
      return body;
    };

    if (toolsDisabled) {
      const last = contents[contents.length - 1];
      if (last?.role === "user") {
        last.parts.push({
          text: TOOL_LIMIT_WRAPUP_PROMPT,
        });
      }
    }

    const fetchTurn = async (): Promise<GeminiResponse> => {
      let res = await fetchWithTransientRetry(
        url,
        () => ({
          method: "POST",
          headers: authHeaders("gemini", apiKey),
          body: JSON.stringify(buildBody(useThinkingConfig)),
        }),
        {
          provider: "gemini",
          timeoutMs: 240_000,
          signal: req.signal,
        }
      );

      // If a specific Gemini model rejects thinkingLevel, retry seamlessly without thinkingConfig
      if (!res.ok && useThinkingConfig && res.status === 400) {
        const errPeek = await res.text().catch(() => "");
        if (errPeek.toLowerCase().includes("thinking")) {
          useThinkingConfig = false;
          res = await fetchWithTransientRetry(
            url,
            () => ({
              method: "POST",
              headers: authHeaders("gemini", apiKey),
              body: JSON.stringify(buildBody(false)),
            }),
            {
              provider: "gemini",
              timeoutMs: 240_000,
              signal: req.signal,
            }
          );
        } else {
          const err = new Error(`gemini HTTP 400: ${errPeek.slice(0, 400)}`) as Error & {
            status?: number;
            bodyText?: string;
          };
          err.status = 400;
          err.bodyText = errPeek;
          throw err;
        }
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        const err = new Error(`gemini HTTP ${res.status}: ${errText.slice(0, 400)}`) as Error & {
          status?: number;
          bodyText?: string;
        };
        err.status = res.status;
        err.bodyText = errText;
        throw err;
      }

      return parseProviderJson<GeminiResponse>("gemini", res);
    };

    let data = await fetchTurn();
    let inTok = 0;
    let cachedTok = 0;
    let thoughtsTok = 0;
    let outTok = 0;
    const accountGeminiUsage = (d: GeminiResponse) => {
      const u = geminiTurnUsage(model, d);
      inTok += u.inputTokens;
      cachedTok += u.cachedTokens;
      thoughtsTok += u.thoughtsTokens;
      outTok += u.outputTokens;
      totalUsage = addUsage(totalUsage, {
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        estimatedCostUsd: u.costUsd,
      });
      tracker.usage = totalUsage;
    };
    accountGeminiUsage(data);

    // Gemini occasionally emits a tool call it cannot encode (MALFORMED_FUNCTION_CALL):
    // the turn carries no usable call or text. Retry that turn once before giving up.
    if (normalizeGeminiFinishReason(data.candidates?.[0]?.finishReason) === "malformed") {
      data = await fetchTurn();
      accountGeminiUsage(data);
    }

    const rawFinish = data.candidates?.[0]?.finishReason;
    const stopReason =
      typeof rawFinish === "string"
        ? rawFinish
        : typeof data.promptFeedback?.blockReason === "string"
        ? data.promptFeedback.blockReason
        : undefined;
    finalStopReason = stopReason;

    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const textChunks = parts
      .filter((p) => typeof p.text === "string" && p.text.length > 0 && !p.thought)
      .map((p) => p.text!);
    const turnText = textChunks.join("\n\n");

    const fnCalls = parts.filter((p) => p.functionCall && typeof p.functionCall.name === "string");
    const turnFinishReason = withToolUse(
      normalizeGeminiFinishReason(rawFinish, data.promptFeedback?.blockReason),
      fnCalls.length > 0
    );
    finalFinishReason = turnFinishReason;
    if (!fnCalls.length || !req.toolsEnabled || turn >= effectiveMaxTurns) {
      finalText = turnText;
      turnMetrics.push({
        turn,
        effort,
        latencyMs: Date.now() - turnStarted,
        inputTokens: inTok,
        outputTokens: outTok,
        reasoningTokens: thoughtsTok,
        cacheReadTokens: cachedTok,
        toolCalls: 0,
        toolsDisabled,
        ...(stopReason ? { stopReason } : {}),
        finishReason: turnFinishReason,
      });
      break;
    }

    // Echo model parts (preserving functionCall, thought, and thoughtSignature) while dropping pure draft prose
    contents.push({
      role: "model",
      parts: filterGeminiToolTurnParts(parts as Array<Record<string, unknown>>),
    });

    const responseParts: Array<Record<string, unknown>> = [];
    for (const part of fnCalls) {
      const fc = part.functionCall!;
      const tStart = Date.now();
      const args = (fc.args ?? {}) as Record<string, unknown>;
      const { exec, executed } = await runProviderToolCall(
        req,
        { name: fc.name, args },
        { truncated: turnFinishReason === "length" }
      );
      if (executed && fc.name === "run_python" && exec.ok) {
        hasSuccessfulPython = true;
      }
      if (
        executed &&
        shouldGrantToolRecoveryTurn({
          toolName: fc.name,
          ok: exec.ok,
          turn,
          maxTurns,
          recoveryGranted,
        })
      ) {
        effectiveMaxTurns = maxTurns + 1;
        recoveryGranted = true;
      }
      toolTrace.push(
        makeToolTraceEntry(turn, fc.name, args, exec, Date.now() - tStart)
      );
      responseParts.push({
        functionResponse: {
          name: fc.name,
          response: { ok: exec.ok, output: capProviderToolOutput(exec.output) },
        },
      });
    }

    contents.push({ role: "user", parts: responseParts });
    turnMetrics.push({
      turn,
      effort,
      latencyMs: Date.now() - turnStarted,
      inputTokens: inTok,
      outputTokens: outTok,
      reasoningTokens: thoughtsTok,
      cacheReadTokens: cachedTok,
      toolCalls: fnCalls.length,
      toolsDisabled,
      ...(stopReason ? { stopReason } : {}),
      finishReason: turnFinishReason,
    });
    req.onTurnProgress?.({
      modelUsed: model,
      usage: totalUsage,
      toolTrace: [...toolTrace],
      turnMetrics: [...turnMetrics],
      durationMs: Date.now() - started,
    });
  }

  return {
    text: finalText,
    modelUsed: model,
    usage: totalUsage,
    toolTrace,
    turnMetrics,
    ...(finalStopReason ? { stopReason: finalStopReason } : {}),
    finishReason: finalFinishReason,
    durationMs: Date.now() - started,
  };
}

/**
 * Executes a completion against Anthropic, OpenAI, xAI, or Google Gemini.
 * If the vendor says the configured model does not exist before any tool has
 * run, retries once on a same-tier model (recorded as `fallbackFrom`), or fails
 * with a message telling the user to pick a model in Keys & Models.
 */
export async function runProviderCompletion(req: CompletionRequest): Promise<CompletionResult> {
  if (req.toolsEnabled) {
    requireToolOutputDir(req);
  }
  const { key } = getApiKey(req.dataDir, req.provider);
  if (!key) {
    throw new Error(
      `Missing API key for ${req.provider}. Configure it in the Arena side pane (Settings) or ${req.provider.toUpperCase()}_API_KEY.`
    );
  }

  const execute = (runReq: CompletionRequest, model: string, tracker: RunTracker) =>
    req.provider === "anthropic"
      ? runAnthropic(runReq, key, model, tracker)
      : req.provider === "openai"
      ? runOpenAiResponses(runReq, key, model, tracker)
      : req.provider === "gemini"
      ? runGemini(runReq, key, model, tracker)
      : runOpenAiCompatible(runReq, key, model, tracker);

  const firstTracker = newRunTracker(req.model);
  try {
    return await execute(req, req.model, firstTracker);
  } catch (err) {
    const e = err as Error & { status?: number; bodyText?: string };
    // Only restart on another model before any tool has run (turn 1): a restart
    // later would redo work already paid for and could mix two models' tool runs.
    const beforeAnyTool = firstTracker.toolTrace.length === 0 && firstTracker.turnMetrics.length === 0;
    if (e.status && beforeAnyTool && isModelNotFoundError(e.status, e.bodyText ?? e.message)) {
      const discovered = await discoverProviderModels(req.dataDir, req.provider, true, req.signal);
      const fallback = pickBestFallbackModel(req.provider, discovered.models, req.model);
      if (!fallback || fallback.toLowerCase() === req.model.toLowerCase()) {
        throw new ProviderRunError(
          err,
          firstTracker,
          `${req.provider} model "${req.model}" is not available to this API key (HTTP ${e.status}), ` +
            `and no model of the same tier was found to use instead` +
            (discovered.error ? ` (model list failed: ${discovered.error})` : "") +
            `. Pick an available ${req.provider} model in Keys & Models.`
        );
      }
      console.error(`[arena] ${req.provider} model "${req.model}" was not found; using same-tier "${fallback}" instead.`);
      // Whatever the first attempt spent is still owed: carry it into the retried run.
      const priorUsage = firstTracker.usage;
      const fallbackReq: CompletionRequest = req.onTurnProgress
        ? { ...req, onTurnProgress: (info) => req.onTurnProgress!({ ...info, usage: addUsage(priorUsage, info.usage) }) }
        : req;
      const fallbackTracker = newRunTracker(fallback);
      try {
        const res = await execute(fallbackReq, fallback, fallbackTracker);
        return { ...res, usage: addUsage(priorUsage, res.usage), fallbackFrom: req.model };
      } catch (fallbackErr) {
        throw new ProviderRunError(fallbackErr, {
          ...fallbackTracker,
          usage: addUsage(priorUsage, fallbackTracker.usage),
        });
      }
    }
    throw new ProviderRunError(err, firstTracker);
  }
}
