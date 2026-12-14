import type { ToolRegistryPort } from "../domain/runtime-types.ts";

/** Real tool adapter registry — currently empty. No sandbox/shell/filesystem
 *  execution backend exists in this deployment yet, so registering an
 *  adapter here would mean simulating tool output against fabricated data,
 *  which this app does not do. A ToolExecution requested against an
 *  unregistered tool id fails honestly with TOOL_NOT_FOUND (an existing,
 *  real ToolExecutionRuntime code path) rather than returning fake results.
 *  Add a real adapter here (e.g. backed by an actual sandbox/process
 *  execution service) when one exists. */
export const runtimeToolRegistry: ToolRegistryPort = {
  getAdapter() {
    return null;
  },
};
