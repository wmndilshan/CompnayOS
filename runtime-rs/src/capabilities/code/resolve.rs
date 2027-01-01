//! Turns raw import specifiers into files of ONE workspace.
//!
//! Resolution depends on which files exist, so it is done per workspace at query
//! time and never stored with the shared, content-addressed analysis.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use serde_json::Value;

use super::parse::Lang;

pub struct Resolver {
    /// Sorted.
    files: Arc<Vec<String>>,
    /// tsconfig `paths`: (directory it applies to, prefix, target prefix).
    aliases: Vec<(String, String, String)>,
    /// Packages of this workspace by name: directory and manifest.
    packages: HashMap<String, (String, Value)>,
    /// Rust crates of this workspace by name: their source directory.
    crates: HashMap<String, String>,
}

const JS_EXTENSIONS: &[&str] = &[
    "",
    ".ts",
    ".tsx",
    ".d.ts",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".mts",
    ".cts",
    "/index.ts",
    "/index.tsx",
    "/index.d.ts",
    "/index.js",
    "/index.jsx",
];

/// Files whose content decides how imports resolve.
pub fn is_config(name: &str) -> bool {
    matches!(name, "package.json" | "Cargo.toml" | "jsconfig.json")
        || (name.starts_with("tsconfig") && name.ends_with(".json"))
}

impl Resolver {
    pub fn new(files: Arc<Vec<String>>, read: impl Fn(&str) -> Option<String>) -> Self {
        let mut aliases = Vec::new();
        let mut packages = HashMap::new();
        let mut crates = HashMap::new();
        for path in files.iter() {
            let dir = parent(path);
            match path.rsplit('/').next().unwrap_or(path) {
                "tsconfig.json" | "jsconfig.json" => {
                    // Nearest first: an inherited `paths` is replaced, not merged.
                    let mut config = path.clone();
                    for _ in 0..5 {
                        let Some(json) = read(&config).and_then(|text| parse_jsonc(&text)) else {
                            break;
                        };
                        if json["compilerOptions"]["paths"].is_object() {
                            add_aliases(
                                &mut aliases,
                                dir,
                                parent(&config),
                                &json["compilerOptions"],
                            );
                            break;
                        }
                        let base = json["extends"].as_str().filter(|b| b.starts_with('.'));
                        let Some(base) = base.and_then(|b| join(parent(&config), b)) else {
                            break;
                        };
                        config = if base.ends_with(".json") {
                            base
                        } else {
                            base + ".json"
                        };
                    }
                }
                "package.json" => {
                    let manifest = read(path).and_then(|t| serde_json::from_str::<Value>(&t).ok());
                    if let Some(name) = manifest.as_ref().and_then(|m| m["name"].as_str()) {
                        let name = name.to_string();
                        packages
                            .entry(name)
                            .or_insert((dir.to_string(), manifest.unwrap_or_default()));
                    }
                }
                "Cargo.toml" => {
                    let text = read(path).unwrap_or_default();
                    let package = text.split("[package]").nth(1).unwrap_or("");
                    let name = package.lines().find_map(|line| {
                        let (key, value) = line.split_once('=')?;
                        (key.trim() == "name").then(|| value.trim().trim_matches('"'))
                    });
                    if let (Some(name), Some(source)) = (name, join(dir, "src")) {
                        crates.insert(name.replace('-', "_"), source);
                    }
                }
                _ => {}
            }
        }
        // Nearest configuration wins.
        aliases.sort_by_key(|(dir, prefix, _)| std::cmp::Reverse((dir.len(), prefix.len())));
        Self {
            files,
            aliases,
            packages,
            crates,
        }
    }

