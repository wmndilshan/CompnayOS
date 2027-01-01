/** Measures code.query against real repositories, through the real worker.
 *
 *    node --experimental-strip-types scripts/eval-code-intelligence.ts <repo>...
 *      --only=speed,accuracy,retrieval,changes,parallel   some sections
 *      --truth=<file>   ground truth from another tool, instead of TypeScript's
 *
 *  Speed: every operation, cold and warm, timed by the caller over gRPC.
 *  Accuracy: compared with the TypeScript compiler where a tsconfig exists.
 *  Retrieval: test titles are the queries and the files each test imports are the
 *  answers. The test file itself is never counted, so the wording is held out.
 *
 *  Repositories are only read. Edits are measured on a copy that is deleted. */
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { GrpcRustExecutionAdapter } from "../src/lib/os/infrastructure/grpc-execution-adapter.ts";

const BINARY = process.env.WORKER ?? resolve(dirname(fileURLToPath(import.meta.url)), "../runtime-rs/target/release/companyos-execution-runtime");
const SKIP = new Set(["node_modules", "target", "dist", "build", ".git", ".next"]);
const flag = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const only = flag("only")?.split(",");
const wants = (section: string) => !only || only.includes(section);
const repos = process.argv.slice(2).filter((a) => !a.startsWith("--")).map((p) => resolve(p));
const base = mkdtempSync(join(tmpdir(), "code-eval-"));
/** Assembled here so that this file, when it is itself indexed, never matches. */
const MARK = ["eval", "marker"].join("Q");
const round = (n: number) => Math.round(n * 10) / 10;

/** Deterministic, so two runs measure the same sample. */
function sample<T>(items: T[], count: number): T[] {
  const step = Math.max(1, items.length / count);
  return Array.from({ length: Math.min(count, items.length) }, (_, i) => items[Math.floor(i * step)]);
}
function spread(times: number[]) {
  const sorted = [...times].sort((a, b) => a - b);
  const at = (q: number) => round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]);
  return { n: times.length, p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

/** The store's default flushes every record to disk; `normal` does not. Both are
 *  measured, because that flush is most of the time a warm query takes. */
type Durability = "full" | "normal";

async function start(workspaces: Record<string, string>, store: string, durability: Durability = "normal") {
  const port = await new Promise<number>((done) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => done(port));
    });
  });
  const worker = spawn(BINARY, [], {
    env: {
      PATH: process.env.PATH ?? "",
      EXECUTION_RUNTIME_ADDR: `127.0.0.1:${port}`,
      EXECUTION_RUNTIME_WORKSPACES: Object.entries(workspaces).map(([id, root]) => `${id}=${root}`).join(","),
      EXECUTION_RUNTIME_STORE: join(store, "store.sqlite3"),
      EXECUTION_RUNTIME_STORE_DURABILITY: durability,
      // With EXECUTION_RUNTIME_TYPESCRIPT set, type-aware answers are measured.
      EXECUTION_RUNTIME_PROCESS_EXEC: process.env.EXECUTION_RUNTIME_TYPESCRIPT ? "on" : "off",
      EXECUTION_RUNTIME_TYPESCRIPT: process.env.EXECUTION_RUNTIME_TYPESCRIPT,
      EXECUTION_RUNTIME_EMBEDDINGS: process.env.EXECUTION_RUNTIME_EMBEDDINGS,
      EXECUTION_RUNTIME_MAX_CONCURRENCY: "16",
      RUST_LOG: "error",
    },
    stdio: "ignore",
  });
  const client = new GrpcRustExecutionAdapter({ address: `127.0.0.1:${port}` });
  while (!(await client.health().then((h) => h.ready, () => false))) await new Promise((r) => setTimeout(r, 50));
  const proc = (file: string) => readFileSync(`/proc/${worker.pid}/${file}`, "utf8");
  let id = 0;
  return {
    async ask(workspaceId: string, payload: Record<string, any>): Promise<{ ms: number; out: any }> {
      const began = performance.now();
      const result = await client.execute({ executionId: `e-${port}-${id++}`, kind: "code.query", workspaceId, payload, timeoutMs: 600_000 });
      if (result.status !== "SUCCEEDED") throw new Error(JSON.stringify(result.error));
      return { ms: performance.now() - began, out: result.output };
    },
    memoryMb: (field: "VmHWM" | "VmRSS") => round(Number(new RegExp(`${field}:\\s+(\\d+)`).exec(proc("status"))?.[1]) / 1024),
    cpuSeconds() {
      const fields = proc("stat").split(") ")[1].split(" ");
      return (Number(fields[11]) + Number(fields[12])) / 100;
    },
    stop() {
      client.close();
      worker.kill("SIGKILL");
    },
  };
}
type Worker = Awaited<ReturnType<typeof start>>;

