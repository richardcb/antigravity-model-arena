/**
 * Shared fixtures and an HTML safety inspector for the UI view tests.
 * (Not a test file itself: `npm test` only runs dist/tests/*.test.js.)
 */
import { JSDOM } from "jsdom";
import type { ArenaConfig, ArenaRun, CandidateResult, JudgeVerdict, ProviderStatus } from "../shared/types.js";

/** A string that tries every breakout we know of: attribute, tag, script, single quote, backtick. */
export const XSS = `"><img src=x onerror=alert(1)>'\`<script>alert(2)</script><a href="javascript:alert(3)">x</a>' onmouseover='alert(4)`;

export function makeCandidate(label: string, extra: Partial<CandidateResult> = {}): CandidateResult {
  return {
    label,
    order: 0,
    provider: "openai",
    model: "gpt-6.2-sol" + XSS,
    status: "completed",
    outputDir: "/o",
    response: `# Report ${XSS}\n[x](javascript:alert(1))\n\n<iframe src="javascript:alert(5)"></iframe>\n\n\`\`\`\n${XSS}\n\`\`\``,
    rationale: XSS,
    artifacts: [{ filename: XSS, absolutePath: "/o/" + XSS, bytes: 10 }],
    toolTrace: [{ turn: 1, tool: "read_file" + XSS, argsSummary: XSS, ok: true, durationMs: 100 }],
    usage: { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0.01 },
    durationMs: 1000,
    error: XSS,
    ...extra,
  };
}

export function makeVerdict(extra: Partial<JudgeVerdict> = {}): JudgeVerdict {
  return {
    judgeProvider: "anthropic",
    judgeModel: XSS,
    recommendedBaseLabel: "Candidate A",
    summary: XSS,
    convergenceNote: XSS,
    candidateScores: [
      { label: "Candidate A", scores: { c1: 4 }, totalScore: 4, strengths: [XSS], weaknesses: [XSS] },
      { label: "Candidate B", scores: { c1: 3 }, totalScore: 3, strengths: [], weaknesses: [] },
    ],
    suggestedGrafts: [{ fromLabel: "Candidate B", idea: XSS, why: XSS }],
    usage: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
    durationMs: 1,
    createdAt: "2026-01-01T00:00:00Z",
    ...extra,
  };
}

export function makeRun(verdict: JudgeVerdict | null = makeVerdict(), extra: Partial<ArenaRun> = {}): ArenaRun {
  return {
    id: "r1",
    title: XSS,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    mode: "tools",
    workspacePath: null,
    contextFiles: [],
    referenceText: "",
    includeNativeGemini: false,
    runReactions: true,
    judgeProvider: "anthropic",
    revealed: true,
    status: "ready",
    totalEstimatedCostUsd: 0.02,
    rubric: [{ id: "c1", name: XSS, description: XSS }],
    rounds: [
      {
        roundIndex: 0,
        prompt: XSS,
        steeringSnippets: [],
        createdAt: "2026-01-01T00:00:00Z",
        reactions: [],
        reactionUsage: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
        reactionErrors: { [XSS]: XSS },
        candidates: [makeCandidate("Candidate A"), makeCandidate("Candidate B")],
        claimMap: [
          {
            id: "claim_1",
            bucket: "Contested",
            strongestReaction: "CHALLENGE",
            originatorLabel: "Candidate A",
            quote: XSS,
            reactions: [{ fromLabel: "Candidate B", type: "CHALLENGE", comment: XSS }],
          },
        ],
        judgeVerdict: verdict,
      },
    ],
    ...extra,
  };
}

export const hostileProviders: ProviderStatus[] = [
  { provider: "anthropic", configured: false, source: "missing", model: XSS, enabled: true },
  { provider: "openai", configured: true, source: "dotenv", model: XSS, enabled: true },
];

export function makeConfig(models: Partial<Record<"anthropic" | "openai" | "xai" | "gemini", string>> = {}): ArenaConfig {
  const prov = (m: string) => ({ model: m, effort: "high" as const, enabled: true });
  return {
    providers: {
      anthropic: prov(models.anthropic ?? "claude-opus-5-5"),
      openai: prov(models.openai ?? "gpt-6.2-sol"),
      xai: prov(models.xai ?? "grok-4.7"),
      gemini: prov(models.gemini ?? "gemini-4-neon"),
    },
    includeNativeGemini: true,
    defaultJudgeProvider: "anthropic",
    defaultMode: "grounded",
    defaultRunReactions: true,
    maxToolTurns: 4,
    pythonTimeoutMs: 20000,
    blindAssistant: true,
    blindByDefault: true,
  };
}

/** Tags the side pane is allowed to emit (own chrome + sanitized markdown + brand SVGs). */
const ALLOWED_TAGS = new Set([
  "div", "span", "p", "strong", "em", "code", "pre", "button", "label", "input", "select", "option", "textarea",
  "details", "summary", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "table", "thead",
  "tbody", "tr", "th", "td", "hr", "br", "del", "a", "datalist", "svg", "path", "rect", "circle", "small",
]);

export interface SafetyReport {
  unexpectedTags: string[];
  eventHandlerAttrs: string[];
  badUrls: string[];
}

/** Parses rendered HTML in a real DOM and reports anything that could execute or navigate. */
export function inspectHtml(html: string): SafetyReport {
  const dom = new JSDOM(`<!doctype html><body><div id="root">${html}</div></body>`);
  const report: SafetyReport = { unexpectedTags: [], eventHandlerAttrs: [], badUrls: [] };
  for (const el of Array.from(dom.window.document.getElementById("root")!.querySelectorAll("*"))) {
    const tag = el.tagName.toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) report.unexpectedTags.push(tag);
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on")) report.eventHandlerAttrs.push(`${tag}[${name}]`);
      if (["href", "src", "action", "formaction", "xlink:href"].includes(name)) {
        if (!/^https?:\/\//i.test(attr.value.trim())) report.badUrls.push(`${tag}[${name}=${attr.value}]`);
      }
    }
  }
  dom.window.close();
  return report;
}

/** Text content of the rendered HTML, for asserting what a user would read. */
export function textOf(html: string): string {
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`);
  const text = dom.window.document.body.textContent ?? "";
  dom.window.close();
  return text.replace(/\s+/g, " ");
}

/** Parse rendered HTML and return the document for structural assertions. */
export function parseHtml(html: string): Document {
  return new JSDOM(`<!doctype html><body>${html}</body>`).window.document;
}
