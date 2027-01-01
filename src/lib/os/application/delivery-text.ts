import type { AgentSession } from "./agent-session.ts";

/** What the commit and a pull request say: the work, and the evidence for it. */
export function describeDelivery(d: { objective: string; result: AgentSession["result"]; reviewers: string[]; runId: string; sha256: string; baseCommit: string }): { title: string; body: string } {
  const line = d.objective.split("\n").find((l) => l.trim())?.trim() ?? "Agent change";
  const sentence = /^.*?[.!?](?=\s|$)/.exec(line)?.[0].replace(/[.!?]$/, "") ?? line;
  const checks = d.result?.verification;
  return {
    title: sentence.length > 72 ? `${sentence.slice(0, 71).replace(/\s+\S*$/, "")}…` : sentence,
    body: [
      d.result?.summary ?? "The run did not finish; this is the state it left.",
      `Checks: ${checks?.state === "passed" ? checks.checks.map((c) => c.toolId).join(", ") + " passed on exactly this change" : "none ran on this change"}.`,
      `Run: ${d.runId}\nPatch-Sha256: ${d.sha256}\nBase: ${d.baseCommit}${d.reviewers.map((r) => `\nReviewed-by: ${r}`).join("")}`,
    ].join("\n\n"),
  };
}
