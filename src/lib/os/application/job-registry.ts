import type { BackgroundJobHandler, JobHandlerRegistry } from "../domain/runtime-types.ts";
import type { Json } from "../domain/types.ts";

/** JobHandlerRegistry — a lookup table, not a `switch(job.type)` (Phase D
 *  Slice 8 §18), mirroring ToolRegistryPort's exact shape from Slice 2.
 *  `register` accepts any concrete payload-typed handler; internally they're
 *  stored against the widest payload shape since JobWorker always calls
 *  `execute` with whatever `validate` narrowed it to (or the raw payload if
 *  no `validate` is present) — the same type-erasure ToolRegistryPort uses
 *  for tool adapters. */
export class MapJobHandlerRegistry implements JobHandlerRegistry {
  private readonly handlers = new Map<string, BackgroundJobHandler<Record<string, Json>>>();

  register<TPayload extends Record<string, Json>>(handler: BackgroundJobHandler<TPayload>): void {
    this.handlers.set(handler.type, handler as unknown as BackgroundJobHandler<Record<string, Json>>);
  }

  getHandler(type: string): BackgroundJobHandler | null {
    return this.handlers.get(type) ?? null;
  }
}
