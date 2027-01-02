//! The questions an agent can ask about its workspace.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

use super::compiler::Compilers;
use super::embed::similarity;
use super::index::{content_hash, grams, read_beneath, words, CodeIndex, Result};
use super::parse::{decode, Lang, Use};
use super::resolve::{ImportGraph, Resolver};
use super::semantic::{Certainty, Mention};

/// Results must stay under the 256 KiB the execution store persists.
const MAX_BUDGET_TOKENS: u32 = 24_000;
const MAX_LIMIT: u32 = 200;
/// Definitions of one name that are looked at together.
const MAX_DEFINITIONS: usize = 20;
const MAX_DEPENDENTS: usize = 200;
/// Definitions of one name the compiler is asked about.
const MAX_COMPILED: usize = 5;
/// How long one question waits while the compiler loads a repository.
const COMPILER_PATIENCE: Duration = Duration::from_secs(25);
/// The same where the index has an answer too, though a less certain one. Most
/// repositories load in less; one that is not in the disk cache may not.
const COMPILER_PATIENCE_WITH_INDEX: Duration = Duration::from_secs(10);
const MAX_READ_LINES: u32 = 2_000;
const MAX_READ_BYTES: usize = 200_000;
/// Files checked for errors in one question.
const MAX_CHECKED: usize = 100;
const MAX_LINE_CHARS: usize = 300;
/// How many of the best sections bring their helpers along, and with how much
/// of their own score. Chosen on the `dev` tasks of `scripts/eval-context.ts`.
const HELPED: usize = 6;
const HELPER_SHARE: f64 = 0.65;
/// Sections taken from the search by meaning.
const NEAREST: usize = 200;
/// The same for sections found by their words.
const BY_WORDS: usize = 200;
/// What the nearest section gets, when the best match by words gets 1. This and
/// the weights in `context` were chosen on the tasks marked `dev` in
/// scripts/agent-eval/retrieval-tasks.ts.
const MEANING: f64 = 1.1;
/// A section without a name is a fragment: imports, or lines between functions.
const NAMELESS: f64 = 0.5;
/// Tokens a longer section is cut down to, so that more of them fit.
const SECTION: usize = 220;
/// Sections of one file, at most, or one large file would use up the budget.
const PER_FILE: usize = 12;
/// With less room than this nothing more is read: it would hardly say anything.
const LEAST: usize = 40;
const MAX_NAMED: usize = 25;
const MAX_QUERY_CHARS: usize = 4_000;

#[derive(Debug, Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Query {
    /// Where is this name defined? With `path`, what it means in that file.
    ///
    /// Here and below a name may be qualified: `Type.member`.
    Symbols {
        name: String,
        path: Option<String>,
        /// The definition on this line of `path`, when the name is not unique there.
        line: Option<u32>,
        limit: Option<u32>,
    },
    /// Where is this name used? With `path`, only the definition in, or
    /// imported by, that file.
    References {
        name: String,
        path: Option<String>,
        line: Option<u32>,
        limit: Option<u32>,
    },
    /// Which functions call it, and which call those?
    Callers {
        name: String,
        path: Option<String>,
        line: Option<u32>,
        depth: Option<u32>,
        limit: Option<u32>,
    },
    /// What does it call?
    Callees {
        name: String,
        path: Option<String>,
        line: Option<u32>,
    },
    /// Which types extend or implement it, or which methods override it?
    Implementations {
        name: String,
        path: Option<String>,
        line: Option<u32>,
    },
    /// What does this file define?
    Outline { path: String },
    /// Which lines contain this exact text?
    Search {
        text: String,
        path_prefix: Option<String>,
        case_sensitive: Option<bool>,
        limit: Option<u32>,
    },
    /// Which code is relevant to this task, within a token budget?
    Context {
        query: String,
        budget_tokens: Option<u32>,
    },
    /// What depends on this file or symbol?
    Impact {
        path: Option<String>,
        symbol: Option<String>,
    },
    /// What is this repository built and tested with?
    Environment {},
    /// Every file that can be read here, for a person who looks around.
    Files {},
    /// The text of a file, with the hash an edit of it must name.
    Read {
        path: String,
        line: Option<u32>,
        end_line: Option<u32>,
        /// The whole file byte for byte, for a program that compares it.
        #[serde(default)]
        whole: bool,
    },
    /// What type does it have?
    Hover {
        name: String,
        path: Option<String>,
        line: Option<u32>,
    },
    /// What would change if it were called `newName`? Changes nothing.
    Rename {
        name: String,
        path: Option<String>,
        line: Option<u32>,
        new_name: String,
    },
    /// Which errors does the compiler find in these files and their importers?
    Diagnostics {
        paths: Vec<String>,
        /// Names on the lines that were changed: who mentions them is checked first.
        #[serde(default)]
        touched: Vec<String>,
    },
}

impl Query {
    pub fn validate(&self) -> std::result::Result<(), String> {
        let text = match self {
            Query::Symbols { name, .. }
            | Query::References { name, .. }
            | Query::Callers { name, .. }
            | Query::Callees { name, .. }
            | Query::Implementations { name, .. }
            | Query::Hover { name, .. } => name,
            Query::Rename { name, new_name, .. } => {
                let plain = |c: char| c.is_alphanumeric() || c == '_' || c == '$';
                if new_name.is_empty()
                    || new_name.len() > 200
                    || !new_name.chars().all(plain)
                    || new_name.starts_with(|c: char| c.is_ascii_digit())
                {
                    return Err("newName is not an identifier".into());
                }
                name
            }
            Query::Diagnostics { paths, .. } if paths.is_empty() || paths.len() > 50 => {
                return Err("give 1 to 50 paths".into())
            }
            Query::Diagnostics { .. } => return Ok(()),
            Query::Read { path, .. } => path,
            Query::Outline { path } => path,
            // The substring index works on three-character sequences.
            Query::Search { text, .. } if text.chars().count() < 3 || text.contains('\n') => {
                return Err("text must be one line of at least 3 characters".into())
            }
            Query::Search { text, .. } => text,
            Query::Context { query, .. } => query,
            Query::Impact {
                symbol: Some(one), ..
            }
            | Query::Impact {
                path: Some(one), ..
            } => one,
            Query::Impact { .. } => return Err("give a path, a symbol or both".into()),
            Query::Environment {} | Query::Files {} => return Ok(()),
        };
        if text.trim().is_empty() || text.chars().count() > MAX_QUERY_CHARS {
            return Err(format!(
                "query text must be 1 to {MAX_QUERY_CHARS} characters"
            ));
        }
        Ok(())
    }

