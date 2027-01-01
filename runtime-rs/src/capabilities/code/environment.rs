//! What a repository is built and tested with, read from its own manifests.
//!
//! Deterministic: every fact names the file it came from, nothing is executed,
//! and a tool that is only conventional (not declared) is not reported.

use serde_json::{json, Value};

use super::resolve::parent;

const MAX_PROJECTS: usize = 50;

/// Dependencies that tell an agent which tool checks or serves the code.
const NODE_TOOLS: &[&str] = &[
    "typescript",
    "eslint",
    "prettier",
    "@biomejs/biome",
    "vitest",
    "jest",
    "mocha",
    "playwright",
    "@playwright/test",
    "cypress",
    "vite",
    "webpack",
    "next",
    "react",
    "vue",
    "svelte",
    "express",
    "fastify",
    "prisma",
    "drizzle-orm",
    "turbo",
    "nx",
];
const PYTHON_TOOLS: &[&str] = &[
    "pytest", "ruff", "mypy", "black", "flake8", "pyright", "django", "flask", "fastapi", "tox",
];

pub fn is_manifest(name: &str) -> bool {
    matches!(
        name,
        "package.json" | "Cargo.toml" | "pyproject.toml" | "requirements.txt" | "go.mod"
    )
}

/// Files whose content, not only existence, decides the answer.
pub fn is_read(name: &str) -> bool {
    is_manifest(name) || is_compose(name) || is_makefile(name)
}

fn is_compose(name: &str) -> bool {
    matches!(
        name,
        "docker-compose.yml" | "docker-compose.yaml" | "compose.yml" | "compose.yaml"
    )
}

fn is_makefile(name: &str) -> bool {
    matches!(name, "Makefile" | "makefile" | "GNUmakefile")
}

/// Files that configure how code is checked, built or deployed.
fn is_config(name: &str) -> bool {
    matches!(
        name,
        "justfile"
            | "Dockerfile"
            | "rustfmt.toml"
            | "clippy.toml"
            | "deny.toml"
            | "tox.ini"
            | "pytest.ini"
            | "setup.cfg"
            | "mypy.ini"
            | "ruff.toml"
            | "biome.json"
            | "turbo.json"
            | "nx.json"
            | "pnpm-workspace.yaml"
            | "CLAUDE.md"
            | "AGENTS.md"
            | "CONTRIBUTING.md"
    ) || is_compose(name)
        || is_makefile(name)
        || (name.starts_with("tsconfig") && name.ends_with(".json"))
        || [
            ".config.js",
            ".config.mjs",
            ".config.cjs",
            ".config.ts",
            ".config.mts",
        ]
        .iter()
        .any(|end| name.ends_with(end))
}

/// What a script or make target is for, by the names projects use for it.
fn intent(name: &str) -> Option<&'static str> {
    Some(match name.split([':', '-', '_']).next()? {
        "test" | "tests" => "test",
        "build" | "compile" => "build",
        "lint" => "lint",
        "typecheck" | "tsc" | "types" => "typecheck",
        "format" | "fmt" => "format",
        "dev" | "start" | "serve" => "serve",
        "check" => "check",
        _ => return None,
    })
}

/// How the project itself says it is built and checked.
fn commands(project: &Value, name: &str) -> Vec<Value> {
    let mut out = Vec::new();
    let mut add = |intent: &str, program: &str, args: &[&str]| {
        out.push(json!({ "intent": intent, "program": program, "args": args }));
    };
    match name {
        "package.json" => {
            // "pnpm@9.1.0" names a version too.
            let manager = project["packageManager"].as_str().unwrap_or("npm");
            let manager = manager.split('@').next().unwrap_or("npm");
            for script in project["scripts"].as_object().into_iter().flatten() {
                if let Some(intent) = intent(script.0) {
                    add(intent, manager, &["run", script.0]);
                }
            }
        }
        "Cargo.toml" => {
            add("build", "cargo", &["build"]);
            add("test", "cargo", &["test"]);
        }
        "go.mod" => {
            add("build", "go", &["build", "./..."]);
            add("test", "go", &["test", "./..."]);
        }
        _ => {
            for tool in project["tools"].as_array().into_iter().flatten() {
                match tool.as_str() {
                    Some("pytest") => add("test", "pytest", &[]),
                    Some("ruff") => add("lint", "ruff", &["check"]),
                    Some("mypy") => add("typecheck", "mypy", &["."]),
                    _ => {}
                }
            }
        }
    }
    out
}

