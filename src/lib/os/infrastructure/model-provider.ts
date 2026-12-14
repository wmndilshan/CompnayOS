export interface ChatMessage {
  role: "system" | "user";
  content: string;
}

export interface ChatCompletionRequest {
  messages: ChatMessage[];
  maxTokens: number;
  temperature: number;
  jsonResponse?: boolean;
  timeoutMs?: number;
}

export type ChatCompletionResult =
  | { ok: true; text: string }
  | { ok: false; reason: "unavailable" | "http-error" | "network-error" | "empty"; detail?: string };

/** One-shot chat completion for agent reasoning. Callers must have a
 *  deterministic fallback for `unavailable` — never assume a provider key is
 *  configured. */
export interface ChatModelPort {
  id: string;
  available(): boolean;
  complete(request: ChatCompletionRequest): Promise<ChatCompletionResult>;
}

/** Real adapter: xAI Grok chat completions. The only file allowed to call api.x.ai directly. */
export class GrokChatModel implements ChatModelPort {
  readonly id = "grok";
  private readonly apiKeyEnvVar: string;

  constructor(apiKeyEnvVar = "XAI_API_KEY") {
    this.apiKeyEnvVar = apiKeyEnvVar;
  }

  available(): boolean {
    return Boolean(this.readApiKey());
  }

  private readApiKey(): string | undefined {
    return typeof process !== "undefined" ? process.env[this.apiKeyEnvVar] : undefined;
  }

