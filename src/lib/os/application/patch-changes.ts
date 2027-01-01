/** Turns a git patch into the changes `code.edit` takes, so that work can move
 *  from one worktree to another through the same all-or-none edit that agents
 *  use, instead of through a git command that writes. */

export interface Hunk {
  /** First line of the old text, counted from 1. */
  line: number;
  old: string;
  new: string;
}

export interface FilePatch {
  path: string;
  change: "create" | "delete" | "modify";
  hunks: Hunk[];
}

export class PatchError extends Error {}

const unquote = (name: string) => (name.startsWith('"') ? Buffer.from(name.slice(1, -1).replace(/\\([0-7]{3})|\\(.)/g, (_, octal, char) => (octal ? String.fromCharCode(parseInt(octal, 8)) : ({ n: "\n", t: "\t" }[char as string] ?? char))), "latin1").toString("utf8") : name);

export function parsePatch(patch: string): FilePatch[] {
  const lines = patch.split("\n");
  const files: FilePatch[] = [];
  let file: FilePatch | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("diff --git ")) {
      file = { path: "", change: "modify", hunks: [] };
      files.push(file);
    } else if (!file) {
      continue;
    } else if (line.startsWith("new file mode")) file.change = "create";
    else if (line.startsWith("deleted file mode")) file.change = "delete";
    else if (line.startsWith("rename from ") || line.startsWith("copy from ")) throw new PatchError(`${unquote(line.slice(line.indexOf("from ") + 5))} was moved, and moved files cannot be carried over`);
    else if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) throw new PatchError("a binary file changed, and binary files cannot be carried over");
    else if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      const name = unquote(line.slice(4).replace(/\t$/, ""));
      if (name !== "/dev/null") file.path = name.slice(2);
    } else if (line.startsWith("@@ ")) {
      const header = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (!header) throw new PatchError(`unreadable hunk header: ${line.slice(0, 80)}`);
      let [oldLeft, newLeft] = [Number(header[2] ?? 1), Number(header[3] ?? 1)];
      const [before, after]: [string[], string[]] = [[], []];
      while (oldLeft > 0 || newLeft > 0 || lines[i + 1]?.startsWith("\\")) {
        const next = lines[++i];
        if (next === undefined) throw new PatchError("the patch ends inside a hunk");
        const [mark, rest] = [next[0], `${next.slice(1)}\n`];
        if (mark === "\\") {
          // "No newline at end of file" speaks about the line above it.
          const above = lines[i - 1][0];
          if (above !== "+") before[before.length - 1] = before[before.length - 1].slice(0, -1);
          if (above !== "-") after[after.length - 1] = after[after.length - 1].slice(0, -1);
          continue;
        }
        if (mark !== "+") {
          before.push(rest);
          oldLeft--;
        }
        if (mark !== "-") {
          after.push(rest);
          newLeft--;
        }
      }
      file.hunks.push({ line: Number(header[1]), old: before.join(""), new: after.join("") });
    }
  }
  // A new or deleted empty file has no hunks and no ---/+++ lines.
  const nameless = files.findIndex((f) => !f.path);
  if (nameless >= 0) {
    const headers = lines.filter((l) => l.startsWith("diff --git "));
    for (const [n, f] of files.entries()) f.path ||= unquote(headers[n].slice(headers[n].lastIndexOf(" b/") + 3));
  }
  return files;
}

const linesOf = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/** What `path` held before `patch`, worked out backwards from what it holds now.
 *  Null when the patch made the file. */
export function textBefore(patch: string, path: string, now: string): string | null {
  // Lines of a hunk begin with a mark, so this finds headers only.
  const sections = patch.split(/^(?=diff --git )/m).filter((s) => s.startsWith("diff --git "));
  let file: FilePatch | undefined;
  let unreadable: unknown;
  for (const section of sections) {
    try {
      file ??= parsePatch(section).find((f) => f.path === path);
    } catch (error) {
      if (section.split("\n", 1)[0].includes(path)) unreadable = error;
    }
  }
  if (!file && unreadable) throw unreadable;
  if (!file) return now;
  if (file.change === "create") return null;
  if (file.change === "delete") return file.hunks.map((h) => h.old).join("");
  const lines = linesOf(now);
  const before: string[] = [];
  let at = 0;
  let shift = 0;
  for (const hunk of file.hunks) {
    const [removed, added] = [linesOf(hunk.old).length, linesOf(hunk.new).length];
    const start = (removed ? hunk.line - 1 : hunk.line) + shift;
    if (lines.slice(start, start + added).join("") !== hunk.new) throw new PatchError(`${path} changed while it was compared`);
    before.push(...lines.slice(at, start), hunk.old);
    at = start + added;
    shift += added - removed;
  }
  return [...before, ...lines.slice(at)].join("");
}

export type EditChange = { path: string; create: string } | { path: string; expectHash: string; replacements: { old: string; new: string; line?: number }[] } | { path: string; expectHash: string; delete: true };

/** What is in the target now. Null when the file does not exist. */
export type ReadFile = (path: string) => Promise<{ hash: string; text: string } | null>;

/** The changes that bring `patch` into a tree which may have moved on. A hunk
 *  is placed at its line, else where its old text occurs exactly once. One that
 *  is already there is skipped. Anything else is a conflict, and conflicts are
 *  reported all together: nothing may be applied then. */
export async function changesFromPatch(patch: string, read: ReadFile): Promise<{ changes: EditChange[]; conflicts: string[] }> {
  const changes: EditChange[] = [];
  const conflicts: string[] = [];
  for (const file of parsePatch(patch)) {
    const now = await read(file.path);
    const created = file.hunks.map((h) => h.new).join("");
    if (file.change === "create") {
      if (!now) changes.push({ path: file.path, create: created });
      else if (now.text !== created) conflicts.push(`${file.path}: both sides created it`);
      continue;
    }
    if (!now) {
      if (file.change === "modify") conflicts.push(`${file.path}: it no longer exists`);
      continue;
    }
    if (file.change === "delete") {
      if (now.text !== file.hunks.map((h) => h.old).join("")) conflicts.push(`${file.path}: deleted on one side, changed on the other`);
      else changes.push({ path: file.path, expectHash: now.hash, delete: true });
      continue;
    }
    const starts = [0];
    for (let at = now.text.indexOf("\n"); at >= 0; at = now.text.indexOf("\n", at + 1)) starts.push(at + 1);
    const replacements: { old: string; new: string; line?: number }[] = [];
    for (const hunk of file.hunks) {
      const occurs = (text: string) => (text ? now.text.split(text).length - 1 : 0);
      const old = hunk.old;
      if (old && now.text.startsWith(old, starts[hunk.line - 1] ?? Infinity)) replacements.push({ old, new: hunk.new, line: hunk.line });
      else if (occurs(old) === 1) replacements.push({ old, new: hunk.new });
      else if (occurs(hunk.new) >= 1) continue;
      else conflicts.push(`${file.path}:${hunk.line}: the lines there are different now`);
    }
    if (replacements.length) changes.push({ path: file.path, expectHash: now.hash, replacements });
  }
  return { changes: conflicts.length ? [] : changes, conflicts };
}
