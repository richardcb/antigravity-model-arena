import crypto from "node:crypto";
import { postWithRetry } from "./retry.js";
import type { DebitReceipt, DebitRequest, GatewayConfig, LedgerStore } from "./types.js";

export class InsufficientFundsError extends Error {
  constructor(tenantId: string, requestedCents: number, availableCents: number) {
    super(
      `Insufficient funds for tenant ${tenantId}: requested ${requestedCents}c, available ${availableCents}c`
    );
    this.name = "InsufficientFundsError";
  }
}

export class LedgerService {
  constructor(
    private readonly store: LedgerStore,
    private readonly config: GatewayConfig,
    private readonly fetchImpl?: typeof fetch
  ) {}

  /**
   * Debits a tenant's prepaid credit balance and records a settlement capture with PayCore.
   */
  async debitCredits(req: DebitRequest): Promise<{ receipt: DebitReceipt; replayed: boolean }> {
    if (!Number.isInteger(req.amountCents) || req.amountCents <= 0) {
      throw new Error("amountCents must be a positive integer");
    }
    if (!req.idempotencyKey.trim()) {
      throw new Error("idempotencyKey is required");
    }

    // 1. Check if this idempotency key was already processed
    const existing = await this.store.getIdempotencyRecord(req.tenantId, req.idempotencyKey);
    if (existing) {
      return { receipt: existing.receipt, replayed: true };
    }

    // 2. Verify available tenant credit balance
    const currentBalance = await this.store.getBalanceCents(req.tenantId);
    if (currentBalance < req.amountCents) {
      throw new InsufficientFundsError(req.tenantId, req.amountCents, currentBalance);
    }

    // 3. Submit settlement capture to PayCore
    const upstream = await postWithRetry(
      this.config,
      "/charges/capture",
      {
        tenantId: req.tenantId,
        amountCents: req.amountCents,
        currency: req.currency,
        referenceId: req.referenceId,
      },
      {
        idempotencyKey: req.idempotencyKey,
        fetchImpl: this.fetchImpl,
      }
    );

    const processorChargeId = String(upstream.data.chargeId ?? `chg_${crypto.randomBytes(6).toString("hex")}`);
    const remainingBalanceCents = currentBalance - req.amountCents;

    // 4. Persist updated balance and idempotency receipt
    await this.store.setBalanceCents(req.tenantId, remainingBalanceCents);

    const receipt: DebitReceipt = {
      receiptId: `rcpt_${crypto.randomBytes(8).toString("hex")}`,
      tenantId: req.tenantId,
      amountCents: req.amountCents,
      remainingBalanceCents,
      processorChargeId,
      createdAt: new Date().toISOString(),
    };

    await this.store.saveIdempotencyRecord({
      idempotencyKey: req.idempotencyKey,
      tenantId: req.tenantId,
      receipt,
      createdAt: receipt.createdAt,
    });

    return { receipt, replayed: false };
  }
}
