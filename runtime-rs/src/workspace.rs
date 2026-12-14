//! Workspace boundary (§27/§28).
//!
//! The worker never accepts an absolute path from a caller. It resolves a
//! logical `workspace_id` against a registry of roots supplied at startup,
//! joins the requested relative path to that root, canonicalizes it (symlinks
//! included), and re-verifies containment. Both halves run: the lexical check
//! refuses `../` without touching the filesystem, and the canonical check
//! catches an in-workspace symlink aimed outside.
//!
//! This mirrors `src/lib/os/runtime/execution-workspace.ts` deliberately — the
//! two implementations are meant to be readable side by side.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

use crate::errors::{ErrorCode, ExecutionError};

#[derive(Debug, Default, Clone)]
pub struct WorkspaceRegistry {
    roots: HashMap<String, PathBuf>,
}

impl WorkspaceRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers an authorized root. The path is canonicalized once here so
    /// every later containment test compares real paths against a real root.
    pub fn register(
        &mut self,
        workspace_id: impl Into<String>,
        root: impl AsRef<Path>,
    ) -> Result<(), ExecutionError> {
        let root = root.as_ref();
        if !root.is_absolute() {
            return Err(ExecutionError::invalid_input(format!(
                "workspace root must be absolute: {}",
                root.display()
            )));
        }
        let canonical = root.canonicalize().map_err(|e| {
            ExecutionError::invalid_input(format!("workspace root is unreadable: {e}"))
        })?;
        self.roots.insert(workspace_id.into(), canonical);
        Ok(())
    }

    pub fn root(&self, workspace_id: &str) -> Option<&Path> {
        self.roots.get(workspace_id).map(|p| p.as_path())
    }

    /// The authorized root for a workspace, or a typed refusal. An unknown id
    /// is never defaulted to cwd.
    pub fn resolve_root(&self, workspace_id: &str) -> Result<PathBuf, ExecutionError> {
        self.root(workspace_id)
            .map(Path::to_path_buf)
            .ok_or_else(|| {
                ExecutionError::new(
                    ErrorCode::WorkspaceNotFound,
                    format!("unknown workspaceId: {workspace_id}"),
                )
            })
    }

    pub fn ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.roots.keys().cloned().collect();
        ids.sort();
        ids
    }

    /// Resolves one workspace-relative path to a real, contained absolute
    /// path. Every failure mode is an `INVALID_PATH`/`WORKSPACE_NOT_FOUND`
    /// refusal — there is no code path that returns an unverified path.
    pub fn resolve_file(
        &self,
        workspace_id: &str,
        relative: &str,
    ) -> Result<PathBuf, ExecutionError> {
        let root = self.root(workspace_id).ok_or_else(|| {
            ExecutionError::new(
                ErrorCode::WorkspaceNotFound,
                format!("unknown workspaceId: {workspace_id}"),
            )
        })?;

        let lexical = resolve_within(root, relative)?;

        // Canonicalize: a symlink inside the workspace pointing outside it is
        // exactly what the lexical check alone cannot see.
        let real = lexical.canonicalize().map_err(|_| {
            ExecutionError::invalid_path(format!(
                "path is not a readable file inside the workspace: {relative}"
            ))
        })?;
        if !real.starts_with(root) {
            return Err(ExecutionError::invalid_path(format!(
                "path escapes the workspace root: {relative}"
            )));
        }
        if !real.is_file() {
            return Err(ExecutionError::invalid_path(format!(
                "not a regular file: {relative}"
            )));
        }
        Ok(real)
    }
}

/// Lexical containment: rejects empty paths, NUL bytes, absolute paths, and
/// any `..` that would climb above the root — before any filesystem access.
pub fn resolve_within(root: &Path, relative: &str) -> Result<PathBuf, ExecutionError> {
    if relative.is_empty() {
        return Err(ExecutionError::invalid_path("empty path"));
    }
    if relative.contains('\0') {
        return Err(ExecutionError::invalid_path("path contains a NUL byte"));
    }
    let candidate = Path::new(relative);
    if candidate.is_absolute() {
        return Err(ExecutionError::invalid_path(format!(
            "absolute paths are not accepted: {relative}"
        )));
    }

    // Fold the components manually rather than trusting string manipulation:
    // `a/../../b` must be caught by depth, not by a substring search for "..".
    let mut stack: Vec<&std::ffi::OsStr> = Vec::new();
    for component in candidate.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => stack.push(part),
            Component::ParentDir => {
                if stack.pop().is_none() {
                    return Err(ExecutionError::invalid_path(format!(
                        "path escapes the workspace root: {relative}"
                    )));
                }
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(ExecutionError::invalid_path(format!(
                    "absolute paths are not accepted: {relative}"
                )));
            }
        }
    }

    let mut out = root.to_path_buf();
    for part in stack {
        out.push(part);
    }
    Ok(out)
}

