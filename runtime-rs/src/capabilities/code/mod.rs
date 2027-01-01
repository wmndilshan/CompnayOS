//! `code.query`: read-only code intelligence over one authorized workspace.
//!
//! PURE: it spawns nothing and writes nothing inside the workspace. The index it
//! keeps is a disposable cache beside the execution store.
//!
//! Every answer is synced to the files on disk first and carries that sync's
//! report, so a caller never receives results for content that has changed.

pub mod bind;
pub mod compiler;
pub mod edit;
pub mod embed;
pub mod environment;
pub mod index;
pub mod parse;
pub mod query;
pub mod resolve;
pub mod semantic;
pub mod watch;

#[cfg(test)]
mod tests;

use std::sync::Arc;

use super::types::{
    Capability, CapabilityContext, CapabilityDescriptor, CapabilityError, CapabilityResult,
    IdempotencyClass, StopReason,
};
use crate::capabilities::git::worktree::{validate_worktree_id, WORKTREE_ROOT_WORKSPACE_ID};
use index::CodeIndex;

pub struct CodeQuery {
    index: Arc<CodeIndex>,
    /// `None`: no TypeScript was configured, or programs cannot run here.
    compilers: Option<Arc<compiler::Compilers>>,
    /// What this worker can run and how it confines it, fixed at startup.
    execution: serde_json::Value,
    /// Repositories this worker has read since it started.
    known: std::sync::Mutex<std::collections::HashSet<std::path::PathBuf>>,
}

impl CodeQuery {
    pub fn new(
        index: CodeIndex,
        execution: serde_json::Value,
        compilers: Option<compiler::Compilers>,
    ) -> Self {
        Self {
            compilers: compilers.map(Arc::new),
            execution,
            index: Arc::new(index),
            known: Default::default(),
        }
    }
}

/// The one directory this query may see.
///
/// Every agent's worktree lives under ONE registered root, so a query against
/// that root without naming a worktree would read all of them: refused.
fn root_for(
    ctx: &CapabilityContext,
    worktree: Option<&serde_json::Value>,
) -> Result<std::path::PathBuf, CapabilityError> {
    let root = ctx.workspaces.resolve_root(&ctx.workspace_id)?;
    let shared = ctx.workspace_id == WORKTREE_ROOT_WORKSPACE_ID;
    match worktree {
        None if !shared => Ok(root),
        Some(serde_json::Value::String(id)) if shared => {
            validate_worktree_id(id)?;
            let path = root.join(id);
            // `symlink_metadata`: a link in the root is not a worktree.
            if !path.symlink_metadata().is_ok_and(|m| m.is_dir()) {
                return Err(CapabilityError::invalid_path("no such worktree"));
            }
            Ok(path)
        }
        _ => Err(CapabilityError::invalid_input(
            "worktreeId is required for the worktree root and refused elsewhere",
        )),
    }
}

#[tonic::async_trait]
impl Capability for CodeQuery {
    fn descriptor(&self) -> CapabilityDescriptor {
        CapabilityDescriptor {
            id: "code.query",
            version: 1,
            execution_class: IdempotencyClass::Pure,
            description: "Symbols, references, search, context and impact for one workspace.",
            test_seam: false,
        }
    }

    /// The first look at a repository reads and indexes all of it. That waits for
    /// room like any other heavy work; what comes after is small.
    fn demand(
        &self,
        input: &serde_json::Value,
        workspace: &str,
        workspaces: &crate::workspace::WorkspaceRegistry,
    ) -> Option<crate::admission::Demand> {
        let root = workspaces.root(workspace)?;
        let worktree = input.get("worktreeId").and_then(|id| id.as_str());
        let place = worktree.map_or_else(|| root.to_path_buf(), |id| root.join(id));
        let repository = compiler::repository_of(&place);
        let known = self.known.lock().unwrap_or_else(|e| e.into_inner());
        (!known.contains(&repository)).then(|| crate::admission::Demand {
            kind: format!("index {}", repository.display()),
            memory_limit: 768 << 20,
            background: false,
            set_aside: 0,
        })
    }

    async fn execute(
        &self,
        ctx: &CapabilityContext,
        mut input: serde_json::Value,
    ) -> CapabilityResult {
        let worktree = input
            .as_object_mut()
            .and_then(|fields| fields.remove("worktreeId"));
        let query: query::Query = serde_json::from_value(input).map_err(|e| {
            CapabilityError::invalid_input(format!("invalid code.query input: {e}"))
        })?;
        query.validate().map_err(CapabilityError::invalid_input)?;
        let root = root_for(ctx, worktree.as_ref())?;
        let repository = compiler::repository_of(&root);
        let index = self.index.clone();
        let compilers = self.compilers.clone();
        let execution =
            matches!(query, query::Query::Environment {}).then(|| self.execution.clone());
        let (cancel, deadline) = (ctx.cancel.clone(), ctx.deadline);
        // The closure outlives a timed-out future, so it watches the clock itself.
        let stop = move || cancel.is_cancelled() || std::time::Instant::now() >= deadline;
        let answer = tokio::task::spawn_blocking(move || {
            let answer = query.run(&index, &root, &stop, compilers.as_deref());
            if index.walk_due(&root) {
                // Nobody waits for this one, so it only stops with the worker.
                std::thread::spawn(move || index.walk_again(&root));
            }
            answer
        })
        .await
        .map_err(|e| CapabilityError::internal(format!("code.query failed: {e}")))?;
        if answer.is_ok() {
            let mut known = self.known.lock().unwrap_or_else(|e| e.into_inner());
            known.insert(repository);
        }
        let answer = answer.map(|answer| match &execution {
            Some(execution) => environment::with_execution(answer, execution),
            None => answer,
        });
        answer.map_err(|message| match ctx.stop_reason() {
            Some(reason @ (StopReason::Cancelled | StopReason::DeadlineExceeded)) => {
                CapabilityContext::stop_error(reason)
            }
            None => CapabilityError::internal(message),
        })
    }
}