  async complete(request: ChatCompletionRequest): Promise<ChatCompletionResult> {
    const apiKey = this.readApiKey();
    if (!apiKey) return { ok: false, reason: "unavailable" };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), request.timeoutMs ?? 20_000);
    const body = JSON.stringify({
      model: "grok-4.5",
      max_tokens: request.maxTokens,
      temperature: request.temperature,
      ...(request.jsonResponse ? { response_format: { type: "json_object" } } : {}),
      messages: request.messages,
    });
    const call = () =>
      fetch("https://api.x.ai/v1/chat/completions", {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body,
      });

    try {
      let res = await call();
      if (!res.ok && res.status >= 500) res = await call();
      if (!res.ok) return { ok: false, reason: "http-error", detail: `xAI API error ${res.status}` };
      const parsed = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      const text = parsed.choices?.[0]?.message?.content ?? "";
      if (!text.trim()) return { ok: false, reason: "empty" };
      return { ok: true, text };
    } catch {
      return { ok: false, reason: "network-error" };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Real adapter: DeepSeek chat completions. OpenAI-compatible request/response
 *  shape, same as Grok's — only the base URL, model id, and env var differ. */
export class DeepSeekChatModel implements ChatModelPort {
  readonly id = "deepseek";
  private readonly apiKeyEnvVar: string;

  constructor(apiKeyEnvVar = "DEEPSEEK_API_KEY") {
    this.apiKeyEnvVar = apiKeyEnvVar;
  }

  available(): boolean {
    return Boolean(this.readApiKey());
  }

  private readApiKey(): string | undefined {
    return typeof process !== "undefined" ? process.env[this.apiKeyEnvVar] : undefined;
  }

  async complete(request: ChatCompletionRequest): Promise<ChatCompletionResult> {
    const apiKey = this.readApiKey();
    if (!apiKey) return { ok: false, reason: "unavailable" };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), request.timeoutMs ?? 20_000);
    const body = JSON.stringify({
      model: "deepseek-chat",
      max_tokens: request.maxTokens,
      temperature: request.temperature,
      ...(request.jsonResponse ? { response_format: { type: "json_object" } } : {}),
      messages: request.messages,
    });
    const call = () =>
      fetch("https://api.deepseek.com/chat/completions", {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body,
      });

    try {
      let res = await call();
      if (!res.ok && res.status >= 500) res = await call();
      if (!res.ok) return { ok: false, reason: "http-error", detail: `DeepSeek API error ${res.status}` };
      const parsed = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      const text = parsed.choices?.[0]?.message?.content ?? "";
      if (!text.trim()) return { ok: false, reason: "empty" };
      return { ok: true, text };
    } catch {
      return { ok: false, reason: "network-error" };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Real adapter: Google Gemini chat completions. Different wire shape from the
 *  OpenAI-compatible providers above (contents/parts, API key as a query
 *  param) — normalized to the same ChatModelPort contract. */
export class GeminiChatModel implements ChatModelPort {
  readonly id = "gemini";
  private readonly apiKeyEnvVar: string;

  constructor(apiKeyEnvVar = "GEMINI_API_KEY") {
    this.apiKeyEnvVar = apiKeyEnvVar;
  }

  available(): boolean {
    return Boolean(this.readApiKey());
  }

  private readApiKey(): string | undefined {
    return typeof process !== "undefined" ? process.env[this.apiKeyEnvVar] : undefined;
  }

  async complete(request: ChatCompletionRequest): Promise<ChatCompletionResult> {
    const apiKey = this.readApiKey();
    if (!apiKey) return { ok: false, reason: "unavailable" };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), request.timeoutMs ?? 20_000);

    // Gemini has no "system" role — fold system messages into the leading
    // user turn instead of dropping them.
    const systemText = request.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
    const userTurns = request.messages.filter((m) => m.role === "user");
    const contents = userTurns.map((m, i) => ({
      role: "user",
      parts: [{ text: i === 0 && systemText ? `${systemText}\n\n${m.content}` : m.content }],
    }));
    if (contents.length === 0 && systemText) contents.push({ role: "user", parts: [{ text: systemText }] });

    // gemini-3.6-flash spends part of maxOutputTokens on mandatory internal
    // "thinking" tokens before producing visible text — passing the caller's
    // raw budget straight through silently starves the actual reply (a
    // request for a short completion can hit MAX_TOKENS with empty content,
    // verified live). Pad with headroom the caller never has to reason about.
    const GEMINI_THINKING_HEADROOM_TOKENS = 1024;
    const body = JSON.stringify({
      contents,
      generationConfig: {
        maxOutputTokens: request.maxTokens + GEMINI_THINKING_HEADROOM_TOKENS,
        temperature: request.temperature,
        ...(request.jsonResponse ? { responseMimeType: "application/json" } : {}),
      },
    });
    const call = () =>
      fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent?key=${encodeURIComponent(apiKey)}`, {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body,
      });

    try {
      let res = await call();
      if (!res.ok && res.status >= 500) res = await call();
      if (!res.ok) return { ok: false, reason: "http-error", detail: `Gemini API error ${res.status}` };
      const parsed = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
      const text = parsed.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
      if (!text.trim()) return { ok: false, reason: "empty" };
      return { ok: true, text };
    } catch {
      return { ok: false, reason: "network-error" };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Deterministic adapter for tests/preview without credentials. Always unavailable so callers fall back to local logic. */
export class MockChatModel implements ChatModelPort {
  readonly id = "mock";

  available(): boolean {
    return false;
  }

  async complete(_request: ChatCompletionRequest): Promise<ChatCompletionResult> {
    return { ok: false, reason: "unavailable" };
  }
}

/** Default provider selection: first configured (available) real provider
 *  wins, in this preference order; falls back to the deterministic mock if
 *  none are configured. Preserves existing behavior exactly for a workspace
 *  with no API keys set (mock stays effectively active via `available()`
 *  returning false at every real adapter). */
function selectDefaultChatModel(): ChatModelPort {
  const candidates: ChatModelPort[] = [new GrokChatModel(), new DeepSeekChatModel(), new GeminiChatModel()];
  return candidates.find((c) => c.available()) ?? new GrokChatModel();
}

let activeChatModel: ChatModelPort = selectDefaultChatModel();

/** Test/host seam — never called from domain logic, only from composition roots or tests. */
export function setChatModel(model: ChatModelPort): void {
  activeChatModel = model;
}

export function getChatModel(): ChatModelPort {
  return activeChatModel;
}

export function extractJsonFromCompletion(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = fenced ? fenced[1] : trimmed;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("no json object");
  return JSON.parse(raw.slice(start, end + 1));
}
