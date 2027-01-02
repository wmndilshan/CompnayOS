import {
  ModelError,
  type AgentModelPort,
  type ModelAttempt,
  type ModelFailure,
  type ModelMessage,
  type ModelReply,
  type ModelRequest,
  type ModelToolCall,
  type ModelUsage,
} from "../ports/agent-model.ts";
import { hideSecrets } from "../domain/secret-text.ts";
import { loadCatalogue, type ModelCatalogue } from "./model-catalogue.ts";

/** The one place that talks to model providers for agents: it holds the keys,
 *  waits for rate limits, retries, falls back, and counts what was spent. */

const TRIES_PER_MODEL = 3;
/** No answer at all, or silence in the middle of one. */
const SILENCE_MS = 90_000;
const WHOLE_ANSWER_MS = 10 * 60_000;
/** Hidden reasoning that has gone this far without a word or a call has run away:
 *  it used to go on to the output limit and be thrown away. Asked again to think
 *  less, the model gets as long as it wants. */
const RUNAWAY_REASONING_CHARS = 24_000;
/** A model that failed this often in a row is left alone for a while. */
const BREAKER_FAILURES = 3;
const BREAKER_MS = 60_000;
const NOTHING: ModelUsage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0, costMicroUsd: 0 };
/** Worth asking the same model again. */
const PASSING = new Set<ModelFailure>(["rate_limited", "unavailable", "timeout"]);

type Provider = ModelCatalogue["providers"][string];
type Model = ModelCatalogue["models"][string];

interface WireDelta {
  content?: string | null;
  reasoning_content?: string | null;
  tool_calls?: { index?: number; id?: string; extra_content?: unknown; function?: { name?: string; arguments?: string } }[];
}
interface WireChunk {
  choices?: { delta?: WireDelta; finish_reason?: string | null }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } | null;
  error?: { message?: string };
}

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const cancelled = () => reject(new ModelError("cancelled", "The model call was cancelled."));
    if (signal.aborted) return cancelled();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancelled);
      resolve();
    }, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), cancelled()), { once: true });
  });

/** Admits a bounded number of requests at once and per minute. */
class Turnstile {
  private busy = 0;
  private readonly waiting: (() => void)[] = [];
  private recent: number[] = [];
  private readonly limits: Provider;
  constructor(limits: Provider) {
    this.limits = limits;
  }
  async enter(signal: AbortSignal): Promise<() => void> {
    while (this.busy >= this.limits.concurrency) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.busy++;
    const leave = () => {
      this.busy--;
      this.waiting.shift()?.();
    };
    try {
      for (;;) {
        const now = Date.now();
        this.recent = this.recent.filter((at) => at > now - 60_000);
        if (this.recent.length < this.limits.requestsPerMinute) break;
        await pause(this.recent[0] + 60_000 - now + 5, signal);
      }
      if (signal.aborted) throw new ModelError("cancelled", "The model call was cancelled.");
      this.recent.push(Date.now());
      return leave;
    } catch (error) {
      leave();
      throw error;
    }
  }
}

