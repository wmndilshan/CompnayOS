/** Lets a model write the queries it would send to the context tool for the
 *  retrieval tasks, as the tool's description asks for them, and keeps them in
 *  a file so that later measurements repeat exactly and cost nothing.
 *
 *    node --env-file=.env --experimental-strip-types scripts/agent-eval/expand-queries.ts out.json
 *
 *  ANONYMOUS=1 hides which project it is: a model may know public ones by heart. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { RETRIEVAL } from "./retrieval-tasks.ts";

const file = process.argv[2];
const known: Record<string, string> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
let [input, output] = [0, 0];
const jobs = RETRIEVAL.flatMap(({ repository, tasks }) => tasks.map(({ task }) => ({ repository, task }))).filter((j) => !known[`${j.repository}: ${j.task}`]);
await Promise.all(Array.from({ length: 8 }, async () => {
  for (let job = jobs.shift(); job; job = jobs.shift()) {
    const response = await fetch("https://api.deepseek.com/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}` },
      body: JSON.stringify({
        model: process.env.MODEL ?? "deepseek-v4-flash", max_tokens: 2000, thinking: { type: "disabled" },
        messages: [{ role: "user", content: `You work in ${process.env.ANONYMOUS ? "a code base" : `the code of the open-source project "${job.repository}"`} that you have not seen yet. A search tool finds code by words and by meaning. Write what you would search for to do this task:\n\n${job.task}\n\nAnswer with one line only: 8 to 15 names and words that the code itself probably uses (likely function, type, option and file names, technical terms).` }],
      }),
    });
    const r = await response.json() as { choices?: { message: { content: string } }[]; usage?: { prompt_tokens: number; completion_tokens: number } };
    if (!r.choices) throw new Error(JSON.stringify(r).slice(0, 300));
    known[`${job.repository}: ${job.task}`] = r.choices[0].message.content.trim().replace(/\s+/g, " ").slice(0, 400);
    input += r.usage!.prompt_tokens; output += r.usage!.completion_tokens;
  }
}));
writeFileSync(file, JSON.stringify(known, null, 1));
console.log(`${Object.keys(known).length} queries; ${input} tokens in, ${output} out`);
