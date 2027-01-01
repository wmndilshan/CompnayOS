//! `code.edit`: changes files of one agent's worktree, all of them or none.
//!
//! Every changed file must be named with the hash the agent read, so an edit
//! never lands on content nobody looked at. That also makes a second run of the
//! same edit fail instead of applying twice.

use std::collections::HashSet;
use std::io::{Read, Write};
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Component, Path};

use nix::fcntl::{openat, openat2, renameat, renameat2, OFlag, OpenHow, RenameFlags, ResolveFlag};
use nix::sys::stat::{mkdirat, Mode};
use nix::unistd::{unlinkat, UnlinkatFlags};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};

use super::super::types::{
    Capability, CapabilityContext, CapabilityDescriptor, CapabilityError, CapabilityResult,
    IdempotencyClass,
};
use crate::capabilities::git::diff::is_secret_path;
use crate::capabilities::git::worktree::WORKTREE_ROOT_WORKSPACE_ID;

const MAX_FILES: usize = 500;
const MAX_FILE_BYTES: usize = 1024 * 1024;

pub fn hash_of(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    files: Vec<FileEdit>,
}

/// Exactly one of `create`, `delete` and `replacements`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileEdit {
    path: String,
    /// Required for a file that exists.
    expect_hash: Option<String>,
    create: Option<String>,
    delete: Option<bool>,
    replacements: Option<Vec<Replacement>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Replacement {
    /// Must occur exactly once, unless `line` says where it starts.
    old: String,
    new: String,
    line: Option<usize>,
}

/// One file, ready to be put in place. `before`/`after`: `None` is "no file".
struct Change {
    path: String,
    before: Option<Vec<u8>>,
    after: Option<Vec<u8>>,
    mode: u32,
}

pub struct CodeEdit {
    /// Two edits of one worktree must not interleave between check and write.
    /// shortcut: one lock for all worktrees, use one each if edits ever queue.
    one_at_a_time: std::sync::Arc<std::sync::Mutex<()>>,
}

impl CodeEdit {
    pub fn new() -> Self {
        Self {
            one_at_a_time: Default::default(),
        }
    }
}

#[tonic::async_trait]
impl Capability for CodeEdit {
    fn descriptor(&self) -> CapabilityDescriptor {
        CapabilityDescriptor {
            id: "code.edit",
            version: 1,
            execution_class: IdempotencyClass::NonIdempotent,
            description: "Creates, changes or deletes files of one agent worktree, all or none.",
            test_seam: false,
        }
    }

    async fn execute(
        &self,
        ctx: &CapabilityContext,
        mut input: serde_json::Value,
    ) -> CapabilityResult {
        // A registered repository is someone's checkout. Agents write only to
        // their own worktrees.
        if ctx.workspace_id != WORKTREE_ROOT_WORKSPACE_ID {
            return Err(CapabilityError::invalid_input(
                "code.edit works on agent worktrees only",
            ));
        }
        let worktree = input
            .as_object_mut()
            .and_then(|fields| fields.remove("worktreeId"));
        let input: Input = serde_json::from_value(input)
            .map_err(|e| CapabilityError::invalid_input(format!("invalid code.edit input: {e}")))?;
        let root = super::root_for(ctx, worktree.as_ref())?;
        let turn = self.one_at_a_time.clone();
        // Not cancellable once started: stopping half way is what it must not do.
        tokio::task::spawn_blocking(move || {
            let _turn = turn.lock().unwrap_or_else(|e| e.into_inner());
            apply(&root, input)
        })
        .await
        .map_err(|e| CapabilityError::internal(format!("code.edit failed: {e}")))?
    }
}

fn refuse(path: &str, why: impl std::fmt::Display) -> CapabilityError {
    CapabilityError::invalid_input(format!("{path}: {why}. No file was changed."))
}

fn check_path(path: &str) -> Result<(), CapabilityError> {
    let normal = !path.is_empty()
        && !path.contains('\0')
        && Path::new(path)
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
        && !path.ends_with('/');
    if !normal {
        return Err(CapabilityError::invalid_path(format!(
            "{path:?} is not a plain relative path"
        )));
    }
    // Hooks and config in .git run programs; its case varies on some systems.
    if path
        .split('/')
        .any(|part| part.eq_ignore_ascii_case(".git"))
    {
        return Err(refuse(path, "git's own files cannot be edited"));
    }
    if is_secret_path(path) {
        return Err(refuse(
            path,
            "files with secret-like names cannot be edited",
        ));
    }
    Ok(())
}

fn beneath(root: &OwnedFd, path: &str, flags: OFlag) -> nix::Result<OwnedFd> {
    let how = OpenHow::new()
        .flags(flags | OFlag::O_CLOEXEC | OFlag::O_NONBLOCK)
        .resolve(ResolveFlag::RESOLVE_BENEATH | ResolveFlag::RESOLVE_NO_SYMLINKS);
    openat2(root, path, how)
}

