//! `git.branch.create`: puts an approved patch on a new local branch as one
//! commit on top of the commit it was made and checked against.
//!
//! It never touches a checkout, an existing branch, the real index or a remote.
//! The commit is built from its bytes, with the time given by the caller, so
//! the same request always names the same commit: repeating it after an unknown
//! outcome finds the branch already there. Who approved it is the control
//! plane's business.
//!
//! `git.branch.read` gives such a commit back in parts, so that the control
//! plane can build the same one at a code host. The worker itself has no
//! network and no credentials.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::policy::GitCommand;
use super::runner::GitRunner;
use crate::capabilities::types::{
    Capability, CapabilityContext, CapabilityDescriptor, CapabilityError, CapabilityResult,
    IdempotencyClass,
};
use crate::errors::ErrorCode;

/// Branches of this runtime live here, so none of them can be a protected one.
const PREFIX: &str = "companyos/";

#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct BranchCreateInput {
    branch: String,
    base_commit: String,
    patch: String,
    message: String,
    /// Shown as author; the address is made up from the id and leads nowhere.
    author: String,
    author_id: String,
    /// Seconds since 1970.
    time: u64,
}

pub struct BranchCreate {
    runner: Arc<GitRunner>,
}

impl BranchCreate {
    pub fn new(runner: Arc<GitRunner>) -> Self {
        Self { runner }
    }
}

fn is_word(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 100
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn check(input: &BranchCreateInput) -> Result<(), CapabilityError> {
    let refuse = |why: &str| Err(CapabilityError::invalid_input(why.to_string()));
    if !input.branch.strip_prefix(PREFIX).is_some_and(is_word) {
        return refuse("a branch is named companyos/ and letters, digits, - or _");
    }
    if !matches!(input.base_commit.len(), 40 | 64)
        || !input.base_commit.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return refuse("baseCommit must be a full commit id");
    }
    if !is_word(&input.author_id)
        || input.author.trim().is_empty()
        || input.author.len() > 200
        || input
            .author
            .contains(|c: char| c.is_control() || matches!(c, '<' | '>'))
    {
        return refuse("the author cannot be written into a commit");
    }
    if input.message.trim().is_empty()
        || input.message.len() > 20_000
        || input.message.contains('\0')
    {
        return refuse("the commit message is empty, too long or not text");
    }
    if input.patch.trim().is_empty() || input.patch.len() > super::patch::MAX_VALIDATE_BYTES {
        return refuse("the patch is empty or too large");
    }
    Ok(())
}

/// A file in the git directory that is gone when this is dropped.
struct Scratch(PathBuf);
impl Scratch {
    fn new(root: &Path, ctx: &CapabilityContext, name: &str) -> Result<Self, CapabilityError> {
        let dir = super::runner::git_dir_for(root)
            .ok_or_else(|| CapabilityError::invalid_path("not a git repository"))?;
        let id = crate::capabilities::process_exec::sandbox_id(&ctx.execution_id);
        Ok(Self(dir.join(format!(
            "companyos-deliver-{}-{id}-{name}",
            std::process::id()
        ))))
    }
    fn write(&self, text: &str) -> Result<String, CapabilityError> {
        std::fs::write(&self.0, text).map_err(|e| {
            CapabilityError::internal(format!("could not write a scratch file: {e}"))
        })?;
        Ok(self.0.to_string_lossy().into_owned())
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
        let _ = std::fs::remove_file(self.0.with_extension("lock"));
    }
}

impl BranchCreate {
    /// The tree that `base` becomes with the patch, or git's reason why not.
    async fn tree(
        &self,
        ctx: &CapabilityContext,
        root: &Path,
        base: &str,
        patch: &str,
        name: &str,
    ) -> Result<Result<String, String>, CapabilityError> {
        let index = Scratch::new(root, ctx, name)?;
        let run = |command, args: Vec<String>| {
            self.runner
                .run_in_index_allowing_failure(ctx, command, root, args, &index.0)
        };
        let read = run(GitCommand::ReadTree, vec![base.to_string()]).await?;
        if read.exit_code != Some(0) {
            return Err(CapabilityError::invalid_input(
                "the base commit is not in this repository",
            ));
        }
        let applied = run(
            GitCommand::ApplyCached,
            vec!["--whitespace=nowarn".into(), "--".into(), patch.into()],
        )
        .await?;
        if applied.exit_code != Some(0) {
            return Ok(Err(super::patch::summarize(&applied.stderr)));
        }
        let tree = run(GitCommand::WriteTree, vec![]).await?;
        if tree.exit_code != Some(0) {
            return Err(CapabilityError::internal(format!(
                "git write-tree: {}",
                super::patch::summarize(&tree.stderr)
            )));
        }
        Ok(Ok(tree.stdout.trim().to_string()))
    }
}