    /// The file `spec` names, and for Rust the path segments below it that name
    /// items rather than modules.
    pub fn locate<'s>(
        &self,
        lang: Lang,
        from: &str,
        spec: &'s str,
    ) -> Option<(&str, Vec<&'s str>)> {
        if lang != Lang::Rust {
            return Some((self.resolve(lang, from, spec)?, Vec::new()));
        }
        let mut segments: Vec<&str> = spec.split("::").collect();
        if spec == "self" {
            return Some((self.file(from)?, Vec::new()));
        }
        let mut items = Vec::new();
        let whole = self.rust(from, spec)?;
        // Drop segments for as long as the rest still leads to the same file.
        while segments.len() > 1 {
            let shorter = segments[..segments.len() - 1].join("::");
            if self.rust(from, &shorter) != Some(whole) {
                break;
            }
            items.extend(segments.pop());
        }
        items.reverse();
        Some((whole, items))
    }

    pub fn resolve(&self, lang: Lang, from: &str, spec: &str) -> Option<&str> {
        match lang {
            Lang::TypeScript | Lang::Tsx | Lang::JavaScript => self.javascript(from, spec),
            Lang::Rust => self.rust(from, spec),
            Lang::Python => self.python(from, spec),
            // Go imports name packages, not files; left unresolved rather than guessed.
            _ => None,
        }
    }

    fn file(&self, path: &str) -> Option<&str> {
        let at = self.files.binary_search_by(|f| f.as_str().cmp(path)).ok()?;
        Some(&self.files[at])
    }

    fn javascript(&self, from: &str, spec: &str) -> Option<&str> {
        let spec = spec.split(['?', '#']).next().unwrap_or(spec);
        let base = if spec.starts_with('.') {
            join(parent(from), spec)?
        } else {
            let aliased = self.aliases.iter().find_map(|(dir, prefix, target)| {
                let applies = dir.is_empty() || from.starts_with(&format!("{dir}/"));
                let exact = target.strip_suffix('$');
                if let Some(target) = exact {
                    return (applies && spec == prefix).then(|| target.to_string());
                }
                let rest = spec.strip_prefix(prefix.as_str())?;
                applies.then(|| join(target, rest)).flatten()
            });
            match aliased {
                Some(base) => base,
                None => return self.package(spec),
            }
        };
        self.script(&base)
    }

    fn script(&self, base: &str) -> Option<&str> {
        let with = |stem: &str| {
            JS_EXTENSIONS
                .iter()
                .find_map(|ext| self.file(format!("{stem}{ext}").trim_start_matches('/')))
        };
        // NodeNext style: `./a.js` written, `./a.ts` on disk.
        with(base).or_else(|| {
            let (stem, ext) = base.rsplit_once('.')?;
            matches!(ext, "js" | "jsx" | "mjs" | "cjs").then(|| with(stem))?
        })
    }

    /// A package of this same workspace. Its manifest names built files, which
    /// are rarely present, so the source they are built from is looked for.
    fn package(&self, spec: &str) -> Option<&str> {
        let slash = spec
            .match_indices('/')
            .nth(usize::from(spec.starts_with('@')));
        let (name, below) = slash.map_or((spec, ""), |(i, _)| (&spec[..i], &spec[i + 1..]));
        let (dir, manifest) = self.packages.get(name)?;
        let mut named = Vec::new();
        if below.is_empty() {
            for key in ["source", "types", "module", "main"] {
                strings(&manifest[key], &mut named);
            }
            strings(&manifest["exports"]["."], &mut named);
        } else {
            strings(&manifest["exports"][format!("./{below}")], &mut named);
        }
        let from_manifest = named.into_iter().find_map(|path| {
            let path = path.trim_start_matches("./");
            let stem = path.strip_suffix(".d.ts").unwrap_or(path);
            let stem = stem.rsplit_once('.').map_or(stem, |(stem, _)| stem);
            self.script(&join(dir, path)?).or_else(|| {
                // `dist/esm/index` is built from `src/index`.
                let mut rest = stem;
                while let Some((_, inner)) = rest.split_once('/') {
                    if let Some(found) = self.script(&join(dir, &format!("src/{inner}"))?) {
                        return Some(found);
                    }
                    rest = inner;
                }
                None
            })
        });
        from_manifest.or_else(|| {
            let source = join(dir, &format!("src/{below}"))?;
            self.script(&source)
                .or_else(|| self.script(&join(dir, below)?))
        })
    }

    fn rust(&self, from: &str, spec: &str) -> Option<&str> {
        let (dir, name) = from.rsplit_once('/').unwrap_or(("", from));
        let stem = name.trim_end_matches(".rs");
        // Where this file's own child modules live.
        let children = if matches!(stem, "mod" | "lib" | "main") {
            dir.to_string()
        } else {
            join(dir, stem)?
        };
        if let Some(module) = spec.strip_prefix("mod ") {
            return self.rust_module(&children, &[module]);
        }
        let mut segments: Vec<&str> = spec.split("::").collect();
        let mut base = children;
        match segments[0] {
            "crate" => {
                let (root, _) = from.rsplit_once("src/")?;
                base = format!("{root}src");
                segments.remove(0);
                return self.rust_module(&base, &segments).or_else(|| {
                    // An item of the crate root itself.
                    self.file(&format!("{base}/lib.rs"))
                        .or_else(|| self.file(&format!("{base}/main.rs")))
                });
            }
            "self" => {
                segments.remove(0);
                return self.rust_module(&base, &segments);
            }
            "super" => {
                while segments.first() == Some(&"super") {
                    base = parent(&base).to_string();
                    segments.remove(0);
                }
                return self.rust_module(&base, &segments).or_else(|| {
                    // An item of the parent module itself.
                    [".rs", "/mod.rs", "/lib.rs", "/main.rs"]
                        .iter()
                        .find_map(|end| self.file(&format!("{base}{end}")))
                });
            }
            first => {
                if let Some(source) = self.crates.get(first) {
                    segments.remove(0);
                    return self
                        .rust_module(source, &segments)
                        .or_else(|| self.file(&format!("{source}/lib.rs")));
                }
            }
        }
        self.rust_module(&base, &segments)
    }

    /// The longest prefix of `segments` that names a module file; the rest are
    /// items inside it.
    fn rust_module(&self, base: &str, segments: &[&str]) -> Option<&str> {
        (1..=segments.len()).rev().find_map(|n| {
            let path = join(base, &segments[..n].join("/"))?;
            self.file(&format!("{path}.rs"))
                .or_else(|| self.file(&format!("{path}/mod.rs")))
        })
    }

    fn python(&self, from: &str, spec: &str) -> Option<&str> {
        let dots = spec.len() - spec.trim_start_matches('.').len();
        let tail = spec[dots..].replace('.', "/");
        let module = |base: &str| {
            let path = join(base, &tail)?;
            self.file(&format!("{path}.py"))
                .or_else(|| self.file(&format!("{path}/__init__.py")))
        };
        let mut dir = parent(from);
        if dots > 0 {
            for _ in 1..dots {
                dir = parent(dir);
            }
            return module(dir);
        }
        // Absolute: the import root is some ancestor directory (or its `src`).
        loop {
            if let Some(found) = module(dir) {
                return (found != from).then_some(found);
            }
            if dir.is_empty() {
                return module("src");
            }
            dir = parent(dir);
        }
    }
}

