use std::path::Path;
use std::sync::Arc;

use serde_json::{json, Value};

use super::index::CodeIndex;
use super::query::Query;
use super::watch::Budget;
use super::CodeQuery;
use crate::capabilities::types::{test_support::ctx_for, Capability};
use crate::errors::ErrorCode;

struct Fixture {
    dir: tempfile::TempDir,
    index: CodeIndex,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let index = CodeIndex::open(&dir.path().join("index.sqlite3")).unwrap();
        Self { dir, index }
    }

    fn write(&self, path: &str, text: &str) {
        let path = self.dir.path().join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn ask(&self, workspace: &str, query: Value) -> Value {
        ask(&self.index, &self.dir.path().join(workspace), query)
    }
}

fn ask(index: &CodeIndex, root: &Path, query: Value) -> Value {
    let query: Query = serde_json::from_value(query).unwrap();
    query.validate().unwrap();
    query.run(index, root, &|| false, None).unwrap()
}

fn paths(answer: &Value) -> Vec<&str> {
    answer
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["path"].as_str().unwrap())
        .collect()
}

#[test]
fn every_kind_of_change_is_visible_to_the_very_next_query() {
    let f = Fixture::new();
    let find = |name: &str| f.ask("w", json!({"op": "symbols", "name": name}));
    f.write("w/a.ts", "export function alpha() {}\n");
    assert_eq!(paths(&find("alpha")["symbols"]), ["a.ts"]);

    // Same length, within the same clock tick: size and mtime prove nothing.
    f.write("w/a.ts", "export function gamma() {}\n");
    assert_eq!(find("alpha")["total"], 0);
    assert_eq!(find("gamma")["total"], 1);

    std::fs::rename(f.dir.path().join("w/a.ts"), f.dir.path().join("w/b.ts")).unwrap();
    let renamed = find("gamma");
    assert_eq!(paths(&renamed["symbols"]), ["b.ts"]);
    assert_eq!(
        renamed["index"]["analyzed"], 0,
        "a rename re-parses nothing"
    );
    assert_eq!(renamed["index"]["removed"], 1);

    std::fs::remove_file(f.dir.path().join("w/b.ts")).unwrap();
    assert_eq!(find("gamma")["total"], 0);
}

/// Everything the index knows about a workspace, by path.
fn contents(index: &CodeIndex, root: &Path) -> Vec<(String, Vec<u8>)> {
    index.sync(root, &|| false).unwrap();
    index
        .read(|c| {
            c.prepare("select path,hash from files f join blobs b on b.id=f.blob where root=?1 order by path")?
                .query_map([root.to_str()], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect()
        })
        .unwrap()
}

/// Random edits, compared after every step with an index that always looks at
/// every file, and at the end with one built from nothing.
#[test]
fn an_incremental_index_always_equals_a_fresh_one() {
    std::thread::scope(|scope| {
        for (seed, watches) in [(1u64, 10_000), (2, 10_000), (3, 10_000), (4, 3)] {
            scope.spawn(move || compare_with_fresh(seed, watches));
        }
    });
}

fn compare_with_fresh(seed: u64, watches: usize) {
    {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("w");
        std::fs::create_dir_all(root.join("d0/d1")).unwrap();
        let open = |name: &str, n| {
            CodeIndex::open_with(&dir.path().join(name), Budget::limited_to(n), None)
        };
        let index = open("live", watches).unwrap();
        contents(&index, &root);
        let mut random = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15);
        let mut pick = |n: usize| {
            random ^= random << 13;
            random ^= random >> 7;
            random ^= random << 17;
            (random % n as u64) as usize
        };
        let walking = open("walking", 0).unwrap();
        let mut scoped = 0;
        for step in 0..60 {
            for _ in 0..=pick(3) {
                let name = |p: &mut dyn FnMut(usize) -> usize| {
                    let dirs = ["", "d0/", "d0/d1/", "d2/", "d2/d3/", "target/", ".h/"];
                    let files = ["a.ts", "b.py", "c.txt", "x.log", "server.pem"];
                    root.join(format!("{}{}", dirs[p(dirs.len())], files[p(files.len())]))
                };
                let (a, b) = (name(&mut pick), name(&mut pick));
                let (da, db) = (a.parent().unwrap(), b.parent().unwrap());
                // Failures (missing source, directory in the way) are fine.
                let _ = match pick(9) {
                    0..=3 => std::fs::create_dir_all(da)
                        .and_then(|()| std::fs::write(&a, format!("export const v{step} = 1;\n"))),
                    4 => std::fs::rename(&a, &b),
                    5 => std::fs::remove_file(&a),
                    6 if da != root && db != root => std::fs::rename(da, db),
                    7 if da != root => std::fs::remove_dir_all(da),
                    8 => std::fs::write(da.join(".gitignore"), ["*.log\n", "d1/\n", ""][pick(3)]),
                    _ => std::os::unix::fs::symlink(&b, &a),
                };
            }
            let report = index.sync(&root, &|| false).unwrap();
            scoped += usize::from(!report.full_walk);
            let expected = contents(&walking, &root);
            assert_eq!(contents(&index, &root), expected, "seed {seed} step {step}");
            assert_eq!(report.files, expected.len(), "seed {seed} step {step}");
            let withheld = walking.sync(&root, &|| false).unwrap().withheld;
            assert_eq!(report.withheld, withheld, "seed {seed} step {step}");
        }
        let fresh = open("fresh", 0).unwrap();
        assert_eq!(contents(&index, &root), contents(&fresh, &root));
        assert_eq!(scoped > 20, watches > 100, "scoped syncs: {scoped}");
    }
}

