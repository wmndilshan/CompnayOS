import type { ToolRequestInput, ToolRequestOutcome } from "./tool-execution.ts";
import { CODE_TOOLS } from "./code-tools.ts";
import { isDeveloperToolId } from "./developer-tools.ts";

/* ---------------------------------------------------------------------------
 * Runs steps that depend on each other, as many at once as the host carries.
 *
 * It decides only WHEN something runs. Whether it may run stays with
 * ToolExecutionRuntime: `toolStep` below calls `requestTool` like any agent.
 * Nothing here is durable. A plan that must survive a restart belongs in the
 * job queue, with each job running its own steps through this.
 * ------------------------------------------------------------------------- */

export interface Cost {
  cpu: number;
  memoryMb: number;
}

export interface Step<T> {
  id: string;
  /** Steps that must succeed first. If one does not, this one is skipped. */
  after?: string[];
  /** Higher goes first when not everything fits. Default 0. */
  priority?: number;
  cost?: Partial<Cost>;
  /** What it touches, such as one worktree. Readers share, a writer is alone. */
  uses?: Record<string, "read" | "write">;
  /** Steps with one key get one shared run, unless something they read was
   *  written in between. Only for steps without effects. */
  sameAs?: string;
  run(signal: AbortSignal): Promise<T>;
}

export type StepResult<T> = { waitedMs: number; ranMs: number } & (
  | { status: "succeeded"; value: T; sharedWith?: string }
  | { status: "failed"; error: unknown }
  /** `because`: the step that did not succeed. */
  | { status: "skipped"; because: string }
  | { status: "cancelled" }
);

export interface PlanOptions<T> {
  capacity: Cost;
  /** Stops running steps through their signal, and starts no more. */
  signal?: AbortSignal;
  onSettled?: (id: string, result: StepResult<T>) => void;
}

/** Every step settles; the promise rejects only for a plan that cannot run. */
export async function runPlan<T>(steps: Step<T>[], options: PlanOptions<T>): Promise<Map<string, StepResult<T>>> {
  const chain = remainingChain(steps);
  // Longest chain first among equals: what waits for it decides the total time.
  const waiting = [...steps].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || chain.get(b.id)! - chain.get(a.id)!);
  const results = new Map<string, StepResult<T>>();
  const running = new Map<string, { step: Step<T>; done: Promise<void> }>();
  const written = new Map<string, number>();
  const shared = new Map<string, { id: string; run: Promise<T> }>();
  const free: Cost = { ...options.capacity };
  const began = performance.now();
  const stop = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;

  const settle = (step: Step<T>, result: StepResult<T>) => {
    results.set(step.id, result);
    try {
      options.onSettled?.(step.id, result);
    } catch {
      // A listener's bug must not lose the other steps.
    }
  };
  // A step larger than the host still runs, alone.
  const need = (step: Step<T>): Cost => ({
    cpu: Math.min(step.cost?.cpu ?? 1, options.capacity.cpu),
    memoryMb: Math.min(step.cost?.memoryMb ?? 0, options.capacity.memoryMb),
  });
  const keyOf = (step: Step<T>) =>
    step.sameAs === undefined
      ? null
      : JSON.stringify([step.sameAs, Object.keys(step.uses ?? {}).sort().map((name) => [name, written.get(name) ?? 0])]);

  const start = (step: Step<T>) => {
    const key = keyOf(step);
    const known = key === null ? undefined : shared.get(key);
    const cost = known ? { cpu: 0, memoryMb: 0 } : need(step);
    free.cpu -= cost.cpu;
    free.memoryMb -= cost.memoryMb;
    const started = performance.now();
    const run = known?.run ?? Promise.resolve().then(() => step.run(signal));
    if (key !== null && !known) shared.set(key, { id: step.id, run });
    const times = () => ({ waitedMs: started - began, ranMs: performance.now() - started });
    const done = run
      .then(
        (value) => settle(step, { status: "succeeded", value, ...(known ? { sharedWith: known.id } : {}), ...times() }),
        (error) => {
          // A failure is not an answer to share with steps that start later.
          if (key !== null) shared.delete(key);
          settle(step, signal.aborted ? { status: "cancelled", ...times() } : { status: "failed", error, ...times() });
        },
      )
      .finally(() => {
        free.cpu += cost.cpu;
        free.memoryMb += cost.memoryMb;
        for (const [name, how] of Object.entries(step.uses ?? {})) if (how === "write") written.set(name, (written.get(name) ?? 0) + 1);
        running.delete(step.id);
      });
    running.set(step.id, { step, done });
  };

  while (waiting.length || running.size) {
    // Names held by running steps, and by steps ahead in line, so that a stream
    // of readers cannot keep a writer waiting forever.
    const held = [...running.values()].map((r) => r.step);
    for (let i = 0; i < waiting.length; ) {
      const step = waiting[i];
      const waited = { waitedMs: performance.now() - began, ranMs: 0 };
      const failed = step.after?.find((id) => results.has(id) && results.get(id)!.status !== "succeeded");
      if (signal.aborted || failed !== undefined) {
        waiting.splice(i, 1);
        settle(step, signal.aborted ? { status: "cancelled", ...waited } : { status: "skipped", because: failed!, ...waited });
        i = 0; // Steps already passed over may have waited for this one.
        continue;
      }
      if (step.after?.some((id) => !results.has(id))) {
        i++;
        continue;
      }
      const cost = need(step);
      const key = keyOf(step);
      const fits = (key !== null && shared.has(key)) || (cost.cpu <= free.cpu && cost.memoryMb <= free.memoryMb);
      if (!fits || held.some((other) => conflict(step, other))) {
        held.push(step);
        i++;
        continue;
      }
      waiting.splice(i, 1);
      start(step);
      held.push(step);
    }
    if (running.size) await Promise.race([...running.values()].map((r) => r.done));
  }
  return results;
}