export class ModelGateway implements AgentModelPort {
  private readonly catalogue: ModelCatalogue;
  private readonly env: NodeJS.ProcessEnv;
  private readonly turnstiles = new Map<string, Turnstile>();
  private readonly health = new Map<string, { failures: number; restUntil: number }>();

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.env = env;
    this.catalogue = loadCatalogue(env);
    for (const [id, provider] of Object.entries(this.catalogue.providers)) this.turnstiles.set(id, new Turnstile(provider));
  }

  modelsFor(role: string, purpose: string): string[] {
    const route = this.catalogue.routes.find((r) => new RegExp(r.role, "i").test(role) && new RegExp(r.purpose, "i").test(purpose));
    return (route?.models ?? []).filter((id) => this.key(this.catalogue.models[id].provider));
  }

  contextTokens(model: string): number {
    return this.catalogue.models[model]?.contextTokens ?? 32_000;
  }

  highestCost(models: string[], inputTokens: number, outputTokens: number): number {
    return Math.max(0, ...models.map((id) => this.catalogue.models[id]?.price).filter((p) => p !== undefined).map((p) => inputTokens * p.input + outputTokens * p.output));
  }

  private key(provider: string): string | undefined {
    return this.env[this.catalogue.providers[provider].keyVariable]?.trim() || undefined;
  }

  async complete(request: ModelRequest, onAttempt: (attempt: ModelAttempt) => Promise<void> | void): Promise<ModelReply> {
    let last = new ModelError("not_configured", "No model is configured for this work.");
    const usable = request.models.filter((id) => this.catalogue.models[id] && this.key(this.catalogue.models[id].provider));
    // A tired model comes last, but is better than none.
    const tired = (id: string) => Number((this.health.get(id)?.restUntil ?? 0) > Date.now());
    usable.sort((a, b) => tired(a) - tired(b));
    let thinkLess = request.thinkLess ?? false;
    for (const id of usable) {
      const model = this.catalogue.models[id];
      for (let attempt = 1; attempt <= TRIES_PER_MODEL; attempt++) {
        const began = Date.now();
        const report = (outcome: ModelAttempt["outcome"], usage: ModelUsage) => onAttempt({ model: id, provider: model.provider, outcome, usage, durationMs: Date.now() - began });
        try {
          const reply = await this.ask(id, model, { ...request, thinkLess });
          this.health.delete(id);
          await report("ok", reply.usage);
          return reply;
        } catch (error) {
          if (!(error instanceof ProviderError)) throw error;
          last = error;
          await report(error.kind, error.usage);
          if (error.kind === "cancelled") throw error;
          if (error.kind === "overthought") {
            thinkLess = true;
            attempt--; // cannot happen twice
            continue;
          }
          const failures = error.kind === "refused" ? BREAKER_FAILURES : error.kind === "invalid_request" ? 0 : (this.health.get(id)?.failures ?? 0) + 1;
          this.health.set(id, { failures, restUntil: failures >= BREAKER_FAILURES ? Date.now() + BREAKER_MS : 0 });
          if (!PASSING.has(error.kind)) break; // the same request would fail the same way
          if (attempt < TRIES_PER_MODEL) await pause(error.retryAfterMs ?? Math.random() * 1000 * 2 ** attempt, request.signal);
        }
      }
    }
    throw last;
  }

  private async ask(id: string, model: Model, request: ModelRequest): Promise<ModelReply> {
    const provider = this.catalogue.providers[model.provider];
    const leave = await this.turnstiles.get(model.provider)!.enter(request.signal);
    const control = new AbortController();
    const stop = () => control.abort();
    let silence = setTimeout(stop, SILENCE_MS);
    const whole = setTimeout(stop, WHOLE_ANSWER_MS);
    request.signal.addEventListener("abort", stop, { once: true });
    let usage = NOTHING;
    const heard = () => {
      clearTimeout(silence);
      silence = setTimeout(stop, SILENCE_MS);
    };
    try {
      const response = await fetch(`${provider.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
        method: "POST",
        redirect: "error", // the key goes to this address only
        signal: control.signal,
        headers: { "content-type": "application/json", authorization: `Bearer ${this.key(model.provider)}` },
        body: JSON.stringify({
          model: id,
          stream: true,
          stream_options: { include_usage: true },
          max_tokens: request.maxOutputTokens,
          messages: request.messages.map((m) => toWire(m, model.provider)),
          ...(request.tools.length ? { tools: request.tools.map((t) => ({ type: "function", function: t })) } : {}),
          ...model.options,
          ...(request.thinkLess ? { reasoning_effort: "low" } : {}),
        }),
      });
      if (!response.ok || !response.body) {
        const detail = (await response.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
        const wait = Number(response.headers.get("retry-after"));
        throw new ProviderError(failureOf(response.status), `${model.provider} answered ${response.status}: ${detail}`, usage, wait > 0 ? Math.min(wait, 60) * 1000 : undefined);
      }

      let content = "";
      let reasoning = "";
      let finish: string | null = null;
      const calls: { id: string; name: string; arguments: string; extra?: unknown }[] = [];
      for await (const data of serverEvents(response.body)) {
        heard();
        if (data === "[DONE]") break;
        const chunk = JSON.parse(data) as WireChunk;
        if (chunk.error) throw new ProviderError("unavailable", `${model.provider}: ${chunk.error.message?.slice(0, 300)}`, usage);
        if (chunk.usage) usage = priced(chunk.usage, model);
        const choice = chunk.choices?.[0];
        if (!choice) continue;
        finish = choice.finish_reason ?? finish;
        if (choice.delta?.content) {
          content += choice.delta.content;
          request.onText?.(content);
        }
        if (choice.delta?.reasoning_content) {
          reasoning += choice.delta.reasoning_content;
          if (!request.thinkLess && reasoning.length > RUNAWAY_REASONING_CHARS && !content && !calls.length) {
            // The bill comes with the last chunk, which is not waited for: estimated, and rather too high.
            const sent = JSON.stringify(request.messages).length + JSON.stringify(request.tools).length;
            throw new ProviderError("overthought", `${model.provider} thought for too long.`, priced({ prompt_tokens: Math.ceil(sent / 3.5), completion_tokens: Math.ceil(reasoning.length / 3.5) }, model));
          }
        }
        for (const part of choice.delta?.tool_calls ?? []) {
          // Gemini sends whole calls and may leave the index out.
          const at = part.index ?? (part.id ? calls.length : calls.length - 1);
          const call = (calls[at] ??= { id: "", name: "", arguments: "" });
          if (part.id) call.id = part.id;
          if (part.function?.name) call.name += part.function.name;
          if (part.function?.arguments) call.arguments += part.function.arguments;
          if (part.extra_content) call.extra = part.extra_content;
        }
      }
      if (!finish) throw new ProviderError("unavailable", `${model.provider} stopped in the middle of an answer.`, usage);
      const made = calls.filter(Boolean);
      const toolCalls: ModelToolCall[] = made.map((c, n) => ({ id: c.id || `call_${Date.now().toString(36)}_${n}`, name: c.name, arguments: c.arguments }));
      if (!content.trim() && !toolCalls.length && finish !== "length") throw new ProviderError("unavailable", `${model.provider} gave an empty answer.`, usage);
      const extras = Object.fromEntries(made.flatMap((c, n) => (c.extra ? [[toolCalls[n].id, c.extra]] : [])));
      return {
        model: id,
        usage,
        finish: toolCalls.length ? "tool_calls" : finish === "stop" || finish === "length" ? finish : "other",
        message: {
          role: "assistant",
          content,
          ...(toolCalls.length ? { toolCalls } : {}),
          ...(reasoning || Object.keys(extras).length ? { opaque: { provider: model.provider, data: { reasoning, extras } } } : {}),
        },
      };
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      if (request.signal.aborted) throw new ProviderError("cancelled", "The model call was cancelled.", usage);
      if (control.signal.aborted) throw new ProviderError("timeout", `${model.provider} did not answer in time.`, usage);
      throw new ProviderError("unavailable", `${model.provider} could not be reached: ${(error as Error).message}`, usage);
    } finally {
      clearTimeout(silence);
      clearTimeout(whole);
      request.signal.removeEventListener("abort", stop);
      control.abort();
      leave();
    }
  }
}

class ProviderError extends ModelError {
  readonly usage: ModelUsage;
  readonly retryAfterMs: number | undefined;
  constructor(kind: ModelFailure, message: string, usage: ModelUsage, retryAfterMs?: number) {
    super(kind, message);
    this.usage = usage;
    this.retryAfterMs = retryAfterMs;
  }
}

function failureOf(status: number): ModelFailure {
  if (status === 429) return "rate_limited";
  if (status === 408 || status >= 500) return "unavailable";
  if (status === 400 || status === 422) return "invalid_request";
  return "refused"; // key, balance, or model name
}

/** Output is what remains after the prompt: Gemini leaves its reasoning out of
 *  `completion_tokens` but charges for it. */
function priced(wire: NonNullable<WireChunk["usage"]>, model: Model): ModelUsage {
  const inputTokens = wire.prompt_tokens ?? 0;
  const cachedTokens = Math.min(wire.prompt_tokens_details?.cached_tokens ?? 0, inputTokens);
  const outputTokens = Math.max(wire.completion_tokens ?? 0, (wire.total_tokens ?? 0) - inputTokens);
  const { input, cached, output } = model.price; // dollars per million tokens is micro-dollars per token
  return { inputTokens, cachedTokens, outputTokens, costMicroUsd: Math.ceil((inputTokens - cachedTokens) * input + cachedTokens * cached + outputTokens * output) };
}

/** The last place before a provider: whatever brought a credential here, it goes no further. */
function toWire(message: ModelMessage, provider: string): Record<string, unknown> {
  if (message.role === "tool") return { role: "tool", tool_call_id: message.toolCallId, content: hideSecrets(message.content) };
  if (message.role !== "assistant") return { role: message.role, content: hideSecrets(message.content) };
  const own = message.opaque?.provider === provider ? (message.opaque.data as { reasoning?: string; extras?: Record<string, unknown> }) : undefined;
  return {
    role: "assistant",
    content: hideSecrets(message.content),
    ...(own?.reasoning ? { reasoning_content: own.reasoning } : {}),
    ...(message.toolCalls?.length
      ? {
          tool_calls: message.toolCalls.map((c) => ({
            id: c.id,
            type: "function",
            function: { name: c.name, arguments: hideSecrets(c.arguments) },
            // Gemini refuses a call without a signature. This value is its
            // documented stand-in for one that was lost or came from elsewhere.
            ...(provider === "gemini" ? { extra_content: own?.extras?.[c.id] ?? { google: { thought_signature: "skip_thought_signature_validator" } } } : {}),
          })),
        }
      : {}),
  };
}

/** The `data:` lines of a server-sent event stream. */
async function* serverEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const bytes of body as unknown as AsyncIterable<Uint8Array>) {
    rest += decoder.decode(bytes, { stream: true });
    const lines = rest.split(/\r?\n/);
    rest = lines.pop()!;
    for (const line of lines) if (line.startsWith("data:")) yield line.slice(5).trim();
  }
  if (rest.startsWith("data:")) yield rest.slice(5).trim();
}