#[tonic::async_trait]
impl Capability for BranchCreate {
    fn descriptor(&self) -> CapabilityDescriptor {
        CapabilityDescriptor {
            id: "git.branch.create",
            version: 1,
            // A repeat is in fact harmless, but that rests on git's own state
            // and not on a ledger of ours, so nothing repeats it unasked.
            execution_class: IdempotencyClass::NonIdempotent,
            description: "Commits a patch on a new local branch, without touching a checkout",
            test_seam: false,
        }
    }

    async fn execute(&self, ctx: &CapabilityContext, input: serde_json::Value) -> CapabilityResult {
        let input: BranchCreateInput = serde_json::from_value(input).map_err(|e| {
            CapabilityError::invalid_input(format!("invalid git.branch.create payload: {e}"))
        })?;
        check(&input)?;
        let root = ctx.workspaces.resolve_root(&ctx.workspace_id)?;
        let patch = Scratch::new(&root, ctx, "patch")?;
        let patch_path = patch.write(&input.patch)?;

        let tree = self
            .tree(ctx, &root, &input.base_commit, &patch_path, "index")
            .await?
            .map_err(|why| {
                CapabilityError::invalid_input(format!("the patch does not fit its base: {why}"))
            })?;

        let who = format!(
            "{} <{}@companyos.invalid> {} +0000",
            input.author.trim(),
            input.author_id,
            input.time
        );
        let commit_file = Scratch::new(&root, ctx, "commit")?;
        let path = commit_file.write(&format!(
            "tree {tree}\nparent {}\nauthor {who}\ncommitter {who}\n\n{}\n",
            input.base_commit,
            input.message.trim_end()
        ))?;
        let commit = self
            .runner
            .run(ctx, GitCommand::HashCommit, &root, &["--".into(), path])
            .await?
            .stdout
            .trim()
            .to_string();

        // All zeros as the old value: git creates the branch or refuses.
        let reference = format!("refs/heads/{}", input.branch);
        let created = self
            .runner
            .run_allowing_failure(
                ctx,
                GitCommand::UpdateRef,
                &root,
                &[
                    reference.clone(),
                    commit.clone(),
                    "0".repeat(input.base_commit.len()),
                ],
            )
            .await?
            .exit_code
            == Some(0);
        if !created {
            let there = self
                .runner
                .run_allowing_failure(
                    ctx,
                    GitCommand::RevParse,
                    &root,
                    &["--verify".into(), "--quiet".into(), reference],
                )
                .await?;
            if there.stdout.trim() != commit {
                return Err(CapabilityError::new(
                    ErrorCode::InvalidInput,
                    format!(
                        "the branch {} exists and holds something else",
                        input.branch
                    ),
                ));
            }
        }

        // What a person wants to know before merging: has the checkout moved on
        // since, and does the change still fit?
        let head = super::status::resolve_head(&self.runner, ctx, &root).await?;
        let conflict = if head == input.base_commit {
            None
        } else {
            self.tree(ctx, &root, &head, &patch_path, "head-index")
                .await?
                .err()
        };
        Ok(serde_json::json!({
            "branch": input.branch,
            "commit": commit,
            "created": created,
            "headCommit": head,
            "staleBase": head != input.base_commit,
            "conflict": conflict,
        }))
    }
}

/// What one published commit may hold. The answer travels in one message.
const MAX_READ_FILES: usize = 200;
const MAX_READ_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct BranchReadInput {
    branch: String,
    /// The commit that was approved. A branch that has moved is refused.
    commit: String,
}

pub struct BranchRead {
    runner: Arc<GitRunner>,
}

impl BranchRead {
    pub fn new(runner: Arc<GitRunner>) -> Self {
        Self { runner }
    }
}

