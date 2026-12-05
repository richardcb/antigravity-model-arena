import { createHash } from "node:crypto";
import {
  addUsage,
  effectiveInputTokens,
  estimateCostUsd,
  getApiKey,
  getExaKey,
  lookupModelPrice,
  zeroUsage,
} from "./config.js";
import {
  createExaSeatSession,
  getSessionRetrievedUrls,
  getSessionWebSearchSummary,
  type ExaSeatSession,
} from "./exa.js";
import {
  compactMiddle,
  executeCandidateTool,
  selectCandidateToolDefinitions,
  type CandidateToolDefinition,
  type ExecuteCandidateToolResult,
} from "./workspace-tools.js";
import type {
  ApiProviderId,
  FinishReason,
  ReasoningEffort,
  RetrievedUrl,
  TokenUsage,
  ToolTraceEntry,
  TurnMetric,
  WebSearchSummary,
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
  webSearch?: boolean;
  exaMaxRequests?: number;
  /** Seed URLs extracted from task + referenceText for hybrid-mode web_get_contents allowlist. */
  exaSeedUrls?: string[];
  signal?: AbortSignal;
  /**
   * Called with the number of answer characters received so far while a long
   * turn streams (final synthesis / grounded turns), for a live progress display.
   */
  onTextProgress?: (charsSoFar: number) => void;
  /** Idle timeout for streamed turns (default STREAM_IDLE_TIMEOUT_MS, 90 s). */
  streamIdleTimeoutMs?: number;
  /**
   * Stable value per run and seat (e.g. `${runId}:${label}`). Sent to OpenAI as
   * a hashed `prompt_cache_key` so a seat's turns route to the same prompt cache.
   * Not sent to other providers.
   */
  promptCacheKey?: string;
  onTurnProgress?: (info: {
    modelUsed: string;
    usage: TokenUsage;
    toolTrace: ToolTraceEntry[];
    turnMetrics: TurnMetric[];
    durationMs: number;
    retrievedUrls?: RetrievedUrl[];
    webSearchSummary?: WebSearchSummary;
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
  /**
   * True when the caller's signal (deadline / cancel) cut a streamed answer
   * short: `text` holds what was received, finishReason is "length".
   */
  partial?: boolean;
  durationMs: number;
  retrievedUrls?: RetrievedUrl[];
  webSearchSummary?: WebSearchSummary;
}

/** What a provider loop has accumulated so far; read when the loop throws. */
export interface RunTracker {
  modelUsed: string;
  usage: TokenUsage;
  toolTrace: ToolTraceEntry[];
  turnMetrics: TurnMetric[];
  retrievedUrls?: RetrievedUrl[];
  webSearchSummary?: WebSearchSummary;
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
  partialRetrievedUrls?: RetrievedUrl[];
  partialWebSearchSummary?: WebSearchSummary;
  status?: number;
  bodyText?: string;

  constructor(
    cause: unknown,
    partial: {
      usage: TokenUsage;
      modelUsed: string;
      toolTrace: ToolTraceEntry[];
      turnMetrics: TurnMetric[];
      retrievedUrls?: RetrievedUrl[];
      webSearchSummary?: WebSearchSummary;
    },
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
    if (partial.retrievedUrls) this.partialRetrievedUrls = [...partial.retrievedUrls];
    if (partial.webSearchSummary) this.partialWebSearchSummary = { ...partial.webSearchSummary };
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
  /**
   * Streaming: replace the total timeout with an idle watchdog (no bytes for this
   * long aborts). The live watchdog is exposed through `watchdog` so the caller
   * can bump it while reading the body.
   */
  idleTimeoutMs?: number;
  watchdog?: { current?: IdleWatchdog };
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
    let watchdog: IdleWatchdog | undefined;
    try {
      let fetchSignal: AbortSignal;
      if (opts.idleTimeoutMs) {
        watchdog = new IdleWatchdog(opts.idleTimeoutMs);
        if (opts.watchdog) opts.watchdog.current = watchdog;
        fetchSignal = opts.signal ? AbortSignal.any([watchdog.signal, opts.signal]) : watchdog.signal;
      } else {
        fetchSignal = makeFetchSignal(opts.timeoutMs, opts.signal);
      }
      res = await fetch(url, {
        ...initFactory(fetchSignal),
        signal: fetchSignal,
      });
    } catch (err) {
      watchdog?.stop();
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
    watchdog?.stop();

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

// ---------------------------------------------------------------------------
// Streaming (SSE) for long turns
// ---------------------------------------------------------------------------

/** A streamed turn is aborted when no bytes arrive for this long (replaces the total-request timeout). */
export const STREAM_IDLE_TIMEOUT_MS = 90_000;

/**
 * On the non-streaming path for a turn that would have streamed (fallback, or
 * streaming switched off), max_tokens is capped so the single request can
 * finish inside its timeout (~100 tok/s Claude in 240 s, ~70 tok/s Grok in 280 s).
 */
export const NON_STREAMING_MAX_TOKENS_CAP: Partial<Record<ApiProviderId, number>> = {
  anthropic: 20_000,
  xai: 18_000,
};

/**
 * Raw stop reason reported for a streamed answer cut short by the caller's
 * signal (deadline / cancel). Orchestration's truncation check already treats
 * "incomplete" as cut off; the result also carries finishReason "length" and partial: true.
 */
export const PARTIAL_STOP_REASON = "incomplete";

const streamingDisabledProviders = new Set<ApiProviderId>();

/** False when ARENA_DISABLE_STREAMING=1, or after a stream protocol failure for this provider. */
export function isStreamingEnabled(provider: ApiProviderId): boolean {
  const kill = process.env.ARENA_DISABLE_STREAMING?.trim().toLowerCase();
  if (kill === "1" || kill === "true") return false;
  return !streamingDisabledProviders.has(provider);
}

/** Test hook: forget any "streaming is off for this provider" decisions. */
export function resetStreamingStateForTests(): void {
  streamingDisabledProviders.clear();
}

function disableStreamingForProcess(provider: ApiProviderId, reason: string): void {
  if (streamingDisabledProviders.has(provider)) return;
  streamingDisabledProviders.add(provider);
  console.error(
    `[arena] ${provider}: streaming turned off for the rest of this process (${reason}); using non-streaming requests.`
  );
}

class StreamProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StreamProtocolError";
  }
}

/** Aborts its signal when bump() has not been called for `ms`. */
export class IdleWatchdog {
  private readonly controller = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  timedOut = false;

  constructor(private readonly ms: number) {
    this.bump();
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  bump(): void {
    if (this.controller.signal.aborted) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timedOut = true;
      this.controller.abort(
        new DOMException(`no data from the provider for ${Math.round(this.ms / 1000)} s`, "TimeoutError")
      );
    }, this.ms);
  }

  stop(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}

export interface SseEvent {
  event?: string;
  data: string;
}

function readWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (r) => {
        signal.removeEventListener("abort", onAbort);
        resolve(r);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      }
    );
  });
}

