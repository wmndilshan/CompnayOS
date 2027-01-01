export interface FileChange {
  path: string;
  change: "added" | "changed" | "deleted" | "put back";
}

/** What is different now, by content. A hash is marked `new ` for a file the
 *  base commit does not have, and is `deleted` for one that is gone. */
export function compareFiles(before: Record<string, string>, after: Record<string, string>): FileChange[] {
  const changes: FileChange[] = [];
  for (const path of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    if (before[path] === after[path]) continue;
    changes.push({ path, change: !after[path] ? (before[path].startsWith("new ") ? "deleted" : "put back") : after[path] === "deleted" ? "deleted" : !before[path] && after[path].startsWith("new ") ? "added" : "changed" });
  }
  return changes;
}
