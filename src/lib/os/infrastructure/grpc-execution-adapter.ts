import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve as resolvePath } from "node:path";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { workerClientOptions } from "./worker-token.ts";
import { EXECUTION_ERROR_CODES, EXECUTION_PROTOCOL_VERSION } from "../ports/execution-runtime.ts";
import type {
  ExecutionErrorCode,
  ExecutionRequest,
  ExecutionRuntimeHealth,
  ExecutionRuntimePort,
  ExecutionStatus,
  MachineResources,
  TerminalInput,
} from "../ports/execution-runtime.ts";
import type { DispositionedResult, ExecutionDisposition } from "./execution-record.ts";
import type { Json } from "../domain/types.ts";

/* ---------------------------------------------------------------------------
 * GrpcRustExecutionAdapter (Phase D Slice 9 §10/§13) — the SAME
 * ExecutionRuntimePort, spoken over gRPC to the Rust worker in runtime-rs/.
 * Callers cannot tell which adapter they hold; that is the entire point of the
 * boundary.
 *
 * The .proto in runtime-rs/proto is loaded at runtime by @grpc/proto-loader,
 * so there is exactly one contract file and no generated TypeScript to drift
 * from it — and no protoc/codegen step on the Node side.
 * ------------------------------------------------------------------------- */

export const DEFAULT_RUST_RUNTIME_ADDRESS = "127.0.0.1:50151";
const DEFAULT_TIMEOUT_MS = 30_000;
/** Extra headroom on the gRPC deadline beyond the execution timeout, so the
 *  server's own TIMED_OUT answer wins the race and the caller gets a typed
 *  result rather than a transport DEADLINE_EXCEEDED. */
const DEADLINE_SLACK_MS = 5_000;
/** How long the worker lets heavy work wait for room before the time limit of
 *  the work itself begins (`LONGEST_WAIT` in runtime-rs/src/execution.rs). */
const QUEUE_MS = 600_000;
/** What may wait there: programs, and the first look at a repository. */
const WAITS = new Set(["process.exec", "environment.prepare", "code.query"]);

const HERE = dirname(fileURLToPath(import.meta.url));
/** A build has a copy beside this module (scripts/copy-pglite-assets.mjs). */
const PROTO_PATH = [resolvePath(HERE, "execution.proto"), resolvePath(HERE, "../../../../runtime-rs/proto/execution.proto")].find((path, i) => i === 1 || existsSync(path))!;

/* --- proto wire shapes (mirrors execution.proto exactly) --------------- */

interface WireError {
  code: string;
  message: string;
}

interface WireExecuteResponse {
  executionId: string;
  status: string | number;
  outputJson: string;
  error?: WireError | null;
  metrics?: { durationMs: string | number; queuedMs?: string | number } | null;
  disposition?: string | number | null;
}

interface WireHealthResponse {
  ready: boolean;
  activeExecutions: number;
  capacity: number;
  version: string;
  protocolVersion: number;
  capabilities: string[];
  executionStoreReady?: boolean;
  resources?: Record<string, string | number> | null;
}

interface ExecutionRuntimeClient extends grpc.Client {
  Execute(req: Record<string, unknown>, options: grpc.CallOptions, cb: grpc.requestCallback<WireExecuteResponse>): void;
  Cancel(req: Record<string, unknown>, options: grpc.CallOptions, cb: grpc.requestCallback<{ cancelled: boolean }>): void;
  Health(req: Record<string, unknown>, options: grpc.CallOptions, cb: grpc.requestCallback<WireHealthResponse>): void;
  Input(req: Record<string, unknown>, options: grpc.CallOptions, cb: grpc.requestCallback<{ accepted: boolean }>): void;
  Watch(req: Record<string, unknown>, options: grpc.CallOptions): grpc.ClientReadableStream<{ source: string; data: Uint8Array; droppedBytes: string }>;
}

/** How long the rest of the output may take after the result has arrived. */
const OUTPUT_TAIL_MS = 1_000;

type ClientCtor = new (address: string, credentials: grpc.ChannelCredentials, options?: Partial<grpc.ClientOptions>) => ExecutionRuntimeClient;

let cachedCtor: ClientCtor | null = null;

/** Loads the shared .proto once per process. Enum values come back as their
 *  string names (`EXECUTION_STATUS_SUCCEEDED`), which is what `toStatus` below
 *  expects — a numeric-enum config would silently change that mapping. */