fn split(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or((".", path))
}

fn plan(root: &OwnedFd, edit: FileEdit) -> Result<Change, CapabilityError> {
    let path = edit.path;
    check_path(&path)?;
    let current = match beneath(root, &path, OFlag::O_RDONLY) {
        Ok(fd) => {
            let file = std::fs::File::from(fd);
            let meta = file.metadata().map_err(|e| refuse(&path, e))?;
            if !meta.is_file() {
                return Err(refuse(&path, "not a regular file"));
            }
            // The other name of the file may be outside this worktree.
            if meta.nlink() > 1 {
                return Err(refuse(&path, "has more than one hard link"));
            }
            let mut bytes = Vec::new();
            file.take(MAX_FILE_BYTES as u64 + 1)
                .read_to_end(&mut bytes)
                .map_err(|e| refuse(&path, e))?;
            if bytes.len() > MAX_FILE_BYTES {
                return Err(refuse(&path, "larger than 1 MiB"));
            }
            Some((bytes, meta.permissions().mode() & 0o777))
        }
        Err(nix::errno::Errno::ENOENT) => None,
        Err(nix::errno::Errno::ELOOP) => return Err(refuse(&path, "is or goes through a link")),
        Err(e) => return Err(refuse(&path, e)),
    };
    match (edit.create, edit.delete.unwrap_or(false), edit.replacements) {
        (Some(text), false, None) => {
            if current.is_some() {
                return Err(refuse(&path, "already exists"));
            }
            if text.len() > MAX_FILE_BYTES {
                return Err(refuse(&path, "larger than 1 MiB"));
            }
            Ok(Change {
                path,
                before: None,
                after: Some(text.into_bytes()),
                mode: 0o644,
            })
        }
        (None, delete, replacements) if delete == replacements.is_none() => {
            let Some((bytes, mode)) = current else {
                return Err(refuse(&path, "does not exist"));
            };
            if edit.expect_hash.as_deref() != Some(&hash_of(&bytes)) {
                return Err(refuse(
                    &path,
                    "changed since it was read, or expectHash is missing. Read it again",
                ));
            }
            let after = match replacements {
                None => None,
                Some(replacements) => {
                    let text = std::str::from_utf8(&bytes)
                        .map_err(|_| refuse(&path, "is not UTF-8 text"))?;
                    let after = replaced(text, &replacements).map_err(|why| refuse(&path, why))?;
                    if after.len() > MAX_FILE_BYTES {
                        return Err(refuse(&path, "larger than 1 MiB"));
                    }
                    Some(after.into_bytes())
                }
            };
            Ok(Change {
                path,
                before: Some(bytes),
                after,
                mode,
            })
        }
        _ => Err(refuse(&path, "give one of create, delete and replacements")),
    }
}

/// All places are found in the original text, so replacements cannot affect each
/// other, and overlapping ones are refused.
fn replaced(text: &str, replacements: &[Replacement]) -> Result<String, String> {
    let mut starts = vec![if text.starts_with('\u{feff}') { 3 } else { 0 }];
    starts.extend(text.match_indices('\n').map(|(at, _)| at + 1));
    let mut places = Vec::new();
    for (number, r) in replacements.iter().enumerate() {
        let number = number + 1;
        if r.old.is_empty() {
            return Err(format!("replacement {number}: old is empty"));
        }
        let at = match r.line {
            Some(line) => *line
                .checked_sub(1)
                .and_then(|l| starts.get(l))
                .filter(|at| text[**at..].starts_with(&r.old))
                .ok_or(format!(
                    "replacement {number}: line {line} does not start with old"
                ))?,
            None => {
                let mut found = text.match_indices(&r.old);
                let first = found
                    .next()
                    .ok_or(format!("replacement {number}: old was not found"))?;
                if found.next().is_some() {
                    return Err(format!(
                        "replacement {number}: old occurs more than once, add more of the text around it"
                    ));
                }
                first.0
            }
        };
        places.push((at, at + r.old.len(), r));
    }
    places.sort_by_key(|(from, ..)| *from);
    if places.windows(2).any(|two| two[1].0 < two[0].1) {
        return Err("two replacements overlap".into());
    }
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    for (from, to, r) in places {
        out.push_str(&text[last..from]);
        out.push_str(&r.new);
        last = to;
    }
    out.push_str(&text[last..]);
    Ok(out)
}

