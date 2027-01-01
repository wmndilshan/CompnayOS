import { readFile, readdir } from "node:fs/promises";

/** Host pids of processes started with exactly this argument.
 *
 *  Sandboxed programs live in their own pid namespace, so a pid they write to a
 *  file means nothing out here. Tests put a unique marker on the command line
 *  and look for that instead. */
export async function pidsWithArgument(argument: string): Promise<number[]> {
  const found: number[] = [];
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const args = await readFile(`/proc/${entry}/cmdline`, "utf8").catch(() => "");
    if (args.split("\0").includes(argument)) found.push(Number(entry));
  }
  return found;
}

/** Waits until at least `count` such processes run; throws if they never do. */
export async function waitForPids(argument: string, count: number, withinMs = 15_000): Promise<number[]> {
  const deadline = Date.now() + withinMs;
  for (;;) {
    const pids = await pidsWithArgument(argument);
    if (pids.length >= count) return pids;
    if (Date.now() > deadline) throw new Error(`expected ${count} running processes, saw ${pids.length}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