/// Service names of a compose file: the keys one level below `services:`.
/// shortcut: reads block style only, use a YAML parser if flow style matters.
fn services(text: &str) -> Vec<&str> {
    let mut depth = None;
    let mut out = Vec::new();
    let lines = text.lines().skip_while(|l| l.trim_end() != "services:");
    for line in lines.skip(1) {
        let name = line.trim();
        if name.is_empty() || name.starts_with('#') {
            continue;
        }
        let indent = line.len() - line.trim_start().len();
        if indent == 0 {
            break;
        }
        if indent == *depth.get_or_insert(indent) {
            out.extend(
                name.split('#')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .strip_suffix(':'),
            );
        }
    }
    out
}

/// Adds which commands this worker could start, and what confines them.
pub fn with_execution(mut answer: Value, execution: &Value) -> Value {
    let programs = execution["programs"].as_array();
    for project in answer["projects"].as_array_mut().into_iter().flatten() {
        for command in project["commands"].as_array_mut().into_iter().flatten() {
            let known = programs.is_some_and(|all| all.contains(&command["program"]));
            command["programAvailable"] = json!(known);
        }
    }
    answer["execution"] = execution.clone();
    answer
}

pub fn detect(files: &[String], read: impl Fn(&str) -> Option<String>) -> Value {
    let has = |dir: &str, name: &str| {
        let path = if dir.is_empty() {
            name.to_string()
        } else {
            format!("{dir}/{name}")
        };
        files.binary_search(&path).is_ok().then_some(path)
    };
    // Lockfiles usually sit at the workspace root, above the package.
    let nearest = |dir: &str, name: &str| {
        let mut dir = dir;
        loop {
            if let Some(path) = has(dir, name) {
                return Some(path);
            }
            if dir.is_empty() {
                return None;
            }
            dir = parent(dir);
        }
    };

    let mut projects = Vec::new();
    let mut unreadable = Vec::new();
    let mut truncated = false;
    let mut configs = Vec::new();
    let mut declared_services = Vec::new();
    for path in files {
        let name = path.rsplit('/').next().unwrap_or(path);
        if is_config(name) {
            configs.push(path);
        }
        if !is_compose(name) && !is_makefile(name) {
            continue;
        }
        let Some(text) = read(path) else {
            unreadable.push(path);
            continue;
        };
        if is_compose(name) {
            for service in services(&text) {
                declared_services.push(json!({ "name": service, "file": path }));
            }
            continue;
        }
        let targets = text.lines().filter_map(|l| {
            let (target, rest) = l.split_once(':')?;
            let intent = intent(target).filter(|_| !rest.starts_with('='))?;
            Some(json!({ "intent": intent, "program": "make", "args": [target] }))
        });
        projects.push(
            json!({ "ecosystem": "make", "manifest": path, "commands": targets.collect::<Vec<_>>() }),
        );
    }
    let total_configs = configs.len();
    configs.truncate(MAX_PROJECTS);
    for path in files {
        let dir = parent(path);
        let name = path.rsplit('/').next().unwrap_or(path);
        if !is_manifest(name) {
            continue;
        }
        if projects.len() == MAX_PROJECTS {
            truncated = true;
            break;
        }
        let Some(text) = read(path) else {
            unreadable.push(path);
            continue;
        };
        let mut project = match name {
            "package.json" => {
                let Ok(manifest) = serde_json::from_str::<Value>(&text) else {
                    unreadable.push(path);
                    continue;
                };
                let declared = |tool: &&&str| {
                    ["dependencies", "devDependencies"]
                        .iter()
                        .any(|group| manifest[group].get(**tool).is_some())
                };
                let lock = [
                    ("pnpm", "pnpm-lock.yaml"),
                    ("yarn", "yarn.lock"),
                    ("bun", "bun.lock"),
                    ("npm", "package-lock.json"),
                ]
                .iter()
                .find_map(|(manager, file)| Some((*manager, nearest(dir, file)?)));
                json!({
                    "ecosystem": "node",
                    // An explicit declaration beats what the lockfile implies.
                    "packageManager": manifest["packageManager"].as_str()
                        .or(lock.as_ref().map(|(manager, _)| *manager)),
                    "lockfile": lock.map(|(_, file)| file),
                    "scripts": manifest["scripts"],
                    "runtime": manifest["engines"],
                    "tools": NODE_TOOLS.iter().filter(declared).collect::<Vec<_>>(),
                })
            }
            "Cargo.toml" => json!({
                "ecosystem": "rust",
                "packageManager": "cargo",
                "lockfile": nearest(dir, "Cargo.lock"),
                "workspace": text.lines().any(|l| l.trim() == "[workspace]"),
                "toolchain": nearest(dir, "rust-toolchain.toml").or_else(|| nearest(dir, "rust-toolchain")),
            }),
            "go.mod" => json!({
                "ecosystem": "go",
                "packageManager": "go",
                "lockfile": has(dir, "go.sum"),
                "runtime": text.lines().find_map(|l| l.strip_prefix("go ")).map(str::trim),
            }),
            _ => {
                let lock = [
                    ("uv", "uv.lock"),
                    ("poetry", "poetry.lock"),
                    ("pdm", "pdm.lock"),
                ]
                .iter()
                .find_map(|(manager, file)| Some((*manager, nearest(dir, file)?)));
                json!({
                    "ecosystem": "python",
                    "packageManager": lock.as_ref().map(|(manager, _)| *manager),
                    "lockfile": lock.map(|(_, file)| file),
                    "tools": PYTHON_TOOLS.iter().filter(|tool| mentions(&text, tool)).collect::<Vec<_>>(),
                })
            }
        };
        project["manifest"] = json!(path);
        project["commands"] = json!(commands(&project, name));
        if let Some(fields) = project.as_object_mut() {
            fields.retain(|_, value| !value.is_null());
        }
        projects.push(project);
    }

    let mut languages = std::collections::BTreeMap::<&str, usize>::new();
    for path in files {
        *languages
            .entry(super::parse::Lang::of(path).name())
            .or_default() += 1;
    }
    json!({
        "projects": projects,
        "fileCounts": languages,
        "unreadableManifests": unreadable,
        "truncated": truncated || total_configs > configs.len(),
        "configFiles": configs,
        "services": declared_services,
    })
}