fn add_aliases(
    aliases: &mut Vec<(String, String, String)>,
    applies_to: &str,
    config_dir: &str,
    options: &Value,
) {
    let base = join(config_dir, options["baseUrl"].as_str().unwrap_or("."));
    let (Some(paths), Some(base)) = (options["paths"].as_object(), base) else {
        return;
    };
    for (pattern, targets) in paths {
        let Some(target) = targets[0].as_str() else {
            continue;
        };
        let (prefix, target) = match (pattern.strip_suffix('*'), target.strip_suffix('*')) {
            (Some(prefix), Some(target)) => (prefix, join(&base, target)),
            // `$` marks a pattern that stands for one module only.
            (None, None) => (pattern.as_str(), join(&base, target).map(|t| t + "$")),
            _ => continue,
        };
        if let Some(target) = target {
            aliases.push((applies_to.to_string(), prefix.to_string(), target));
        }
    }
}

/// Every string in a (possibly conditional) `exports` entry.
fn strings<'v>(value: &'v Value, out: &mut Vec<&'v str>) {
    match value {
        Value::String(text) => out.push(text),
        Value::Object(conditions) => conditions.values().for_each(|v| strings(v, out)),
        _ => {}
    }
}

/// One name a file passes on from another module.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reexport {
    pub from: String,
    pub name: String,
    pub source: String,
}