#[test]
fn a_replaced_workspace_directory_and_new_exclude_rules_are_noticed() {
    let f = Fixture::new();
    let total = |name: &str| f.ask("w", json!({"op": "symbols", "name": name}))["total"].clone();
    f.write("w/a.ts", "export const first = 1;\n");
    assert_eq!(total("first"), 1);
    std::fs::rename(f.dir.path().join("w"), f.dir.path().join("old")).unwrap();
    f.write("w/a.ts", "export const second = 1;\n");
    assert_eq!((total("first"), total("second")), (json!(0), json!(1)));
    f.write("w/.git/info/exclude", "a.ts\n");
    assert_eq!(total("second"), 0);
}

#[test]
fn worktrees_share_analysis_but_never_results() {
    let f = Fixture::new();
    for n in 0..20 {
        let text = format!("export function shared{n}() {{}}\n");
        f.write(&format!("one/f{n}.ts"), &text);
        f.write(&format!("two/f{n}.ts"), &text);
    }
    f.write("one/only.ts", "export const secretPlan = 'hunter';\n");
    assert_eq!(
        f.ask("one", json!({"op": "symbols", "name": "shared1"}))["index"]["analyzed"],
        21
    );
    let two = f.ask("two", json!({"op": "symbols", "name": "secretPlan"}));
    assert_eq!(two["index"]["analyzed"], 0);
    assert_eq!(two["index"]["reused"], 20);
    assert_eq!(two["total"], 0);
    for query in [
        json!({"op": "references", "name": "secretPlan"}),
        json!({"op": "search", "text": "hunter"}),
        json!({"op": "context", "query": "secretPlan hunter"}),
        json!({"op": "outline", "path": "only.ts"}),
        json!({"op": "outline", "path": "../one/only.ts"}),
        json!({"op": "impact", "path": "../one/only.ts"}),
    ] {
        let mut answer = f.ask("two", query);
        for echoed in ["path", "index", "seeds"] {
            answer.as_object_mut().unwrap().remove(echoed);
        }
        let answer = answer.to_string();
        assert!(
            !answer.contains("hunter") && !answer.contains("only.ts"),
            "{answer}"
        );
    }
}

#[test]
fn concurrent_workspaces_index_correctly() {
    let f = Fixture::new();
    for w in 0..6 {
        for n in 0..40 {
            f.write(
                &format!("w{w}/f{n}.ts"),
                &format!("export function common{n}() {{}}\nexport const own{w}_{n} = {w};\n"),
            );
        }
    }
    std::thread::scope(|scope| {
        for w in 0..6 {
            let f = &f;
            // Two callers per workspace, so one workspace is also contended.
            for _ in 0..2 {
                scope.spawn(move || {
                    let workspace = format!("w{w}");
                    let mine = json!({"op": "symbols", "name": format!("own{w}_7")});
                    let other = json!({"op": "symbols", "name": format!("own{}_7", (w + 1) % 6)});
                    assert_eq!(f.ask(&workspace, mine)["total"], 1);
                    assert_eq!(f.ask(&workspace, other)["total"], 0);
                });
            }
        }
    });
}