function sourceFiles(root: string, pattern: RegExp): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || SKIP.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && pattern.test(entry.name)) out.push(path);
    }
  };
  walk(root);
  return out.sort();
}

async function speed(worker: Worker, ws: string, store: string, repeats: number) {
  const idle = worker.memoryMb("VmRSS");
  const cpu = worker.cpuSeconds();
  const cold = await worker.ask(ws, { op: "environment" });
  const index = cold.out.index;
  const report: Record<string, unknown> = {
    files: index.files,
    coldIndexMs: round(cold.ms),
    filesPerSecond: Math.round(index.files / (index.syncMs / 1000)),
    coldCpuSeconds: round(worker.cpuSeconds() - cpu),
    memoryMb: { idle, peakWhileIndexing: worker.memoryMb("VmHWM") },
    indexMb: round(["", "-wal"].reduce((sum, end) => sum + (statSync(join(store, `code-index.sqlite3${end}`), { throwIfNoEntry: false })?.size ?? 0), 0) / 1e6),
  };
  // Let the timestamps of anything just written settle.
  await new Promise((r) => setTimeout(r, 50));
  const names = ["build", "parse", "Error", "Config", "run", "handler", "User", "create", "render", "load"];
  const ops: Record<string, (name: string) => Record<string, unknown>> = {
    symbols: (name) => ({ op: "symbols", name }),
    search: (text) => ({ op: "search", text }),
    context: (name) => ({ op: "context", query: `where do we ${name} the request and handle errors` }),
    references: (name) => ({ op: "references", name }),
    impact: (symbol) => ({ op: "impact", symbol }),
    environment: () => ({ op: "environment" }),
  };
  for (const [op, make] of Object.entries(ops)) {
    const times: number[] = [];
    const began = performance.now();
    while (times.length < repeats && (times.length < 20 || performance.now() - began < 3_000)) {
      times.push((await worker.ask(ws, make(names[times.length % names.length]))).ms);
    }
    report[op] = spread(times);
  }
  // Several agents ask at the same moment.
  for (const askers of [2, 4]) {
    const times = await Promise.all(Array.from({ length: askers }, async (_, a) => {
      const own: number[] = [];
      for (let i = 0; i < 8; i++) own.push((await worker.ask(ws, ops.context(names[(a * 3 + i) % names.length]))).ms);
      return own;
    }));
    report[`contextBy${askers}AtOnce`] = spread(times.flat());
  }
  return report;
}

