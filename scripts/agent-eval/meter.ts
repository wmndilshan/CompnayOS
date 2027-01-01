import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

/** Stands between an evaluation and a paid provider. It alone holds the key, and
 *  it refuses a call when the worst that call can cost would pass the limit of
 *  the ledger, which outlives the evaluation. So a mistake in the accounts of
 *  the application, a retry or a second run cannot spend more than was allowed. */

/** Peak prices in dollars per million tokens, higher than what is billed most of the day. */
const PRICES: Record<string, { input: number; cached: number; output: number }> = {
  "deepseek-flash": { input: 0.3, cached: 0.006, output: 1.2 },
  "deepseek-v4-pro": { input: 1.32, cached: 0.044, output: 3.96 },
};

export function spentSoFar(ledger: string): number {
  return existsSync(ledger) ? readFileSync(ledger, "utf8").split("\n").filter(Boolean).reduce((sum, l) => sum + JSON.parse(l).microUsd, 0) : 0;
}

export async function openMeter(input: { port: number; upstream: string; key: string; ledger: string; limitMicroUsd: number; label: string; forbidden?: string[] }): Promise<{ env: Record<string, string>; leaks: string[]; refused(): number; close(): void }> {
  let settled = spentSoFar(input.ledger);
  let held = 0;
  let refused = 0;
  const leaks: string[] = [];
  const server = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part);
    const body = Buffer.concat(parts);
    const text = body.toString("utf8");
    const { model, max_tokens: most } = JSON.parse(text) as { model: string; max_tokens: number };
    const price = PRICES[model];
    // No token is shorter than a byte, but real text has at least two to a token.
    const worst = price ? Math.ceil((body.length / 2) * price.input + most * price.output) : Infinity;
    for (const secret of input.forbidden ?? []) if (text.includes(secret)) leaks.push(`${secret.slice(0, 12)}… was in a request to ${model}`);
    if (!Number.isFinite(worst) || settled + held + worst > input.limitMicroUsd) {
      refused++;
      return void response.writeHead(402).end('{"error":"the evaluation budget is used up"}');
    }
    held += worst;
    const control = new AbortController();
    response.once("close", () => control.abort());
    let received = "";
    let status = 0;
    try {
      const answer = await fetch(`${input.upstream}/chat/completions`, { method: "POST", redirect: "error", signal: control.signal, headers: { "content-type": "application/json", authorization: `Bearer ${input.key}` }, body });
      status = answer.status;
      response.writeHead(status, { "content-type": answer.headers.get("content-type") ?? "application/json", ...(answer.headers.get("retry-after") ? { "retry-after": answer.headers.get("retry-after")! } : {}) });
      const decoder = new TextDecoder();
      for await (const part of answer.body!) {
        received += decoder.decode(part, { stream: true });
        response.write(part);
      }
    } catch {
      if (!response.headersSent) response.writeHead(502);
    }
    const usage = received.split("\n").filter((l) => l.startsWith("data: {") && l.includes('"usage":{')).map((l) => JSON.parse(l.slice(6)).usage).at(-1);
    let microUsd = worst;
    if (usage) {
      const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
      microUsd = Math.ceil((usage.prompt_tokens - cached) * price.input + cached * price.cached + usage.completion_tokens * price.output);
    } else if (status >= 400) microUsd = 0;
    // Given up half-way: the whole prompt, and a token for each line that came.
    else microUsd = Math.min(worst, Math.ceil((body.length / 3) * price.input + received.split("\n").length * price.output));
    held -= worst;
    settled += microUsd;
    appendFileSync(input.ledger, `${JSON.stringify({ at: new Date().toISOString(), label: input.label, model, status, microUsd, usage: usage ? [usage.prompt_tokens, usage.prompt_tokens_details?.cached_tokens ?? 0, usage.completion_tokens] : "estimated" })}\n`);
    response.end(); // the caller goes on when it is written down
  });
  await new Promise<void>((r) => server.listen(input.port, "127.0.0.1", r));
  return {
    leaks,
    refused: () => refused,
    close: () => (server.closeAllConnections(), server.close()),
    env: {
      DEEPSEEK_API_KEY: "held-by-the-meter",
      GEMINI_API_KEY: "",
      XAI_API_KEY: "",
      COMPANYOS_MODELS: JSON.stringify({ providers: { deepseek: { baseUrl: `http://127.0.0.1:${input.port}`, keyVariable: "DEEPSEEK_API_KEY" } } }),
    },
  };
}