function loadClientCtor(): ClientCtor {
  if (cachedCtor) return cachedCtor;
  const definition = protoLoader.loadSync(PROTO_PATH, {
    keepCase: false,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const pkg = grpc.loadPackageDefinition(definition) as unknown as {
    companyos: { execution: { v1: { ExecutionRuntime: ClientCtor } } };
  };
  cachedCtor = pkg.companyos.execution.v1.ExecutionRuntime;
  return cachedCtor;
}

export interface GrpcExecutionAdapterOptions {
  address?: string;
  /** Verify the worker's protocol version and capability list before the
   *  first Execute (§44/§62). Cached after one successful probe — a mismatch
   *  is refused every time, never retried into acceptance. */
  verifyOnFirstUse?: boolean;
}

export class GrpcRustExecutionAdapter implements ExecutionRuntimePort {
  readonly id = "rust-grpc";
  private readonly address: string;
  private readonly verifyOnFirstUse: boolean;
  private client: ExecutionRuntimeClient | null = null;
  private verified = false;

  constructor(options: GrpcExecutionAdapterOptions = {}) {
    this.address = options.address ?? process.env.EXECUTION_RUNTIME_ADDRESS ?? DEFAULT_RUST_RUNTIME_ADDRESS;
    this.verifyOnFirstUse = options.verifyOnFirstUse ?? true;
  }

  private getClient(): ExecutionRuntimeClient {
    if (!this.client) {
      const Ctor = loadClientCtor();
      this.client = new Ctor(this.address, grpc.credentials.createInsecure(), workerClientOptions(this.address));
    }
    return this.client;
  }

  /** Releases the channel. Callers that create a short-lived adapter (tests,
   *  one-shot scripts) must call this or the process keeps a live socket. */
  close(): void {
    this.client?.close();
    this.client = null;
    this.verified = false;
  }

  async health(): Promise<ExecutionRuntimeHealth> {
    const wire = await this.call<WireHealthResponse>("Health", { protocolVersion: 0 }, 5_000);
    return {
      ready: Boolean(wire.ready),
      activeExecutions: Number(wire.activeExecutions ?? 0),
      capacity: Number(wire.capacity ?? 0),
      version: String(wire.version ?? ""),
      protocolVersion: Number(wire.protocolVersion ?? 0),
      capabilities: wire.capabilities ?? [],
      executionStoreReady: Boolean(wire.executionStoreReady),
      resources: wire.resources ? (Object.fromEntries(Object.entries(wire.resources).map(([name, value]) => [name, Number(value)])) as unknown as MachineResources) : null,
    };
  }

  async cancel(executionId: string): Promise<void> {
    // A cancel that cannot reach the worker is not an error worth throwing at
    // the caller: the execution it targets is already unreachable, and the
    // Execute call itself will surface PROVIDER_UNAVAILABLE.
    await this.call<{ cancelled: boolean }>("Cancel", { protocolVersion: EXECUTION_PROTOCOL_VERSION, executionId }, 5_000).catch(() => undefined);
  }

  async execute(request: ExecutionRequest): Promise<DispositionedResult> {
    const startedAt = Date.now();

    if (this.verifyOnFirstUse && !this.verified) {
      const check = await this.verify(request);
      if (check) return { ...check, metrics: { durationMs: Date.now() - startedAt } };
    }

    const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const patienceMs = timeoutMs + DEADLINE_SLACK_MS + (WAITS.has(request.kind) ? QUEUE_MS : 0);
    const watch = request.onOutput ? this.follow(request.executionId, request.onOutput, patienceMs) : null;
    let ran = false;
    try {
      const wire = await this.call<WireExecuteResponse>(
        "Execute",
        {
          protocolVersion: EXECUTION_PROTOCOL_VERSION,
          executionId: request.executionId,
          kind: request.kind,
          workspaceId: request.workspaceId ?? "",
          payloadJson: JSON.stringify(request.payload ?? {}),
          timeoutMs,
          metadata: {
            agentRunId: request.metadata?.agentRunId ?? "",
            toolExecutionId: request.metadata?.toolExecutionId ?? "",
            backgroundJobId: request.metadata?.backgroundJobId ?? "",
            priority: request.metadata?.priority ?? 0,
            owner: request.metadata?.owner ?? "",
          },
        },
        patienceMs,
      );

      ran = toDisposition(wire.disposition) === "NEW";
      const status = toStatus(wire.status);
      const output = wire.outputJson ? (JSON.parse(wire.outputJson) as Record<string, Json>) : undefined;
      return {
        executionId: wire.executionId || request.executionId,
        status,
        ...(output ? { output } : {}),
        ...(wire.error?.code ? { error: { code: toErrorCode(wire.error.code), message: wire.error.message } } : {}),
        metrics: { durationMs: Number(wire.metrics?.durationMs ?? Date.now() - startedAt), queuedMs: Number(wire.metrics?.queuedMs ?? 0) },
        disposition: toDisposition(wire.disposition),
      };
    } catch (err) {
      // Transport failure is NOT silently retried here and NOT silently
      // fallen back to the local adapter (§34/§43): it becomes a typed,
      // retry-classifiable result the control plane owns the response to.
      //
      // The disposition is UNKNOWN_OUTCOME, deliberately (Slice 10 §33). A
      // lost response is the exact case idempotency exists for: the worker may
      // well have executed and persisted a terminal record that this caller
      // never saw. Calling that "REFUSED" would assert nothing ran, which is
      // precisely the false claim that leads to a duplicate effect. The
      // recovery is to re-send the SAME executionId, which then replays.
      return {
        executionId: request.executionId,
        status: "FAILED",
        error: { code: transportErrorCode(err), message: transportMessage(err, this.address) },
        metrics: { durationMs: Date.now() - startedAt },
        disposition: "UNKNOWN_OUTCOME",
      };
    } finally {
      // Only a process that ran in this call has output still on its way.
      await watch?.stop(ran ? OUTPUT_TAIL_MS : 0);
    }
  }

  async input(executionId: string, input: TerminalInput): Promise<boolean> {
    const wire = await this.call<{ accepted: boolean }>("Input", { protocolVersion: EXECUTION_PROTOCOL_VERSION, executionId, data: input.data ?? new Uint8Array(), cols: input.size?.cols ?? 0, rows: input.size?.rows ?? 0 }, 5_000);
    return wire.accepted;
  }

  async watch(executionId: string, onOutput: NonNullable<ExecutionRequest["onOutput"]>, timeoutMs: number): Promise<void> {
    await this.follow(executionId, onOutput, timeoutMs).ended;
  }

  /** Live output beside Execute. Its failure is never the execution's failure,
   *  and a worker without this RPC simply sends nothing. */
  private follow(executionId: string, onOutput: NonNullable<ExecutionRequest["onOutput"]>, deadlineMs: number) {
    const stream = this.getClient().Watch(
      { protocolVersion: EXECUTION_PROTOCOL_VERSION, executionId },
      { deadline: new Date(Date.now() + deadlineMs) },
    );
    const ended = new Promise<void>((done) => {
      stream.on("error", () => done());
      stream.on("end", () => done());
    });
    stream.on("data", (chunk) =>
      onOutput({ stream: chunk.source === "OUTPUT_SOURCE_STDERR" ? "stderr" : "stdout", data: chunk.data, droppedBytes: Number(chunk.droppedBytes) }),
    );
    return {
      ended,
      stop: async (graceMs: number) => {
        const timer = setTimeout(() => stream.cancel(), graceMs);
        await ended;
        clearTimeout(timer);
      },
    };
  }

  /** Capability + protocol verification (§44/§62). Returns a failure result
   *  when the worker cannot serve this request, or null when it can. */
  private async verify(request: ExecutionRequest): Promise<DispositionedResult | null> {
    let health: ExecutionRuntimeHealth;
    try {
      health = await this.health();
    } catch (err) {
      // A Health probe that never reached the worker cannot have executed
      // anything, so REFUSED is accurate here — unlike the Execute path above.
      return {
        executionId: request.executionId,
        status: "FAILED",
        error: { code: transportErrorCode(err), message: transportMessage(err, this.address) },
        disposition: "REFUSED",
      };
    }

    if (health.protocolVersion !== EXECUTION_PROTOCOL_VERSION) {
      return {
        executionId: request.executionId,
        status: "FAILED",
        error: {
          code: "PROTOCOL_VERSION_MISMATCH",
          message: `Worker speaks protocol v${health.protocolVersion}, control plane expects v${EXECUTION_PROTOCOL_VERSION}.`,
        },
        disposition: "REFUSED",
      };
    }
    if (!health.capabilities.includes(request.kind)) {
      return {
        executionId: request.executionId,
        status: "FAILED",
        error: {
          code: "UNSUPPORTED_CAPABILITY",
          message: `Worker at ${this.address} does not serve ${request.kind}; it serves: ${health.capabilities.join(", ") || "(none)"}.`,
        },
        disposition: "REFUSED",
      };
    }
    // A worker whose execution store is not writable cannot deduplicate. It
    // already refuses every Execute; checking here turns that into one clear
    // message instead of a per-request store error (§46).
    if (health.executionStoreReady === false) {
      return {
        executionId: request.executionId,
        status: "FAILED",
        error: {
          code: "EXECUTION_STORE_UNAVAILABLE",
          message: `Worker at ${this.address} reports its execution-record store is not ready; refusing to dispatch unprotected work.`,
        },
        disposition: "REFUSED",
      };
    }
    this.verified = true;
    return null;
  }

  private call<T>(method: "Execute" | "Cancel" | "Health" | "Input", payload: Record<string, unknown>, deadlineMs: number): Promise<T> {
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const options: grpc.CallOptions = { deadline: new Date(Date.now() + deadlineMs) };
      this.getClient()[method](payload, options, (err: grpc.ServiceError | null, response?: unknown) => {
        if (err) rejectPromise(err);
        else resolvePromise(response as T);
      });
    });
  }
}