#[test]
fn secrets_ignored_files_and_links_out_of_the_workspace_are_never_read() {
    let f = Fixture::new();
    f.write("outside.txt", "CANARY outside\n");
    f.write("w/.env", "CANARY=1\n");
    f.write("w/server.pem", "CANARY pem\n");
    f.write("w/.gitignore", "build/\n");
    f.write("w/build/out.js", "CANARY build\n");
    f.write("w/ok.ts", "export const fine = 1;\n");
    std::os::unix::fs::symlink(
        f.dir.path().join("outside.txt"),
        f.dir.path().join("w/link.ts"),
    )
    .unwrap();
    let answer = f.ask("w", json!({"op": "search", "text": "CANARY"}));
    assert_eq!(answer["matches"], json!([]));
    assert_eq!(answer["index"]["withheld"], 1, "reported, not hidden");

    // Swapped for a link after the walk: the open itself must refuse.
    std::os::unix::fs::symlink(f.dir.path(), f.dir.path().join("w/up")).unwrap();
    for path in ["link.ts", "up/outside.txt", "../outside.txt"] {
        assert!(
            super::index::read_beneath(&f.dir.path().join("w"), path).is_none(),
            "{path}"
        );
    }
}

#[test]
fn the_index_survives_a_restart_and_a_corrupt_file() {
    let dir = tempfile::tempdir().unwrap();
    let (path, root) = (dir.path().join("index.sqlite3"), dir.path().join("w"));
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("a.rs"), "pub fn alpha() {}\n").unwrap();
    std::thread::sleep(std::time::Duration::from_millis(40));
    let query = json!({"op": "symbols", "name": "alpha"});
    ask(&CodeIndex::open(&path).unwrap(), &root, query.clone());
    let again = ask(&CodeIndex::open(&path).unwrap(), &root, query.clone());
    assert_eq!(again["index"]["analyzed"], 0);
    assert_eq!(
        again["index"]["reused"], 0,
        "unchanged files are not even read"
    );

    std::fs::write(&path, vec![7u8; 9000]).unwrap();
    let rebuilt = ask(&CodeIndex::open(&path).unwrap(), &root, query);
    assert_eq!(rebuilt["total"], 1);
    assert_eq!(rebuilt["index"]["analyzed"], 1);
}