/** Minimal Server-Sent Events parser over a fetch body. */
export async function* iterateSseEvents(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onBytes?: () => void
): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let dataLines: string[] = [];
  let eventName: string | undefined;
  let finished = false;

  function* takeLines(flush: boolean): Generator<SseEvent> {
    for (;;) {
      const idx = buf.indexOf("\n");
      if (idx < 0) {
        if (!flush || !buf) return;
      }
      let line = idx >= 0 ? buf.slice(0, idx) : buf;
      buf = idx >= 0 ? buf.slice(idx + 1) : "";
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line === "") {
        if (dataLines.length) yield { event: eventName, data: dataLines.join("\n") };
        dataLines = [];
        eventName = undefined;
        continue;
      }
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon >= 0 ? line.slice(0, colon) : line;
      let value = colon >= 0 ? line.slice(colon + 1) : "";
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "data") dataLines.push(value);
      else if (field === "event") eventName = value;
    }
  }

  try {
    for (;;) {
      const { done, value } = await readWithAbort(reader, signal);
      if (done) break;
      onBytes?.();
      buf += decoder.decode(value, { stream: true });
      yield* takeLines(false);
    }
    finished = true;
    buf += decoder.decode();
    yield* takeLines(true);
    if (dataLines.length) yield { event: eventName, data: dataLines.join("\n") };
  } finally {
    if (!finished) reader.cancel().catch(() => {});
    else reader.releaseLock();
  }
}

interface StreamAssembler<T> {
  /** Throws StreamProtocolError for unparseable events, a plain Error for vendor error events. */
  onEvent(ev: SseEvent): void;
  /** True once the vendor's end-of-response event has been seen. */
  sawTerminal(): boolean;
  hasUsage(): boolean;
  textLength(): number;
  /** The turn in the same shape as the vendor's non-streaming JSON response. */
  build(partial: boolean, estimatedInputTokens: number): { data: T; usageEstimated: boolean };
}

