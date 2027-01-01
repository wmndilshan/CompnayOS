/* ---------------------------------------------------------------------------
 * Turns what compilers, linters and test runners print into problems with a
 * place, and test counts, while they are still running.
 *
 * It only reads text. The verdict of a tool stays its exit status, and the raw
 * output is kept beside this: a line that is not recognised here is not lost.
 * ------------------------------------------------------------------------- */

export interface Diagnostic {
  severity: "error" | "warning";
  message: string;
  path?: string;
  line?: number;
  column?: number;
  /** `TS2322`, `E0425`, `no-unused-vars`, or the name of a failed test. */
  code?: string;
}

export interface TestCounts {
  passed: number;
  failed: number;
  skipped: number;
}

export interface OutputReport {
  diagnostics: Diagnostic[];
  /** Problems beyond the limit below. They were counted but not kept. */
  diagnosticsOmitted: number;
  /** Null when nothing in the output looked like a test result. */
  tests: TestCounts | null;
}

export type OutputEvent = { type: "line"; stream: OutputStream; text: string } | { type: "diagnostic"; diagnostic: Diagnostic } | { type: "tests"; tests: TestCounts };
export type OutputStream = "stdout" | "stderr";

const TEST_FAILED = "Test failed";
const MAX_DIAGNOSTICS = 100;
/** Minified output can be one endless line. */
const MAX_LINE_CHARS = 4_000;
const MAX_MESSAGE_CHARS = 500;

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

const PATH = String.raw`(?:[A-Za-z]:)?[^\s:()'"]+\.[A-Za-z]{1,5}`;
/** `src/a.ts(3,5): error TS2322: …` */
const TSC = new RegExp(String.raw`^(${PATH})\((\d+),(\d+)\): (error|warning) (TS\d+): (.+)$`);
/** `src/a.ts:3:5 - error TS2322: …`, `a.c:3:5: error: …`, `a.go:3:5: …`, `a.py:3: error: …` */
const COLON = new RegExp(String.raw`^(${PATH}):(\d+)(?::(\d+))?(?::| -) (?:(error|warning)(?: (TS\d+))?: )?(.+)$`);
/** rustc: `error[E0425]: …`, and the place on a following line. */
const RUSTC = /^(error|warning)(?:\[([A-Z]\d+)\])?: (.+)$/;
const RUSTC_PLACE = /^\s*--> (.+):(\d+):(\d+)$/;
/** eslint: the file on its own line, then `  3:5  error  …  rule`. */
const ESLINT_FILE = /^(\/?[^\s:]+\.[A-Za-z]{1,5})$/;
const ESLINT = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.+?)(?:\s{2,}(\S+))?$/;

const PANIC = /panicked at (.+):(\d+):(\d+):?$/;
/** node names the place in its closing list, right before the test. */
const NODE_PLACE = /^test at (.+):(\d+):(\d+)$/;