#[test]
fn references_impact_and_context_follow_the_import_graph() {
    let f = Fixture::new();
    f.write(
        "w/src/money.ts",
        "/** Adds the tax. */\nexport function addTax(n: number) {\n  return n * 1.2;\n}\n",
    );
    f.write(
        "w/src/cart.ts",
        "import { addTax } from './money';\nexport function total() {\n  return addTax(3);\n}\n",
    );
    f.write(
        "w/src/page.ts",
        "import { total } from './cart';\nexport const page = total();\n",
    );
    f.write(
        "w/src/cart.test.ts",
        "import { total } from './cart';\ntotal();\n",
    );
    f.write(
        "w/src/stranger.ts",
        "const addTax = 1;\nconsole.log(addTax);\n",
    );

    let refs = f.ask("w", json!({"op": "references", "name": "addTax"}));
    let call = refs["references"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["call"] == true)
        .unwrap();
    assert_eq!(
        (&call["path"], &call["within"]),
        (&json!("src/cart.ts"), &json!("total"))
    );
    assert_eq!(call["certainty"], "exact");
    let narrowed = f.ask(
        "w",
        json!({"op": "references", "name": "addTax", "path": "src/money.ts"}),
    );
    assert_eq!(paths(&narrowed["references"]), ["src/cart.ts"; 2]);
    let symbol = f.ask(
        "w",
        json!({"op": "impact", "symbol": "addTax", "path": "src/money.ts"}),
    );
    let affected: Vec<_> = symbol["affected"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| a["symbol"].as_str().unwrap())
        .collect();
    assert_eq!(affected, ["total", "page", ""]);
    assert_eq!(symbol["affectedTests"], json!(["src/cart.test.ts"]));

    let impact = f.ask("w", json!({"op": "impact", "path": "src/money.ts"}));
    assert_eq!(paths(&impact["dependents"]), ["src/cart.ts", "src/page.ts"]);
    assert_eq!(paths(&impact["tests"]), ["src/cart.test.ts"]);

    // The cached graph must not outlive the files it describes.
    f.write("w/src/page.ts", "export const page = 1;\n");
    let after = f.ask("w", json!({"op": "impact", "path": "src/money.ts"}));
    assert_eq!(paths(&after["dependents"]), ["src/cart.ts"]);

    let context = f.ask(
        "w",
        json!({"op": "context", "query": "how is tax added", "budgetTokens": 200}),
    );
    let chunk = context["chunks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["path"] == "src/money.ts")
        .unwrap();
    assert_eq!(chunk["symbol"], "addTax");
    assert!(chunk["text"].as_str().unwrap().starts_with("/** Adds"));
    assert!(context["estimatedTokens"].as_u64().unwrap() <= 200);
}

/// An agent copies what it reads into its edits, so a changed blank is a bug.
#[test]
fn reading_returns_the_lines_as_they_are() {
    let f = Fixture::new();
    f.write("w/src/a.ts", "function a() {\n  return 1;\n}\n\tlast\n");
    let read = |more: Value| {
        let mut ask = json!({"op": "read", "path": "src/a.ts"});
        ask.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        f.ask("w", ask)["text"].as_str().unwrap().to_string()
    };
    assert_eq!(read(json!({})), "function a() {\n  return 1;\n}\n\tlast");
    assert_eq!(read(json!({"line": 2, "endLine": 3})), "  return 1;\n}");
    assert_eq!(
        read(json!({"whole": true})),
        "function a() {\n  return 1;\n}\n\tlast\n"
    );
}

/// A task names what is to happen; the helper that does it may share no word with it.
#[test]
fn context_brings_the_helpers_and_the_comment_above_an_empty_line() {
    let f = Fixture::new();
    f.write(
        "w/src/mail.js",
        "/**\n * Delivers the monthly newsletter.\n */\n\nfunction deliver(list) {\n  return list.map(encode);\n}\n\nfunction encode(entry) {\n  const raw = entry.trim();\n  return raw;\n}\n\nfunction unrelated() {\n  const zebra = 1;\n  return zebra;\n}\n",
    );
    let context = f.ask(
        "w",
        json!({"op": "context", "query": "newsletter goes out monthly"}),
    );
    let chunks = context["chunks"].as_array().unwrap();
    assert_eq!(chunks[0]["symbol"], "deliver");
    assert_eq!(
        (chunks[0]["line"].as_u64(), chunks[0]["endLine"].as_u64()),
        (Some(1), Some(7))
    );
    let names: Vec<&str> = chunks.iter().filter_map(|c| c["symbol"].as_str()).collect();
    assert_eq!(names, ["deliver", "encode"]);
}

/// `path:line` of every reference, by certainty.
fn found(f: &Fixture, name: &str, path: &str) -> (Vec<String>, Vec<String>) {
    let answer = f.ask(
        "w",
        json!({"op": "references", "name": name, "path": path, "limit": 200}),
    );
    let (mut exact, mut other) = (Vec::new(), Vec::new());
    for r in answer["references"].as_array().unwrap() {
        let at = format!("{}:{}", r["path"].as_str().unwrap(), r["line"]);
        if r["certainty"] == "exact" {
            &mut exact
        } else {
            &mut other
        }
        .push(at);
    }
    exact.sort();
    (exact, other)
}

#[test]
fn typescript_uses_are_bound_through_scopes_aliases_and_reexports() {
    let f = Fixture::new();
    f.write("w/run.ts", "export function run() {}\nexport default class Job { go() { this.stop(); } stop() {} }\nrun();\n");
    f.write("w/other.ts", "export function run() {}\n");
    f.write("w/index.ts", "export { run as start } from './run';\nexport * from './run';\nexport * as all from './other';\n");
    f.write(
        "w/use.ts",
        "import { start } from './index';\nimport { run as go } from '.';\nimport { run } from './other';\nimport * as ns from './index';\n\
         start();\ngo();\nrun();\nns.run();\nfunction f(start: () => void) { start(); }\n{ const go = 1; go; }\n",
    );
    assert_eq!(
        found(&f, "run", "run.ts").0,
        [
            "index.ts:1",
            "run.ts:3",
            "use.ts:1",
            "use.ts:2",
            "use.ts:5",
            "use.ts:6",
            "use.ts:8"
        ]
    );
    assert_eq!(found(&f, "run", "other.ts").0, ["use.ts:3", "use.ts:7"]);

    f.write(
        "w/jobs.ts",
        "import Job from './run';\ninterface Stops { stop(): void }\nexport class Fast extends Job implements Stops { stop() {} }\n\
         function a(job: Job, x: any) { job.stop(); x.stop(); }\nclass Holder { constructor(private job: Fast) {} end() { this.job.stop(); } }\n\
         new Fast().stop();\n",
    );
    let (exact, other) = found(&f, "Job.stop", "run.ts");
    assert_eq!(exact, ["jobs.ts:4", "jobs.ts:5", "jobs.ts:6", "run.ts:2"]);
    assert_eq!(other, [] as [&str; 0], "line 4 is already exact");
    let heirs = f.ask("w", json!({"op": "implementations", "name": "Job"}));
    assert_eq!(heirs["implementations"][0]["name"], "Fast");
    let over = f.ask("w", json!({"op": "implementations", "name": "Job.stop"}));
    assert!(over["implementations"]
        .as_array()
        .unwrap()
        .iter()
        .any(|d| d["container"] == "Fast"));

    // What `run` means depends on the file that says it.
    let meant = f.ask(
        "w",
        json!({"op": "symbols", "name": "run", "path": "use.ts"}),
    );
    assert_eq!(paths(&meant["symbols"]), ["other.ts"]);
    let callees = f.ask("w", json!({"op": "callees", "name": "Holder.end"}));
    assert_eq!(callees["callees"][0]["targets"][0]["container"], "Fast");
}

#[test]
fn commonjs_python_and_rust_uses_are_bound() {
    let f = Fixture::new();
    f.write(
        "w/js/lib.js",
        "function open() {}\nmodule.exports = { open, shut: open };\n",
    );
    f.write("w/js/use.js", "const lib = require('./lib');\nconst { shut } = require('./lib');\nlib.open();\nshut();\nopen();\n");
    assert_eq!(
        found(&f, "open", "js/lib.js").0,
        ["js/lib.js:2", "js/use.js:2", "js/use.js:3", "js/use.js:4"]
    );

    f.write(
        "w/py/pkg/__init__.py",
        "from .core import Engine\nfrom .core import *\n",
    );
    f.write("w/py/pkg/core.py", "class Engine:\n    def start(self):\n        self.stop()\n    def stop(self):\n        pass\ndef boot():\n    start = 1\n    return start\n");
    f.write(
        "w/py/app.py",
        "from pkg import Engine, boot\nimport pkg.core as core\nfrom pkg import core as c2\n\
         e = Engine()\ne.start()\nboot()\ncore.boot()\nc2.boot()\ndef f(x: Engine, y):\n    x.stop()\n    y.stop()\n",
    );
    assert_eq!(
        found(&f, "boot", "py/pkg/core.py").0,
        ["py/app.py:1", "py/app.py:6", "py/app.py:7", "py/app.py:8"]
    );
    assert_eq!(
        found(&f, "Engine.start", "py/pkg/core.py").0,
        ["py/app.py:5"]
    );
    let (exact, other) = found(&f, "Engine.stop", "py/pkg/core.py");
    assert_eq!(exact, ["py/app.py:10", "py/pkg/core.py:3"]);
    assert_eq!(other, ["py/app.py:11"]);

    // Through the base it may be the override; on another override it is not.
    f.write(
        "w/py/pkg/more.py",
        "from .core import Engine\nclass Fast(Engine):\n    def stop(self):\n        pass\nclass Slow(Engine):\n    def __init__(self, engine: Fast):\n        self.engine = engine\n    def stop(self):\n        pass\ndef g(a: Engine, s: Slow):\n    a.stop()\n    s.stop()\n    s.engine.stop()\n",
    );
    let (exact, other) = found(&f, "Fast.stop", "py/pkg/more.py");
    assert_eq!(exact, ["py/pkg/more.py:13"]);
    assert!(other.contains(&"py/pkg/more.py:11".to_string()));
    assert!(!other.contains(&"py/pkg/more.py:12".to_string()));

    f.write("w/rs/src/lib.rs", "pub mod store;\npub mod user;\n");
    f.write(
        "w/rs/src/store.rs",
        "pub trait Keep { fn put(&self); }\npub struct Store;\nimpl Store { pub fn new() -> Self { Store } pub fn get(&self) { self.put(); } }\n\
         impl Keep for Store { fn put(&self) {} }\npub fn helper() {}\nmod tests {\n    use super::*;\n    fn t() { helper(); assert!(helper() == ()); }\n}\n",
    );
    f.write(
        "w/rs/src/user.rs",
        "use crate::store::{self, Store as S};\nfn a(s: &S) {\n    s.get();\n    store::helper();\n    crate::store::helper();\n    let n = S::new();\n    n.get();\n}\nfn helper() {}\n",
    );
    assert_eq!(
        found(&f, "helper", "rs/src/store.rs").0,
        ["rs/src/store.rs:8", "rs/src/user.rs:4", "rs/src/user.rs:5"]
    );
    let (exact, likely) = found(&f, "Store.get", "rs/src/store.rs");
    assert_eq!(
        (exact, likely),
        (
            vec!["rs/src/user.rs:3".into(), "rs/src/user.rs:7".into()],
            vec![]
        )
    );
    assert_eq!(
        found(&f, "Keep.put", "rs/src/store.rs").0,
        ["rs/src/store.rs:3"]
    );

    // A field and a method of one name.
    f.write(
        "w/rs/src/twin.rs",
        "pub struct Twin {\n    size: u32,\n}\nimpl Twin {\n    pub fn size(&self) -> u32 {\n        self.size\n    }\n}\nfn b(t: &Twin) {\n    t.size();\n}\n",
    );
    for (line, used) in [(2, "rs/src/twin.rs:6"), (5, "rs/src/twin.rs:10")] {
        let answer = f.ask(
            "w",
            json!({"op": "references", "name": "Twin.size", "path": "rs/src/twin.rs", "line": line}),
        );
        assert_eq!(answer["total"], 1, "{answer}");
        let at = &answer["references"][0];
        assert_eq!(
            format!("{}:{}", at["path"].as_str().unwrap(), at["line"]),
            used
        );
    }
}

#[test]
fn search_is_exact_and_malformed_queries_are_refused() {
    let f = Fixture::new();
    f.write("w/a.md", "say \"Hello\" AND wave*\nother hel lo\n");
    let hits = |q: Value| f.ask("w", q)["matches"].as_array().unwrap().len();
    assert_eq!(hits(json!({"op": "search", "text": "\"hello\" and"})), 1);
    assert_eq!(hits(json!({"op": "search", "text": "wave*"})), 1);
    assert_eq!(
        hits(json!({"op": "search", "text": "hello", "caseSensitive": true})),
        0
    );
    assert_eq!(
        hits(json!({"op": "search", "text": "Hello", "pathPrefix": "b"})),
        0
    );
    for bad in [
        json!({"op": "search", "text": "ab"}),
        json!({"op": "symbols", "name": " "}),
        json!({"op": "impact"}),
        json!({"op": "symbols", "name": "x", "root": "/"}),
        json!({"op": "nope"}),
    ] {
        let refused = serde_json::from_value::<Query>(bad.clone())
            .map_err(|e| e.to_string())
            .and_then(|q| q.validate());
        assert!(refused.is_err(), "{bad}");
    }
}

#[tokio::test]
async fn a_query_on_the_shared_worktree_root_must_name_one_worktree() {
    let f = Fixture::new();
    f.write("trees/one/a.ts", "export const mine = 1;\n");
    f.write("trees/two/b.ts", "export const theirs = 1;\n");
    std::os::unix::fs::symlink(
        f.dir.path().join("trees/two"),
        f.dir.path().join("trees/link"),
    )
    .unwrap();
    let mut workspaces = crate::workspace::WorkspaceRegistry::new();
    workspaces
        .register("companyos-worktrees", f.dir.path().join("trees"))
        .unwrap();
    let (mut ctx, ()) = ctx_for(f.dir.path());
    ctx.workspaces = Arc::new(workspaces);
    ctx.workspace_id = "companyos-worktrees".into();
    let capability = CodeQuery::new(f.index, json!({}), None);

    let ask = |id: Value| json!({"op": "symbols", "name": "theirs", "worktreeId": id});
    let one = capability.execute(&ctx, ask(json!("one"))).await.unwrap();
    assert_eq!(
        (&one["total"], &one["index"]["files"]),
        (&json!(0), &json!(1))
    );
    let two = capability.execute(&ctx, ask(json!("two"))).await.unwrap();
    assert_eq!(two["total"], 1);
    for id in [
        Value::Null,
        json!("../two"),
        json!("."),
        json!("link"),
        json!("gone"),
    ] {
        assert!(capability.execute(&ctx, ask(id)).await.is_err());
    }
    let unnamed = json!({"op": "symbols", "name": "theirs"});
    assert!(capability.execute(&ctx, unnamed).await.is_err());

    ctx.cancel.cancel();
    let error = capability
        .execute(&ctx, ask(json!("one")))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Cancelled);
}

