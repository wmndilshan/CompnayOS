import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { changesFromPatch, type EditChange, textBefore } from "./patch-changes.ts";

/** Real patches from real git, applied to a tree held in a Map. */
function patchOf(before: Record<string, string>, after: Record<string, string | null>): string {
  const dir = mkdtempSync(join(tmpdir(), "patch-changes-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd: dir, encoding: "utf8" });
  try {
    git("init", "-q");
    for (const [path, text] of Object.entries(before)) writeFileSync(join(dir, path), text);
    git("add", "-A");
    git("commit", "-qm", "base", "--allow-empty");
    for (const [path, text] of Object.entries(after)) {
      if (text === null) rmSync(join(dir, path));
      else writeFileSync(join(dir, path), text);
    }
    git("add", "-A");
    return git("diff", "--cached", "--no-renames");
  } finally {
    if (existsSync(dir)) rmSync(dir, { recursive: true });
  }
}
async function apply(patch: string, tree: Map<string, string>) {
  const { changes, conflicts } = await changesFromPatch(patch, async (path) => (tree.has(path) ? { hash: "h", text: tree.get(path)! } : null));
  for (const c of changes as EditChange[]) {
    if ("create" in c) tree.set(c.path, c.create);
    else if ("delete" in c) tree.delete(c.path);
    else {
      let [text, moved] = [tree.get(c.path)!, 0];
      for (const r of c.replacements) {
        const at = r.line ? text.split("\n").slice(0, r.line - 1 + moved).join("\n").length + (r.line - 1 + moved ? 1 : 0) : text.indexOf(r.old);
        assert.ok(text.startsWith(r.old, at), `${c.path}: old text is not at its place`);
        text = text.slice(0, at) + r.new + text.slice(at + r.old.length);
        if (r.line) moved += r.new.split("\n").length - r.old.split("\n").length;
      }
      tree.set(c.path, text);
    }
  }
  return conflicts;
}
const numbered = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}\n`).join("");

test("carries edits, new files, deletions and a missing last newline", async () => {
  const before = { "a.txt": numbered(30), "gone.txt": "x\ny\n", "end.txt": "one\ntwo", "ünï.txt": "a\n" };
  const after = { "a.txt": numbered(30).replace("line 3\n", "THREE\nMORE\n").replace("line 25\n", ""), "gone.txt": null, "end.txt": "one\n2", "new.txt": "hello\n", "empty.txt": "", "ünï.txt": "b\n" };
  const tree = new Map(Object.entries(before));
  assert.deepEqual(await apply(patchOf(before, after), tree), []);
  assert.deepEqual(Object.fromEntries(tree), Object.fromEntries(Object.entries(after).filter(([, v]) => v !== null)));
});

test("finds its place when lines moved, and does nothing a second time", async () => {
  const before = { "a.txt": numbered(30) };
  const patch = patchOf(before, { "a.txt": numbered(30).replace("line 20\n", "TWENTY\n") });
  const tree = new Map([["a.txt", `added above\n${numbered(30)}`]]);
  assert.deepEqual(await apply(patch, tree), []);
  assert.ok(tree.get("a.txt")!.startsWith("added above\nline 1\n") && tree.get("a.txt")!.includes("TWENTY"));
  const once = tree.get("a.txt");
  assert.deepEqual(await apply(patch, tree), []);
  assert.equal(tree.get("a.txt"), once);
});

test("a real conflict changes nothing, not even the other files", async () => {
  const before = { "a.txt": numbered(9), "b.txt": "b\n" };
  const patch = patchOf(before, { "a.txt": numbered(9).replace("line 5\n", "mine\n"), "b.txt": "B\n" });
  const tree = new Map([["a.txt", numbered(9).replace("line 5\n", "theirs\n")], ["b.txt", "b\n"]]);
  assert.equal((await apply(patch, tree)).length, 1);
  assert.equal(tree.get("b.txt"), "b\n");
});

test("what a file held before is worked out from the patch", () => {
  const before = { "a.txt": numbered(40), "gone.txt": "x\ny", "end.txt": "one\ntwo" };
  const after = { "a.txt": numbered(40).replace("line 3\n", "").replace("line 20\n", "TWENTY\nand more\n").replace("line 40\n", ""), "end.txt": "one\ntwo\nthree\n", "new.txt": "n\n", "gone.txt": null };
  const patch = patchOf(before, after);
  for (const path of ["a.txt", "end.txt"] as const) assert.equal(textBefore(patch, path, after[path]), before[path]);
  assert.equal(textBefore(patch, "gone.txt", ""), "x\ny");
  assert.equal(textBefore(patch, "new.txt", "n\n"), null);
  assert.equal(textBefore(patch, "same.txt", "same\n"), "same\n");
  assert.throws(() => textBefore(patch, "a.txt", "something else\n"), /changed while/);
});