function parseStreamJson(provider: string, data: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new StreamProtocolError(`${provider} stream event is not JSON: ${data.slice(0, 120)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new StreamProtocolError(`${provider} stream event is not a JSON object: ${data.slice(0, 120)}`);
  }
  return parsed as Record<string, unknown>;
}

function vendorStreamError(provider: string, err: unknown): Error {
  let detail: string;
  if (typeof err === "string") detail = err;
  else if (err && typeof err === "object") {
    const rec = err as { type?: unknown; message?: unknown; code?: unknown };
    detail = [rec.type ?? rec.code, rec.message].filter((x) => typeof x === "string" && x).join(": ");
    if (!detail) detail = JSON.stringify(err).slice(0, 300);
  } else detail = String(err);
  return new Error(`${provider} stream error: ${detail}`);
}

const estimateTokensFromChars = (chars: number) => Math.ceil(chars / 4);

interface AnthropicContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  [k: string]: unknown;
}

interface AnthropicResponse {
  content?: AnthropicContentBlock[];
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  stop_reason?: string;
}

function mergeNumericFields(target: Record<string, number>, src: unknown): boolean {
  if (!src || typeof src !== "object") return false;
  let any = false;
  for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isFinite(v)) {
      target[k] = v;
      any = true;
    }
  }
  return any;
}

/** Anthropic Messages SSE: message_start / content_block_* / message_delta / message_stop. */
function createAnthropicStreamAssembler(): StreamAssembler<AnthropicResponse> {
  const blocks: Array<AnthropicContentBlock & { _json?: string }> = [];
  const usage: Record<string, number> = {};
  let usageSeen = false;
  let stopReason: string | undefined;
  let terminal = false;
  let textLen = 0;
  return {
    onEvent(ev) {
      if (!ev.data.trim()) return;
      const d = parseStreamJson("Anthropic", ev.data) as {
        type?: string;
        index?: number;
        message?: { usage?: unknown };
        content_block?: AnthropicContentBlock;
        delta?: { type?: string; text?: string; partial_json?: string; thinking?: string; signature?: string; stop_reason?: string };
        usage?: unknown;
        error?: unknown;
      };
      const idx = typeof d.index === "number" ? d.index : 0;
      switch (d.type) {
        case "message_start":
          usageSeen = mergeNumericFields(usage, d.message?.usage) || usageSeen;
          break;
        case "content_block_start": {
          const block = { ...(d.content_block ?? { type: "text" }) } as AnthropicContentBlock & { _json?: string };
          if (block.type === "text") {
            block.text = typeof block.text === "string" ? block.text : "";
            textLen += block.text.length;
          }
          blocks[idx] = block;
          break;
        }
        case "content_block_delta": {
          const block = (blocks[idx] ??= { type: d.delta?.type === "text_delta" ? "text" : "unknown" });
          const delta = d.delta ?? {};
          if (delta.type === "text_delta" && typeof delta.text === "string") {
            block.text = (block.text ?? "") + delta.text;
            textLen += delta.text.length;
          } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
            block._json = (block._json ?? "") + delta.partial_json;
          } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
            block.thinking = String(block.thinking ?? "") + delta.thinking;
          } else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
            block.signature = delta.signature;
          }
          break;
        }
        case "content_block_stop": {
          const block = blocks[idx];
          if (block && block._json !== undefined) {
            try {
              block.input = block._json ? (JSON.parse(block._json) as Record<string, unknown>) : {};
            } catch {
              block.input = {};
            }
            delete block._json;
          }
          break;
        }
        case "message_delta":
          if (typeof d.delta?.stop_reason === "string") stopReason = d.delta.stop_reason;
          usageSeen = mergeNumericFields(usage, d.usage) || usageSeen;
          break;
        case "message_stop":
          terminal = true;
          break;
        case "error":
          throw vendorStreamError("Anthropic", d.error);
        default:
          break; // ping and future event types
      }
    },
    sawTerminal: () => terminal,
    hasUsage: () => usageSeen,
    textLength: () => textLen,
    build(partial, estimatedInputTokens) {
      const content = blocks.filter(Boolean).map(({ _json: _ignored, ...b }) => b);
      const u = { ...usage };
      let usageEstimated = false;
      if (partial) {
        const textChars = content.reduce((n, b) => n + (typeof b.text === "string" ? b.text.length : 0), 0);
        if (!u.output_tokens || u.output_tokens < estimateTokensFromChars(textChars)) {
          u.output_tokens = estimateTokensFromChars(textChars);
          usageEstimated = true;
        }
        if (!u.input_tokens && !u.cache_read_input_tokens && !u.cache_creation_input_tokens) {
          u.input_tokens = estimatedInputTokens;
          usageEstimated = true;
        }
      }
      return {
        data: { content, usage: u, ...(stopReason && !partial ? { stop_reason: stopReason } : {}) },
        usageEstimated,
      };
    },
  };
}

interface OpenAiResponsesResponse {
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
}

function responsesOutputText(r: OpenAiResponsesResponse): string {
  let text = "";
  for (const item of r.output ?? []) {
    if (item.type === "message" && Array.isArray(item.content)) {
      for (const part of item.content) {
        if ((part.type === "output_text" || part.type === "text") && part.text) text += part.text;
      }
    }
  }
  return text;
}

/** OpenAI Responses SSE: response.output_text.delta ... response.completed | incomplete | failed. */
function createOpenAiResponsesStreamAssembler(): StreamAssembler<OpenAiResponsesResponse> {
  let text = "";
  let id: string | undefined;
  let finalResponse: OpenAiResponsesResponse | undefined;
  return {
    onEvent(ev) {
      const raw = ev.data.trim();
      if (!raw || raw === "[DONE]") return;
      const d = parseStreamJson("openai", raw) as {
        type?: string;
        delta?: unknown;
        response?: OpenAiResponsesResponse;
        message?: unknown;
        code?: unknown;
        error?: unknown;
      };
      const type = d.type ?? ev.event;
      if (type === "response.output_text.delta" && typeof d.delta === "string") {
        text += d.delta;
      } else if (type === "response.created" || type === "response.in_progress") {
        if (typeof d.response?.id === "string") id = d.response.id;
      } else if (type === "response.completed" || type === "response.incomplete" || type === "response.failed") {
        if (!d.response || typeof d.response !== "object") {
          throw new StreamProtocolError(`openai ${type} event without a response object`);
        }
        finalResponse = d.response;
      } else if (type === "error") {
        throw vendorStreamError("openai", d.error ?? { code: d.code, message: d.message });
      }
    },
    sawTerminal: () => finalResponse !== undefined,
    hasUsage: () => Boolean(finalResponse?.usage),
    textLength: () => text.length,
    build(partial, estimatedInputTokens) {
      if (finalResponse && !partial) {
        const data: OpenAiResponsesResponse = { ...finalResponse };
        // Some servers omit output on the terminal event; rebuild it from the deltas.
        if (!responsesOutputText(data) && !data.output_text && text) {
          data.output = [...(data.output ?? []), { type: "message", content: [{ type: "output_text", text }] }];
        }
        return { data, usageEstimated: false };
      }
      return {
        data: {
          id,
          status: "incomplete",
          incomplete_details: { reason: "interrupted" },
          output: [{ type: "message", content: [{ type: "output_text", text }] }],
          usage: { input_tokens: estimatedInputTokens, output_tokens: estimateTokensFromChars(text.length) },
        },
        usageEstimated: true,
      };
    },
  };
}

interface ChatCompletionsResponse {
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
}

/**
 * xAI Chat Completions SSE: `data: {choices:[{delta:{content}}]}` chunks, a
 * chunk with finish_reason, a usage chunk (stream_options.include_usage), then `data: [DONE]`.
 */
function createChatCompletionsStreamAssembler(provider: string): StreamAssembler<ChatCompletionsResponse> {
  let text = "";
  let finishReason: string | undefined;
  let usage: ChatCompletionsResponse["usage"];
  let done = false;
  return {
    onEvent(ev) {
      const raw = ev.data.trim();
      if (!raw) return;
      if (raw === "[DONE]") {
        done = true;
        return;
      }
      const d = parseStreamJson(provider, raw) as {
        choices?: Array<{ delta?: { content?: unknown }; finish_reason?: unknown }>;
        usage?: ChatCompletionsResponse["usage"] | null;
        error?: unknown;
      };
      if (d.error) throw vendorStreamError(provider, d.error);
      for (const choice of d.choices ?? []) {
        if (typeof choice.delta?.content === "string") text += choice.delta.content;
        if (typeof choice.finish_reason === "string" && choice.finish_reason) finishReason = choice.finish_reason;
      }
      if (d.usage && typeof d.usage === "object") usage = d.usage;
    },
    sawTerminal: () => done || finishReason !== undefined,
    hasUsage: () => usage !== undefined,
    textLength: () => text.length,
    build(partial, estimatedInputTokens) {
      let u = usage;
      let usageEstimated = false;
      if (partial && !u) {
        u = { prompt_tokens: estimatedInputTokens, completion_tokens: estimateTokensFromChars(text.length) };
        usageEstimated = true;
      }
      return {
        data: {
          choices: [{ finish_reason: partial ? null : finishReason ?? null, message: { content: text } }],
          ...(u ? { usage: u } : {}),
        },
        usageEstimated,
      };
    },
  };
}

/** Gemini streamGenerateContent?alt=sse: each event is a partial GenerateContentResponse. */
function createGeminiStreamAssembler(): StreamAssembler<GeminiResponse> {
  let text = "";
  const otherParts: Array<Record<string, unknown>> = [];
  let finishReason: string | undefined;
  let blockReason: string | undefined;
  let usage: GeminiResponse["usageMetadata"];
  return {
    onEvent(ev) {
      const raw = ev.data.trim();
      if (!raw) return;
      const d = parseStreamJson("gemini", raw) as GeminiResponse & { error?: unknown };
      if (d.error) throw vendorStreamError("gemini", d.error);
      const cand = d.candidates?.[0];
      for (const part of cand?.content?.parts ?? []) {
        if (typeof part.text === "string" && !part.thought) text += part.text;
        else otherParts.push(part as Record<string, unknown>);
      }
      if (typeof cand?.finishReason === "string" && cand.finishReason) finishReason = cand.finishReason;
      if (typeof d.promptFeedback?.blockReason === "string") blockReason = d.promptFeedback.blockReason;
      if (d.usageMetadata) usage = d.usageMetadata;
    },
    sawTerminal: () => finishReason !== undefined || blockReason !== undefined,
    hasUsage: () => usage !== undefined,
    textLength: () => text.length,
    build(partial, estimatedInputTokens) {
      let u = usage;
      let usageEstimated = false;
      if (partial) {
        const estOut = estimateTokensFromChars(text.length);
        if (!u || (u.candidatesTokenCount ?? 0) < estOut) {
          u = { ...(u ?? {}), candidatesTokenCount: estOut };
          if (!u.promptTokenCount) u.promptTokenCount = estimatedInputTokens;
          usageEstimated = true;
        }
      }
      const parts: GeminiPart[] = [...(text ? [{ text }] : []), ...(otherParts as GeminiPart[])];
      return {
        data: {
          candidates: [{ ...(finishReason && !partial ? { finishReason } : {}), content: { role: "model", parts } }],
          ...(blockReason ? { promptFeedback: { blockReason } } : {}),
          ...(u ? { usageMetadata: u } : {}),
        },
        usageEstimated,
      };
    },
  };
}

async function providerHttpError(label: string, res: Response): Promise<Error> {
  const errText = await res.text().catch(() => "");
  const err = new Error(`${label} HTTP ${res.status}: ${errText.slice(0, 400)}`) as Error & {
    status?: number;
    bodyText?: string;
  };
  err.status = res.status;
  err.bodyText = errText;
  return err;
}

/** One provider turn, possibly streamed; `data` always has the non-streaming response shape. */
export interface ProviderTurnResponse<T> {
  data: T;
  /** True when the turn's text arrived over SSE. */
  streamed: boolean;
  /** True when the caller's signal cut the stream short and `data` holds the text received so far. */
  partial: boolean;
  /** True when (some of) the turn's token counts were estimated from text length. */
  usageEstimated: boolean;
}

/** "stream": the SSE request; "fallback": non-streaming for a turn that would have streamed; "plain": a normal non-streaming turn. */
type TurnRequestMode = "stream" | "fallback" | "plain";

interface ProviderTurnRequest<T> {
  req: CompletionRequest;
  provider: ApiProviderId;
  /** Prefix for error messages and JSON parsing ("Anthropic", "openai", "xai", "gemini"). */
  label: string;
  url: string;
  streamUrl?: string;
  headers: Record<string, string>;
  buildBody: (mode: TurnRequestMode) => Record<string, unknown>;
  /** Total-request timeout for non-streaming requests. */
  timeoutMs: number;
  /** Whether this turn should stream (final synthesis or grounded turn, not JSON mode). */
  wantStream: boolean;
  createAssembler: () => StreamAssembler<T>;
}

type StreamAttempt<T> = { ok: ProviderTurnResponse<T> } | { protocolFailure: string };

async function attemptStreamedTurn<T>(opts: ProviderTurnRequest<T>): Promise<StreamAttempt<T>> {
  const { req } = opts;
  const bodyText = JSON.stringify(opts.buildBody("stream"));
  const estimatedInputTokens = estimateTokensFromChars(bodyText.length);
  const idleMs = req.streamIdleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS;
  const watchdogRef: { current?: IdleWatchdog } = {};
  const res = await fetchWithTransientRetry(
    opts.streamUrl ?? opts.url,
    () => ({
      method: "POST",
      headers: { ...opts.headers, Accept: "text/event-stream" },
      body: bodyText,
    }),
    {
      provider: opts.provider,
      timeoutMs: opts.timeoutMs,
      signal: req.signal,
      idleTimeoutMs: idleMs,
      watchdog: watchdogRef,
    }
  );
  const watchdog = watchdogRef.current ?? new IdleWatchdog(idleMs);
  try {
    // HTTP errors follow the normal error path (and the normal retry policy above).
    if (!res.ok) throw await providerHttpError(opts.label, res);

    const contentType = res.headers.get("content-type") ?? "";
    if (!/text\/event-stream/i.test(contentType)) {
      const raw = await res.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = undefined;
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        // The server ignored stream: true and sent the whole response: use it
        // rather than pay for the same turn twice.
        disableStreamingForProcess(opts.provider, `a streaming request was answered with ${contentType || "no content type"}`);
        const data = await parseProviderJson<T>(opts.label, new Response(raw, { status: res.status }));
        return { ok: { data, streamed: false, partial: false, usageEstimated: false } };
      }
      return { protocolFailure: `non-SSE content type ${contentType || "(none)"}` };
    }
    if (!res.body) return { protocolFailure: "SSE response without a body" };

    const assembler = opts.createAssembler();
    const readSignal = req.signal ? AbortSignal.any([watchdog.signal, req.signal]) : watchdog.signal;
    let reportedChars = 0;
    try {
      for await (const ev of iterateSseEvents(res.body, readSignal, () => watchdog.bump())) {
        assembler.onEvent(ev);
        const chars = assembler.textLength();
        if (chars !== reportedChars && req.onTextProgress) {
          reportedChars = chars;
          try {
            req.onTextProgress(chars);
          } catch {
            // progress display must never break the turn
          }
        }
      }
    } catch (err) {
      if (err instanceof StreamProtocolError) return { protocolFailure: err.message };
      if (watchdog.timedOut) {
        throw new DOMException(
          `${opts.label} stream stalled: no data for ${Math.round(idleMs / 1000)} s`,
          "TimeoutError"
        );
      }
      if (req.signal?.aborted && assembler.textLength() > 0) {
        // Deadline or cancel mid-answer: keep what was written so far.
        const { data, usageEstimated } = assembler.build(true, estimatedInputTokens);
        return { ok: { data, streamed: true, partial: true, usageEstimated } };
      }
      throw err;
    }

    if (!assembler.sawTerminal()) return { protocolFailure: "stream ended without a terminal event" };
    if (assembler.textLength() === 0 && !assembler.hasUsage()) {
      return { protocolFailure: "stream ended with no text and no usage" };
    }
    const { data, usageEstimated } = assembler.build(false, estimatedInputTokens);
    return { ok: { data, streamed: true, partial: false, usageEstimated } };
  } finally {
    watchdog.stop();
  }
}

/**
 * Sends one provider turn. Turns that want streaming go over SSE (idle timeout
 * instead of a total timeout); a protocol-shaped stream failure falls back once
 * to the non-streaming request and switches streaming off for that provider for
 * the rest of the process. Timeouts, aborts and HTTP errors never fall back.
 */
async function requestProviderTurn<T>(opts: ProviderTurnRequest<T>): Promise<ProviderTurnResponse<T>> {
  if (opts.wantStream && isStreamingEnabled(opts.provider)) {
    const attempt = await attemptStreamedTurn(opts);
    if ("ok" in attempt) return attempt.ok;
    disableStreamingForProcess(opts.provider, attempt.protocolFailure);
  }
  const mode: TurnRequestMode = opts.wantStream ? "fallback" : "plain";
  const res = await fetchWithTransientRetry(
    opts.url,
    () => ({
      method: "POST",
      headers: opts.headers,
      body: JSON.stringify(opts.buildBody(mode)),
    }),
    {
      provider: opts.provider,
      timeoutMs: opts.timeoutMs,
      signal: opts.req.signal,
    }
  );
  if (!res.ok) throw await providerHttpError(opts.label, res);
  const data = await parseProviderJson<T>(opts.label, res);
  return { data, streamed: false, partial: false, usageEstimated: false };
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
  exec: {
    ok: boolean;
    output: string;
    compacted?: boolean;
    rawOutputChars?: number;
    omittedChars?: number;
    costUsd?: number;
  },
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
  if (typeof exec.costUsd === "number" && Number.isFinite(exec.costUsd) && exec.costUsd > 0) {
    entry.costUsd = exec.costUsd;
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
  opts: { truncated: boolean; exaApiKey?: string | null; exaSession?: ExaSeatSession }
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
    webSearch: req.webSearch,
    exaApiKey: opts.exaApiKey,
    exaSession: opts.exaSession,
    signal: req.signal,
  });
  return { exec, executed: true };
}

function prepareSeatToolContext(req: CompletionRequest): {
  activeTools: CandidateToolDefinition[];
  exaApiKey: string | null;
  exaSession?: ExaSeatSession;
} {
  const activeTools = req.toolsEnabled
    ? selectCandidateToolDefinitions({
        hasWorkspace: Boolean(req.workspacePath),
        webSearch: Boolean(req.webSearch),
      })
    : [];
  const exaApiKey = req.webSearch ? getExaKey(req.dataDir).key : null;
  const exaSession = req.webSearch
    ? createExaSeatSession({
        maxRequests: req.exaMaxRequests,
        restrictContentsToAllowlist: Boolean(req.workspacePath),
        seedUrls: req.exaSeedUrls,
      })
    : undefined;
  return { activeTools, exaApiKey, exaSession };
}

function syncExaTracker(tracker: RunTracker, exaSession?: ExaSeatSession): {
  retrievedUrls?: RetrievedUrl[];
  webSearchSummary?: WebSearchSummary;
} {
  if (!exaSession) return {};
  const retrievedUrls = getSessionRetrievedUrls(exaSession);
  const webSearchSummary = getSessionWebSearchSummary(exaSession);
  tracker.retrievedUrls = retrievedUrls;
  tracker.webSearchSummary = webSearchSummary;
  return { retrievedUrls, webSearchSummary };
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

/**
 * Anthropic request fields for a reasoning effort. Effort "none" means "as
 * little thinking as the model allows", which differs per model (per the
 * claude-api reference, models table as of 2026-11):
 * - claude-sonnet-5-5: omitting `thinking` runs adaptive thinking and
 *   {type: "disabled"} is a 400; {type: "between_tools"} (no other thinking
 *   field, default effort high) turns thinking off.
 * - claude-opus-5-5, Fable, Mythos: thinking cannot be disabled (disabled is a
 *   400); lowest is effort "low" (thinking omitted = adaptive).
 * - claude-opus-5, claude-sonnet-5, claude-haiku-5-5: thinking is on by default;
 *   {type: "disabled"} is accepted at their default effort.
 * - Opus 4.8 / 4.7 and older: omitting `thinking` already means no thinking.
 * - Unknown newer models: effort "low" only (never a value that might 400).
 */
export function resolveAnthropicReasoningParams(
  model: string,
  effort: ReasoningEffort
): { thinking?: Record<string, unknown>; output_config?: Record<string, unknown> } {
  if (effort !== "none") {
    return { thinking: { type: "adaptive" }, output_config: { effort } };
  }
  const m = stripSnapshotSuffix(model);
  if (m === "claude-sonnet-5-5") return { thinking: { type: "between_tools" } };
  if (m === "claude-opus-5" || m === "claude-sonnet-5" || m === "claude-haiku-5-5") {
    return { thinking: { type: "disabled" } };
  }
  if (/^claude-(fable|mythos)-/.test(m) || m === "claude-opus-5-5") {
    return { output_config: { effort: "low" } };
  }
  const gen = /^claude-(?:opus|sonnet|haiku)-(\d+)/.exec(m);
  if (gen && Number(gen[1]) >= 5) return { output_config: { effort: "low" } };
  return {};
}

/**
 * Whether an Anthropic model accepts `temperature`. Per the claude-api
 * reference it is a 400 on Fable / Mythos, Opus 5.5 / 5 / 4.8 / 4.7 and
 * Sonnet 5, and non-default values are a 400 on Sonnet 5.5 and Haiku 5.5;
 * Opus/Sonnet 4.6, Haiku 4.5 and older accept it. Unknown models: not sent.
 */
export function anthropicAcceptsTemperature(model: string): boolean {
  const m = stripSnapshotSuffix(model);
  if (/^claude-(fable|mythos)-/.test(m)) return false;
  const tiered = /^claude-(?:opus|sonnet|haiku)-(\d+)(?:-(\d+))?/.exec(m);
  if (tiered) {
    const major = Number(tiered[1]);
    const minor = tiered[2] === undefined ? 0 : Number(tiered[2]);
    if (major >= 5) return false;
    return !(major === 4 && minor >= 7);
  }
  return /^claude-(2|3|instant)/.test(m);
}

/**
 * OpenAI `prompt_cache_key`: a short, stable hash of the caller's key, so run
 * ids or titles are never sent to the vendor and the value stays well under
 * any length limit.
 */
export function openAiPromptCacheKey(key: string): string {
  return `arena-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
}

function streamTurnFlags(t: ProviderTurnResponse<unknown>): Partial<TurnMetric> {
  return {
    ...(t.streamed ? { streamed: true } : {}),
    ...(t.partial ? { partial: true } : {}),
    ...(t.usageEstimated ? { usageEstimated: true } : {}),
  };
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

  const { activeTools, exaApiKey, exaSession } = prepareSeatToolContext(req);
  const cachedTools = activeTools.length > 0 ? toAnthropicTools(activeTools, true) : undefined;
  const uncachedTools = activeTools.length > 0 ? toAnthropicTools(activeTools, false) : undefined;
  let finalText = "";
  let finalStopReason: string | undefined;
  let finalFinishReason: FinishReason = "stop";
  let finalPartial = false;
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
    Object.assign(body, resolveAnthropicReasoningParams(model, effort));
    if (effort === "none" && typeof req.temperature === "number" && anthropicAcceptsTemperature(model)) {
      body.temperature = req.temperature;
    }
    if (cachedTools) {
      body.tools = toolsDisabled ? uncachedTools : cachedTools;
      if (toolsDisabled) {
        body.tool_choice = { type: "none" };
      }
    }

    // Stream the long turns (final synthesis, grounded single turn); tool turns and JSON calls stay non-streaming.
    const streamThisTurn = !req.jsonMode && (!cachedTools || toolsDisabled);
    const turnResp = await requestProviderTurn<AnthropicResponse>({
      req,
      provider: "anthropic",
      label: "Anthropic",
      url: ENDPOINTS.anthropic.chat,
      headers: authHeaders("anthropic", apiKey),
      buildBody: (mode) =>
        mode === "stream"
          ? { ...body, stream: true }
          : mode === "fallback"
          ? { ...body, max_tokens: Math.min(turnMaxTokens, NON_STREAMING_MAX_TOKENS_CAP.anthropic ?? turnMaxTokens) }
          : body,
      timeoutMs: 240_000,
      wantStream: streamThisTurn,
      createAssembler: createAnthropicStreamAssembler,
    });
    const data = turnResp.data;

    const stopReason = turnResp.partial
      ? PARTIAL_STOP_REASON
      : typeof data.stop_reason === "string"
      ? data.stop_reason
      : undefined;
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
    const finishReason: FinishReason = turnResp.partial
      ? "length"
      : withToolUse(normalizeAnthropicFinishReason(stopReason), toolUses.length > 0);
    finalFinishReason = finishReason;
    finalPartial = turnResp.partial;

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
        ...streamTurnFlags(turnResp),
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
        { truncated: finishReason === "length", exaApiKey, exaSession }
      );
      if (typeof exec.costUsd === "number" && exec.costUsd > 0) {
        totalUsage = addUsage(totalUsage, { inputTokens: 0, outputTokens: 0, estimatedCostUsd: exec.costUsd });
        tracker.usage = totalUsage;
      }
      syncExaTracker(tracker, exaSession);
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
      if (req.signal?.aborted) {
        throw req.signal.reason ?? new DOMException("Aborted", "AbortError");
      }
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
      ...syncExaTracker(tracker, exaSession),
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
    ...(finalPartial ? { partial: true } : {}),
    ...syncExaTracker(tracker, exaSession),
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

  const { activeTools, exaApiKey, exaSession } = prepareSeatToolContext(req);
  const tools = activeTools.length > 0 ? toOpenAiResponsesTools(activeTools) : undefined;
  let previousResponseId: string | undefined;
  let nextInput: unknown = req.userPrompt;
  let finalText = "";
  let finalStopReason: string | undefined;
  let finalFinishReason: FinishReason = "stop";
  let finalPartial = false;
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
    if (req.promptCacheKey) {
      body.prompt_cache_key = openAiPromptCacheKey(req.promptCacheKey);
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

    const streamThisTurn = !req.jsonMode && (!tools || toolsDisabled);
    const turnResp = await requestProviderTurn<OpenAiResponsesResponse>({
      req,
      provider: "openai",
      label: "openai",
      url: ENDPOINTS.openai.responses!,
      headers: authHeaders("openai", apiKey),
      buildBody: (mode) => (mode === "stream" ? { ...body, stream: true } : body),
      timeoutMs: 240_000,
      wantStream: streamThisTurn,
      createAssembler: createOpenAiResponsesStreamAssembler,
    });
    const data = turnResp.data;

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

    const stopReason = turnResp.partial
      ? PARTIAL_STOP_REASON
      : data.status === "incomplete" && data.incomplete_details?.reason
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
    const finishReason: FinishReason = turnResp.partial
      ? "length"
      : withToolUse(
          normalizeOpenAiResponsesFinishReason(data.status, data.incomplete_details?.reason),
          fnCalls.length > 0
        );
    finalFinishReason = finishReason;
    finalPartial = turnResp.partial;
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
        ...streamTurnFlags(turnResp),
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
        { truncated: finishReason === "length", exaApiKey, exaSession }
      );
      if (typeof exec.costUsd === "number" && exec.costUsd > 0) {
        totalUsage = addUsage(totalUsage, { inputTokens: 0, outputTokens: 0, estimatedCostUsd: exec.costUsd });
        tracker.usage = totalUsage;
      }
      syncExaTracker(tracker, exaSession);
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
      if (req.signal?.aborted) {
        throw req.signal.reason ?? new DOMException("Aborted", "AbortError");
      }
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
      ...syncExaTracker(tracker, exaSession),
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
    ...(finalPartial ? { partial: true } : {}),
    ...syncExaTracker(tracker, exaSession),
    durationMs: Date.now() - started,
  };
}

