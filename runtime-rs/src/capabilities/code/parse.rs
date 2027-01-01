//! Analysis of one file: its definitions, and what every name in it refers to.
//!
//! Only this file is looked at. `bind` ties names to scopes and imports; `via`
//! on each use says how sure that is.

use std::collections::{BTreeMap, HashSet};

use tree_sitter::{Node, Parser};

use super::bind::Binder;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lang {
    TypeScript,
    Tsx,
    JavaScript,
    Rust,
    Python,
    Go,
    /// Searchable and retrievable, but not parsed.
    Text,
    /// Searchable only: lockfiles and minified bundles drown out real code.
    Generated,
}

impl Lang {
    pub fn of(path: &str) -> Self {
        let name = path.rsplit('/').next().unwrap_or(path);
        if matches!(
            name,
            "package-lock.json" | "yarn.lock" | "pnpm-lock.yaml" | "Cargo.lock" | "poetry.lock"
        ) || name.contains(".min.")
            || name.contains(".gen.")
        {
            return Lang::Generated;
        }
        match name.rsplit_once('.').map_or("", |(_, ext)| ext) {
            "ts" | "mts" | "cts" => Lang::TypeScript,
            "tsx" => Lang::Tsx,
            "js" | "mjs" | "cjs" | "jsx" => Lang::JavaScript,
            "rs" => Lang::Rust,
            "py" | "pyi" => Lang::Python,
            "go" => Lang::Go,
            _ => Lang::Text,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Lang::TypeScript | Lang::Tsx => "typescript",
            Lang::JavaScript => "javascript",
            Lang::Rust => "rust",
            Lang::Python => "python",
            Lang::Go => "go",
            Lang::Text => "text",
            Lang::Generated => "generated",
        }
    }