/* --- wire → domain mapping -------------------------------------------- */

function toStatus(value: string | number): ExecutionStatus {
  switch (String(value)) {
    case "EXECUTION_STATUS_SUCCEEDED":
    case "1":
      return "SUCCEEDED";
    case "EXECUTION_STATUS_CANCELLED":
    case "3":
      return "CANCELLED";
    case "EXECUTION_STATUS_TIMED_OUT":
    case "4":
      return "TIMED_OUT";
    default:
      return "FAILED";
  }
}

const KNOWN_CODES = new Set<string>(EXECUTION_ERROR_CODES);

/** Maps the wire disposition (Slice 10 §26) to the domain value.
 *
 *  An UNSPECIFIED/absent value means the worker predates this field. That is
 *  reported as `UNKNOWN_OUTCOME`, NOT as `NEW`: a server that cannot tell us
 *  whether it deduplicated must not be assumed to have executed exactly once.
 *  Defaulting to `NEW` would be the single most dangerous shortcut available
 *  here, since it would make an unprotected worker indistinguishable from a
 *  protected one. */
function toDisposition(value: string | number | null | undefined): ExecutionDisposition {
  switch (String(value ?? "")) {
    case "EXECUTION_DISPOSITION_NEW":
    case "1":
      return "NEW";
    case "EXECUTION_DISPOSITION_REPLAYED":
    case "2":
      return "REPLAYED";
    case "EXECUTION_DISPOSITION_IN_PROGRESS":
    case "3":
      return "IN_PROGRESS";
    case "EXECUTION_DISPOSITION_UNKNOWN_OUTCOME":
    case "4":
      return "UNKNOWN_OUTCOME";
    case "EXECUTION_DISPOSITION_REFUSED":
    case "5":
      return "REFUSED";
    default:
      return "UNKNOWN_OUTCOME";
  }
}