async function changes(worker: Worker, ws: string, root: string) {
  const file = sourceFiles(root, /\.(ts|tsx|rs|py)$/).find((f) => statSync(f).size > 500);
  if (!file) return null;
  const comment = file.endsWith(".py") ? "#" : "//";
  const original = readFileSync(file, "utf8");
  const edits: number[] = [];
  let correct = 0;
  for (let i = 0; i < 40; i++) {
    writeFileSync(file, `${original}\n${comment} ${MARK}${i}zq\n`);
    const { ms, out } = await worker.ask(ws, { op: "search", text: `${MARK}${i}zq` });
    const old = await worker.ask(ws, { op: "search", text: `${MARK}${i - 1}zq` });
    edits.push(ms);
    if (out.matches.length === 1 && old.out.matches.length === 0) correct++;
  }
  renameSync(file, `${file}.moved.ts`);
  const moved = await worker.ask(ws, { op: "search", text: `${MARK}39zq` });
  rmSync(`${file}.moved.ts`);
  const removed = await worker.ask(ws, { op: "search", text: `${MARK}39zq` });
  return {
    edit: spread(edits),
    editsAnsweredCorrectly: `${correct}/40`,
    renameFollowed: moved.out.matches[0]?.path.endsWith(".moved.ts") ?? false,
    deleteFollowed: removed.out.matches.length === 0,
  };
}

/** Compares with what the TypeScript compiler resolves. */
/** One definition and every line that uses it, as established without this index. */
type Truth = { group: string; name: string; path: string; line: number; uses: string[] };

/** The TypeScript compiler's own answer. Packages of the same repository resolve
 *  to their sources, since the repositories are not installed. */