    fn grammar(self) -> Option<tree_sitter::Language> {
        Some(match self {
            Lang::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            Lang::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
            Lang::JavaScript => tree_sitter_javascript::LANGUAGE.into(),
            Lang::Rust => tree_sitter_rust::LANGUAGE.into(),
            Lang::Python => tree_sitter_python::LANGUAGE.into(),
            Lang::Go => tree_sitter_go::LANGUAGE.into(),
            Lang::Text | Lang::Generated => return None,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Symbol {
    pub name: String,
    pub kind: &'static str,
    pub line: u32,
    pub end_line: u32,
    pub container: Option<String>,
    /// Declared inside a function: no other file can refer to it.
    pub local: bool,
    /// How members of its value, or of what it returns, are bound; see `bind`.
    pub ty: Option<String>,
    /// The same for each parameter, separated by U+001F.
    pub params: Option<String>,
}

/// Flags of one use.
pub struct Use;
impl Use {
    pub const CALL: u8 = 1;
    /// The name inside an import or export list.
    pub const IMPORT: u8 = 2;
    /// Named as a base class, interface or implemented trait.
    pub const INHERITS: u8 = 4;
    /// The receiver's type follows from a naming convention, not a declaration.
    pub const GUESS: u8 = 8;
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Import {
    /// As written; `resolve` turns it into a file of the workspace.
    pub spec: String,
    /// The exported name. Empty: only records the dependency on `spec`.
    pub name: String,
    pub local: String,
}

/// `name` is visible to importers of this file. With a `spec` it is `source` of
/// that module, else `source` of this file.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Export {
    pub name: String,
    pub source: String,
    pub spec: String,
}

#[derive(Debug, Default)]
pub struct Analysis {
    pub symbols: Vec<Symbol>,
    /// By name and `via` (see `bind::via`): the lines, with `Use` flags.
    pub refs: BTreeMap<(String, String), Vec<(u32, u8)>>,
    pub imports: Vec<Import>,
    pub exports: Vec<Export>,
    /// By index into `symbols`.
    pub types: Vec<(usize, String)>,
    pub params: Vec<(usize, String)>,
    /// Fields without a declaration of their own: type, name, line, `ty`.
    pub fields: Vec<(String, String, u32, Option<String>)>,
}

impl Analysis {
    pub fn add(&mut self, name: String, via: String, line: u32, flags: u8) {
        let uses = self.refs.entry((name, via)).or_default();
        match uses.iter_mut().rev().find(|(at, _)| *at == line) {
            Some((_, known)) => *known |= flags,
            None => uses.push((line, flags)),
        }
    }
}

pub fn analyze(lang: Lang, source: &str) -> Analysis {
    let Some(grammar) = lang.grammar() else {
        return Analysis::default();
    };
    let mut parser = Parser::new();
    if parser.set_language(&grammar).is_err() {
        return Analysis::default();
    }
    let Some(mut tree) = parser.parse(source, None) else {
        return Analysis::default();
    };
    if matches!(lang, Lang::TypeScript | Lang::Tsx) && tree.root_node().has_error() {
        // Same length, so names are still read from the file as it is.
        tree = parser.parse(mended(source), None).unwrap_or(tree);
    }

    // Explicit cursor rather than recursion: nesting depth is attacker-controlled.
    let mut cursor = tree.walk();
    let mut binder = Binder::new(lang, source);
    let mut symbols = Vec::new();
    // Ancestors of the current node, and the scope inside each of them.
    let mut ancestors: Vec<Node> = Vec::new();
    let mut scopes: Vec<usize> = Vec::new();
    let mut containers: Vec<(usize, String)> = Vec::new();
    loop {
        let node = cursor.node();
        let depth = ancestors.len();
        while containers.last().is_some_and(|(d, _)| *d >= depth) {
            containers.pop();
        }
        let scope = scopes.last().copied().unwrap_or(0);

        let mut typed = false;
        if let Some((kind, name)) = definition(node, &ancestors) {
            let text = text_of(name, source).trim_matches(['"', '\'']);
            if !text.is_empty() {
                binder.declares(name);
                symbols.push(Symbol {
                    name: text.to_string(),
                    kind,
                    line: line_of(node.start_position().row),
                    end_line: line_of(node.end_position().row),
                    container: receiver(node, source)
                        .or_else(|| containers.last().map(|(_, name)| name.clone())),
                    local: binder.is_local(scope),
                    ty: None,
                    params: None,
                });
                typed = true;
                containers.push((depth, text.to_string()));
            }
        } else if node.kind() == "impl_item" {
            if let Some(name) =
                field(node, "type").and_then(|t| first_of_kind(t, "type_identifier"))
            {
                // Tells which type a trait is implemented for; not a definition.
                symbols.push(Symbol {
                    name: text_of(name, source).to_string(),
                    kind: "impl",
                    line: line_of(node.start_position().row),
                    end_line: line_of(node.end_position().row),
                    container: None,
                    local: false,
                    ty: None,
                    params: None,
                });
                containers.push((depth, text_of(name, source).to_string()));
            }
        }

        let inner = binder.enter(node, &ancestors, scope);
        if typed {
            binder.type_symbol(symbols.len() - 1, node, inner);
        }
        if is_name(node.kind()) {
            binder.reference(node, &ancestors, scope);
        }

        if cursor.goto_first_child() {
            ancestors.push(node);
            scopes.push(inner);
            continue;
        }
        while !cursor.goto_next_sibling() {
            ancestors.pop();
            scopes.pop();
            if !cursor.goto_parent() {
                let mut out = binder.finish();
                for (index, ty) in out.types.drain(..) {
                    symbols[index].ty = Some(ty);
                }
                for (index, params) in out.params.drain(..) {
                    symbols[index].params = Some(params);
                }
                let declared: HashSet<(Option<String>, String)> = symbols
                    .iter()
                    .map(|s| (s.container.clone(), s.name.clone()))
                    .collect();
                for (owner, name, line, ty) in out.fields.drain(..) {
                    let container = Some(owner);
                    if !declared.contains(&(container.clone(), name.clone())) {
                        symbols.push(Symbol {
                            name,
                            kind: "property",
                            line,
                            end_line: line,
                            container,
                            local: false,
                            ty,
                            params: None,
                        });
                    }
                }
                out.symbols = symbols;
                return out;
            }
        }
    }
}

/// The grammar predates some TypeScript syntax and may then give up on a whole
/// file. Blanks what it does not know; every remaining byte keeps its place.
fn mended(source: &str) -> String {
    let mut out = String::with_capacity(source.len());
    let mut previous = "";
    for line in source.split_inclusive('\n') {
        let text = line.trim_start();
        let indent = line.len() - text.len();
        if text.starts_with("export type *") {
            out.push_str(&line.replacen("type", "    ", 1));
        } else if text.starts_with('<')
            && line.starts_with([' ', '\t'])
            && !previous
                .trim_end()
                .ends_with(['=', '(', ',', '|', '&', '?', ':', '{', ';', '<'])
        {
            // An overload after one that ends without a semicolon.
            out.push(';');
            out.push_str(&line[1..]);
        } else {
            let mut line = line.to_string();
            // Variance: `<in T`, `, out T`, or first on its line.
            for (word, blank) in [("in ", "   "), ("out ", "    ")] {
                for before in ["<", ", "] {
                    line = line.replace(&format!("{before}{word}"), &format!("{before}{blank}"));
                }
                if text.starts_with(word) {
                    line.replace_range(indent..indent + word.len(), blank);
                }
            }
            out.push_str(&line);
        }
        if !text.is_empty() {
            previous = line;
        }
    }
    out
}

pub fn line_of(row: usize) -> u32 {
    u32::try_from(row + 1).unwrap_or(u32::MAX)
}

pub fn text_of<'a>(node: Node, source: &'a str) -> &'a str {
    source.get(node.byte_range()).unwrap_or("")
}

pub fn field<'t>(node: Node<'t>, name: &str) -> Option<Node<'t>> {
    node.child_by_field_name(name)
}

