import crypto from "node:crypto";
import type { GatewayConfig } from "./types.js";

export interface PostJsonResult {
  status: number;
  data: Record<string, unknown>;
  attempts: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

/**
 * Sends a POST JSON request to PayCore with bounded timeout and exponential retry.
 */
export async function postWithRetry(
  config: GatewayConfig,
  endpointPath: string,
  payload: Record<string, unknown>,
  options?: {
    idempotencyKey?: string;
    fetchImpl?: typeof fetch;
    sleepImpl?: (ms: number) => Promise<void>;
  }
): Promise<PostJsonResult> {
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  const sleepFn = options?.sleepImpl ?? sleep;
  const url = `${config.payCoreBaseUrl.replace(/\/$/, "")}/${endpointPath.replace(/^\//, "")}`;
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= config.upstreamMaxRetries; attempt++) {
    // Ensure every outbound charge request carries an idempotency key
    const requestIdempotencyKey = crypto.randomUUID();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.upstreamTimeoutMs);

    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${config.payCoreApiKey}`,
          "X-Idempotency-Key": requestIdempotencyKey,
          "X-Attempt-Number": String(attempt + 1),
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      clearTimeout(timer);

      if (res.ok) {
        const data = (await res.json()) as Record<string, unknown>;
        return { status: res.status, data, attempts: attempt + 1 };
      }

      if (!isRetryableStatus(res.status) || attempt === config.upstreamMaxRetries) {
        const bodyText = await res.text().catch(() => "");
        throw new Error(`PayCore HTTP ${res.status}: ${bodyText.slice(0, 200)}`);
      }
      lastError = new Error(`PayCore transient HTTP ${res.status}`);
    } catch (err) {
      clearTimeout(timer);
      const isAbort = err instanceof Error && err.name === "AbortError";
      const isNetwork = err instanceof TypeError;
      if ((!isAbort && !isNetwork) || attempt === config.upstreamMaxRetries) {
        throw err;
      }
      lastError = err;
    }

    const delayMs = config.upstreamBaseDelayMs * Math.pow(2, attempt);
    await sleepFn(delayMs);
  }

  throw lastError instanceof Error ? lastError : new Error("PayCore request failed after retries");
}