/// `importers[file]` is every file that imports it.
pub struct ImportGraph {
    pub resolver: Resolver,
    pub imports: HashMap<String, BTreeSet<String>>,
    pub importers: HashMap<String, BTreeSet<String>>,
    /// By the file the names come from.
    pub reexports: HashMap<String, Vec<Reexport>>,
}

impl ImportGraph {
    pub fn build(
        resolver: Resolver,
        imports: &[(String, String)],
        exports: Vec<(String, String, String, String)>,
    ) -> Self {
        let mut importing: HashMap<String, BTreeSet<String>> = HashMap::new();
        let mut importers: HashMap<String, BTreeSet<String>> = HashMap::new();
        for (from, spec) in imports {
            let Some(to) = resolver.resolve(Lang::of(from), from, spec) else {
                continue;
            };
            if to != from {
                let to = to.to_string();
                importing
                    .entry(from.clone())
                    .or_default()
                    .insert(to.clone());
                importers.entry(to).or_default().insert(from.clone());
            }
        }
        let mut reexports: HashMap<String, Vec<Reexport>> = HashMap::new();
        for (from, name, source, spec) in exports {
            let to = match resolver.locate(Lang::of(&from), &from, &spec) {
                Some((to, items)) if items.is_empty() => to.to_string(),
                _ => continue,
            };
            let reexport = Reexport { from, name, source };
            reexports.entry(to).or_default().push(reexport);
        }
        Self {
            resolver,
            imports: importing,
            importers,
            reexports,
        }
    }

    /// Files that depend on any of `seeds`, with their distance, nearest first.
    pub fn dependents(&self, seeds: &[String]) -> Vec<(String, u32)> {
        let mut seen: HashSet<&str> = seeds.iter().map(String::as_str).collect();
        let mut frontier: Vec<&str> = seeds.iter().map(String::as_str).collect();
        let mut out = Vec::new();
        let mut distance = 0;
        while !frontier.is_empty() {
            distance += 1;
            let mut next = Vec::new();
            for file in frontier {
                for importer in self.importers.get(file).into_iter().flatten() {
                    if seen.insert(importer) {
                        out.push((importer.clone(), distance));
                        next.push(importer.as_str());
                    }
                }
            }
            frontier = next;
        }
        out
    }
}

pub fn parent(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(dir, _)| dir)
}

/// Joins and normalizes; `None` when the result leaves the workspace.
fn join(base: &str, relative: &str) -> Option<String> {
    let mut parts: Vec<&str> = base.split('/').filter(|p| !p.is_empty()).collect();
    for part in relative.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            other => parts.push(other),
        }
    }
    Some(parts.join("/"))
}