fn apply(root: &Path, input: Input) -> CapabilityResult {
    if input.files.is_empty() || input.files.len() > MAX_FILES {
        return Err(CapabilityError::invalid_input(format!(
            "give 1 to {MAX_FILES} files"
        )));
    }
    let mut names = HashSet::new();
    for file in &input.files {
        if !names.insert(file.path.clone()) {
            return Err(refuse(&file.path, "is listed twice"));
        }
    }
    let root: OwnedFd = std::fs::File::open(root)
        .map_err(|e| CapabilityError::internal(format!("worktree: {e}")))?
        .into();
    // Everything that can be refused is refused before anything is written.
    let changes = input
        .files
        .into_iter()
        .map(|file| plan(&root, file))
        .collect::<Result<Vec<_>, _>>()?;
    for (done, change) in changes.iter().enumerate() {
        if let Err(error) = put(
            &root,
            &change.path,
            change.after.as_deref(),
            change.before.is_none(),
            change.mode,
        ) {
            let mut lost = Vec::new();
            for undo in changes[..done].iter().rev() {
                if put(&root, &undo.path, undo.before.as_deref(), false, undo.mode).is_err() {
                    lost.push(undo.path.as_str());
                }
            }
            let state = if lost.is_empty() {
                "every file is as it was".to_string()
            } else {
                format!("these files could not be put back: {}", lost.join(", "))
            };
            return Err(CapabilityError::internal(format!(
                "{}: {error}; {state}",
                change.path
            )));
        }
    }
    let lines = |bytes: &Option<Vec<u8>>| {
        bytes
            .as_ref()
            .map_or(0, |b| b.split(|c| *c == b'\n').count())
    };
    Ok(json!({
        "files": changes.iter().map(|c| json!({
            "path": c.path,
            "change": match (&c.before, &c.after) { (None, _) => "created", (_, None) => "deleted", _ => "edited" },
            "hash": c.after.as_deref().map(hash_of),
            "linesBefore": lines(&c.before),
            "linesAfter": lines(&c.after),
        })).collect::<Vec<_>>(),
    }))
}