/// Resolves a path that may not exist yet, for a capability that creates a
/// file. Same two-stage rule as `resolve_file`, except the canonical stage
/// runs against the *parent* directory (a non-existent leaf cannot be
/// canonicalized) and the leaf name is re-joined afterwards. A symlinked
/// parent aiming outside the workspace is still caught, and the leaf itself is
/// re-checked when it does already exist, so an existing symlink cannot be
/// used as a write-through to somewhere else.
pub fn resolve_writable_path(root: &Path, relative: &str) -> Result<PathBuf, ExecutionError> {
    let lexical = resolve_within(root, relative)?;
    let parent = lexical
        .parent()
        .ok_or_else(|| ExecutionError::invalid_path(format!("path has no parent: {relative}")))?;
    let name = lexical.file_name().ok_or_else(|| {
        ExecutionError::invalid_path(format!("path has no file name: {relative}"))
    })?;

    let real_parent = parent.canonicalize().map_err(|_| {
        ExecutionError::invalid_path(format!(
            "parent directory is not inside the workspace: {relative}"
        ))
    })?;
    if !real_parent.starts_with(root) {
        return Err(ExecutionError::invalid_path(format!(
            "path escapes the workspace root: {relative}"
        )));
    }

    let target = real_parent.join(name);
    if target.exists() {
        let real = target
            .canonicalize()
            .map_err(|e| ExecutionError::invalid_path(format!("cannot resolve {relative}: {e}")))?;
        if !real.starts_with(root) {
            return Err(ExecutionError::invalid_path(format!(
                "path escapes the workspace root: {relative}"
            )));
        }
        return Ok(real);
    }
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn writable_path_accepts_a_file_that_does_not_exist_yet() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().canonicalize().unwrap();
        let out = resolve_writable_path(&root, "counter.txt").unwrap();
        assert_eq!(out, root.join("counter.txt"));
        assert!(!out.exists());
    }

    #[test]
    fn writable_path_rejects_traversal() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().canonicalize().unwrap();
        assert_eq!(
            resolve_writable_path(&root, "../escape.txt")
                .unwrap_err()
                .code,
            ErrorCode::InvalidPath
        );
    }

    #[test]
    fn writable_path_rejects_a_symlinked_parent_aimed_outside() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().join("ws");
        let outside = base.path().join("outside");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&outside).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
        let root = root.canonicalize().unwrap();
        #[cfg(unix)]
        assert_eq!(
            resolve_writable_path(&root, "link/counter.txt")
                .unwrap_err()
                .code,
            ErrorCode::InvalidPath
        );
    }

    #[test]
    fn writable_path_rejects_an_existing_symlink_aimed_outside() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().join("ws");
        let outside = base.path().join("outside");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("target.txt"), b"x").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.join("target.txt"), root.join("counter.txt")).unwrap();
        let root = root.canonicalize().unwrap();
        #[cfg(unix)]
        assert_eq!(
            resolve_writable_path(&root, "counter.txt")
                .unwrap_err()
                .code,
            ErrorCode::InvalidPath
        );
    }

    #[test]
    fn accepts_a_plain_relative_path() {
        let out = resolve_within(Path::new("/ws"), "a/b.txt").unwrap();
        assert_eq!(out, PathBuf::from("/ws/a/b.txt"));
    }

    #[test]
    fn rejects_traversal_escape() {
        let err = resolve_within(Path::new("/ws"), "../../etc/passwd").unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidPath);
    }

    #[test]
    fn rejects_absolute_path() {
        let err = resolve_within(Path::new("/ws"), "/etc/passwd").unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidPath);
    }

    #[test]
    fn rejects_nul_byte_and_empty() {
        assert!(resolve_within(Path::new("/ws"), "a\0b").is_err());
        assert!(resolve_within(Path::new("/ws"), "").is_err());
    }

    #[test]
    fn allows_traversal_that_stays_inside() {
        let out = resolve_within(Path::new("/ws"), "a/../b.txt").unwrap();
        assert_eq!(out, PathBuf::from("/ws/b.txt"));
    }

    #[test]
    fn unknown_workspace_is_refused_not_defaulted() {
        let registry = WorkspaceRegistry::new();
        let err = registry.resolve_file("nope", "a.txt").unwrap_err();
        assert_eq!(err.code, ErrorCode::WorkspaceNotFound);
    }

    #[test]
    fn symlink_pointing_outside_is_rejected() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().join("ws");
        let outside = base.path().join("outside");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.txt"), b"nope").unwrap();
        fs::write(root.join("ok.txt"), b"fine").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.join("secret.txt"), root.join("link.txt")).unwrap();

        let mut registry = WorkspaceRegistry::new();
        registry.register("ws", &root).unwrap();

        assert!(registry.resolve_file("ws", "ok.txt").is_ok());
        #[cfg(unix)]
        {
            let err = registry.resolve_file("ws", "link.txt").unwrap_err();
            assert_eq!(err.code, ErrorCode::InvalidPath);
        }
    }

    #[test]
    fn directory_is_not_a_hashable_file() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().to_path_buf();
        fs::create_dir_all(root.join("sub")).unwrap();
        let mut registry = WorkspaceRegistry::new();
        registry.register("ws", &root).unwrap();
        let err = registry.resolve_file("ws", "sub").unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidPath);
    }
}