/**
 * xAI Chat Completions (/v1/chat/completions). OpenAI goes through the
 * Responses API (runOpenAiResponses), so this loop is xAI-only: its usage
 * accounting adds completion_tokens_details.reasoning_tokens to
 * completion_tokens because xAI reports reasoning tokens outside
 * completion_tokens (OpenAI counts them inside, so routing OpenAI here would
 * double-count).
 */
async function runOpenAiCompatible(
  req: CompletionRequest,
  apiKey: string,
  model: string,
  tracker: RunTracker = newRunTracker(model)
): Promise<CompletionResult> {
  if (req.provider !== "xai") {
    throw new Error(`runOpenAiCompatible is xAI-only; ${req.provider} has its own client.`);
  }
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

  const { activeTools, exaApiKey, exaSession } = prepareSeatToolContext(req);
  const tools = activeTools.length > 0 ? toOpenAiTools(activeTools) : undefined;
  let finalText = "";
  let finalStopReason: string | undefined;
  let finalFinishReason: FinishReason = "stop";
  let finalPartial = false;
  let hasSuccessfulPython = false;
  let effectiveMaxTurns = maxTurns;
  let recoveryGranted = false;

  for (let turn = 1; turn <= effectiveMaxTurns; turn++) {
    const turnStarted = Date.now();
    const toolsDisabled = Boolean(tools && turn >= effectiveMaxTurns);
    const effort = effectiveTurnEffort(req, effectiveMaxTurns, hasSuccessfulPython, turn);
    const body: Record<string, unknown> = {
      model,
      messages,
      max_tokens: maxTokens,
    };
    if (effort !== "none") {
      body.reasoning_effort = effort;
    } else if (typeof req.temperature === "number") {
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

    const streamThisTurn = !req.jsonMode && (!tools || toolsDisabled);
    const turnResp = await requestProviderTurn<ChatCompletionsResponse>({
      req,
      provider: req.provider,
      label: req.provider,
      url: ENDPOINTS[req.provider].chat,
      headers: authHeaders(req.provider, apiKey),
      buildBody: (mode) =>
        mode === "stream"
          ? { ...body, stream: true, stream_options: { include_usage: true } }
          : mode === "fallback"
          ? { ...body, max_tokens: Math.min(maxTokens, NON_STREAMING_MAX_TOKENS_CAP.xai ?? maxTokens) }
          : body,
      timeoutMs: 280_000,
      wantStream: streamThisTurn,
      createAssembler: () => createChatCompletionsStreamAssembler(req.provider),
    });
    const data = turnResp.data;

    const finishReason = data.choices?.[0]?.finish_reason;
    const stopReason = turnResp.partial
      ? PARTIAL_STOP_REASON
      : typeof finishReason === "string"
      ? finishReason
      : undefined;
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
    const turnFinishReason: FinishReason = turnResp.partial
      ? "length"
      : withToolUse(normalizeChatCompletionsFinishReason(stopReason), toolCalls.length > 0);
    finalFinishReason = turnFinishReason;
    finalPartial = turnResp.partial;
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
        ...streamTurnFlags(turnResp),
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
        { truncated: turnFinishReason === "length", exaApiKey, exaSession }
      );
      if (typeof exec.costUsd === "number" && exec.costUsd > 0) {
        totalUsage = addUsage(totalUsage, { inputTokens: 0, outputTokens: 0, estimatedCostUsd: exec.costUsd });
        tracker.usage = totalUsage;
      }
      syncExaTracker(tracker, exaSession);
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
      if (req.signal?.aborted) {
        throw req.signal.reason ?? new DOMException("Aborted", "AbortError");
      }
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
      ...syncExaTracker(tracker, exaSession),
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
    ...(finalPartial ? { partial: true } : {}),
    ...syncExaTracker(tracker, exaSession),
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

interface GeminiPart {
  text?: string;
  thought?: boolean;
  functionCall?: { name: string; args?: Record<string, unknown> };
  [k: string]: unknown;
}

interface GeminiResponse {
  candidates?: Array<{
    finishReason?: string;
    content?: {
      role?: string;
      parts?: GeminiPart[];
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

  const { activeTools, exaApiKey, exaSession } = prepareSeatToolContext(req);
  const tools = activeTools.length > 0 ? toGeminiTools(activeTools) : undefined;
  const baseEffort = req.effort ?? "high";
  let useThinkingConfig = baseEffort !== "none";
  let finalText = "";
  let finalStopReason: string | undefined;
  let finalFinishReason: FinishReason = "stop";
  let finalPartial = false;
  let hasSuccessfulPython = false;
  let effectiveMaxTurns = maxTurns;
  let recoveryGranted = false;
  const url = `${ENDPOINTS.gemini.chat}/${encodeURIComponent(model)}:generateContent`;
  const streamUrl = `${ENDPOINTS.gemini.chat}/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;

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

    const streamThisTurn = !req.jsonMode && (!tools || toolsDisabled);
    const fetchTurn = async (): Promise<ProviderTurnResponse<GeminiResponse>> => {
      const attempt = (includeThinking: boolean) =>
        requestProviderTurn<GeminiResponse>({
          req,
          provider: "gemini",
          label: "gemini",
          url,
          streamUrl,
          headers: authHeaders("gemini", apiKey),
          buildBody: () => buildBody(includeThinking),
          timeoutMs: 240_000,
          wantStream: streamThisTurn,
          createAssembler: createGeminiStreamAssembler,
        });
      try {
        return await attempt(useThinkingConfig);
      } catch (err) {
        // If a specific Gemini model rejects thinkingLevel, retry seamlessly without thinkingConfig
        const e = err as { status?: number; bodyText?: string };
        if (useThinkingConfig && e.status === 400 && (e.bodyText ?? "").toLowerCase().includes("thinking")) {
          useThinkingConfig = false;
          return await attempt(false);
        }
        throw err;
      }
    };

    let turnResp = await fetchTurn();
    let data = turnResp.data;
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
    if (!turnResp.partial && normalizeGeminiFinishReason(data.candidates?.[0]?.finishReason) === "malformed") {
      turnResp = await fetchTurn();
      data = turnResp.data;
      accountGeminiUsage(data);
    }

    const rawFinish = data.candidates?.[0]?.finishReason;
    const stopReason = turnResp.partial
      ? PARTIAL_STOP_REASON
      : typeof rawFinish === "string"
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
    const turnFinishReason: FinishReason = turnResp.partial
      ? "length"
      : withToolUse(normalizeGeminiFinishReason(rawFinish, data.promptFeedback?.blockReason), fnCalls.length > 0);
    finalFinishReason = turnFinishReason;
    finalPartial = turnResp.partial;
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
        ...streamTurnFlags(turnResp),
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
        { truncated: turnFinishReason === "length", exaApiKey, exaSession }
      );
      if (typeof exec.costUsd === "number" && exec.costUsd > 0) {
        totalUsage = addUsage(totalUsage, { inputTokens: 0, outputTokens: 0, estimatedCostUsd: exec.costUsd });
        tracker.usage = totalUsage;
      }
      syncExaTracker(tracker, exaSession);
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
      if (req.signal?.aborted) {
        throw req.signal.reason ?? new DOMException("Aborted", "AbortError");
      }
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
      ...syncExaTracker(tracker, exaSession),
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
    ...(finalPartial ? { partial: true } : {}),
    ...syncExaTracker(tracker, exaSession),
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