fn first_of_kind<'a>(node: Node<'a>, kind: &str) -> Option<Node<'a>> {
    if node.kind() == kind {
        return Some(node);
    }
    let mut cursor = node.walk();
    let found = node.named_children(&mut cursor).find(|c| c.kind() == kind);
    found
}

/// Go puts a method's type in its receiver rather than around it.
fn receiver(node: Node, source: &str) -> Option<String> {
    if node.kind() != "method_declaration" {
        return None;
    }
    let text = text_of(node.child_by_field_name("receiver")?, source);
    let name: String = text
        .trim_matches(['(', ')'])
        .rsplit([' ', '*'])
        .next()?
        .chars()
        .take_while(|c| c.is_alphanumeric() || *c == '_')
        .collect();
    (!name.is_empty()).then_some(name)
}

/// The node kinds of the supported grammars do not collide in meaning, so one
/// table serves every language. `ancestors` ends with the parent.
fn definition<'t>(node: Node<'t>, ancestors: &[Node<'t>]) -> Option<(&'static str, Node<'t>)> {
    let above = |n: usize| ancestors.iter().rev().nth(n).map_or("", |a| a.kind());
    let kind = match node.kind() {
        "function_declaration"
        | "generator_function_declaration"
        | "function_signature"
        | "function_item"
        | "function_signature_item"
        | "function_definition" => "function",
        "method_definition"
        | "method_signature"
        | "abstract_method_signature"
        | "method_declaration"
        | "method_elem" => "method",
        "class_declaration" | "abstract_class_declaration" | "class_definition" => "class",
        "interface_declaration" => "interface",
        "trait_item" => "trait",
        "struct_item" | "union_item" => "struct",
        "enum_declaration" | "enum_item" => "enum",
        "type_alias_declaration" | "type_item" | "type_spec" | "type_alias" => "type",
        "mod_item" | "internal_module" => "module",
        "macro_definition" => "macro",
        "const_item" | "static_item" => "constant",
        "property_signature" | "enum_assignment" | "enum_variant" | "field_declaration" => {
            "property"
        }
        "property_identifier" if above(0) == "enum_body" => return Some(("property", node)),
        "const_spec" | "var_spec" => {
            // Go: package level only.
            let list = usize::from(above(0) == "var_spec_list");
            if above(list + 1) != "source_file" {
                return None;
            }
            "constant"
        }
        "public_field_definition" | "field_definition" => {
            let method = field(node, "value").is_some_and(is_function);
            let name = field(node, "name").or_else(|| field(node, "property"))?;
            return Some((if method { "method" } else { "property" }, name));
        }
        "variable_declarator" => {
            if field(node, "value").is_some_and(is_function) {
                "function"
            } else if matches!(above(1), "program" | "export_statement") {
                "constant"
            } else {
                return None;
            }
        }
        // `exports.run = function () {}`, `Thing.prototype.run = () => {}`.
        "assignment_expression" => {
            let left = field(node, "left")?;
            if !field(node, "right").is_some_and(is_function) {
                return None;
            }
            return Some(("function", field(left, "property")?));
        }
        "assignment" => {
            // Python: module and class level only.
            let left = field(node, "left").filter(|l| l.kind() == "identifier")?;
            return match (above(1), above(2)) {
                ("module", _) => Some(("constant", left)),
                ("block", "class_definition") => Some(("property", left)),
                _ => None,
            };
        }
        _ => return None,
    };
    let name = field(node, "name")?;
    // `const { a, b } = …` binds a pattern, not one name.
    (!name.kind().ends_with("_pattern")).then_some((kind, name))
}