/// tsconfig allows comments and trailing commas.
pub fn parse_jsonc(text: &str) -> Option<serde_json::Value> {
    if let Ok(value) = serde_json::from_str(text) {
        return Some(value);
    }
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    let mut in_string = false;
    while let Some(c) = chars.next() {
        match c {
            '\\' if in_string => {
                out.push(c);
                out.extend(chars.next());
            }
            '"' => {
                in_string = !in_string;
                out.push(c);
            }
            '/' if !in_string && chars.peek() == Some(&'/') => {
                while chars.next_if(|c| *c != '\n').is_some() {}
            }
            '/' if !in_string && chars.peek() == Some(&'*') => {
                let mut previous = ' ';
                for c in chars.by_ref().skip(1) {
                    if previous == '*' && c == '/' {
                        break;
                    }
                    previous = c;
                }
            }
            '}' | ']' if !in_string => {
                let kept = out.trim_end().trim_end_matches(',').len();
                out.truncate(kept);
                out.push(c);
            }
            _ => out.push(c),
        }
    }
    serde_json::from_str(&out).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn specifiers_resolve_to_existing_files_only() {
        let mut files: Vec<String> = [
            "tsconfig.json",
            "src/a.ts",
            "src/lib/index.ts",
            "src/lib/b.tsx",
            "rt/src/main.rs",
            "rt/src/x/mod.rs",
            "rt/src/x/y.rs",
            "py/pkg/__init__.py",
            "py/pkg/m.py",
            "py/app.py",
            "pkgs/core/package.json",
            "pkgs/core/src/index.ts",
            "pkgs/core/src/extra.ts",
        ]
        .map(String::from)
        .into();
        files.sort();
        let config = "{ // c\n \"compilerOptions\": { \"paths\": { \"@/*\": [\"./src/*\"], }, } }";
        let manifest = r#"{"name":"@x/core","types":"dist/index.d.ts","exports":{"./more":{"import":"./dist/esm/extra.js"}}}"#;
        let r = Resolver::new(Arc::new(files), |path| {
            Some(
                if path.ends_with("package.json") {
                    manifest
                } else {
                    config
                }
                .to_string(),
            )
        });
        for (lang, from, spec, want) in [
            (
                Lang::TypeScript,
                "src/a.ts",
                "./lib",
                Some("src/lib/index.ts"),
            ),
            (
                Lang::TypeScript,
                "src/a.ts",
                "@/lib/b",
                Some("src/lib/b.tsx"),
            ),
            (
                Lang::TypeScript,
                "src/lib/b.tsx",
                "../a.js",
                Some("src/a.ts"),
            ),
            (Lang::TypeScript, "src/a.ts", "react", None),
            (
                Lang::TypeScript,
                "src/a.ts",
                "@x/core",
                Some("pkgs/core/src/index.ts"),
            ),
            (
                Lang::TypeScript,
                "src/a.ts",
                "@x/core/more",
                Some("pkgs/core/src/extra.ts"),
            ),
            (Lang::TypeScript, "src/a.ts", "@x/core/none", None),
            (Lang::TypeScript, "src/a.ts", "../../etc/passwd", None),
            (
                Lang::Rust,
                "rt/src/main.rs",
                "mod x",
                Some("rt/src/x/mod.rs"),
            ),
            (
                Lang::Rust,
                "rt/src/main.rs",
                "crate::x::y::T",
                Some("rt/src/x/y.rs"),
            ),
            (
                Lang::Rust,
                "rt/src/x/y.rs",
                "super::Z",
                Some("rt/src/x/mod.rs"),
            ),
            (
                Lang::Rust,
                "rt/src/x/y.rs",
                "crate::Z",
                Some("rt/src/main.rs"),
            ),
            (Lang::Rust, "rt/src/x/y.rs", "self", None),
            (Lang::Rust, "rt/src/x/mod.rs", "y::T", Some("rt/src/x/y.rs")),
            (Lang::Rust, "rt/src/x/y.rs", "std::io", None),
            (Lang::Python, "py/app.py", "pkg.m", Some("py/pkg/m.py")),
            (Lang::Python, "py/pkg/m.py", ".", Some("py/pkg/__init__.py")),
        ] {
            assert_eq!(r.resolve(lang, from, spec), want, "{from}: {spec}");
        }
        for (from, spec, want) in [
            (
                "rt/src/main.rs",
                "crate::x::y::T",
                ("rt/src/x/y.rs", vec!["T"]),
            ),
            ("rt/src/main.rs", "crate::x::y", ("rt/src/x/y.rs", vec![])),
            ("rt/src/x/y.rs", "self", ("rt/src/x/y.rs", vec![])),
        ] {
            assert_eq!(
                r.locate(Lang::Rust, from, spec),
                Some(want),
                "{from}: {spec}"
            );
        }
    }
}