    pub fn run(
        &self,
        index: &CodeIndex,
        root: &Path,
        stop: &(dyn Fn() -> bool + Sync),
        compilers: Option<&Compilers>,
    ) -> Result<Value> {
        let sync = index.sync(root, stop)?;
        let started = std::time::Instant::now();
        let ws = Workspace {
            index,
            root,
            key: root.to_string_lossy().into_owned(),
            stop,
            memo: Default::default(),
            compilers,
            patience: started
                + match self {
                    Query::Hover { .. } | Query::Rename { .. } | Query::Diagnostics { .. } => {
                        COMPILER_PATIENCE
                    }
                    _ => COMPILER_PATIENCE_WITH_INDEX,
                },
            compiled: Default::default(),
            deep: Cell::new(false),
        };
        let pick = |path: &'_ Option<String>, line: &Option<u32>| Where {
            path: path.clone(),
            line: *line,
        };
        let mut answer = match self {
            Query::Symbols {
                name,
                path,
                line,
                limit,
            } => ws.symbols(name, &pick(path, line), cap(*limit, 20)),
            Query::References {
                name,
                path,
                line,
                limit,
            } => ws.references(name, &pick(path, line), cap(*limit, 50)),
            Query::Callers {
                name,
                path,
                line,
                depth,
                limit,
            } => ws.callers(
                name,
                &pick(path, line),
                depth.unwrap_or(1).clamp(1, 5),
                cap(*limit, 50),
            ),
            Query::Callees { name, path, line } => ws.callees_of(name, &pick(path, line)),
            Query::Implementations { name, path, line } => {
                ws.implementations(name, &pick(path, line))
            }
            Query::Outline { path } => ws.outline(path),
            Query::Search {
                text,
                path_prefix,
                case_sensitive,
                limit,
            } => ws.search(
                text,
                path_prefix.as_deref().unwrap_or(""),
                case_sensitive.unwrap_or(false),
                cap(*limit, 50),
            ),
            Query::Context {
                query,
                budget_tokens,
            } => ws.context(
                query,
                budget_tokens.unwrap_or(8_000).clamp(200, MAX_BUDGET_TOKENS),
            ),
            Query::Impact { path, symbol } => ws.impact(path.as_deref(), symbol.as_deref()),
            // shortcut: 20,000 names, page them when a repository has more.
            Query::Files {} => {
                let files = ws.paths()?;
                let shown = &files[..files.len().min(20_000)];
                Ok(json!({ "total": files.len(), "files": shown }))
            }
            Query::Environment {} => {
                let files = ws.paths()?;
                let detect = || Ok(super::environment::detect(&files, |path| ws.text(path)));
                ws.index.environment(&ws.key, detect).map(|v| (*v).clone())
            }
            Query::Read {
                path,
                line,
                end_line,
                whole,
            } => ws.read(path, line.unwrap_or(1).max(1), *end_line, *whole),
            Query::Hover { name, path, line } => ws.hover(name, &pick(path, line)),
            Query::Rename {
                name,
                path,
                line,
                new_name,
            } => ws.rename(name, &pick(path, line), new_name),
            Query::Diagnostics { paths, touched } => ws.diagnostics(paths, touched),
        }?;
        let compiled = ws.compiled.take();
        if compiled.asked() > 0 {
            answer["compiler"] = json!({
                "answered": compiled.answered,
                "skipped": compiled.skipped,
                "reason": compiled.reason,
            });
        }
        answer["index"] = json!(sync);
        answer["queryMs"] = json!(started.elapsed().as_secs_f64() * 1000.0);
        Ok(answer)
    }
}

fn cap(limit: Option<u32>, default: u32) -> usize {
    limit.unwrap_or(default).clamp(1, MAX_LIMIT) as usize
}

pub struct Workspace<'a> {
    pub index: &'a CodeIndex,
    root: &'a Path,
    pub key: String,
    stop: &'a (dyn Fn() -> bool + Sync),
    pub memo: super::semantic::Memo,
    compilers: Option<&'a Compilers>,
    /// Until when this question waits for the compiler.
    patience: Instant,
    compiled: RefCell<Compiled>,
    /// Beyond the first step of a chain, where the compiler is not asked.
    deep: Cell<bool>,
}

/// Following the uses of an arbitrary few of them would answer nobody's question.
fn ambiguity(definitions: &[Definition]) -> Option<String> {
    (definitions.len() > MAX_DEFINITIONS).then(|| {
        format!(
            "{} definitions share this name, so its uses were not followed: give a path or Type.member",
            definitions.len()
        )
    })
}

fn compilable(path: &str) -> bool {
    matches!(
        Lang::of(path),
        Lang::TypeScript | Lang::Tsx | Lang::JavaScript
    )
}

/// How many definitions the compiler resolved, and why not the others.
#[derive(Default)]
struct Compiled {
    answered: usize,
    skipped: usize,
    reason: Option<String>,
}

impl Compiled {
    fn asked(&self) -> usize {
        self.answered + self.skipped
    }

    fn skip(&mut self, reason: String) {
        self.skipped += 1;
        self.reason.get_or_insert(reason);
    }
}

#[derive(Debug, Clone)]
pub struct Definition {
    pub path: String,
    pub name: String,
    pub kind: String,
    pub line: u32,
    pub end_line: u32,
    pub container: Option<String>,
    pub local: bool,
    pub ty: Option<String>,
    pub params: Option<String>,
}

impl Definition {
    fn show(&self) -> Value {
        json!({
            "path": self.path, "name": self.name, "kind": self.kind, "line": self.line,
            "endLine": self.end_line, "container": self.container, "test": is_test(&self.path),
        })
    }
}

/// Which definition of a name is meant.
struct Where {
    path: Option<String>,
    line: Option<u32>,
}

/// A place that depends on a definition, `depth` steps away.
struct Dependent {
    at: Definition,
    line: u32,
    depth: u32,
    certainty: Certainty,
}

#[derive(Clone)]
struct Candidate {
    path: String,
    hash: Vec<u8>,
    symbol: Option<String>,
    line: u32,
    end_line: u32,
    score: f64,
    reasons: BTreeSet<&'static str>,
}

impl Dependent {
    fn show(&self) -> Value {
        json!({
            "path": self.at.path, "symbol": qualified(&self.at), "line": self.line,
            "depth": self.depth, "certainty": self.certainty.name(), "test": is_test(&self.at.path),
        })
    }
}

fn qualified(at: &Definition) -> String {
    match &at.container {
        Some(container) => format!("{container}.{}", at.name),
        None => at.name.clone(),
    }
}