fn is_function(node: Node) -> bool {
    matches!(
        node.kind(),
        "arrow_function" | "function_expression" | "generator_function" | "class"
    )
}

fn is_name(kind: &str) -> bool {
    matches!(
        kind,
        "identifier"
            | "type_identifier"
            | "property_identifier"
            | "private_property_identifier"
            | "field_identifier"
            | "shorthand_property_identifier"
            | "shorthand_field_identifier"
    )
}

/// `12,15c`: line numbers followed by a letter per flag.
pub fn encode(uses: &[(u32, u8)]) -> String {
    let mut out = String::new();
    for (line, flags) in uses {
        if !out.is_empty() {
            out.push(',');
        }
        out.push_str(&line.to_string());
        let letters = [
            (Use::CALL, 'c'),
            (Use::IMPORT, 'i'),
            (Use::INHERITS, 'h'),
            (Use::GUESS, 'g'),
        ];
        out.extend(
            letters
                .iter()
                .filter(|(flag, _)| flags & flag != 0)
                .map(|(_, l)| l),
        );
    }
    out
}

pub fn decode(lines: &str) -> impl Iterator<Item = (u32, u8)> + '_ {
    lines.split(',').map(|item| {
        let digits = item.trim_end_matches(char::is_alphabetic);
        let flags = item[digits.len()..].chars().map(|letter| match letter {
            'c' => Use::CALL,
            'i' => Use::IMPORT,
            'h' => Use::INHERITS,
            _ => Use::GUESS,
        });
        (digits.parse().unwrap_or(0), flags.fold(0, |all, f| all | f))
    })
}

