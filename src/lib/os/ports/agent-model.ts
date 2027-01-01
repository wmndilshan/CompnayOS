/** What the agent loop needs from a language model. No provider appears here:
 *  the loop must behave the same whichever one answers. */

export interface ModelToolCall {
  id: string;
  name: string;
  /** Exactly what the model wrote. It may not be valid JSON. */
  arguments: string;
}

export interface ModelMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCalls?: ModelToolCall[];
  toolCallId?: string;
  /** What a provider wants back with this message, such as its reasoning.
   *  Kept in memory for the running process and never stored. */
  opaque?: { provider: string; data: Record<string, unknown> };
}

export interface ModelTool {
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  parameters: Record<string, unknown>;
}

export interface ModelUsage {
  inputTokens: number;
  /** The part of `inputTokens` that the provider had cached. */
  cachedTokens: number;
  /** Includes reasoning. */
  outputTokens: number;
  costMicroUsd: number;
}

export interface ModelRequest {
  messages: ModelMessage[];
  tools: ModelTool[];
  maxOutputTokens: number;
  /** Set when hidden reasoning used up the whole last answer. */
  thinkLess?: boolean;
  /** Models to try, best first. */
  models: string[];
  signal: AbortSignal;
  onText?: (text: string) => void;
}

export interface ModelReply {
  message: ModelMessage;
  model: string;
  finish: "stop" | "tool_calls" | "length" | "other";
  usage: ModelUsage;
}

/** One request to one provider, whether it worked or not. */
export interface ModelAttempt {
  model: string;
  provider: string;
  outcome: "ok" | ModelFailure;
  usage: ModelUsage;
  durationMs: number;
}

export type ModelFailure = "not_configured" | "rate_limited" | "unavailable" | "timeout" | "refused" | "invalid_request" | "cancelled" | "overthought";

export class ModelError extends Error {
  readonly kind: ModelFailure;
  constructor(kind: ModelFailure, message: string) {
    super(message);
    this.name = "ModelError";
    this.kind = kind;
  }
}

export interface AgentModelPort {
  complete(request: ModelRequest, onAttempt: (attempt: ModelAttempt) => Promise<void> | void): Promise<ModelReply>;
  /** The models a role may use, best first. */
  modelsFor(role: string, purpose: string): string[];
  contextTokens(model: string): number;
  /** What a call can cost at most, in micro-dollars, whichever model answers. */
  highestCost(models: string[], inputTokens: number, outputTokens: number): number;
}