/// It once recursed without an end, which stops the worker for every agent.
#[test]
fn a_value_defined_through_itself_ends() {
    let f = Fixture::new();
    f.write(
        "w/a.ts",
        "export const foo = foo.foo.foo;\nexport const bar = foo.bar(baz.foo).foo;\nexport const baz = bar.baz.foo;\n\
         export class C { foo = this.foo.foo; bar = baz.bar.foo; }\nnew C().foo.bar.foo;\nbaz.foo;\n",
    );
    f.write(
        "w/b.ts",
        "import { foo } from './a';\nexport const { bar } = foo.bar;\nbar.foo.foo;\n",
    );
    for name in ["foo", "bar", "baz", "C.foo", "C.bar"] {
        for op in ["references", "callers", "callees", "implementations"] {
            f.ask("w", json!({"op": op, "name": name}));
        }
        f.ask("w", json!({"op": "impact", "symbol": name}));
    }
}

#[test]
fn a_name_that_too_many_things_share_is_called_ambiguous() {
    let f = Fixture::new();
    for n in 0..21 {
        f.write(&format!("w/m{n}.ts"), "export function same() {}\n");
    }
    f.write(
        "w/use.ts",
        "import { same } from './m3';\nexport const go = () => same();\n",
    );
    let ask = |query| f.ask("w", query);
    for query in [
        json!({"op": "impact", "symbol": "same"}),
        json!({"op": "callers", "name": "same"}),
    ] {
        let answer = ask(query);
        assert!(
            answer["ambiguous"].as_str().unwrap().starts_with("21 "),
            "{answer}"
        );
    }
    let narrowed = ask(json!({"op": "impact", "symbol": "same", "path": "m3.ts"}));
    assert!(narrowed["ambiguous"].is_null());
    assert_eq!(paths(&narrowed["affected"]), ["use.ts"]);
}