/** An unrecognized code from a worker is INTERNAL, never passed through — the
 *  control plane's retry classification is exhaustive over known codes only. */
function toErrorCode(code: string): ExecutionErrorCode {
  return (KNOWN_CODES.has(code) ? code : "INTERNAL") as ExecutionErrorCode;
}

/** Maps gRPC transport status into the existing execution error codes (§33).
 *  UNAVAILABLE (worker down/refused) is the retryable one; a deadline the
 *  client itself blew is a genuine timeout. */
export function transportErrorCode(err: unknown): ExecutionErrorCode {
  const code = (err as grpc.ServiceError | undefined)?.code;
  if (code === grpc.status.UNAVAILABLE) return "PROVIDER_UNAVAILABLE";
  if (code === grpc.status.DEADLINE_EXCEEDED) return "TIMED_OUT";
  if (code === grpc.status.CANCELLED) return "CANCELLED";
  if (code === grpc.status.FAILED_PRECONDITION) return "PROTOCOL_VERSION_MISMATCH";
  if (code === grpc.status.UNIMPLEMENTED) return "UNSUPPORTED_CAPABILITY";
  if (code === grpc.status.INVALID_ARGUMENT) return "INVALID_INPUT";
  return "PROVIDER_UNAVAILABLE";
}

function transportMessage(err: unknown, address: string): string {
  const detail = err instanceof Error ? err.message : String(err);
  return `Execution runtime at ${address}: ${detail}`;
}