function compilerTruth(root: string, perGroup: number): { truth: Truth[]; files: Set<string> } | null {
  const inRepo = (file: string) => file.startsWith(`${root}/`) && !/node_modules|\.next\/|\.d\.ts$|\.gen\.|\.min\.|\/dist\//.test(file);
  const names = sourceFiles(root, /\.([cm]?tsx?|[cm]?js|jsx)$/).filter(inRepo);
  if (!names.length) return null;
  const config = ts.findConfigFile(root, ts.sys.fileExists);
  const own = config && dirname(config) === root ? ts.parseJsonConfigFileContent(ts.readConfigFile(config, ts.sys.readFile).config, ts.sys, root).options : {};
  const paths: Record<string, string[]> = { ...own.paths };
  for (const manifest of sourceFiles(root, /^package\.json$/)) {
    const { name, exports } = JSON.parse(readFileSync(manifest, "utf8").replace(/^\uFEFF/, "") || "{}");
    const entry = ["src/index.ts", "src/index.tsx", "index.ts", "index.js"].map((f) => join(dirname(manifest), f)).find(ts.sys.fileExists);
    if (name && entry) paths[name] ??= [entry];
    for (const [key, target] of Object.entries(exports ?? {})) {
      const built = JSON.stringify(target).match(/(?:dist|build)\/(?:(?:types|esm|cjs)\/)?([^"]*?)(?:\.d)?\.[cm]?[jt]s/)?.[1];
      const source = built && [".ts", ".tsx"].map((e) => join(dirname(manifest), "src", built + e)).find(ts.sys.fileExists);
      if (name && source) paths[join(name, key)] ??= [source];
    }
  }
  const options: ts.CompilerOptions = {
    ...own, paths, baseUrl: own.baseUrl ?? root, allowJs: true, checkJs: false, noEmit: true, skipLibCheck: true, types: [],
    moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext, jsx: own.jsx ?? ts.JsxEmit.Preserve,
  };
  const service = ts.createLanguageService({
    getScriptFileNames: () => names,
    getScriptVersion: () => "1",
    getScriptSnapshot: (f) => (ts.sys.fileExists(f) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(f) ?? "") : undefined),
    getCurrentDirectory: () => root,
    getCompilationSettings: () => options,
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
  });
  const program = service.getProgram();
  if (!program) return null;
  const lineOf = (file: string, pos: number) => (program.getSourceFile(file)?.getLineAndCharacterOfPosition(pos).line ?? -1) + 1;
  const groups: Record<string, ts.Node[]> = { topLevel: [], member: [], nested: [] };
  const isMember = (n: ts.Node) =>
    ts.isMethodDeclaration(n) || ts.isPropertyDeclaration(n) || ts.isMethodSignature(n) || ts.isPropertySignature(n) || ts.isEnumMember(n);
  const isDeclared = (n: ts.Node) => isMember(n) || ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) || ts.isInterfaceDeclaration(n);
  for (const name of names) {
    const file = program.getSourceFile(name);
    const visit = (node: ts.Node, depth: number) => {
      const title = (node as ts.NamedDeclaration).name;
      if (title && ts.isIdentifier(title)) {
        const top = depth === 1 || (ts.isVariableDeclaration(node) && depth === 3 && ts.isVariableStatement(node.parent.parent));
        if (isMember(node) && (ts.isClassDeclaration(node.parent) || ts.isInterfaceDeclaration(node.parent) || ts.isEnumDeclaration(node.parent))) groups.member.push(title);
        else if (top && !ts.isImportEqualsDeclaration(node)) groups.topLevel.push(title);
        else if (ts.isFunctionDeclaration(node)) groups.nested.push(title);
      }
      ts.forEachChild(node, (child) => visit(child, depth + 1));
    };
    if (file) visit(file, 0);
  }
  const nameAt = (file: string, pos: number): ts.Node | undefined => {
    let node: ts.Node | undefined = program.getSourceFile(file);
    for (let next = node; next; ) {
      node = next;
      next = ts.forEachChild(node, (c) => (c.getStart() <= pos && pos < c.getEnd() ? c : undefined));
    }
    return node;
  };
  const truth: Truth[] = [];
  for (const [group, titles] of Object.entries(groups)) {
    for (const title of sample(titles, perGroup)) {
      const file = title.getSourceFile().fileName;
      const uses = new Set<string>();
      for (const r of (service.findReferences(file, title.getStart()) ?? []).flatMap((r) => r.references)) {
        if (!inRepo(r.fileName)) continue;
        const at = nameAt(r.fileName, r.textSpan.start);
        // Mentions in comments are not uses.
        if (at && at.flags & ts.NodeFlags.JSDoc) continue;
        const parent = at?.parent;
        // Other declarations of the same thing are answers to another question.
        if (parent && isDeclared(parent) && (parent as ts.NamedDeclaration).name?.getStart() === r.textSpan.start) continue;
        if (r.fileName === file && r.textSpan.start === title.getStart()) continue;
        uses.add(`${relative(root, r.fileName)}:${lineOf(r.fileName, r.textSpan.start)}`);
      }
      truth.push({ group, name: title.getText(), path: relative(root, file), line: lineOf(file, title.getStart()), uses: [...uses] });
    }
  }
  return { truth, files: new Set(names.map((n) => relative(root, n))) };
}

/** Compares with ground truth: the compiler's, or a file made by another tool. */
async function accuracy(worker: Worker, ws: string, root: string, given?: string) {
  const known = given ? { truth: JSON.parse(readFileSync(given, "utf8")) as Truth[], files: null } : compilerTruth(root, 200);
  if (!known) return null;
  const percent = (a: number, b: number) => (b ? round((100 * a) / b) : null);
  const report: Record<string, unknown> = {};
  const times: number[] = [];
  let compiled = 0;
  for (const group of new Set(known.truth.map((t) => t.group))) {
    const asked = known.truth.filter((t) => t.group === group);
    const total = { found: 0, uses: 0, spelled: 0, spelledRight: 0 };
    const upTo = { exact: [0, 0], likely: [0, 0], possible: [0, 0] };
    for (const t of asked) {
      const { out: defined } = await worker.ask(ws, { op: "symbols", name: t.name, limit: 200 });
      const mine = defined.symbols.filter((s: any) => s.path === t.path && s.name === t.name && s.line <= t.line && t.line <= s.endLine).at(-1);
      if (mine) total.found++;
      const truth = new Set(t.uses);
      if (truth.size > 200) continue; // more than one answer holds
      total.uses += truth.size;
      const name = mine?.container ? `${mine.container}.${t.name}` : t.name;
      const { out, ms } = await worker.ask(ws, { op: "references", name, path: t.path, line: t.line, limit: 200 });
      times.push(ms);
      if (out.compiler?.answered) compiled++;
      const judged = out.references.filter((r: any) => !known.files || known.files.has(r.path));
      const reached = { exact: ["exact"], likely: ["exact", "likely"], possible: ["exact", "likely", "possible"] };
      for (const level of ["exact", "likely", "possible"] as const) {
        const lines = judged.filter((r: any) => reached[level].includes(r.certainty)).map((r: any) => `${r.path}:${r.line}`);
        const right = lines.filter((l: string) => truth.has(l));
        upTo[level][0] += right.length;
        upTo[level][1] += lines.length;
        if (process.env.MISSES && level === process.env.MISSES) {
          const wrong = lines.filter((l: string) => !truth.has(l));
          const missed = [...truth].filter((l) => !lines.includes(l));
          if (wrong.length || missed.length || !mine) console.error(JSON.stringify({ group, at: `${t.path}:${t.line}`, name, defined: !!mine, wrong: wrong.slice(0, 4), missed: missed.slice(0, 4), counts: [lines.length, truth.size] }));
        }
      }
    }
    report[group] = {
      sampled: asked.length,
      definitionRecall: percent(total.found, asked.length),
      uses: total.uses,
      ...Object.fromEntries(Object.entries(upTo).map(([level, [right, returned]]) => [level, { precision: percent(right, returned), recall: percent(right, total.uses) }])),
    };
  }
  report.answeredByCompiler = `${compiled}/${times.length}`;
  report.firstReferenceMs = round(times[0]);
  report.referenceMs = spread(times.slice(1));
  return report;
}

async function retrieval(worker: Worker, ws: string, root: string) {
  const isTest = (path: string) => /\.(test|spec)\.tsx?$/.test(path);
  const sources = new Map(sourceFiles(root, /\.tsx?$/).filter((f) => !isTest(f)).map((f) => [relative(root, f), readFileSync(f, "utf8").toLowerCase()]));
  const questions: { query: string; answers: Set<string> }[] = [];
  for (const test of sourceFiles(root, /\.(test|spec)\.tsx?$/)) {
    const text = readFileSync(test, "utf8");
    const { out } = await worker.ask(ws, { op: "outline", path: relative(root, test) });
    const answers = new Set<string>((out.imports ?? []).filter((p: string) => !isTest(p)));
    if (!answers.size) continue;
    for (const [, , title] of text.matchAll(/\b(?:it|test)\(\s*(["'`])((?:(?!\1)[^\\\n]|\\.){20,200})\1/g)) questions.push({ query: title, answers });
  }
  if (questions.length < 10) return null;
  const asked = sample(questions, 150);
  const score = { hits: 0, reciprocal: 0, top3: 0 };
  const plain = { hits: 0, reciprocal: 0, top3: 0 };
  const tally = (into: typeof score, ranked: string[], answers: Set<string>) => {
    const place = ranked.findIndex((p) => answers.has(p));
    if (place < 0) return;
    into.hits++;
    into.reciprocal += 1 / (place + 1);
    if (place < 3) into.top3++;
  };
  let [tokens, whole] = [0, 0];
  for (const { query, answers } of asked) {
    const { out } = await worker.ask(ws, { op: "context", query, budgetTokens: 4000 });
    const ranked = [...new Set<string>(out.chunks.map((c: { path: string }) => c.path))].filter((p) => !isTest(p));
    tally(score, ranked, answers);
    tokens += out.estimatedTokens;
    whole += ranked.reduce((sum, p) => sum + (sources.get(p)?.length ?? 0) / 4, 0);
    // What an agent gets from grep alone: files ranked by how many query words
    // they contain, cut to the same number of files.
    const words = [...new Set(query.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? [])];
    const grep = [...sources]
      .map(([path, text]) => [path, words.filter((w) => text.includes(w)).length] as const)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, Math.max(ranked.length, 1));
    tally(plain, grep.map(([path]) => path), answers);
  }
  const summary = (s: typeof score) => ({
    hitPercent: round((100 * s.hits) / asked.length),
    top3Percent: round((100 * s.top3) / asked.length),
    meanReciprocalRank: Math.round((100 * s.reciprocal) / asked.length) / 100,
  });
  return {
    questions: asked.length,
    hybrid: summary(score),
    wordCountBaseline: summary(plain),
    meanTokensReturned: Math.round(tokens / asked.length),
    meanTokensOfThoseWholeFiles: Math.round(whole / asked.length),
  };
}

/** Several agents, each in its own copy, querying at once. */
async function parallel(worker: Worker, trees: string[]) {
  const first = await worker.ask(trees[0], { op: "environment" });
  const second = await worker.ask(trees[1], { op: "environment" });
  let leaks = 0;
  const run = async (ws: string, count: number) => {
    const times: number[] = [];
    for (let i = 0; i < count; i++) {
      times.push((await worker.ask(ws, { op: "context", query: "how is a tool request authorized", budgetTokens: 2000 })).ms);
      const { out } = await worker.ask(ws, { op: "search", text: `${MARK}_` });
      if (out.matches.length !== 1 || out.matches[0].text !== `// ${MARK}_${ws}`) leaks++;
    }
    return times;
  };
  const alone = await run(trees[0], 30);
  const began = performance.now();
  const together = (await Promise.all(trees.map((ws) => run(ws, 30)))).flat();
  const seconds = (performance.now() - began) / 1000;
  return {
    agents: trees.length,
    firstWorktreeIndexMs: round(first.out.index.syncMs),
    secondWorktreeIndexMs: round(second.out.index.syncMs),
    secondWorktreeParsed: second.out.index.analyzed,
    oneAgentContext: spread(alone),
    allAgentsContext: spread(together),
    queriesPerSecond: Math.round((together.length * 2) / seconds),
    wrongOrLeakedResults: leaks,
  };
}

const copy = (from: string, to: string) =>
  cpSync(from, to, { recursive: true, filter: (p) => !SKIP.has(basename(p)) && !(basename(p).startsWith(".") && p !== from) });

try {
  for (const root of repos) {
    const store = mkdtempSync(join(base, "store-"));
    const edited = join(base, `edit-${basename(root)}`);
    const small = sourceFiles(root, /./).length < 3_000;
    if (small) copy(root, edited);
    const worker = await start({ repo: root, ...(small ? { edited } : {}) }, store);
    try {
      const report = {
        speed: wants("speed") ? await speed(worker, "repo", store, 100) : null,
        accuracy: small && wants("accuracy") ? await accuracy(worker, "repo", root, flag("truth")) : null,
        retrieval: small && wants("retrieval") ? await retrieval(worker, "repo", root) : null,
        changes: small && wants("changes") ? await changes(worker, "edited", edited) : null,
        memoryMbAfterAllQueries: worker.memoryMb("VmHWM"),
      };
      console.log(basename(root), JSON.stringify(report, null, 1));
    } finally {
      worker.stop();
    }
    if (!wants("speed")) continue;
    const flushed = await start({ repo: root }, store, "full");
    try {
      const { symbols, search, context } = await speed(flushed, "repo", store, 20);
      console.log(basename(root), "store durability full:", JSON.stringify({ symbols, search, context }));
    } finally {
      flushed.stop();
    }
  }
  if (repos[0] && wants("parallel")) {
    const trees = Object.fromEntries([0, 1, 2, 3].map((n) => [`agent${n}`, join(base, `agent${n}`)]));
    for (const [id, path] of Object.entries(trees)) {
      copy(repos[0], path);
      writeFileSync(join(path, "marker.ts"), `// ${MARK}_${id}\n`);
    }
    const worker = await start(trees, mkdtempSync(join(base, "store-")));
    try {
      console.log("parallel", JSON.stringify(await parallel(worker, Object.keys(trees)), null, 1));
    } finally {
      worker.stop();
    }
  }
} finally {
  rmSync(base, { recursive: true, force: true });
}
