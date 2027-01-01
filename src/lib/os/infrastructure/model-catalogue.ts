import { z } from "zod";

/** Which providers and models exist, what they cost, and who uses which.
 *  `COMPANYOS_MODELS` (JSON of the same shape) adds to or replaces this, so a
 *  new OpenAI-compatible provider needs no code. Keys are named here by the
 *  environment variable that holds them and are read only for the request. */

const price = z.number().min(0);
const catalogueSchema = z
  .object({
    providers: z.record(
      z.string(),
      z
        .object({
          baseUrl: z.url(),
          keyVariable: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
          /** Requests in flight at once. */
          concurrency: z.number().int().min(1).max(100).default(4),
          requestsPerMinute: z.number().int().min(1).default(60),
        })
        .strict(),
    ),
    models: z.record(
      z.string(),
      z
        .object({
          provider: z.string(),
          contextTokens: z.number().int().min(4_000),
          /** US dollars for one million tokens. */
          price: z.object({ input: price, cached: price, output: price }).strict(),
          /** Extra request fields, such as a reasoning setting. */
          options: z.record(z.string(), z.unknown()).default({}),
        })
        .strict(),
    ),
    /** First rule whose patterns match the role and the purpose. */
    routes: z.array(z.object({ role: z.string().default(".*"), purpose: z.string().default(".*"), models: z.array(z.string()).min(1) }).strict()),
  })
  .strict();
export type ModelCatalogue = z.infer<typeof catalogueSchema>;

/** Prices as published on 2026-12-31. DeepSeek's are its peak prices, so the
 *  recorded cost is an upper bound. Gemini 3.8's are the ones from 2027-01-01. */
export const DEFAULTS: z.input<typeof catalogueSchema> = {
  providers: {
    deepseek: { baseUrl: "https://api.deepseek.com", keyVariable: "DEEPSEEK_API_KEY" },
    gemini: { baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", keyVariable: "GEMINI_API_KEY" },
    xai: { baseUrl: "https://api.x.ai/v1", keyVariable: "XAI_API_KEY" },
  },
  models: {
    // Thinking less halved time and cost in scripts/eval-agents.ts, and the results were as good.
    "deepseek-flash": { provider: "deepseek", contextTokens: 1_000_000, price: { input: 0.3, cached: 0.006, output: 1.2 }, options: { reasoning_effort: "low" } },
    "deepseek-v4-pro": { provider: "deepseek", contextTokens: 1_000_000, price: { input: 1.32, cached: 0.044, output: 3.96 } },
    "gemini-3.8-flash": { provider: "gemini", contextTokens: 1_000_000, price: { input: 1.5, cached: 0.15, output: 7.5 } },
    "gemini-3.5-flash-lite": { provider: "gemini", contextTokens: 1_000_000, price: { input: 0.3, cached: 0.03, output: 2.5 } },
  },
  routes: [
    // Risky patches are judged by another model than the author's. One of another
    // family would share fewer blind spots, but cost about five times as much,
    // for want of cached input.
    { purpose: "^review-risky$", models: ["deepseek-v4-pro", "gemini-3.8-flash", "deepseek-flash"] },
    // Small and large model found the same planted defects (scripts/eval-reviews.ts),
    // and a lead's choices did not need the large one either (scripts/eval-agents.ts).
    { models: ["deepseek-flash", "gemini-3.8-flash", "deepseek-v4-pro"] },
  ],
};

export function loadCatalogue(env: NodeJS.ProcessEnv = process.env): ModelCatalogue {
  const custom = env.COMPANYOS_MODELS?.trim() ? (JSON.parse(env.COMPANYOS_MODELS) as Partial<typeof DEFAULTS>) : {};
  const catalogue = catalogueSchema.parse({
    providers: { ...DEFAULTS.providers, ...custom.providers },
    models: { ...DEFAULTS.models, ...custom.models },
    routes: custom.routes ?? DEFAULTS.routes,
  });
  for (const [id, model] of Object.entries(catalogue.models)) {
    if (!catalogue.providers[model.provider]) throw new Error(`Model ${id} names the unknown provider ${model.provider}.`);
  }
  for (const route of catalogue.routes) {
    for (const id of route.models) if (!catalogue.models[id]) throw new Error(`A route names the unknown model ${id}.`);
  }
  return catalogue;
}