pub fn unquote(text: &str) -> String {
    text.trim_matches(['"', '\'', '`']).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn specs(got: &Analysis) -> Vec<&str> {
        let whole = got.imports.iter().filter(|i| i.name.is_empty());
        whole.map(|i| i.spec.as_str()).collect()
    }

    /// `via lines`, with the letters that the index stores.
    fn uses(got: &Analysis, name: &str) -> Vec<String> {
        let of_name = got.refs.iter().filter(|((n, _), _)| n == name);
        of_name
            .map(|((_, via), lines)| format!("{} {}", via.replace('\n', " "), encode(lines)))
            .collect()
    }

    fn symbols(lang: Lang, source: &str) -> Vec<String> {
        analyze(lang, source)
            .symbols
            .iter()
            .map(|s| match &s.container {
                Some(c) => format!("{} {c}.{}", s.kind, s.name),
                None => format!("{} {}", s.kind, s.name),
            })
            .collect()
    }

    #[test]
    fn typescript_definitions_calls_and_imports() {
        let source = r#"
import { a } from "./a.ts";
export * from "../b";
const lazy = () => import("./lazy.ts");
export const LIMIT = 3;
export class Box<T> { open(): void { helper(a); this.close(); } close = () => {}; }
interface Port { run(): void }
function helper(x: number) { const local = 1; return local; }
"#;
        let got = analyze(Lang::TypeScript, source);
        assert_eq!(
            symbols(Lang::TypeScript, source),
            [
                "function lazy",
                "constant LIMIT",
                "class Box",
                "method Box.open",
                "method Box.close",
                "interface Port",
                "method Port.run",
                "function helper",
            ]
        );
        assert_eq!(specs(&got), ["../b", "./a.ts", "./lazy.ts"]);
        assert_eq!(uses(&got, "helper"), ["T 6c"]);
        assert_eq!(uses(&got, "close"), ["CBox 6c"]);
        assert_eq!(uses(&got, "a"), ["I./a.ts 2i,6"]);
    }

    #[test]
    fn rust_definitions_and_nested_use_trees() {
        let source = "mod inner;\nuse crate::a::{self, b::{C, D as E}, f::*};\nstruct S;\nimpl<T> Tr for S<T> { fn go(&self) { crate::z::run(); helper!(); } }\n";
        let got = analyze(Lang::Rust, source);
        assert_eq!(
            symbols(Lang::Rust, source),
            ["module inner", "struct S", "impl S", "function S.go"]
        );
        assert_eq!(
            specs(&got),
            [
                "crate::a",
                "crate::a::b::C",
                "crate::a::b::D",
                "crate::a::f",
                "crate::z::run",
                "mod inner"
            ]
        );
        assert_eq!(uses(&got, "run"), ["Icrate::z 4c"]);
        assert_eq!(uses(&got, "helper"), ["U 4c"]);
    }

    #[test]
    fn super_inside_an_inline_module_means_this_file() {
        let source = "use super::up::A;\nmod tests { use super::*; use super::b::C; use super::super::up::D; }";
        assert_eq!(
            specs(&analyze(Lang::Rust, source)),
            ["self", "self::b::C", "super::up::A", "super::up::D"]
        );
    }

    #[test]
    fn python_and_go() {
        assert_eq!(
            symbols(
                Lang::Python,
                "X = 1\nclass A:\n    def m(self):\n        y = 2\n"
            ),
            ["constant X", "class A", "function A.m"]
        );
        let py = analyze(
            Lang::Python,
            "from .pkg import thing\nimport os.path as p\n",
        );
        assert_eq!(specs(&py), [".pkg", ".pkg.thing", "os.path"]);
        assert_eq!(
            symbols(
                Lang::Go,
                "package p\nvar Top = 1\ntype T struct{}\nfunc (t *T) Do() { var in = 1 }\nfunc F() {}\n"
            ),
            ["constant Top", "type T", "method T.Do", "function F"]
        );
    }

    #[test]
    fn broken_and_pathological_source_does_not_panic() {
        analyze(Lang::TypeScript, "class { fn ((((");
        analyze(Lang::Rust, &"(".repeat(50_000));
        analyze(Lang::Python, "def é(:\n\u{0}");
    }

    #[test]
    fn syntax_newer_than_the_grammar_does_not_hide_the_file() {
        let source = "export type * from './é.js'
interface Box<in out T, out U = 1> { t: T }
interface Get<E> {
  <A extends keyof E['V']>(a: A): Promise<A>
  <B>(b: B): Promise<B>
  <
    C
  >(c: C): Promise<C>
}
export type After = Box<1>
";
        assert_eq!(mended(source).len(), source.len());
        let found = analyze(Lang::TypeScript, source);
        let line = |name: &str| {
            found
                .symbols
                .iter()
                .find(|s| s.name == name)
                .map(|s| s.line)
        };
        assert_eq!(
            (line("Box"), line("Get"), line("After")),
            (Some(2), Some(3), Some(10))
        );
        assert!(
            found.exports.iter().any(|e| e.spec == "./é.js"),
            "{:?}",
            found.exports
        );
    }
}