/// Puts content in place in one step: a reader sees the old file or the new one.
fn put(
    root: &OwnedFd,
    path: &str,
    content: Option<&[u8]>,
    new: bool,
    mode: u32,
) -> std::io::Result<()> {
    let (folder, name) = split(path);
    if content.is_some() {
        let mut made = String::new();
        for part in folder.split('/').filter(|p| *p != ".") {
            let parent = if made.is_empty() { "." } else { &made };
            let within = beneath(root, parent, OFlag::O_RDONLY | OFlag::O_DIRECTORY)?;
            match mkdirat(within.as_fd(), part, Mode::from_bits_truncate(0o755)) {
                Ok(()) | Err(nix::errno::Errno::EEXIST) => {}
                Err(e) => return Err(e.into()),
            }
            made = if made.is_empty() {
                part.into()
            } else {
                format!("{made}/{part}")
            };
        }
    }
    let folder = beneath(root, folder, OFlag::O_RDONLY | OFlag::O_DIRECTORY)?;
    let Some(content) = content else {
        return Ok(unlinkat(folder.as_fd(), name, UnlinkatFlags::NoRemoveDir)?);
    };
    // Hidden, so that the index never sees it.
    let temporary = format!(".companyos-edit-{}", std::process::id());
    let _ = unlinkat(
        folder.as_fd(),
        temporary.as_str(),
        UnlinkatFlags::NoRemoveDir,
    );
    let flags =
        OFlag::O_WRONLY | OFlag::O_CREAT | OFlag::O_EXCL | OFlag::O_NOFOLLOW | OFlag::O_CLOEXEC;
    let mut file = std::fs::File::from(openat(
        folder.as_fd(),
        temporary.as_str(),
        flags,
        Mode::from_bits_truncate(0o600),
    )?);
    // No fsync: a worktree can be made again, and git holds what was reviewed.
    let written = file
        .write_all(content)
        .and_then(|()| file.set_permissions(std::fs::Permissions::from_mode(mode)))
        .and_then(|()| {
            let moved = if new {
                renameat2(
                    folder.as_fd(),
                    temporary.as_str(),
                    folder.as_fd(),
                    name,
                    RenameFlags::RENAME_NOREPLACE,
                )
            } else {
                renameat(folder.as_fd(), temporary.as_str(), folder.as_fd(), name)
            };
            Ok(moved?)
        });
    if written.is_err() {
        let _ = unlinkat(
            folder.as_fd(),
            temporary.as_str(),
            UnlinkatFlags::NoRemoveDir,
        );
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn edit(root: &Path, files: Value) -> CapabilityResult {
        apply(
            root,
            serde_json::from_value(json!({ "files": files })).unwrap(),
        )
    }

    fn worktree() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.ts"), "one\r\ntwo\ntwo\n").unwrap();
        std::fs::write(dir.path().join("b.sh"), "echo\n").unwrap();
        std::fs::set_permissions(
            dir.path().join("b.sh"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        dir
    }

    #[test]
    fn edits_creates_and_deletes_together_and_a_second_run_changes_nothing() {
        let dir = worktree();
        let text = |p: &str| std::fs::read_to_string(dir.path().join(p)).unwrap();
        let a = hash_of(text("a.ts").as_bytes());
        let b = hash_of(b"echo\n");
        let files = json!([
            { "path": "a.ts", "expectHash": a, "replacements": [{ "old": "two", "new": "2", "line": 3 }, { "old": "one", "new": "1" }] },
            { "path": "b.sh", "expectHash": b, "replacements": [{ "old": "echo", "new": "true" }] },
            { "path": "new/deep/c.ts", "create": "x" },
        ]);
        let done = edit(dir.path(), files.clone()).unwrap();
        assert_eq!(text("a.ts"), "1\r\ntwo\n2\n");
        assert_eq!(done["files"][0]["hash"], hash_of(text("a.ts").as_bytes()));
        let mode = std::fs::metadata(dir.path().join("b.sh"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o755, "an edit keeps the file executable");
        assert_eq!(text("new/deep/c.ts"), "x");
        assert!(edit(dir.path(), files).is_err());
        assert_eq!(text("a.ts"), "1\r\ntwo\n2\n");
        let gone =
            json!([{ "path": "new/deep/c.ts", "expectHash": hash_of(b"x"), "delete": true }]);
        edit(dir.path(), gone).unwrap();
        assert!(!dir.path().join("new/deep/c.ts").exists());
    }

    #[test]
    fn one_refused_file_leaves_all_of_them_unchanged() {
        let dir = worktree();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("x"), "secret").unwrap();
        let link =
            |to: &Path, name: &str| std::os::unix::fs::symlink(to, dir.path().join(name)).unwrap();
        link(&outside.path().join("x"), "link");
        link(outside.path(), "folder");
        std::fs::hard_link(outside.path().join("x"), dir.path().join("hard")).unwrap();
        std::fs::write(dir.path().join(".env"), "K=1").unwrap();
        let good = json!({ "path": "b.sh", "expectHash": hash_of(b"echo\n"), "replacements": [{ "old": "echo", "new": "no" }] });
        let secret = hash_of(b"secret");
        for bad in [
            json!({ "path": "a.ts", "expectHash": "stale", "replacements": [{ "old": "one", "new": "1" }] }),
            json!({ "path": "a.ts", "replacements": [{ "old": "one", "new": "1" }] }),
            json!({ "path": "a.ts", "expectHash": hash_of(b"one\r\ntwo\ntwo\n"), "replacements": [{ "old": "two", "new": "2" }] }),
            json!({ "path": "a.ts", "expectHash": hash_of(b"one\r\ntwo\ntwo\n"), "replacements": [{ "old": "one\r\ntwo", "new": "" }, { "old": "one", "new": "" }] }),
            json!({ "path": "a.ts", "create": "again" }),
            json!({ "path": "../x", "create": "" }),
            json!({ "path": "/etc/x", "create": "" }),
            json!({ "path": ".git/hooks/pre-commit", "create": "" }),
            json!({ "path": "sub/.GIT/config", "create": "" }),
            json!({ "path": ".env", "expectHash": hash_of(b"K=1"), "delete": true }),
            json!({ "path": "link", "expectHash": secret, "delete": true }),
            json!({ "path": "hard", "expectHash": secret, "delete": true }),
            json!({ "path": "folder/x", "expectHash": secret, "delete": true }),
            json!({ "path": "folder/y", "create": "" }),
            // Fails only while writing: a parent is a file.
            json!({ "path": "b.sh/child", "create": "" }),
            json!({ "path": "a.ts" }),
        ] {
            assert!(edit(dir.path(), json!([good, bad])).is_err(), "{bad}");
            assert_eq!(
                std::fs::read(dir.path().join("b.sh")).unwrap(),
                b"echo\n",
                "{bad}"
            );
        }
        assert_eq!(std::fs::read(outside.path().join("x")).unwrap(), b"secret");
        assert!(!outside.path().join("y").exists());
        let left = std::fs::read_dir(dir.path()).unwrap().count();
        assert_eq!(left, 6, "no temporary file stays behind");
    }

    #[test]
    fn a_failure_while_writing_puts_earlier_files_back() {
        let dir = worktree();
        std::fs::create_dir(dir.path().join("locked")).unwrap();
        let locked = dir.path().join("locked");
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o500)).unwrap();
        let files = json!([
            { "path": "a.ts", "expectHash": hash_of(b"one\r\ntwo\ntwo\n"), "delete": true },
            { "path": "locked/x", "create": "" },
        ]);
        let error = edit(dir.path(), files).unwrap_err();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(
            error.message.contains("every file is as it was"),
            "{}",
            error.message
        );
        assert_eq!(
            std::fs::read(dir.path().join("a.ts")).unwrap(),
            b"one\r\ntwo\ntwo\n"
        );
    }
}
