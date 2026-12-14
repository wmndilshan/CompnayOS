import { realpath } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";

/* ---------------------------------------------------------------------------
 * Workspace boundary (Phase D Slice 9 §27/§28). Agents never hand a runtime an
 * absolute path. The control plane resolves a logical `workspaceId` to an
 * authorized root; every requested path is then joined to that root,
 * canonicalized (symlinks included), and verified to still live inside it.
 *
 * This module is deliberately dependency-free and pure-ish so BOTH the local
 * adapter and the tests can use it, and so the identical rule can be read
 * side by side with the Rust implementation in runtime-rs/src/workspace.rs.
 * ------------------------------------------------------------------------- */

export type WorkspaceResolver = (workspaceId: string) => string | null;

/** Registry of authorized workspace roots. Nothing is reachable unless it was
 *  explicitly registered here by the composition root — an unknown
 *  workspaceId is a refusal, not a fallback to cwd. */
export class WorkspaceRegistry {
  private readonly roots = new Map<string, string>();

  register(workspaceId: string, absoluteRoot: string): void {
    if (!isAbsolute(absoluteRoot)) {
      throw new Error(`Workspace root must be absolute: ${absoluteRoot}`);
    }
    this.roots.set(workspaceId, resolve(absoluteRoot));
  }

  resolve(workspaceId: string): string | null {
    return this.roots.get(workspaceId) ?? null;
  }

  list(): string[] {
    return [...this.roots.keys()];
  }

  clear(): void {
    this.roots.clear();
  }
}

export type PathResolution =
  | { ok: true; absolutePath: string }
  | { ok: false; reason: "ABSOLUTE_PATH" | "ESCAPES_ROOT" | "EMPTY_PATH" | "NUL_BYTE" };

/** Lexical half of the check: rejects absolute inputs, NUL bytes, and any
 *  join that leaves the root before the filesystem is ever touched. Kept
 *  separate (and synchronous) so a traversal attempt is refused without an
 *  fs call, and so it is unit-testable without fixtures. */
export function resolveWorkspacePath(root: string, relativePath: string): PathResolution {
  if (relativePath.length === 0) return { ok: false, reason: "EMPTY_PATH" };
  if (relativePath.includes("\0")) return { ok: false, reason: "NUL_BYTE" };
  if (isAbsolute(relativePath)) return { ok: false, reason: "ABSOLUTE_PATH" };

  const normalizedRoot = resolve(root);
  const candidate = resolve(join(normalizedRoot, relativePath));
  if (!isWithinRoot(normalizedRoot, candidate)) return { ok: false, reason: "ESCAPES_ROOT" };
  return { ok: true, absolutePath: candidate };
}

/** Containment test with an explicit separator guard — `/ws-evil` must not
 *  count as inside `/ws` merely because the string starts with it. */
export function isWithinRoot(root: string, candidate: string): boolean {
  if (candidate === root) return true;
  return candidate.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** Filesystem half of the check: canonicalizes through symlinks and re-tests
 *  containment. A symlink inside the workspace pointing outside it is exactly
 *  the case the lexical check alone cannot catch, so both halves run. Returns
 *  the real path only when it is genuinely inside the real root. */
export async function canonicalizeWithinRoot(root: string, absolutePath: string): Promise<string | null> {
  const realRoot = await realpath(resolve(root)).catch(() => null);
  if (!realRoot) return null;
  const real = await realpath(absolutePath).catch(() => null);
  // A path that does not exist yet cannot be canonicalized; the caller treats
  // that as "not found" rather than smuggling an unverified path through.
  if (!real) return null;
  return isWithinRoot(realRoot, real) ? real : null;
}