/** One finished test each. */
const TEST_LINES: [RegExp, keyof TestCounts][] = [
  [/^test (.+) \.\.\. ok$/, "passed"],
  [/^test (.+) \.\.\. FAILED$/, "failed"],
  [/^test (.+) \.\.\. ignored/, "skipped"],
  [/^\s*✔ (.+?)(?: \([\d.]+ms\))?$/, "passed"],
  // Not the heading of node's list of failures, nor the totals of eslint.
  [/^\s*✖ (?!failing tests:$|\d+ problems? \()(.+?)(?: \([\d.]+ms\))?$/, "failed"],
  [/^\s*﹣ (.+?)(?: \([\d.]+ms\))?(?: # .*)?$/, "skipped"],
  [/^\s*(?:ok) \d+ - (.+)$/, "passed"],
  [/^\s*(?:not ok) \d+ - (.+)$/, "failed"],
  [/^(\S+::\S+) PASSED/, "passed"],
  [/^(\S+::\S+) FAILED/, "failed"],
  [/^FAILED (\S+::\S+)/, "failed"],
  [/^(\S+::\S+) SKIPPED/, "skipped"],
  [/^\s*✓ (.+)$/, "passed"],
  [/^\s*× (.+)$/, "failed"],
];

/** Totals that a runner prints itself. They replace what was counted. */
const TOTALS: { line: RegExp; name: "cargo" | "node" | "pytest" | "vitest" }[] = [
  { line: /^test result: .*?(\d+) passed; (\d+) failed; (\d+) ignored/, name: "cargo" },
  { line: /^(?:ℹ|#) (pass|fail|skipped) (\d+)$/, name: "node" },
  { line: /^=+ (.*(?:passed|failed|skipped|error).*) in [\d.]+s.* =+$/, name: "pytest" },
  { line: /^\s*Tests:?\s+(.*(?:passed|failed).*)$/, name: "vitest" },
];

const number = (text: string, word: string) => Number(new RegExp(String.raw`(\d+) ${word}`).exec(text)?.[1] ?? 0);

export class OutputAnalyzer {
  private readonly rest: Record<OutputStream, string> = { stdout: "", stderr: "" };
  private readonly decoders: Record<OutputStream, TextDecoder> = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  private readonly seen = new Map<string, Diagnostic>();
  private omitted = 0;
  private counted: TestCounts = { passed: 0, failed: 0, skipped: 0 };
  private stated: TestCounts | null = null;
  private eslintFile: string | undefined;
  private nodePlace: Pick<Diagnostic, "path" | "line" | "column"> | null = null;
  /** A rustc message whose place has not been printed yet. */
  private pending: Diagnostic | null = null;

  /** Chunks may end inside a line or a character. */
  push(stream: OutputStream, data: Uint8Array | string): OutputEvent[] {
    const text = this.rest[stream] + (typeof data === "string" ? data : this.decoders[stream].decode(data, { stream: true }));
    const lines = text.split(/\r?\n/);
    this.rest[stream] = (lines.pop() ?? "").slice(0, MAX_LINE_CHARS);
    return lines.flatMap((line) => this.line(stream, line));
  }

  finish(): { events: OutputEvent[]; report: OutputReport } {
    const events = (["stdout", "stderr"] as const).flatMap((stream) => {
      const last = this.rest[stream];
      this.rest[stream] = "";
      return last ? this.line(stream, last) : [];
    });
    events.push(...this.flush());
    return { events, report: { diagnostics: [...this.seen.values()], diagnosticsOmitted: this.omitted, tests: this.tests() } };
  }

  private tests(): TestCounts | null {
    const best = this.stated ?? this.counted;
    return best.passed + best.failed + best.skipped > 0 ? { ...best } : null;
  }

  private line(stream: OutputStream, raw: string): OutputEvent[] {
    const text = raw.replace(ANSI, "").slice(0, MAX_LINE_CHARS).trimEnd();
    const events: OutputEvent[] = [{ type: "line", stream, text }];

    if (this.pending) {
      const place = RUSTC_PLACE.exec(text);
      if (place) Object.assign(this.pending, { path: place[1], line: Number(place[2]), column: Number(place[3]) });
      // Anything but the frame around the source ends the message.
      if (place || !text || RUSTC.test(text)) events.push(...this.flush());
    }

    const found = this.problem(text);
    if (found) events.push(...this.add(found));

    const before = JSON.stringify(this.tests());
    const at = NODE_PLACE.exec(text);
    if (at) this.nodePlace = { path: at[1], line: Number(at[2]), column: Number(at[3]) };
    const failed = this.count(text);
    if (failed && this.nodePlace) {
      const known = [...this.seen.values()].find((d) => d.code === failed && d.message === TEST_FAILED && !d.path);
      if (known) Object.assign(known, this.nodePlace);
      this.nodePlace = null;
      if (known) return events;
    }
    if (failed) events.push(...this.add({ severity: "error", message: TEST_FAILED, code: failed }));
    const tests = this.tests();
    if (tests && JSON.stringify(tests) !== before) events.push({ type: "tests", tests });
    return events;
  }

  private problem(text: string): Diagnostic | null {
    let m = TSC.exec(text);
    if (m) return { path: m[1], line: Number(m[2]), column: Number(m[3]), severity: m[4] as Diagnostic["severity"], code: m[5], message: m[6] };
    m = ESLINT.exec(text);
    if (m && this.eslintFile) {
      return { path: this.eslintFile, line: Number(m[1]), column: Number(m[2]), severity: m[3] as Diagnostic["severity"], message: m[4], ...(m[5] ? { code: m[5] } : {}) };
    }
    m = ESLINT_FILE.exec(text);
    if (m) {
      this.eslintFile = m[1];
      return null;
    }
    m = RUSTC.exec(text);
    if (m) {
      // `error: could not compile …` and the like only repeat what was said.
      if (/^(could not compile|aborting due to|test failed)|generated \d+ warning/.test(m[3])) return null;
      this.pending = { severity: m[1] as Diagnostic["severity"], message: m[3], ...(m[2] ? { code: m[2] } : {}) };
      return null;
    }
    m = PANIC.exec(text);
    if (m) return { path: m[1], line: Number(m[2]), column: Number(m[3]), severity: "error", message: "Panicked" };
    m = COLON.exec(text);
    // `at file.ts:3:5` in a stack trace names no problem, and neither does a
    // log line without a column or a severity.
    if (m && (m[4] || m[3])) {
      return { path: m[1], line: Number(m[2]), ...(m[3] ? { column: Number(m[3]) } : {}), severity: (m[4] ?? "error") as Diagnostic["severity"], message: m[6], ...(m[5] ? { code: m[5] } : {}) };
    }
    return null;
  }

  /** Returns the name when the line reports a failed test. */
  private count(text: string): string | null {
    for (const { line, name } of TOTALS) {
      const m = line.exec(text);
      if (!m) continue;
      const total = this.stated ?? { passed: 0, failed: 0, skipped: 0 };
      if (name === "cargo") {
        // One line for each test binary.
        this.stated = { passed: total.passed + Number(m[1]), failed: total.failed + Number(m[2]), skipped: total.skipped + Number(m[3]) };
      } else if (name === "node") {
        this.stated = { ...total, [{ pass: "passed", fail: "failed", skipped: "skipped" }[m[1]] as string]: Number(m[2]) };
      } else {
        this.stated = { passed: number(m[1], "passed"), failed: number(m[1], "failed") + number(m[1], "errors?"), skipped: number(m[1], "skipped") };
      }
      return null;
    }
    for (const [line, kind] of TEST_LINES) {
      const m = line.exec(text);
      if (!m) continue;
      this.counted[kind]++;
      return kind === "failed" ? m[1].trim() : null;
    }
    return null;
  }

  private flush(): OutputEvent[] {
    const pending = this.pending;
    this.pending = null;
    return pending ? this.add(pending) : [];
  }

  /** Once per problem: node repeats its failures at the end. */
  private add(found: Diagnostic): OutputEvent[] {
    const diagnostic = { ...found, message: found.message.slice(0, MAX_MESSAGE_CHARS) };
    const key = [diagnostic.path, diagnostic.line, diagnostic.column, diagnostic.code, diagnostic.message].join("\0");
    if (this.seen.has(key)) return [];
    if (this.seen.size >= MAX_DIAGNOSTICS) {
      this.omitted++;
      return [];
    }
    this.seen.set(key, diagnostic);
    return [{ type: "diagnostic", diagnostic }];
  }
}

/** The report for output that is already complete. */
export function analyzeOutput(output: { stdout: string; stderr: string }): OutputReport {
  const analyzer = new OutputAnalyzer();
  analyzer.push("stdout", output.stdout);
  analyzer.push("stderr", output.stderr);
  return analyzer.finish().report;
}

export function describeReport(report: OutputReport): string {
  const { tests } = report;
  return [
    tests ? `Tests: ${tests.passed} passed, ${tests.failed} failed, ${tests.skipped} skipped` : "No test counts recognised",
    ...report.diagnostics.map((d) => {
      const place = d.path ? `${d.path}${d.line === undefined ? "" : `:${d.line}${d.column === undefined ? "" : `:${d.column}`}`}: ` : "";
      return `${place}${d.severity}${d.code ? ` ${d.code}` : ""}: ${d.message}`;
    }),
    ...(report.diagnosticsOmitted ? [`${report.diagnosticsOmitted} more problems are in the raw output`] : []),
  ].join("\n");
}
