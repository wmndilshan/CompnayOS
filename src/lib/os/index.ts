/**
 * CompanyOS control-plane public surface.
 *
 * Layering (hexagonal):
 *   domain → application → ports ← infrastructure
 *   transport = RPC / createServerFn boundary
 *
 * Prefer these barrels (or `@/lib/os/fns` for routes) over deep paths.
 * Wired runtime instances live in `application/composition-root.ts`
 * (still reachable via `@/lib/os/runtime` shim).
 */
export * from "./domain/index.ts";
export * from "./transport/index.ts";