#[test]
fn a_question_in_other_words_finds_the_code_and_stays_in_its_workspace() {
    const ONE: u16 = 0x3c00;
    let dir = tempfile::tempdir().unwrap();
    let words = [
        ("send", [ONE, 0]),
        ("deliver", [ONE, 0]),
        ("parse", [0, ONE]),
    ];
    let model = || super::embed::tests::model(dir.path(), &words);
    let open = |model| {
        let path = dir.path().join("index.sqlite3");
        CodeIndex::open_with(&path, Budget::of_this_host(), model).unwrap()
    };
    let first = |index: &CodeIndex, root: &str| {
        let query = json!({"op": "context", "query": "deliver"});
        let answer = ask(index, &dir.path().join(root), query);
        let first = &answer["chunks"][0];
        (
            first["path"].as_str().unwrap_or("").to_string(),
            first["reasons"].to_string(),
        )
    };
    for (path, text) in [
        (
            "w/mail.ts",
            "export function post() {\n  return send();\n}\n",
        ),
        (
            "w/text.ts",
            "export function read() {\n  return parse();\n}\n",
        ),
        (
            "v/other.ts",
            "export function other() {\n  return send();\n}\n",
        ),
    ] {
        let path = dir.path().join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
    let index = open(Some(model()));
    assert_eq!(first(&index, "v").0, "other.ts");
    assert_eq!(
        first(&index, "w"),
        ("mail.ts".into(), "[\"meaning\"]".into())
    );

    // An edit is found by its new meaning at once.
    std::fs::write(dir.path().join("w/mail.ts"), "export const nothing = 1;\n").unwrap();
    std::fs::write(
        dir.path().join("w/text.ts"),
        "export function read() {\n  return send();\n}\n",
    )
    .unwrap();
    assert_eq!(first(&index, "w").0, "text.ts");
    drop(index);

    // Without the model the same file is rebuilt and search by words goes on.
    assert_eq!(first(&open(None), "w").0, "");
    assert_eq!(first(&open(Some(model())), "w").0, "text.ts");
}
