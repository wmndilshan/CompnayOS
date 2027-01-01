import { readFileSync } from "node:fs";
import * as grpc from "@grpc/grpc-js";

/** The other half of runtime-rs/src/auth.rs: how the control plane proves to
 *  the worker that it is the control plane. Read for every call, because a
 *  restarted worker has a new token. */
function workerToken(address: string): string {
  const configured = process.env.EXECUTION_RUNTIME_TOKEN;
  if (configured) return configured;
  const port = address.slice(address.lastIndexOf(":") + 1);
  try {
    return readFileSync(`/run/user/${process.getuid?.()}/companyos/worker-${port}.token`, "utf8");
  } catch {
    return ""; // the worker answers UNAUTHENTICATED
  }
}

export function workerClientOptions(address: string): Partial<grpc.ClientOptions> {
  return {
    interceptors: [
      (options, nextCall) =>
        new grpc.InterceptingCall(nextCall(options), {
          start(metadata, listener, next) {
            metadata.set("x-companyos-token", workerToken(address));
            next(metadata, listener);
          },
        }),
    ],
  };
}