function conflict<T>(a: Step<T>, b: Step<T>): boolean {
  return Object.entries(a.uses ?? {}).some(([name, how]) => {
    const other = b.uses?.[name];
    return other !== undefined && (how === "write" || other === "write");
  });
}

/** Steps on the longest path that starts at each step. Refuses broken plans. */
function remainingChain<T>(steps: Step<T>[]): Map<string, number> {
  const byId = new Map(steps.map((s) => [s.id, s]));
  if (byId.size !== steps.length) throw new Error("Two steps of the plan have the same id.");
  const open = new Map<string, number>(steps.map((s) => [s.id, 0]));
  for (const step of steps) {
    for (const id of new Set(step.after)) {
      if (!byId.has(id)) throw new Error(`Step ${step.id} waits for ${id}, which is not in the plan.`);
      open.set(id, open.get(id)! + 1);
    }
  }
  const length = new Map(steps.map((s) => [s.id, 1]));
  const ends = steps.filter((s) => open.get(s.id) === 0).map((s) => s.id);
  let seen = 0;
  for (let id = ends.pop(); id !== undefined; id = ends.pop()) {
    seen++;
    for (const before of new Set(byId.get(id)!.after)) {
      length.set(before, Math.max(length.get(before)!, length.get(id)! + 1));
      open.set(before, open.get(before)! - 1);
      if (open.get(before) === 0) ends.push(before);
    }
  }
  if (seen !== steps.length) throw new Error("The steps of the plan wait for each other in a circle.");
  return length;
}

/* --- governed tools as steps -------------------------------------------- */

interface ToolRunner {
  requestTool(input: ToolRequestInput, actor?: string): Promise<ToolRequestOutcome>;
  cancelTool(toolExecutionId: string, actor?: string): Promise<boolean>;
}

/** What a tool typically needs; the sandbox enforces the real limits. */
function costOf(toolId: string): Cost {
  if (toolId in CODE_TOOLS) return { cpu: 0.25, memoryMb: 32 };
  return isDeveloperToolId(toolId) ? { cpu: 1, memoryMb: 512 } : { cpu: 1, memoryMb: 128 };
}

/** Thrown for every outcome but success, so that dependants are skipped. */
export class ToolStepError extends Error {
  readonly outcome: ToolRequestOutcome;
  constructor(outcome: ToolRequestOutcome) {
    super(`${outcome.execution.toolId} ${outcome.outcome}: ${outcome.execution.failureMessage ?? "no details"}`);
    this.outcome = outcome;
  }
}

/** One governed tool call as a step. Each run has its own worktree, so calls of
 *  different runs never wait for each other. */
export function toolStep(tools: ToolRunner, id: string, request: ToolRequestInput, options: Pick<Step<ToolRequestOutcome>, "after" | "priority" | "cost"> = {}): Step<ToolRequestOutcome> {
  const readOnly = request.toolId in CODE_TOOLS;
  return {
    id,
    ...options,
    cost: { ...costOf(request.toolId), ...options.cost },
    uses: { [`worktree of ${request.runId}`]: readOnly ? "read" : "write" },
    ...(readOnly ? { sameAs: JSON.stringify([request.runId, request.toolId, request.input]) } : {}),
    async run(signal) {
      let toolExecutionId: string | undefined;
      const cancel = () => void (toolExecutionId && tools.cancelTool(toolExecutionId).catch(() => false));
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const outcome = await tools.requestTool({
          ...request,
          onStart: (started) => {
            toolExecutionId = started;
            request.onStart?.(started);
            if (signal.aborted) cancel();
          },
        });
        if (outcome.outcome !== "succeeded") throw new ToolStepError(outcome);
        return outcome;
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    },
  };
}
