export type ProviderId = "anthropic" | "openai" | "xai" | "gemini" | "gemini-native";

export type ApiProviderId = "anthropic" | "openai" | "xai" | "gemini";

export type ArenaMode = "grounded" | "tools";

export type ReactionType = "KEEP" | "EXPLORE" | "CHALLENGE" | "CORE" | "SHIFT";

export type ClaimGroupBucket = "Contested" | "Open" | "Pivotal" | "Kept";

export type ReasoningEffort = "none" | "low" | "medium" | "high";

/**
 * Provider-neutral reason a model turn ended (the raw vendor value stays in `stopReason`):
 * - "stop": finished normally
 * - "length": cut off at the output-token limit (or, with `partial`, cut off by a deadline/cancel)
 * - "tool_use": the turn ended to call tools
 * - "blocked": refused or filtered by the vendor's safety systems
 * - "malformed": the vendor reported a malformed tool call
 * - "other": anything else
 */
export type FinishReason = "stop" | "length" | "tool_use" | "blocked" | "malformed" | "other";

export interface ProviderConfig {
  model: string;
  effort: ReasoningEffort;
  enabled: boolean;
  maxTokens?: number;
  temperature?: number;
}

export interface ArenaConfig {
  providers: Record<ApiProviderId, ProviderConfig>;
  includeNativeGemini: boolean;
  defaultJudgeProvider: ApiProviderId;
  defaultMode: ArenaMode;
  defaultRunReactions: boolean;
  maxToolTurns: number;
  pythonTimeoutMs: number;
  /** New runs open with the side pane showing seat labels only, until the user clicks Reveal Models. */
  blindByDefault: boolean;
  /**
   * The chat assistant only ever sees seat labels, even after the user reveals
   * models in the pane. Off: it sees the models whenever the pane shows them.
   */
  blindAssistant: boolean;
  /**
   * Opt-in: let run_python execute model-written code on a platform with no OS
   * sandbox (anything other than macOS sandbox-exec or Linux bubblewrap).
   * Off by default; with it off, run_python refuses to run there.
   */
  allowUnsandboxedPython?: boolean;
  /**
   * Opt-in latency lever: once every other API seat has finished, a seat still
   * running after this many seconds is stopped so the run can move on without
   * it. 0 (the default) waits for every seat up to its own deadline.
   */
  stragglerGraceSeconds?: number;
  /** Master toggle in Settings: authorizes runs to opt into Exa web search tools. */
  exaEnabled?: boolean;
}

export interface ExaStatus {
  configured: boolean;
  source: "env" | "dotenv" | "missing";
  enabled: boolean;
}

export interface RetrievedUrl {
  url: string;
  publishedDate?: string;
  /** True when the seat fetched the page via web_get_contents; false for search snippet only. */
  read: boolean;
}

export interface WebSearchSummary {
  attempted: number;
  succeeded: number;
  /** Set when Exa rejected requests with auth/billing errors (401/402/403). */
  authOrQuotaError?: string;
}

export interface ProviderStatus {
  provider: ProviderId;
  configured: boolean;
  source: "env" | "dotenv" | "native" | "missing";
  model: string;
  effort?: ReasoningEffort;
  enabled: boolean;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}

export interface CandidateArtifact {
  filename: string;
  absolutePath: string;
  bytes: number;
}

export interface ToolTraceEntry {
  turn: number;
  tool: string;
  argsSummary: string;
  ok: boolean;
  durationMs: number;
  error?: string;
  compacted?: boolean;
  rawOutputChars?: number;
  omittedChars?: number;
  costUsd?: number;
}

export interface TurnMetric {
  turn: number;
  effort: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheCreateTokens?: number;
  toolCalls: number;
  toolsDisabled: boolean;
  stopReason?: string;
  /** Normalised finish reason for this turn. */
  finishReason?: FinishReason;
  /** True when this turn's answer arrived over a streaming (SSE) response. */
  streamed?: boolean;
  /** True when a deadline or cancel cut this streamed turn short (text kept). */
  partial?: boolean;
  /** True when some token counts for this turn were estimated from text length. */
  usageEstimated?: boolean;
}

export interface CandidateResult {
  /** Blinded label shown to peers, judge, and UI in blind mode (e.g., "Candidate A") */
  label: string;
  /** Randomized order index (0..N-1) */
  order: number;
  provider: ProviderId;
  model: string;
  status: "pending" | "running" | "completed" | "failed";
  /** Isolated output directory for this candidate */
  outputDir: string;
  /** Main deliverable text / markdown */
  response: string;
  /** Short rationale naming alternatives considered & rejected */
  rationale: string;
  artifacts: CandidateArtifact[];
  toolTrace: ToolTraceEntry[];
  turnMetrics?: TurnMetric[];
  stopReason?: string;
  /** True when the answer is incomplete (see `cutOffBy` for why). */
  truncated?: boolean;
  /**
   * Why a truncated answer stopped: the model's output-token limit, the seat
   * deadline, or the straggler grace period (the last two keep the text streamed so far).
   */
  cutOffBy?: "output_limit" | "deadline" | "straggler";
  /**
   * Set when the configured model did not exist and a same-tier model answered
   * instead: the model id that was asked for (`model` is the one that ran).
   */
  fallbackFrom?: string;
  usage: TokenUsage;
  durationMs: number;
  startedAt?: string;
  completedAt?: string;
  finishOrder?: number;
  error?: string;
  /** Server-verified URLs returned by web tools during this seat's execution. */
  retrievedUrls?: RetrievedUrl[];
  /** Aggregate web-tool health for this seat (used to flag silent total Exa failure). */
  webSearchSummary?: WebSearchSummary;
}

