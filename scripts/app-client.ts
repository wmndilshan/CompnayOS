/** Drives a running CompanyOS dev server the way a browser does: real sign-up,
 *  real sessions, real server functions over HTTP. Used by the checks that must
 *  not be answered by calling code directly. */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const start = createRequire(require.resolve("@tanstack/react-start/package.json"));
const { fromCrossJSON, toJSONAsync } = start("seroval") as typeof import("seroval");
const { defaultSerovalPlugins } = (await import(pathToFileURL(start.resolve("@tanstack/router-core")).href)) as { defaultSerovalPlugins: [] };

export type Result = { ok: true; value: any } | { ok: false; status: number; message: string };

export class AppClient {
  readonly base: string;
  readonly functions: ReadonlyMap<string, { id: string; method: string }>;
  private constructor(base: string, functions: Map<string, { id: string; method: string }>) {
    this.base = base;
    this.functions = functions;
  }

  /** Reads the function ids from the module that the server gives to browsers. */
  static async connect(base: string): Promise<AppClient> {
    const source = await (await fetch(`${base}/src/lib/os/transport/fns.ts`)).text();
    const functions = new Map<string, { id: string; method: string }>();
    for (const [, id] of source.matchAll(/createClientRpc\("([^"]+)"\)/g)) {
      const name = (JSON.parse(Buffer.from(id, "base64url").toString()) as { export: string }).export.replace(/_createServerFn_handler$/, "");
      functions.set(name, { id, method: name.startsWith("get") ? "GET" : "POST" });
    }
    if (!functions.size) throw new Error("No server functions found.");
    return new AppClient(base, functions);
  }

  async call(name: string, data?: unknown, options: { token?: string; context?: unknown; headers?: Record<string, string> } = {}): Promise<Result> {
    const fn = this.functions.get(name);
    if (!fn) throw new Error(`No server function ${name}`);
    const payload = JSON.stringify(await toJSONAsync({ ...(data === undefined ? {} : { data }), ...(options.context ? { context: options.context } : {}) }));
    const url = new URL(`/_serverFn/${fn.id}`, this.base);
    if (fn.method === "GET") url.searchParams.set("payload", payload);
    const response = await fetch(url, {
      method: fn.method,
      headers: { connection: "close", "x-tsr-serverFn": "true", accept: "application/json", "sec-fetch-site": "same-origin", origin: this.base, ...(fn.method === "POST" ? { "content-type": "application/json" } : {}), ...(options.token ? { authorization: `Bearer ${options.token}` } : {}), ...options.headers },
      ...(fn.method === "POST" ? { body: payload } : {}),
    });
    const text = await response.text();
    let body: { result?: unknown; error?: { message?: string } } | undefined;
    try {
      body = fromCrossJSON(JSON.parse(text), { refs: new Map(), plugins: defaultSerovalPlugins }) as typeof body;
    } catch {
      return { ok: false, status: response.status, message: text.slice(0, 300) };
    }
    const error = body?.error ?? (body instanceof Error ? body : undefined);
    if (error || !response.ok) return { ok: false, status: response.status, message: String(error?.message ?? text.slice(0, 300)) };
    return { ok: true, value: body?.result };
  }

  /** Like `call`, for steps that must work. */
  async must(name: string, data?: unknown, token?: string): Promise<any> {
    const result = await this.call(name, data, { token });
    if (!result.ok) throw new Error(`${name}: ${result.status} ${result.message}`);
    return result.value;
  }

  async auth(path: string, body: unknown, token?: string): Promise<{ status: number; token: string | null; body: unknown }> {
    const response = await fetch(`${this.base}/api/auth/${path}`, { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:8080", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    return { status: response.status, token: response.headers.get("set-auth-token"), body: await response.json().catch(() => null) };
  }

  private readonly emails = new Map<string, string>();
  async signUp(name: string): Promise<string> {
    const email = `${name.toLowerCase()}-${Date.now()}@example.test`;
    const result = await this.auth("sign-up/email", { name, email, password: "correct horse battery" });
    if (!result.token) throw new Error(`Sign-up failed: ${result.status} ${JSON.stringify(result.body)}`);
    this.emails.set(name, email);
    return result.token;
  }
  async signIn(name: string): Promise<string> {
    const result = await this.auth("sign-in/email", { email: this.emails.get(name), password: "correct horse battery" });
    if (!result.token) throw new Error(`Sign-in failed: ${result.status} ${JSON.stringify(result.body)}`);
    return result.token;
  }
}

/** Starts a dev server of its own, on its own in-memory database. */
export async function startApp(port: number, env: Record<string, string> = {}, log = "/dev/null"): Promise<{ base: string; child: ChildProcess; stop: () => Promise<void> }> {
  const out = openSync(log, "a");
  const child = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "dev", "--host", "127.0.0.1", "--port", String(port), "--strictPort"], { env: { ...process.env, DATABASE_URL: "", COMPANYOS_CREDENTIAL_KEY: randomBytes(32).toString("hex"), ...env }, stdio: ["ignore", out, out] });
  closeSync(out);
  const base = `http://127.0.0.1:${port}`;
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  };
  for (let i = 0; i < 180; i++) {
    if (child.exitCode !== null) throw new Error(`The dev server exited with ${child.exitCode}.`);
    if (await fetch(`${base}/api/auth/get-session`).then((r) => r.ok, () => false)) return { base, child, stop };
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  await stop();
  throw new Error("The dev server did not become ready.");
}