#[tonic::async_trait]
impl Capability for BranchRead {
    fn descriptor(&self) -> CapabilityDescriptor {
        CapabilityDescriptor {
            id: "git.branch.read",
            version: 1,
            execution_class: IdempotencyClass::Pure,
            description: "Reads the one commit of a branch this runtime made",
            test_seam: false,
        }
    }

    async fn execute(&self, ctx: &CapabilityContext, input: serde_json::Value) -> CapabilityResult {
        let input: BranchReadInput = serde_json::from_value(input).map_err(|e| {
            CapabilityError::invalid_input(format!("invalid git.branch.read payload: {e}"))
        })?;
        let refuse = |why: String| Err(CapabilityError::invalid_input(why));
        if !input.branch.strip_prefix(PREFIX).is_some_and(is_word) {
            return refuse("only companyos/ branches can be read".into());
        }
        let root = ctx.workspaces.resolve_root(&ctx.workspace_id)?;
        let git = |command, args: Vec<String>| {
            let root = root.clone();
            async move { self.runner.run(ctx, command, &root, &args).await }
        };
        let tip = git(
            GitCommand::RevParse,
            vec!["--verify".into(), format!("refs/heads/{}", input.branch)],
        )
        .await?;
        let commit = tip.stdout.trim().to_string();
        if commit != input.commit {
            return refuse(format!(
                "the branch holds {commit}, not the approved commit"
            ));
        }
        let raw = git(GitCommand::CatFile, vec!["commit".into(), commit.clone()])
            .await?
            .stdout;
        let header = |name: &str| {
            raw.lines()
                .take_while(|l| !l.is_empty())
                .find_map(|l| l.strip_prefix(name))
                .map(str::to_string)
        };
        let (Some(tree), Some(parent)) = (header("tree "), header("parent ")) else {
            return refuse("the commit has no parent".into());
        };
        let listed = git(GitCommand::DiffTree, vec![parent.clone(), commit.clone()])
            .await?
            .stdout;
        let mut parts = listed.split('\0');
        let mut files = Vec::new();
        let mut bytes = 0;
        while let (Some(entry), Some(path)) = (parts.next(), parts.next()) {
            // ":100644 100755 <old> <new> M"
            let field: Vec<&str> = entry.trim_start_matches(':').split(' ').collect();
            let [_, mode, _, blob, status] = field[..] else {
                return refuse("git listed something unreadable".into());
            };
            if files.len() == MAX_READ_FILES {
                return refuse(format!(
                    "the commit changes more than {MAX_READ_FILES} files"
                ));
            }
            if status == "D" {
                files.push(serde_json::json!({ "path": path, "deleted": true }));
                continue;
            }
            if !matches!(mode, "100644" | "100755") {
                return refuse(format!("{path} is a link or a submodule"));
            }
            let content = git(GitCommand::CatFile, vec!["blob".into(), blob.into()]).await?;
            bytes += content.stdout.len();
            if content.stdout_truncated || bytes > MAX_READ_BYTES {
                return refuse(format!("the changed files exceed {MAX_READ_BYTES} bytes"));
            }
            // Bytes that are not text were replaced here. The commit built from
            // them gets another id, which the control plane refuses.
            files
                .push(serde_json::json!({ "path": path, "mode": mode, "content": content.stdout }));
        }
        Ok(
            serde_json::json!({ "commit": commit, "tree": tree, "parent": parent, "raw": raw, "files": files }),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::super::runner::test_support::{git_policy, git_setup, head_commit, init_repo};
    use super::super::worktree::test_support::git_ctx;
    use super::*;

    const PATCH: &str = "diff --git a/new.txt b/new.txt\nnew file mode 100644\nindex 0000000..ce01362\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+hello\n";

    fn request(branch: &str, base: &str, patch: &str) -> serde_json::Value {
        serde_json::json!({ "branch": branch, "baseCommit": base, "patch": patch, "message": "Add a greeting", "author": "Dev", "authorId": "agent_1", "time": 1_767_225_600 })
    }

    #[tokio::test]
    async fn an_approved_patch_becomes_one_commit_on_a_new_branch_and_nothing_else_moves() {
        let dir = tempfile::tempdir().unwrap();
        let repo = init_repo(dir.path());
        let base = head_commit(&repo);
        let ctx = git_ctx(&repo, &dir.path().join("worktrees"));
        let deliver = BranchCreate::new(Arc::new(GitRunner::new(Arc::new(git_policy()))));
        let out = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .arg("-C")
                .arg(&repo)
                .args(args)
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        let branch_before = out(&["symbolic-ref", "HEAD"]);

        let first = deliver
            .execute(&ctx, request("companyos/greet", &base, PATCH))
            .await
            .unwrap();
        assert_eq!(first["created"], true);
        assert_eq!(first["staleBase"], false);
        assert_eq!(out(&["show", "companyos/greet:new.txt"]), "hello");
        assert_eq!(
            out(&["log", "-1", "--format=%an|%ae|%P|%s", "companyos/greet"]),
            format!("Dev|agent_1@companyos.invalid|{base}|Add a greeting")
        );
        // The checkout, its index and its branch are as they were.
        assert_eq!(out(&["status", "--porcelain"]), "");
        assert_eq!(head_commit(&repo), base);
        assert_eq!(out(&["symbolic-ref", "HEAD"]), branch_before);
        assert!(!std::fs::read_dir(repo.join(".git")).unwrap().any(|e| e
            .unwrap()
            .file_name()
            .to_string_lossy()
            .contains("companyos-deliver")));

        // Repeated: the same commit, found and not made again.
        let again = deliver
            .execute(&ctx, request("companyos/greet", &base, PATCH))
            .await
            .unwrap();
        assert_eq!(
            (&again["commit"], &again["created"]),
            (&first["commit"], &serde_json::json!(false))
        );

        // It can be read back whole, and only while it holds that commit.
        let reader = BranchRead::new(Arc::new(GitRunner::new(Arc::new(git_policy()))));
        let ask =
            |branch: &str, commit: &str| serde_json::json!({ "branch": branch, "commit": commit });
        let commit = first["commit"].as_str().unwrap();
        let read = reader
            .execute(&ctx, ask("companyos/greet", commit))
            .await
            .unwrap();
        assert_eq!(read["parent"], base.as_str());
        assert_eq!(
            read["files"],
            serde_json::json!([{ "path": "new.txt", "mode": "100644", "content": "hello\n" }])
        );
        assert!(read["raw"]
            .as_str()
            .unwrap()
            .ends_with("\n\nAdd a greeting\n"));
        for (branch, commit) in [
            ("companyos/greet", base.as_str()),
            ("main", commit),
            ("companyos/../main", commit),
        ] {
            assert!(reader.execute(&ctx, ask(branch, commit)).await.is_err());
        }

        // Another patch cannot take over the branch.
        let other = PATCH.replace("+hello", "+goodbye");
        let taken = deliver
            .execute(&ctx, request("companyos/greet", &base, &other))
            .await
            .unwrap_err();
        assert!(taken.message.contains("exists"), "{}", taken.message);
        assert_eq!(out(&["show", "companyos/greet:new.txt"]), "hello");

        // The checkout moves on, in the same place: reported, and still based on what was checked.
        std::fs::write(repo.join("new.txt"), "someone else\n").unwrap();
        git_setup(&repo, &["add", "new.txt"]);
        git_setup(&repo, &["commit", "-qm", "theirs"]);
        let stale = deliver
            .execute(&ctx, request("companyos/late", &base, PATCH))
            .await
            .unwrap();
        assert_eq!(stale["staleBase"], true);
        assert!(stale["conflict"].as_str().unwrap().contains("new.txt"));

        let wrong = PATCH
            .replace("new file mode 100644\n", "")
            .replace("/dev/null", "a/new.txt")
            .replace("@@ -0,0 +1 @@\n", "@@ -1 +1 @@\n-nothing like this\n");
        for bad in [
            request("main", &base, PATCH),
            request("companyos/../main", &base, PATCH),
            request("companyos/a b", &base, PATCH),
            request("companyos/x", "HEAD", PATCH),
            request("companyos/x", &base, ""),
            request("companyos/x", &base, &wrong),
        ] {
            assert!(deliver.execute(&ctx, bad).await.is_err());
        }
        assert_eq!(
            out(&[
                "branch",
                "--list",
                "companyos/*",
                "--format=%(refname:short)"
            ]),
            "companyos/greet\ncompanyos/late"
        );
    }
}