/// Whole-word mention outside a comment.
fn mentions(text: &str, tool: &str) -> bool {
    text.lines().any(|line| {
        line.split('#')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase()
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_')
            .any(|word| word == tool)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_nested_package_uses_the_root_lockfile_and_names_its_evidence() {
        let files: Vec<String> = [
            "app/package.json",
            "app/x.ts",
            "py/pyproject.toml",
            "yarn.lock",
        ]
        .map(String::from)
        .into();
        let got = detect(&files, |path| {
            Some(match path {
                "app/package.json" => {
                    r#"{"scripts":{"test":"vitest"},"devDependencies":{"vitest":"1"}}"#.into()
                }
                _ => "# mypy\n[tool.ruff]\n".into(),
            })
        });
        assert_eq!(got["projects"][0]["packageManager"], "yarn");
        assert_eq!(got["projects"][0]["lockfile"], "yarn.lock");
        assert_eq!(got["projects"][0]["tools"], json!(["vitest"]));
        assert_eq!(got["projects"][1]["tools"], json!(["ruff"]));
        assert!(got["projects"][1].get("packageManager").is_none());

        let got = with_execution(got, &json!({ "programs": ["yarn"] }));
        assert_eq!(
            got["projects"][0]["commands"],
            json!([{ "intent": "test", "program": "yarn", "args": ["run", "test"], "programAvailable": true }])
        );
        assert_eq!(got["projects"][1]["commands"][0]["programAvailable"], false);
    }

    #[test]
    fn services_make_targets_and_config_files_are_listed_with_their_file() {
        let files: Vec<String> = ["Makefile", "compose.yml", "tsconfig.json", "x.ts"]
            .map(String::from)
            .into();
        let got = detect(&files, |path| {
            Some(match path {
                "Makefile" => "test := no\ntest: build\n\tcargo test\nother:\n".into(),
                _ => "x: 1\nservices:\n  # c\n  db: # main\n    image: postgres\n  web:\n    ports:\n\nvolumes:\n  data:\n".into(),
            })
        });
        assert_eq!(
            got["services"],
            json!([{ "name": "db", "file": "compose.yml" }, { "name": "web", "file": "compose.yml" }])
        );
        assert_eq!(
            got["projects"][0]["commands"],
            json!([{ "intent": "test", "program": "make", "args": ["test"] }])
        );
        assert_eq!(
            got["configFiles"],
            json!(["Makefile", "compose.yml", "tsconfig.json"])
        );
    }
}
