import { AuthService } from "./auth.js";
import { InsufficientFundsError, LedgerService } from "./ledger.js";
import type { HttpRequest, HttpResponse, LedgerStore } from "./types.js";

function header(headers: Record<string, string | undefined>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

export class GatewayRouter {
  constructor(
    private readonly auth: AuthService,
    private readonly ledger: LedgerService,
    private readonly store: LedgerStore
  ) {}

  async handle(req: HttpRequest): Promise<HttpResponse> {
    if (req.method === "POST" && req.path === "/v1/debits") {
      const apiKey = await this.auth.authenticate(header(req.headers, "authorization"), "ledger:debit");
      if (!apiKey) {
        return { status: 401, body: { error: "unauthorized" } };
      }

      let body: Record<string, unknown>;
      try {
        body = JSON.parse(req.rawBody) as Record<string, unknown>;
      } catch {
        return { status: 400, body: { error: "invalid_json" } };
      }

      const idempotencyKey =
        header(req.headers, "idempotency-key") ?? String(body.idempotencyKey ?? "");
      try {
        const result = await this.ledger.debitCredits({
          tenantId: apiKey.tenantId,
          amountCents: Number(body.amountCents),
          currency: "USD",
          idempotencyKey,
          referenceId: String(body.referenceId ?? ""),
        });
        return {
          status: result.replayed ? 200 : 201,
          body: { receipt: result.receipt, replayed: result.replayed },
        };
      } catch (err) {
        if (err instanceof InsufficientFundsError) {
          return { status: 402, body: { error: "insufficient_funds", message: err.message } };
        }
        return {
          status: 500,
          body: { error: "debit_failed", message: err instanceof Error ? err.message : String(err) },
        };
      }
    }

    if (req.method === "POST" && req.path === "/v1/keys/revoke") {
      const apiKey = await this.auth.authenticate(header(req.headers, "authorization"), "keys:admin");
      if (!apiKey) {
        return { status: 401, body: { error: "unauthorized" } };
      }
      const body = JSON.parse(req.rawBody || "{}") as { keyId?: string };
      if (!body.keyId) {
        return { status: 400, body: { error: "missing_key_id" } };
      }
      const res = await this.auth.revokeApiKey(apiKey.tenantId, body.keyId);
      return { status: res.revoked ? 200 : 404, body: res };
    }

    if (req.method === "POST" && req.path === "/v1/webhooks/paycore") {
      const ok = this.auth.verifyWebhookSignature(
        req.rawBody,
        header(req.headers, "x-paycore-signature"),
        header(req.headers, "x-webhook-timestamp")
      );
      if (!ok) {
        return { status: 401, body: { error: "invalid_signature" } };
      }

      const event = JSON.parse(req.rawBody || "{}") as { id?: string; type?: string };
      if (!event.id) {
        return { status: 400, body: { error: "missing_event_id" } };
      }
      const inserted = await this.store.recordWebhookEvent(event.id, event);
      return { status: 200, body: { accepted: true, duplicate: !inserted } };
    }

    return { status: 404, body: { error: "not_found" } };
  }
}