export interface PeerReaction {
  id: string;
  fromLabel: string;
  targetLabel: string;
  type: ReactionType;
  quote: string;
  comment: string;
  /** False when the quote could not be found word-for-word in the target's answer. */
  verbatim?: boolean;
}

export interface ClaimMapEntry {
  id: string;
  bucket: ClaimGroupBucket;
  strongestReaction: ReactionType;
  originatorLabel: string;
  quote: string;
  /** False when the quote was not found word-for-word in the originator's answer. */
  quoteVerbatim?: boolean;
  reactions: Array<{
    fromLabel: string;
    type: ReactionType;
    comment: string;
  }>;
}

export interface RubricCriterion {
  id: string;
  name: string;
  description: string;
}

export interface JudgeCandidateScore {
  label: string;
  scores: Record<string, number>; // criterionId -> 1..5
  totalScore: number;
  strengths: string[];
  weaknesses: string[];
}

export interface JudgeGraftSuggestion {
  fromLabel: string;
  idea: string;
  why: string;
}

export interface JudgeVerdict {
  judgeProvider: ProviderId;
  judgeModel: string;
  recommendedBaseLabel: string;
  baseOverrideDisqualifier?: string;
  /**
   * Set when the judge requested a lower-scoring candidate without citing a substantive
   * disqualifier and the harness snapped `recommendedBaseLabel` to the highest-scoring seat.
   * Signals that `summary` and `suggestedGrafts` were authored against this originally requested base.
   */
  baseSnappedFromLabel?: string;
  summary: string;
  convergenceNote: string;
  candidateScores: JudgeCandidateScore[];
  suggestedGrafts: JudgeGraftSuggestion[];
  usage: TokenUsage;
  durationMs: number;
  createdAt: string;
}

export interface SteeringSnippet {
  type: ReactionType;
  targetLabel: string;
  quote: string;
  comment?: string;
}

/** Live state of a running seat, held in server memory only and sent to the side pane. */
export interface SeatLiveProgress {
  /** The seat has started streaming its answer (before that it is still reasoning or using tools). */
  phase: "writing";
  /** Answer characters received so far. */
  chars: number;
}

export interface ArenaRound {
  roundIndex: number;
  prompt: string;
  steeringSnippets: SteeringSnippet[];
  createdAt: string;
  raceStartedAt?: string;
  candidates: CandidateResult[];
  reactions: PeerReaction[];
  claimMap: ClaimMapEntry[];
  judgeVerdict: JudgeVerdict | null;
  reactionUsage: TokenUsage;
  reactionDurationMs?: number;
  /** When the current reactions were written; a verdict older than this was scored against earlier ones. */
  reactionsCompletedAt?: string;
  reactionErrors?: Record<string, string>;
  /** Why the judge produced no verdict on its last attempt (e.g. incomplete scores). */
  judgeError?: string;
  /** Set when the user stopped this round; cleared when a stage is started again. */
  cancelledAt?: string;
  /**
   * Spend on stage results that were later replaced (a re-run judge, or reviews
   * invalidated by a re-run seat). Kept so the run total never under-reports.
   */
  discardedStageUsage?: TokenUsage;
}

export interface GroundingFileInfo {
  relativePath: string;
  absolutePath: string;
  bytes: number;
  kind: "text" | "csv" | "pdf" | "docx" | "xlsx" | "json" | "other";
  truncated: boolean;
}

export interface ArenaRun {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  mode: ArenaMode;
  workspacePath: string | null;
  contextFiles: GroundingFileInfo[];
  referenceText: string;
  rubric: RubricCriterion[];
  includeNativeGemini: boolean;
  runReactions: boolean;
  judgeProvider: ApiProviderId;
  /** Whether the side pane shows true model names for this run (see ArenaConfig.blindAssistant for the chat assistant). */
  revealed: boolean;
  /**
   * "error": fewer than two seats produced a usable answer, so nothing can be compared.
   * "interrupted": the server stopped while a stage was running; re-run the stage to resume.
   */
  status:
    | "framing"
    | "running_candidates"
    | "awaiting_native_gemini"
    | "running_reactions"
    | "running_judge"
    | "ready"
    | "error"
    | "interrupted";
  /** PID of the server process currently running a stage for this run, if any. */
  activePid?: number;
  /** True when candidates in this run may use shared web search tools. */
  webSearch?: boolean;
  rounds: ArenaRound[];
  totalEstimatedCostUsd: number;
}

export interface RunSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  mode: ArenaMode;
  status: ArenaRun["status"];
  roundCount: number;
  candidateCount: number;
  completedCandidates: number;
  hasJudge: boolean;
  hasReactions: boolean;
  totalEstimatedCostUsd: number;
}
