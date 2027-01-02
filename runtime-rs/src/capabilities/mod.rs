//! The capability subsystem (Phase D Slice 12).
//!
//! Before this slice the runtime dispatched with a `match kind { ... }` arm
//! per capability plus a SECOND parallel const table declaring each one's
//! idempotency class. Two sources of truth for the same fact is exactly the
//! shape that drifts: a capability could be added to dispatch and forgotten in
//! the class table, or vice versa, and only a hand-written test noticed.
//!
//! Now there is one: each capability is a type implementing [`Capability`],
//! carrying its own [`CapabilityDescriptor`], registered once into a
//! [`CapabilityRegistry`] at startup. Dispatch, Health's capability list, the
//! execution-record policy and fingerprinting all read that one descriptor.
//!
//! ## What this is NOT (§5)
//!
//! It is not a plugin system. Registration is compile-time: every capability
//! is a Rust type linked into this binary, chosen in [`registry::build`].
//! Nothing is loaded from disk, no dynamic library is opened, no code arrives
//! in a payload (§82). The registry is read-only once built.
//!
//! It is also not an alternate route around governance (§83). Authorization —
//! roles, permissions, approvals, authority, tool policy — happens in the
//! TypeScript control plane before an `ExecuteRequest` exists. A capability
//! answers only "how is this already-authorized operation executed safely?".

//! ## Why the test seams are compiled into the release binary
//!
//! `test.delay` and `test.effect-counter` are NOT behind `#[cfg(test)]`, and
//! that is deliberate rather than sloppy. The guarantees they prove —
//! cancellation crossing a real gRPC wire, duplicate suppression against a
//! real external side effect — are only meaningful when proven against the
//! REAL release binary over a REAL socket, which is exactly what the
//! TypeScript integration suites do. A seam that vanished under `--release`
//! would leave those guarantees asserted only against a build nobody ships.
//!
//! Their unreachability from production is structural and stronger than a
//! compile flag: `EXECUTION_KINDS` in
//! `src/lib/os/runtime/execution-runtime.ts` does not contain
//! `test.effect-counter`, so no tool, skill, workflow, job handler or typed
//! `ExecutionRequest` can name it — the TypeScript type system refuses it
//! before a request is constructed. The only way to reach one is a
//! hand-built gRPC request in a test. They also run under exactly the same
//! containment, timeout, cancellation and durable-record rules as any
//! production capability; nothing about them is a weakened path.

// Its confined file reads need openat2.
#[cfg(target_os = "linux")]
pub mod code;
pub mod dependencies;
pub mod git;
pub mod hash_files;
pub mod process_exec;
pub mod registry;
pub mod repository_scan;
pub mod service;
pub mod test_seams;
pub mod types;

// Re-exported for the engine and service layers, which name these types
// without caring which submodule defines them.
pub use types::{tokio_util_shim, CapabilityContext, CapabilityDescriptor, IdempotencyClass};