impl Workspace<'_> {
    fn ask_compiler(&self, question: Value) -> std::result::Result<Value, String> {
        let compilers = self
            .compilers
            .ok_or("this worker has no TypeScript compiler configured")?;
        let files = self.paths()?;
        compilers.ask(self.root, &files, question, self.patience, self.stop)
    }

    /// The compiler's view of who uses `of`, for TypeScript and JavaScript.
    /// `None` when it has none; the reason is kept for the answer.
    fn compiled_uses(&self, of: &Definition) -> Result<Option<Vec<Mention>>> {
        if of.local || !compilable(&of.path) {
            return Ok(None);
        }
        let spelled = self.mentions_of(&of.name)?;
        let mut candidates: BTreeMap<&str, Vec<u32>> = BTreeMap::new();
        for m in &spelled {
            if compilable(&m.path) {
                candidates.entry(&m.path).or_default().push(m.line);
            }
        }
        let answer = self.ask_compiler(json!({
            "op": "references", "path": of.path, "line": of.line, "name": of.name, "candidates": candidates,
        }));
        self.go_on()?;
        let answer = match answer {
            Ok(answer) => answer,
            Err(reason) => {
                self.compiled.borrow_mut().skip(reason);
                return Ok(None);
            }
        };
        self.compiled.borrow_mut().answered += 1;
        let known: HashMap<(&str, u32), &Mention> = spelled
            .iter()
            .map(|m| ((m.path.as_str(), m.line), m))
            .collect();
        let place = |v: &Value| Some((v[0].as_str()?.to_string(), v[1].as_u64()? as u32));
        let mut out = Vec::new();
        for item in answer["exact"].as_array().into_iter().flatten() {
            let Some((path, line)) = place(item) else {
                continue;
            };
            let mention = match known.get(&(path.as_str(), line)) {
                Some(m) => Mention {
                    certainty: Certainty::Exact,
                    ..(*m).clone()
                },
                // Used under another name.
                None => {
                    let Some(blob) = self.blob(&path)? else {
                        continue;
                    };
                    let flags = if item[2] == json!(true) { Use::CALL } else { 0 };
                    Mention {
                        path,
                        blob,
                        line,
                        flags,
                        certainty: Certainty::Exact,
                    }
                }
            };
            out.push(mention);
        }
        let unresolved: HashSet<(String, u32)> = answer["unresolved"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(place)
            .collect();
        if !unresolved.is_empty() {
            // Where the compiler sees no type, the binding may still know better.
            let bound: HashMap<(String, u32), Certainty> = self
                .uses(&*self.graph()?, of)?
                .into_iter()
                .map(|m| ((m.path, m.line), m.certainty))
                .collect();
            for m in &spelled {
                let at = (m.path.clone(), m.line);
                if unresolved.contains(&at) {
                    let certainty = match bound.get(&at) {
                        Some(known) => *known,
                        // `x.name` on an unknown `x` is hardly a module's function.
                        None if of.container.is_none() => continue,
                        None => Certainty::Possible,
                    };
                    out.push(Mention {
                        certainty: certainty.max(Certainty::Likely),
                        ..m.clone()
                    });
                }
            }
        }
        out.sort_by(|a, b| {
            (a.certainty, is_test(&a.path), &a.path, a.line).cmp(&(
                b.certainty,
                is_test(&b.path),
                &b.path,
                b.line,
            ))
        });
        Ok(Some(out))
    }

    fn blob(&self, path: &str) -> Result<Option<i64>> {
        self.index.read(|c| {
            c.prepare_cached("select blob from files where root=?1 and path=?2")?
                .query_map([&self.key, path], |r| r.get(0))?
                .next()
                .transpose()
        })
    }

    /// The one definition a question that needs exactly one is about.
    fn one(&self, name: &str, at: &Where) -> Result<std::result::Result<Definition, Value>> {
        let mut found = self.select(name, at)?;
        if found.len() == 1 {
            return Ok(Ok(found.remove(0)));
        }
        Ok(Err(json!({
            "refused": if found.is_empty() { "no definition of that name is indexed" } else { "several definitions have this name: give path and line" },
            "definitions": found.iter().take(MAX_DEFINITIONS).map(Definition::show).collect::<Vec<_>>(),
        })))
    }

    fn read(&self, path: &str, from: u32, to: Option<u32>, whole: bool) -> Result<Value> {
        // Only what the index lists, so that the same files stay withheld.
        if self.paths()?.binary_search(&path.to_string()).is_err() {
            return Ok(json!({ "path": path, "found": false }));
        }
        let Some(bytes) = read_beneath(self.root, path) else {
            return Ok(json!({ "path": path, "found": false }));
        };
        let hash = super::edit::hash_of(&bytes);
        let Ok(text) = String::from_utf8(bytes) else {
            return Ok(json!({ "path": path, "found": false }));
        };
        if whole {
            return Ok(json!({ "path": path, "found": true, "hash": hash, "text": text }));
        }
        let total = text.lines().count() as u32;
        let last = to
            .unwrap_or(u32::MAX)
            .min(from.saturating_add(MAX_READ_LINES - 1))
            .min(total);
        let mut size = 0;
        let mut lines = Vec::new();
        for line in text.lines().take(last as usize).skip(from as usize - 1) {
            size += line.len() + 1;
            if size > MAX_READ_BYTES {
                break;
            }
            lines.push(line);
        }
        Ok(json!({
            "path": path, "found": true, "hash": hash, "totalLines": total,
            "line": from, "endLine": from as usize + lines.len() - lines.len().min(1),
            "text": lines.join("\n"),
        }))
    }

    fn compiled_implementations(&self, of: &Definition) -> Result<Option<Vec<(String, u32)>>> {
        if of.local || !compilable(&of.path) || self.compiled.borrow().asked() >= MAX_COMPILED {
            return Ok(None);
        }
        let mut candidates: BTreeMap<&str, Vec<u32>> = BTreeMap::new();
        let container = of.container.as_deref().unwrap_or(&of.name);
        let (named, types) = (self.mentions_of(&of.name)?, self.mentions_of(container)?);
        for m in named.iter().chain(&types).filter(|m| compilable(&m.path)) {
            candidates.entry(&m.path).or_default().push(m.line);
        }
        let asked = self.ask_compiler(json!({
            "op": "implementations", "path": of.path, "line": of.line, "name": of.name, "candidates": candidates,
        }));
        self.go_on()?;
        let answer = match asked {
            Ok(answer) => answer,
            Err(reason) => {
                self.compiled.borrow_mut().skip(reason);
                return Ok(None);
            }
        };
        self.compiled.borrow_mut().answered += 1;
        let place = |v: &Value| Some((v[0].as_str()?.to_string(), v[1].as_u64()? as u32));
        let found = answer["implementations"].as_array().into_iter().flatten();
        Ok(Some(
            found
                .filter_map(place)
                .filter(|at| *at != (of.path.clone(), of.line))
                .collect(),
        ))
    }

    /// What is defined on a line, the smallest first.
    fn definition_at(&self, path: &str, line: u32) -> Result<Option<Definition>> {
        let name = self.index.read(|c| {
            c.prepare_cached(
                "select s.name from files f join symbols s on f.blob=s.blob
                 where f.root=?1 and f.path=?2 and s.line=?3 and s.kind<>'impl' order by s.end_line limit 1",
            )?
            .query_row(params![self.key, path, line], |r| r.get::<_, String>(0))
            .optional()
        })?;
        let Some(name) = name else { return Ok(None) };
        let found = self.definitions_in(Some(path), &name)?;
        Ok(found.into_iter().find(|d| d.line == line))
    }

    fn hover(&self, name: &str, at: &Where) -> Result<Value> {
        let of = match self.one(name, at)? {
            Ok(of) => of,
            Err(refusal) => return Ok(refusal),
        };
        let asked = self.ask_compiler(
            json!({ "op": "hover", "path": of.path, "line": of.line, "name": of.name }),
        );
        self.go_on()?;
        Ok(match asked {
            Ok(mut answer) => {
                answer["definition"] = of.show();
                answer
            }
            Err(reason) => json!({ "refused": reason, "definitions": [of.show()] }),
        })
    }

    /// Never falls back to spelling: a rename that misses a use breaks the code.
    fn rename(&self, name: &str, at: &Where, new_name: &str) -> Result<Value> {
        let of = match self.one(name, at)? {
            Ok(of) => of,
            Err(refusal) => return Ok(refusal),
        };
        let spelled = self.mentions_of(&of.name)?;
        let mut candidates: BTreeMap<&str, Vec<u32>> = BTreeMap::new();
        for m in &spelled {
            candidates.entry(&m.path).or_default().push(m.line);
        }
        let asked = self.ask_compiler(json!({
            "op": "rename", "path": of.path, "line": of.line, "name": of.name,
            "newName": new_name, "candidates": candidates,
        }));
        self.go_on()?;
        let mut answer = match asked {
            Ok(answer) => answer,
            Err(reason) => return Ok(json!({ "refused": reason, "definitions": [of.show()] })),
        };
        for edit in answer["edits"].as_array_mut().into_iter().flatten() {
            let path = edit["path"].as_str().unwrap_or_default().to_string();
            let bytes =
                read_beneath(self.root, &path).ok_or_else(|| format!("{path} disappeared"))?;
            edit["expectHash"] = json!(super::edit::hash_of(&bytes));
        }
        answer["definition"] = of.show();
        Ok(answer)
    }

    fn diagnostics(&self, paths: &[String], touched: &[String]) -> Result<Value> {
        let graph = self.graph()?;
        let mut all: Vec<String> = paths.to_vec();
        // Nearest first. Not only direct importers: many import through an index file.
        let importers = graph.dependents(paths);
        let importers = importers.into_iter().map(|(path, _)| path);
        let mut importers: Vec<String> = importers.filter(|p| compilable(p)).collect();
        let affected = importers.len();
        // Those that mention what was changed come first, by the rarest name.
        let mut names = Vec::new();
        for name in touched.iter().take(200) {
            let users = self.mentions_of(name)?;
            let users: BTreeSet<String> = users.into_iter().map(|m| m.path).collect();
            names.push(users);
        }
        names.retain(|users| !users.is_empty());
        names.sort_by_key(BTreeSet::len);
        let rank = |path: &String| names.iter().position(|users| users.contains(path));
        importers.sort_by_cached_key(|path| rank(path).unwrap_or(usize::MAX));
        let likely = importers.iter().filter(|path| rank(path).is_some()).count();
        importers.truncate(MAX_CHECKED);
        all.extend(importers);
        let asked = self.ask_compiler(
            json!({ "op": "diagnostics", "paths": all, "likely": paths.len() + likely }),
        );
        self.go_on()?;
        Ok(match asked {
            Ok(mut answer) => {
                let checked = answer["checked"].as_array().map_or(0, Vec::len);
                answer["notChecked"] = json!((paths.len() + affected).saturating_sub(checked));
                answer
            }
            Err(reason) => json!({ "refused": reason }),
        })
    }

    /// Only for paths that came out of this workspace's own index.
    fn text(&self, path: &str) -> Option<String> {
        String::from_utf8(read_beneath(self.root, path)?).ok()
    }

    fn paths(&self) -> Result<Arc<Vec<String>>> {
        self.index.paths(&self.key)
    }

    /// Fails when the caller gave up, so that a long answer ends early.
    pub fn go_on(&self) -> Result<()> {
        if (self.stop)() {
            return Err("stopped".into());
        }
        Ok(())
    }

    pub fn definitions(&self, name: &str) -> Result<Vec<Definition>> {
        self.definitions_in(None, name)
    }

    /// Only those in the file `path`, when given.
    pub fn definitions_in(&self, path: Option<&str>, name: &str) -> Result<Vec<Definition>> {
        let within = match path {
            // `+`: a common name has far more rows than one file.
            Some(_) => "+s.name=?2 and f.path=?3",
            None => "s.name=?2 and ?3 is null",
        };
        let query = |c: &Connection| {
            c.prepare_cached(&format!(
                "select f.path,s.name,s.kind,s.line,s.end_line,s.container,s.local,s.ty,s.params
                 from files f join symbols s on f.blob=s.blob
                 where {within} and f.root=?1 and s.kind<>'impl'"
            ))?
            .query_map(params![self.key, name, path], |r| {
                Ok(Definition {
                    path: r.get(0)?,
                    name: r.get(1)?,
                    kind: r.get(2)?,
                    line: r.get(3)?,
                    end_line: r.get(4)?,
                    container: r.get(5)?,
                    local: r.get(6)?,
                    ty: r.get(7)?,
                    params: r.get(8)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()
        };
        let mut found = self.index.read(query)?;
        // Same spelling first, then product code, then a stable order.
        found.sort_by_cached_key(|d| {
            let property = d.kind == "property";
            (
                d.name != name,
                is_test(&d.path),
                property,
                d.path.clone(),
                d.line,
            )
        });
        Ok(found)
    }

    /// The definitions a question is about: `Type.member` picks the member of
    /// that type, `path` the definition in or imported by that file.
    fn select(&self, name: &str, at: &Where) -> Result<Vec<Definition>> {
        let (container, last) = match name.rsplit_once('.').or_else(|| name.rsplit_once("::")) {
            Some((container, last)) if !last.is_empty() => (Some(container), last),
            _ => (None, name),
        };
        let mut found = self.definitions(last)?;
        if found.iter().any(|d| d.name == last) {
            found.retain(|d| d.name == last);
        }
        if let Some(container) = container {
            let short = container.rsplit(['.', ':']).next();
            found.retain(|d| d.container.as_deref() == short);
        }
        if let Some(line) = at.line {
            // A declaration may start above its name, at a decorator.
            found.retain(|d| (d.line..=d.end_line).contains(&line));
            let nearest = found.iter().map(|d| d.line).max();
            found.retain(|d| Some(d.line) == nearest);
        }
        let Some(path) = at.path.as_deref() else {
            return Ok(found);
        };
        let here: Vec<Definition> = found.iter().filter(|d| d.path == path).cloned().collect();
        if !here.is_empty() || container.is_some() {
            return Ok(here);
        }
        Ok(match self.imported_as(&*self.graph()?, path, last)? {
            Some((path, name)) => {
                let mut found = self.definitions(&name)?;
                found.retain(|d| d.path == path && d.name == name && d.container.is_none());
                found
            }
            None => Vec::new(),
        })
    }

    fn symbols(&self, name: &str, at: &Where, limit: usize) -> Result<Value> {
        let found = self.select(name, at)?;
        Ok(json!({
            "total": found.len(),
            "symbols": found.iter().take(limit).map(Definition::show).collect::<Vec<_>>(),
        }))
    }

    /// Uses of any of `definitions`, surest first.
    fn uses_of(&self, definitions: &[Definition]) -> Result<Vec<Mention>> {
        let graph = self.graph()?;
        let mut out: Vec<Mention> = Vec::new();
        let mut seen: HashMap<(String, u32), usize> = HashMap::new();
        for definition in definitions.iter().take(MAX_DEFINITIONS) {
            let compiled = if definitions.len() <= MAX_COMPILED && !self.deep.get() {
                self.compiled_uses(definition)?
            } else {
                None
            };
            let uses = match compiled {
                Some(uses) => uses,
                None => self.uses(&graph, definition)?,
            };
            for mention in uses {
                match seen.entry((mention.path.clone(), mention.line)) {
                    std::collections::hash_map::Entry::Occupied(at) => {
                        let known = &mut out[*at.get()];
                        known.certainty = known.certainty.min(mention.certainty);
                    }
                    std::collections::hash_map::Entry::Vacant(slot) => {
                        slot.insert(out.len());
                        out.push(mention);
                    }
                }
            }
        }
        out.sort_by_key(|m| m.certainty);
        Ok(out)
    }

    fn references(&self, name: &str, at: &Where, limit: usize) -> Result<Value> {
        let definitions = self.select(name, at)?;
        // Defined outside this workspace: only the spelling can be searched.
        let external = definitions.is_empty() && at.line.is_none();
        // Telling thousands of `new`s apart helps nobody who did not say which.
        let many = definitions.len() > MAX_DEFINITIONS;
        let found = if many || external && at.path.is_none() {
            self.mentions_of(name)?
        } else {
            self.uses_of(&definitions)?
        };
        let mut counts = BTreeMap::new();
        for mention in &found {
            *counts.entry(mention.certainty.name()).or_insert(0usize) += 1;
        }
        let mut sources: HashMap<&str, Vec<String>> = HashMap::new();
        let mut out = Vec::new();
        for mention in found.iter().take(limit) {
            let text = sources.entry(&mention.path).or_insert_with(|| {
                let text = self.text(&mention.path).unwrap_or_default();
                text.lines().map(clip).collect()
            });
            out.push(json!({
                "path": mention.path,
                "line": mention.line,
                "text": text.get((mention.line as usize).wrapping_sub(1)),
                "call": mention.flags & Use::CALL != 0,
                "within": self.enclosing(mention)?.map(|d| qualified(&d)),
                "certainty": mention.certainty.name(),
                "test": is_test(&mention.path),
            }));
        }
        Ok(json!({
            "total": found.len(),
            "counts": counts,
            "definitions": definitions.iter().take(MAX_DEFINITIONS).map(Definition::show).collect::<Vec<_>>(),
            "definitionsOmitted": definitions.len().saturating_sub(MAX_DEFINITIONS),
            "references": out,
            "basis": if many {
                "too many definitions share this name: every use of the spelling is listed; give a path or Type.member"
            } else if external {
                "not defined in this workspace; every use of the spelling is listed"
            } else {
                "exact: follows scopes, imports and declared types; likely: rests on a convention or a unique name; possible: same member name on a value of unknown type"
            },
        }))
    }

    /// Every use of a spelling, whatever it refers to.
    fn mentions_of(&self, name: &str) -> Result<Vec<Mention>> {
        let name = name.rsplit(['.', ':']).next().unwrap_or(name);
        let rows: Vec<(String, i64, String)> = self.index.read(|c| {
            c.prepare_cached(
                "select f.path,r.blob,r.lines from refs r join files f on f.blob=r.blob
                 where r.name=?2 and f.root=?1 order by f.path",
            )?
            .query_map([&self.key, name], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect()
        })?;
        let mut out = Vec::new();
        for (path, blob, lines) in &rows {
            out.extend(decode(lines).map(|(line, flags)| Mention {
                path: path.clone(),
                blob: *blob,
                line,
                flags,
                certainty: Certainty::Possible,
            }));
        }
        out.sort_by(|a, b| {
            (is_test(&a.path), &a.path, a.line).cmp(&(is_test(&b.path), &b.path, b.line))
        });
        out.dedup_by(|a, b| a.path == b.path && a.line == b.line);
        Ok(out)
    }

    /// The innermost function, method or type around a mention.
    fn enclosing(&self, mention: &Mention) -> Result<Option<Definition>> {
        self.index.read(|c| {
            let mut statement = c.prepare_cached(
                "select name,kind,line,end_line,container,local,ty,params from symbols
                 where blob=?1 and line<=?2 and end_line>=?2 and kind not in ('property','impl')
                 order by line desc, end_line limit 1",
            )?;
            let mut rows = statement.query(params![mention.blob, mention.line])?;
            let found = rows.next()?.map(|r| {
                Ok(Definition {
                    path: mention.path.clone(),
                    name: r.get(0)?,
                    kind: r.get(1)?,
                    line: r.get(2)?,
                    end_line: r.get(3)?,
                    container: r.get(4)?,
                    local: r.get(5)?,
                    ty: r.get(6)?,
                    params: r.get(7)?,
                })
            });
            found.transpose()
        })
    }

    /// Follows uses outwards, symbol by symbol. Steps beyond the first only
    /// continue from sure ones, or a guess would multiply.
    fn dependents(
        &self,
        seeds: Vec<Definition>,
        depth: u32,
        calls_only: bool,
    ) -> Result<(Vec<Dependent>, bool)> {
        let identity = |d: &Definition| (d.path.clone(), d.line, d.name.clone());
        let mut seen: HashSet<_> = seeds.iter().map(identity).collect();
        let mut out: Vec<Dependent> = Vec::new();
        let mut frontier = seeds;
        for step in 1..=depth {
            let mut next = Vec::new();
            // Hundreds of questions to the compiler would take too long.
            self.deep.set(step > 1);
            for mention in self.uses_of(&frontier)? {
                self.go_on()?;
                if mention.flags & Use::IMPORT != 0
                    || (calls_only && mention.flags & Use::CALL == 0)
                    || (step > 1 && mention.certainty == Certainty::Possible)
                {
                    continue;
                }
                // Code outside any function belongs to the file itself.
                let at = self.enclosing(&mention)?.unwrap_or_else(|| Definition {
                    path: mention.path.clone(),
                    name: String::new(),
                    kind: "file".into(),
                    line: 0,
                    end_line: 0,
                    container: None,
                    local: false,
                    ty: None,
                    params: None,
                });
                if !seen.insert(identity(&at)) {
                    continue;
                }
                if out.len() == MAX_DEPENDENTS {
                    return Ok((out, true));
                }
                if at.kind != "file" && mention.certainty != Certainty::Possible {
                    next.push(at.clone());
                }
                out.push(Dependent {
                    at,
                    line: mention.line,
                    depth: step,
                    certainty: mention.certainty,
                });
            }
            frontier = next;
            if frontier.len() > MAX_DEFINITIONS && step < depth {
                return Ok((out, true));
            }
        }
        Ok((out, false))
    }

    fn callers(&self, name: &str, at: &Where, depth: u32, limit: usize) -> Result<Value> {
        let definitions = self.select(name, at)?;
        let shown: Vec<Value> = definitions
            .iter()
            .take(MAX_DEFINITIONS)
            .map(Definition::show)
            .collect();
        let omitted = definitions.len().saturating_sub(MAX_DEFINITIONS);
        let ambiguous = ambiguity(&definitions);
        let (found, truncated) = match ambiguous {
            Some(_) => (Vec::new(), true),
            None => self.dependents(definitions, depth, true)?,
        };
        Ok(json!({
            "ambiguous": ambiguous,
            "definitions": shown,
            "definitionsOmitted": omitted,
            "total": found.len(),
            "truncated": truncated || omitted > 0 || found.len() > limit,
            "callers": found.iter().take(limit).map(Dependent::show).collect::<Vec<_>>(),
        }))
    }

    fn callees_of(&self, name: &str, at: &Where) -> Result<Value> {
        let graph = self.graph()?;
        let mut definitions = self.select(name, at)?;
        definitions.truncate(5);
        let mut out = Vec::new();
        for definition in &definitions {
            for callee in self.callees(&graph, definition)? {
                out.push(json!({
                    "from": qualified(definition), "name": callee.name, "line": callee.line,
                    "certainty": callee.certainty.name(),
                    "targets": callee.targets.iter().map(Definition::show).collect::<Vec<_>>(),
                }));
            }
        }
        Ok(json!({
            "definitions": definitions.iter().map(Definition::show).collect::<Vec<_>>(),
            "callees": out,
            "basis": "calls to code outside this workspace are left out",
        }))
    }

    fn implementations(&self, name: &str, at: &Where) -> Result<Value> {
        let graph = self.graph()?;
        let definitions = self.select(name, at)?;
        let mut out = Vec::new();
        for definition in definitions.iter().take(MAX_DEFINITIONS) {
            if let Some(places) = self.compiled_implementations(definition)? {
                for (path, line) in places {
                    let there = self.definition_at(&path, line)?;
                    let show = there.map_or_else(
                        || json!({ "path": path, "line": line, "name": definition.name, "test": is_test(&path) }),
                        |d| d.show(),
                    );
                    if out.len() < MAX_LIMIT as usize && !out.contains(&show) {
                        out.push(show);
                    }
                }
                continue;
            }
            let own = (definition.path.clone(), definition.name.clone());
            if let Some(container) = &definition.container {
                let owner = (definition.path.clone(), container.clone());
                let types = self.related_types(&graph, owner.clone(), &definition.name)?;
                for other in self.definitions(&definition.name)? {
                    let Some(container) = other.container.clone() else {
                        continue;
                    };
                    let here = (other.path.clone(), container);
                    if other.name == definition.name && here != owner && types.contains(&here) {
                        out.push(other.show());
                    }
                }
            } else if definition.is_type() {
                let mut queue = vec![own.clone()];
                let mut seen = HashSet::from([own]);
                while let Some(ty) = queue.pop() {
                    for (heir, line) in self.heirs(&graph, &ty)? {
                        if out.len() < MAX_LIMIT as usize && seen.insert(heir.clone()) {
                            out.push(json!({
                                "path": heir.0, "name": heir.1, "line": line, "extends": ty.1,
                                "test": is_test(&heir.0),
                            }));
                            queue.push(heir);
                        }
                    }
                }
            }
        }
        Ok(json!({
            "definitions": definitions.iter().take(MAX_DEFINITIONS).map(Definition::show).collect::<Vec<_>>(),
            "implementations": out,
            "basis": "the compiler where it answered; otherwise declared inheritance only, so a type that merely has the same shape is not found",
        }))
    }

    fn outline(&self, path: &str) -> Result<Value> {
        let symbols: Vec<Value> = self.index.read(|c| {
            c.prepare_cached(
                "select s.name,s.kind,s.line,s.end_line,s.container from symbols s
                 join files f on f.blob=s.blob where f.root=?1 and f.path=?2 order by s.line limit 1000",
            )?
            .query_map([&self.key, path], |r| {
                Ok(json!({
                    "name": r.get::<_, String>(0)?, "kind": r.get::<_, String>(1)?,
                    "line": r.get::<_, u32>(2)?, "endLine": r.get::<_, u32>(3)?,
                    "container": r.get::<_, Option<String>>(4)?,
                }))
            })?
            .collect()
        })?;
        let graph = self.graph()?;
        Ok(json!({
            "path": path,
            "indexed": self.paths()?.binary_search_by(|p| p.as_str().cmp(path)).is_ok(),
            "language": Lang::of(path).name(),
            "symbols": symbols,
            "imports": graph.imports.get(path),
            "importedBy": graph.importers.get(path).map(|i| i.iter().take(200).collect::<Vec<_>>()),
        }))
    }

    fn search(
        &self,
        text: &str,
        prefix: &str,
        case_sensitive: bool,
        limit: usize,
    ) -> Result<Value> {
        let grams: Vec<String> = grams(text)
            .split_whitespace()
            .take(64)
            .map(|gram| format!("\"{gram}\""))
            .collect();
        let grams = grams.join(" AND ");
        let files: Vec<String> = self.index.read(|c| {
            c.prepare_cached(
                "select f.path from grams g join files f on f.blob=g.rowid
                 where grams match ?2 and f.root=?1 and substr(f.path,1,length(?3))=?3
                 order by f.path",
            )?
            .query_map([&self.key, &grams, prefix], |r| r.get(0))?
            .collect()
        })?;
        // The index only narrows the files; the lines come from the disk.
        let needle = if case_sensitive {
            text.to_string()
        } else {
            text.to_lowercase()
        };
        let mut matches = Vec::new();
        let mut truncated = false;
        'files: for path in &files {
            self.go_on()?;
            for (i, line) in self.text(path).unwrap_or_default().lines().enumerate() {
                let hit = if case_sensitive {
                    line.contains(&needle)
                } else {
                    line.to_lowercase().contains(&needle)
                };
                if hit {
                    if matches.len() == limit {
                        truncated = true;
                        break 'files;
                    }
                    matches.push(json!({ "path": path, "line": i + 1, "text": clip(line) }));
                }
            }
        }
        Ok(json!({ "matches": matches, "truncated": truncated }))
    }

    pub fn graph(&self) -> Result<Arc<ImportGraph>> {
        let paths = self.paths()?;
        self.index.graph(&self.key, || self.build_graph(paths))
    }

    fn build_graph(&self, paths: Arc<Vec<String>>) -> Result<ImportGraph> {
        let imports: Vec<(String, String)> = self.index.read(|c| {
            c.prepare_cached(
                "select f.path,i.spec from files f join imports i on i.blob=f.blob
                 where f.root=?1 and i.name=''",
            )?
            .query_map([&self.key], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect()
        })?;
        let exports: Vec<(String, String, String, String)> =
            self.index.read(|c| {
                c.prepare_cached(
                "select f.path,e.name,e.source,e.spec from files f join exports e on e.blob=f.blob
                 where f.root=?1 and e.spec<>''",
            )?
            .query_map([&self.key], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .collect()
            })?;
        let resolver = Resolver::new(paths, |path| self.text(path));
        Ok(ImportGraph::build(resolver, &imports, exports))
    }

    /// Files that import the seeds, directly or not. For a symbol also the
    /// functions that really use it, which are usually far fewer.
    fn impact(&self, path: Option<&str>, symbol: Option<&str>) -> Result<Value> {
        let definitions = match symbol {
            Some(symbol) => self.select(
                symbol,
                &Where {
                    path: path.map(str::to_string),
                    line: None,
                },
            )?,
            None => Vec::new(),
        };
        let seeds: BTreeSet<String> = match symbol {
            Some(_) => definitions.iter().map(|d| d.path.clone()).collect(),
            None => path.into_iter().map(str::to_string).collect(),
        };
        let seeds: Vec<String> = seeds.into_iter().collect();
        let known = self.paths()?;
        let dependents = self.graph()?.dependents(&seeds);
        let (tests, code): (Vec<_>, Vec<_>) = dependents.iter().partition(|(p, _)| is_test(p));
        let show = |files: &[&(String, u32)]| {
            files
                .iter()
                .take(MAX_LIMIT as usize)
                .map(|(path, distance)| json!({ "path": path, "distance": distance }))
                .collect::<Vec<_>>()
        };
        let mut answer = json!({
            "seeds": seeds.iter().filter(|s| known.binary_search(s).is_ok()).collect::<Vec<_>>(),
            "totalDependents": code.len(),
            "totalTests": tests.len(),
            "dependents": show(&code),
            "tests": show(&tests),
            "basis": "static import graph; runtime lookups, Go imports and generated code are not followed",
        });
        if symbol.is_some() {
            let ambiguous = ambiguity(&definitions);
            let (affected, truncated) = match ambiguous {
                Some(_) => (Vec::new(), true),
                None => self.dependents(definitions, 4, false)?,
            };
            answer["ambiguous"] = json!(ambiguous);
            let tests: BTreeSet<&str> = affected
                .iter()
                .map(|d| d.at.path.as_str())
                .filter(|p| is_test(p))
                .collect();
            answer["affected"] = affected.iter().map(Dependent::show).collect();
            answer["affectedTruncated"] = json!(truncated);
            answer["affectedTests"] = json!(tests);
        }
        Ok(answer)
    }

    fn context(&self, query: &str, budget: u32) -> Result<Value> {
        let terms = query_terms(query);
        let about_tests = terms.iter().any(|t| t.starts_with("test"));
        let about_examples = terms
            .iter()
            .any(|t| t.starts_with("example") || t == "benchmark");
        let about_docs = terms
            .iter()
            .any(|t| t.starts_with("doc") || t == "readme" || t == "changelog");
        let mut found: HashMap<(String, u32), Candidate> = HashMap::new();

        /* --- 1. words, ranked by BM25 --- */
        let expression = terms
            .iter()
            .map(|t| format!("\"{t}\""))
            .collect::<Vec<_>>()
            .join(" OR ");
        if !expression.is_empty() {
            // Ranks first and looks up files afterwards, in this order (`cross
            // join`): SQLite's planner can choose one that takes minutes.
            let ranked = |first: i64| {
                self.index.read(|c| {
                    c.prepare_cached(
                        "with best as materialized (select rowid id,bm25(chunk_text,3.0,1.0) s
                           from chunk_text where chunk_text match ?2 order by s limit ?3)
                         select f.path,b.hash,c.symbol,c.line,c.end_line,-t.s
                         from best t cross join chunks c on c.id=t.id
                         cross join files f on f.blob=c.blob cross join blobs b on b.id=c.blob
                         where f.root=?1 order by t.s limit ?4",
                    )?
                    .query_map(
                        rusqlite::params![self.key, expression, first, BY_WORDS as i64],
                        |r| {
                            Ok(Candidate {
                                path: r.get(0)?,
                                hash: r.get(1)?,
                                symbol: r.get(2)?,
                                line: r.get(3)?,
                                end_line: r.get(4)?,
                                score: r.get(5)?,
                                reasons: BTreeSet::from(["text"]),
                            })
                        },
                    )?
                    .collect::<rusqlite::Result<Vec<Candidate>>>()
                })
            };
            let mut rows = ranked(5 * BY_WORDS as i64)?;
            if rows.len() < BY_WORDS {
                // Few matches, or the best are in other workspaces: all of them.
                rows = ranked(-1)?;
            }
            let best = rows.first().map_or(1.0, |c| c.score).max(f64::MIN_POSITIVE);
            for mut candidate in rows {
                candidate.score /= best;
                found.insert((candidate.path.clone(), candidate.line), candidate);
            }
        }

        /* --- 1b. meaning: the nearest vectors --- */
        for (nearness, candidate) in self.nearest(query, about_tests, about_docs, about_examples)? {
            let entry = found
                .entry((candidate.path.clone(), candidate.line))
                .or_insert(candidate);
            entry.score += MEANING * nearness;
            entry.reasons.insert("meaning");
        }

        /* --- 2. names in the query that are defined here --- */
        for name in names_in(query) {
            // `runtime` in a sentence is weak evidence; `loadAgentRun` is not.
            let code_like = name.contains('_') || name.chars().skip(1).any(char::is_uppercase);
            let rows: Vec<Candidate> = self.index.read(|c| {
                c.prepare_cached(
                    "select f.path,b.hash,c.symbol,c.line,c.end_line from symbols s
                     join files f on f.blob=s.blob join blobs b on b.id=s.blob
                     join chunks c on c.blob=s.blob and s.line between c.line and c.end_line
                     where s.name=?2 and f.root=?1 limit 20",
                )?
                .query_map([&self.key, &name], |r| {
                    Ok(Candidate {
                        path: r.get(0)?,
                        hash: r.get(1)?,
                        symbol: r.get(2)?,
                        line: r.get(3)?,
                        end_line: r.get(4)?,
                        score: 0.0,
                        reasons: BTreeSet::new(),
                    })
                })?
                .collect()
            })?;
            for candidate in rows {
                let entry = found
                    .entry((candidate.path.clone(), candidate.line))
                    .or_insert(candidate);
                if entry.reasons.insert("definition") {
                    entry.score += if code_like { 0.5 } else { 0.1 };
                }
            }
        }

        /* --- 3. path words and import neighbours --- */
        let graph = self.graph()?;
        let mut by_score: Vec<(&str, f64)> =
            found.values().map(|c| (c.path.as_str(), c.score)).collect();
        by_score.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(b.0)));
        let mut leaders: Vec<String> = Vec::new();
        for (path, _) in by_score {
            if leaders.len() < 5 && !leaders.iter().any(|l| l == path) {
                leaders.push(path.to_string());
            }
        }
        let near: HashSet<&String> = leaders
            .iter()
            .flat_map(|l| {
                graph
                    .imports
                    .get(l)
                    .into_iter()
                    .chain(graph.importers.get(l))
            })
            .flatten()
            .collect();
        for candidate in found.values_mut() {
            let path_words = words(&candidate.path);
            let path_words: HashSet<&str> = path_words.split_whitespace().collect();
            let hits = terms
                .iter()
                .filter(|t| path_words.contains(t.as_str()))
                .count();
            if hits > 0 {
                candidate.score += hits as f64 / terms.len() as f64;
                candidate.reasons.insert("path");
            }
            if near.contains(&candidate.path) {
                candidate.score += 0.1;
                candidate.reasons.insert("imports");
            }
            if is_test(&candidate.path) && !about_tests {
                candidate.score *= 0.3;
            }
            if candidate.symbol.is_none() {
                candidate.score *= NAMELESS;
            }
            if matches!(Lang::of(&candidate.path), Lang::Text) && !about_docs {
                candidate.score *= 0.35;
            }
            if is_example(&candidate.path) && !about_examples {
                candidate.score *= 0.3;
            }
        }
        self.add_helpers(&mut found)?;

        /* --- 4. fill the budget, best first --- */
        let mut ranked: Vec<Candidate> = found.into_values().collect();
        ranked.sort_by(|a, b| {
            (b.score.total_cmp(&a.score))
                .then_with(|| a.path.cmp(&b.path))
                .then(a.line.cmp(&b.line))
        });
        let considered = ranked.len();
        let mut used = 0usize;
        let mut stale = 0usize;
        let mut taken: BTreeMap<String, Vec<(u32, u32)>> = BTreeMap::new();
        let mut copies: HashSet<(Vec<u8>, u32)> = HashSet::new();
        let mut sources: HashMap<String, Option<String>> = HashMap::new();
        let mut twins: HashMap<String, Vec<usize>> = HashMap::new();
        let mut out = Vec::new();
        let mut order: Vec<String> = Vec::new();
        // Sections there was no room for, in order of rank: a name and a line
        // cost little and save the reader a search.
        let mut named: Vec<String> = Vec::new();
        for c in ranked {
            if !order.contains(&c.path) {
                order.push(c.path.clone());
            }
            let ranges = taken.entry(c.path.clone()).or_default();
            if ranges.iter().any(|(a, b)| c.line <= *b && *a <= c.end_line)
                || copies.contains(&(c.hash.clone(), c.line))
            {
                continue;
            }
            let mut left_out = || {
                if let Some(symbol) = c.symbol.as_ref().filter(|_| c.end_line > c.line + 1) {
                    if named.len() < MAX_NAMED {
                        named.push(format!("{}:{}-{} {symbol}", c.path, c.line, c.end_line));
                    }
                }
            };
            if ranges.len() >= PER_FILE {
                left_out();
                continue;
            }
            if used + LEAST > budget as usize {
                left_out();
                continue;
            }
            let source = sources.entry(c.path.clone()).or_insert_with(|| {
                // The line numbers are only valid for the content indexed.
                self.text(&c.path)
                    .filter(|t| content_hash(Lang::of(&c.path), t.as_bytes())[..] == c.hash[..])
            });
            let Some(source) = source else {
                stale += 1;
                continue;
            };
            let text: String = source
                .split_inclusive('\n')
                .skip(c.line as usize - 1)
                .take((c.end_line - c.line + 1) as usize)
                .collect();
            let inner: Vec<u32> = if tokens(&text) <= SECTION {
                Vec::new()
            } else {
                self.index.read(|db| {
                    db.prepare_cached(
                        "select distinct s.line from symbols s join files f on f.blob=s.blob
                         where f.root=?1 and f.path=?2 and s.line between ?3 and ?4 order by s.line",
                    )?
                    .query_map(rusqlite::params![self.key, c.path, c.line, c.end_line], |r| r.get(0))?
                    .collect()
                })?
            };
            let (text, shown) = shorten(&text, c.line, &inner, &terms);
            let tokens = tokens(&text);
            if used + tokens > budget as usize {
                left_out();
                continue;
            }
            // The same function copied into a sibling package says nothing new.
            if let Some(symbol) = &c.symbol {
                let sizes = twins.entry(symbol.clone()).or_default();
                if sizes.iter().any(|s| s.abs_diff(tokens) * 5 <= tokens) {
                    left_out();
                    continue;
                }
                sizes.push(tokens);
            }
            used += tokens;
            ranges.push((c.line, c.end_line));
            copies.insert((c.hash.clone(), c.line));
            out.push(json!({
                "path": c.path, "symbol": c.symbol, "line": c.line, "endLine": c.end_line,
                "score": (c.score * 1000.0).round() / 1000.0, "reasons": c.reasons,
                "tokens": tokens, "text": text, "shown": shown,
            }));
        }
        taken.retain(|_, ranges| !ranges.is_empty());
        let related: BTreeSet<&String> = taken
            .keys()
            .filter(|p| !is_test(p))
            .filter_map(|p| graph.importers.get(p))
            .flatten()
            .filter(|p| is_test(p) && !taken.contains_key(*p))
            .take(20)
            .collect();
        Ok(json!({
            "chunks": out,
            "estimatedTokens": used,
            "budgetTokens": budget,
            "considered": considered,
            "staleSkipped": stale,
            "relatedTests": related,
            "leftOut": named,
            // Names cost little, so what the budget had no room for is not hidden.
            "alsoRelevant": order.iter().filter(|p| !taken.contains_key(*p)).take(10).collect::<Vec<_>>(),
        }))
    }
}

impl Workspace<'_> {
    /// The sections whose vectors are nearest to the query's, each with a
    /// nearness from 1 (the best) down to 0 (the last one listed).
    fn nearest(
        &self,
        query: &str,
        tests: bool,
        docs: bool,
        examples: bool,
    ) -> Result<Vec<(f64, Candidate)>> {
        let Some(embedder) = &self.index.embedder else {
            return Ok(Vec::new());
        };
        let wanted = embedder.embed(query);
        self.index.read(|c| {
            // Every vector is compared: 256 bytes a section, so a large
            // repository is some tens of megabytes, and nothing has to be kept
            // in step with the files.
            let mut near: Vec<(i32, String, i64, usize)> = Vec::new();
            let order = |a: &(i32, String, i64, usize), b: &(i32, String, i64, usize)| {
                b.0.cmp(&a.0).then_with(|| (&a.1, a.3).cmp(&(&b.1, b.3)))
            };
            // Nothing below this can still be among the nearest.
            let mut enough = i32::MIN;
            // File by file, so that the vectors of a file left out are not read.
            let mut files = c.prepare_cached("select path,blob from files where root=?1")?;
            let mut vectors = c.prepare_cached("select data from vectors where blob=?1")?;
            let mut rows = files.query([&self.key])?;
            while let Some(row) = rows.next()? {
                let path = row.get_ref(0)?.as_str()?;
                if (is_test(path) && !tests)
                    || (is_example(path) && !examples)
                    || (matches!(Lang::of(path), Lang::Text) && !docs)
                {
                    continue;
                }
                let blob: i64 = row.get(1)?;
                let mut stored = vectors.query([blob])?;
                let Some(row) = stored.next()? else {
                    continue;
                };
                for (n, vector) in row
                    .get_ref(0)?
                    .as_blob()?
                    .chunks_exact(wanted.len())
                    .enumerate()
                {
                    let score = similarity(&wanted, vector);
                    if score >= enough {
                        near.push((score, path.to_string(), blob, n));
                    }
                }
                if near.len() >= 4 * NEAREST {
                    near.sort_unstable_by(order);
                    near.truncate(NEAREST);
                    enough = near[NEAREST - 1].0;
                }
            }
            near.sort_unstable_by(order);
            near.truncate(NEAREST);
            let (best, last) = (
                near.first().map_or(0, |n| n.0),
                near.last().map_or(0, |n| n.0),
            );
            let mut section = c.prepare_cached(
                "select b.hash,c.symbol,c.line,c.end_line from chunks c join blobs b on b.id=c.blob
                 where c.blob=?1 order by c.id limit 1 offset ?2",
            )?;
            near.into_iter()
                .map(|(score, path, blob, n)| {
                    let candidate = section.query_row(rusqlite::params![blob, n as i64], |r| {
                        Ok(Candidate {
                            path,
                            hash: r.get(0)?,
                            symbol: r.get(1)?,
                            line: r.get(2)?,
                            end_line: r.get(3)?,
                            score: 0.0,
                            reasons: BTreeSet::new(),
                        })
                    })?;
                    Ok((
                        f64::from(score - last) / f64::from((best - last).max(1)),
                        candidate,
                    ))
                })
                .collect()
        })
    }

    /// Adds what the best functions call in their own file, and what calls
    /// them there. A task names what is to happen; the code that does it often
    /// sits in a helper that shares no word with the task.
    fn add_helpers(&self, found: &mut HashMap<(String, u32), Candidate>) -> Result<()> {
        let mut leaders: Vec<Candidate> = found
            .values()
            .filter(|c| c.symbol.is_some())
            .cloned()
            .collect();
        leaders.sort_by(|a, b| {
            (b.score.total_cmp(&a.score))
                .then_with(|| a.path.cmp(&b.path))
                .then(a.line.cmp(&b.line))
        });
        leaders.truncate(HELPED);
        let mut files: HashMap<String, Vec<(Candidate, HashSet<String>)>> = HashMap::new();
        for leader in &leaders {
            if files.contains_key(&leader.path) {
                continue;
            }
            let text = self.text(&leader.path).unwrap_or_default();
            let lines: Vec<&str> = text.lines().collect();
            let sections: Vec<Candidate> = self.index.read(|c| {
                c.prepare_cached(
                    "select c.symbol,c.line,c.end_line from files f join chunks c on c.blob=f.blob
                     where f.root=?1 and f.path=?2 and c.symbol is not null and c.end_line>c.line+1",
                )?
                .query_map([&self.key, &leader.path], |r| {
                    Ok(Candidate {
                        path: leader.path.clone(),
                        hash: leader.hash.clone(),
                        symbol: r.get(0)?,
                        line: r.get(1)?,
                        end_line: r.get(2)?,
                        score: 0.0,
                        reasons: BTreeSet::from(["called nearby"]),
                    })
                })?
                .collect()
            })?;
            let named = |c: &Candidate| {
                let end = (c.end_line as usize).min(lines.len());
                let own = lines.get(c.line as usize - 1..end).unwrap_or_default();
                own.iter()
                    .filter(|l| !l.trim_start().starts_with(['*', '#', '/']))
                    .flat_map(|l| l.split(|c: char| !c.is_alphanumeric() && c != '_' && c != '$'))
                    .filter(|w| w.len() > 2)
                    .map(str::to_string)
                    .collect()
            };
            files.insert(
                leader.path.clone(),
                sections
                    .into_iter()
                    .map(|c| {
                        let names = named(&c);
                        (c, names)
                    })
                    .collect(),
            );
        }
        let short = |c: &Candidate| {
            let name = c.symbol.as_deref().unwrap_or_default();
            name.rsplit('.').next().unwrap_or(name).to_string()
        };
        for leader in leaders {
            let sections = &files[&leader.path];
            let Some((_, uses)) = sections.iter().find(|(c, _)| c.line == leader.line) else {
                continue;
            };
            for (other, others_uses) in sections {
                let related = uses.contains(&short(other)) || others_uses.contains(&short(&leader));
                if other.line == leader.line || !related {
                    continue;
                }
                let entry = found
                    .entry((other.path.clone(), other.line))
                    .or_insert_with(|| other.clone());
                if entry.score < leader.score * HELPER_SHARE {
                    entry.score = leader.score * HELPER_SHARE;
                    entry.reasons.insert("called nearby");
                }
            }
        }
        Ok(())
    }
}

/// A long section, cut down to its beginning and the lines that speak of the
/// query, with what was left out marked. Returns also which lines it shows, or
/// none if it shows them all.
fn shorten(text: &str, first: u32, inner: &[u32], terms: &[String]) -> (String, Vec<(u32, u32)>) {
    if tokens(text) <= SECTION {
        return (text.to_string(), Vec::new());
    }
    let lines: Vec<&str> = text.split_inclusive('\n').collect();
    // The first line of code: a long comment may come before it.
    let code = lines
        .iter()
        .position(|l| !l.trim().is_empty() && !l.trim_start().starts_with(['*', '/', '#', '@']))
        .unwrap_or(0);
    let mut keep = vec![false; lines.len()];
    let mut left = (SECTION * 4) as isize;
    let mut take = |keep: &mut Vec<bool>, n: usize| {
        if n < lines.len() && !keep[n] && left > 0 {
            keep[n] = true;
            left -= lines[n].len() as isize;
        }
    };
    for n in code..code + 4 {
        take(&mut keep, n);
    }
    for line in inner {
        take(&mut keep, (line - first) as usize);
    }
    let mut best: Vec<(usize, usize)> = lines
        .iter()
        .enumerate()
        .map(|(n, line)| {
            let words = words(line);
            let here: HashSet<&str> = words.split_whitespace().collect();
            (
                terms.iter().filter(|t| here.contains(t.as_str())).count(),
                n,
            )
        })
        .collect();
    best.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
    for (_, n) in best {
        for near in n.saturating_sub(1)..=n + 1 {
            take(&mut keep, near);
        }
    }
    let mut out = String::new();
    let mut shown: Vec<(u32, u32)> = Vec::new();
    let mut n = 0;
    while n < lines.len() {
        let from = n;
        while n < lines.len() && keep[n] == keep[from] {
            n += 1;
        }
        let (a, b) = (first + from as u32, first + n as u32 - 1);
        // A gap of a line or two costs as much to mark as to show.
        if keep[from] || n - from <= 2 {
            out.extend(lines[from..n].iter().copied());
            match shown.last_mut() {
                Some(last) if last.1 + 1 == a => last.1 = b,
                _ => shown.push((a, b)),
            }
        } else {
            out.push_str(&format!("… lines {a}-{b} …\n"));
        }
    }
    (out, shown)
}

/// shortcut: 4 bytes per token is a rough estimate for code, use a real
/// tokenizer if budgets must be exact for one model.
fn tokens(text: &str) -> usize {
    text.len().div_ceil(4)
}

fn clip(line: &str) -> String {
    line.trim().chars().take(MAX_LINE_CHARS).collect()
}

pub fn is_test(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    [".test.", ".spec.", "_test.", "_tests."]
        .iter()
        .any(|m| name.contains(m))
        || name.starts_with("test_")
        || matches!(name, "tests.rs" | "conftest.py")
        || path.split('/').any(|dir| {
            matches!(dir, "tests" | "test" | "__tests__" | "e2e")
                || dir.contains("fixtures")
                || dir == "testdata"
        })
}

/// Code that shows or measures something, not the code that does it.
fn is_example(path: &str) -> bool {
    path.split('/').any(|dir| {
        matches!(
            dir,
            "examples"
                | "example"
                | "benchmarks"
                | "benchmark"
                | "bench"
                | "demo"
                | "demos"
                | "docs"
                | "www"
                | "website"
                | "playground"
                | "playgrounds"
        )
    })
}

const STOP_WORDS: &[&str] = &[
    "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "does", "for", "from", "how",
    "if", "in", "into", "is", "it", "its", "not", "of", "on", "or", "should", "so", "that", "the",
    "then", "this", "to", "we", "what", "when", "where", "which", "who", "why", "will", "with",
];

fn query_terms(query: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    words(query)
        .split_whitespace()
        .filter(|w| w.len() > 1 && !STOP_WORDS.contains(w) && seen.insert(w.to_string()))
        .take(40)
        .map(str::to_string)
        .collect()
}

fn names_in(query: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    query
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .filter(|w| w.len() > 2 && !STOP_WORDS.contains(&w.to_lowercase().as_str()))
        .filter(|w| seen.insert(w.to_string()))
        .take(40)
        .map(str::to_string)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_long_section_keeps_its_signature_its_inner_definitions_and_what_was_asked_for() {
        let filler = |n: usize| format!("    let value_{n} = compute({n}) + compute({n});\n");
        let mut lines: Vec<String> = vec![
            "/// Says what it does.\n".into(),
            "pub fn long() {\n".into(),
        ];
        lines.extend((0..80).map(filler));
        lines[40] = "    retry_after(delay);\n".into();
        lines[60] = "    fn inner() {}\n".into();
        let text: String = lines.concat();
        let (short, shown) = shorten(&text, 100, &[160], &["retry".to_string()]);
        for part in ["pub fn long() {", "retry_after(delay);", "fn inner() {}"] {
            assert!(short.contains(part), "{part} is missing in {short}");
        }
        assert!(tokens(&short) < SECTION + 60, "{}", tokens(&short));
        // Every line is either shown or within a gap that is marked, in order.
        let mut next = 100;
        for line in short.lines() {
            if let Some(gap) = line
                .strip_prefix("… lines ")
                .and_then(|l| l.strip_suffix(" …"))
            {
                let (a, b) = gap.split_once('-').unwrap();
                assert_eq!(a.parse::<u32>().unwrap(), next);
                next = b.parse::<u32>().unwrap() + 1;
            } else {
                assert!(
                    shown.iter().any(|(a, b)| (*a..=*b).contains(&next)),
                    "{next}"
                );
                assert_eq!(format!("{line}\n"), lines[next as usize - 100]);
                next += 1;
            }
        }
        assert_eq!(next as usize, 100 + lines.len());
        assert_eq!(
            shorten("short\n", 1, &[], &[]),
            ("short\n".to_string(), Vec::new())
        );
    }
}
