import assert from "node:assert/strict";
import test from "node:test";
import {
  PRICES_AS_OF,
  cachedInputFactor,
  effectiveInputTokens,
  estimateCostUsd,
  lookupModelPrice,
} from "../server/config.js";

test("price table carries an as-of date", () => {
  assert.match(PRICES_AS_OF, /^\d{4}-\d{2}-\d{2}$/);
});

test("exact IDs resolve to their own row, not a shorter sibling", () => {
  const grok47 = lookupModelPrice("grok-4.7");
  const grokNr = lookupModelPrice("grok-4.20-0309-non-reasoning");
  assert.equal(grok47.inputPerM, 2);
  assert.equal(grokNr.known, true);
  assert.equal(grokNr.inputPerM, 1.25);
  assert.equal(grokNr.outputPerM, 2.5);

  assert.equal(lookupModelPrice("gpt-6-sol").inputPerM, 2);
  assert.equal(lookupModelPrice("gpt-6-astra").inputPerM, 10);
  assert.equal(lookupModelPrice("gpt-6-astra").outputPerM, 50);
  assert.equal(lookupModelPrice("gpt-6.2-astra").inputPerM, 8);
  assert.equal(lookupModelPrice("gpt-5.4").inputPerM, 2.5);
  assert.equal(lookupModelPrice("gpt-5-mini").inputPerM, 0.25);
  assert.equal(lookupModelPrice("claude-opus-5-5").inputPerM, 4);
  assert.equal(lookupModelPrice("claude-opus-5").inputPerM, 5);
  assert.equal(lookupModelPrice("claude-fable-5-2").inputPerM, 8);
  assert.equal(lookupModelPrice("claude-fable-5").inputPerM, 10);
  assert.equal(lookupModelPrice("gemini-4-neon").inputPerM, 3);
});

test("family prefix rows and snapshot suffixes resolve; lookup is case-insensitive", () => {
  assert.equal(lookupModelPrice("claude-sonnet-4-20250514").inputPerM, 3);
  assert.equal(lookupModelPrice("claude-haiku-4-5-20251001").known, true);
  assert.equal(lookupModelPrice("Claude-Haiku-4-5").outputPerM, 5);
});

test("unknown and shut-down models report known=false with the generic default", () => {
  for (const m of ["o4-mini", "totally-new-model", "gpt-5.9-x", "claude-opus-4"]) {
    const price = lookupModelPrice(m);
    assert.equal(price.known, false, m);
    assert.equal(price.inputPerM, 3);
    assert.equal(price.outputPerM, 15);
  }
  assert.equal(estimateCostUsd("totally-new-model", 1_000_000, 1_000_000), 18);
});

test("cached-input price is used when present, provider default otherwise", () => {
  assert.equal(lookupModelPrice("claude-opus-5-5").cachedInputPerM, 0.2);
  assert.ok(Math.abs(cachedInputFactor("claude-opus-5-5", "anthropic") - 0.05) < 1e-9);
  assert.ok(Math.abs(cachedInputFactor("gpt-6.2-astra", "openai") - 0.05) < 1e-9);
  // No cached price on the row: provider multipliers apply.
  assert.equal(cachedInputFactor("grok-4.7", "xai"), 0.25);
  assert.equal(cachedInputFactor("gpt-6-sol", "openai"), 0.1);
  assert.equal(cachedInputFactor("unknown-model", "gemini"), 0.1);

  // 1M cached tokens on gpt-6.2-sol: 0.10 USD (cached price 0.10 vs input 2).
  const eff = effectiveInputTokens("gpt-6.2-sol", "openai", 0, 1_000_000);
  assert.ok(Math.abs(estimateCostUsd("gpt-6.2-sol", eff, 0) - 0.1) < 1e-9);
});

test("Anthropic cache writes keep the 1.25x multiplier", () => {
  assert.equal(effectiveInputTokens("claude-opus-5-5", "anthropic", 100, 0, 1000), 100 + 1250);
});

test("estimateCostUsd keeps its signature and arithmetic", () => {
  assert.equal(estimateCostUsd("gpt-5-mini", 1_000_000, 1_000_000), 2.25);
});

test("dated snapshot and -latest suffixes resolve to the base model's row", () => {
  for (const id of ["claude-opus-5-5-20260915", "gpt-6.2-sol-2026-09-15", "gpt-6.2-sol-latest"]) {
    const price = lookupModelPrice(id);
    assert.equal(price.known, true, id);
  }
  assert.equal(lookupModelPrice("gpt-6.2-sol-2026-09-15").matched, "gpt-6.2-sol");
  // A different model that merely shares a prefix must not inherit the price.
  assert.equal(lookupModelPrice("gpt-6.2-sol-mini").known, false);
});
