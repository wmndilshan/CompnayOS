//! Decides what each name in one file refers to, as far as that file can tell.
//!
//! Scopes and imports are followed exactly. Members (`x.run()`) are bound only
//! when the type of `x` is written in this file. What cannot be decided is
//! stored as undecided and never passed off as a match; `semantic` joins the
//! files together at query time.

use std::collections::{HashMap, HashSet};

use tree_sitter::Node;

use super::parse::{field, text_of, unquote, Analysis, Export, Import, Lang, Use};

/// Nesting of patterns, types and paths that is followed.
const MAX_DEPTH: usize = 40;

/// How a stored use is tied to its target. The first character is the kind.
pub mod via {
    /// Top level of this same file.
    pub const OWN: &str = "T";
    /// `C<type>`: member of a top-level type or module of this file.
    pub const MEMBER: char = 'C';
    /// `I<spec>`: exported by, or below, the module `spec`.
    pub const IMPORT: char = 'I';
    /// `J<name>\n<spec>`: member of what `spec` exports as `name`.
    pub const IMPORT_MEMBER: char = 'J';
    /// `L<line>`: a local declared on that line.
    pub const LOCAL: char = 'L';
    /// Not declared in this file: a global, or it came through `import *`.
    pub const FREE: &str = "U";
    /// `P<step>.<step>\n<how>`: member of what those steps lead to, starting from
    /// a member `how`. The step `[]` takes an element, `!` awaits or unwraps, and
    /// `(2)` is the third parameter of the function before it.
    pub const PATH: char = 'P';
    /// In a type only: `A<how>` is a list of, `W<how>` a wrapper around.
    pub const LIST: char = 'A';
    pub const WRAPPED: char = 'W';
    /// Member of something of which this file says nothing.
    pub const UNKNOWN: &str = "M";
}

#[derive(Clone, PartialEq)]
enum What {
    Top,
    /// Declared inside a namespace or inline module of this file.
    In(String),
    /// `name` is `*` for the module object and `=` for a CommonJS module value.
    Import {
        spec: String,
        name: String,
    },
    Local(u32),
}

/// Where the type of something is written; evaluated from `scope` at the end,
/// when every declaration of the file is known.
#[derive(Clone, Copy, PartialEq)]
enum Shape<'t> {
    Written(Node<'t>),
    Value(Node<'t>),
    /// `self` of this type.
    Own(&'t str),
    /// One step from another type; an index into `Binder::steps`.
    Step(usize),
}

#[derive(Clone, Copy, PartialEq)]
struct Type<'t> {
    shape: Shape<'t>,
    scope: usize,
    /// Usually right by convention, such as `with Thing() as t`.
    guess: bool,
}

fn written(node: Node, scope: usize) -> Type {
    Type {
        shape: Shape::Written(node),
        scope,
        guess: false,
    }
}

fn value(node: Node, scope: usize) -> Type {
    Type {
        shape: Shape::Value(node),
        scope,
        guess: false,
    }
}

/// Methods that hand one element of a list to the function they are given.
const EACH: &[&str] = &[
    "map",
    "filter",
    "forEach",
    "find",
    "findLast",
    "some",
    "every",
    "flatMap",
    "findIndex",
    "for_each",
    "any",
    "all",
    "filter_map",
    "position",
    "sort",
    "toSorted",
];

/// Applies one step to a type that is already known to be a list or a wrapper.
/// `None` when it is neither, or the result is not known.
pub fn step_through(how: &str, step: &str) -> Option<String> {
    let inner = how.get(1..)?;
    let same = Some(how.to_string());
    match (how.chars().next()?, step) {
        (
            via::LIST,
            "[]" | "find" | "findLast" | "at" | "pop" | "shift" | "next" | "first" | "last" | "get",
        )
        | (
            via::WRAPPED,
            "!" | "unwrap" | "expect" | "lock" | "read" | "write" | "unwrap_or_default",
        ) => Some(inner.to_string()),
        (
            via::LIST,
            "filter" | "slice" | "sort" | "toSorted" | "reverse" | "concat" | "values" | "iter"
            | "iter_mut" | "into_iter" | "to_vec" | "cloned" | "rev" | "!",
        ) => same,
        // `await` on what is no promise, `?` after `lock()`.
        (kind, "!") if kind != via::PATH => same,
        (
            _,
            "clone" | "as_ref" | "as_mut" | "borrow" | "borrow_mut" | "to_owned" | "unwrap"
            | "expect",
        ) if !how.starts_with(via::PATH) => same,
        _ => None,
    }
}

struct Binding<'t> {
    what: What,
    ty: Option<Type<'t>>,
}

#[derive(PartialEq, Clone, Copy)]
enum Kind {
    File,
    Function,
    Block,
    /// Names declared here are members, visible inside only where the language
    /// says so.
    Class,
}

struct Scope<'t> {
    parent: Option<usize>,
    kind: Kind,
    /// The type `this`, `self` or `Self` means; or the inline module't name.
    owner: Option<&'t str>,
    names: HashMap<&'t str, Binding<'t>>,
}

enum Receiver<'t> {
    /// A plain name.
    None,
    Path(Vec<&'t str>),
    Dotted(Vec<&'t str>),
    Typed(Type<'t>),
    Module(String),
    Unknown,
}

struct Pending<'t> {
    name: &'t str,
    receiver: Receiver<'t>,
    scope: usize,
    line: u32,
    flags: u8,
}

pub struct Binder<'t> {
    lang: Lang,
    source: &'t str,
    scopes: Vec<Scope<'t>>,
    pending: Vec<Pending<'t>>,
    /// Nodes that declare rather than use a name.
    declared: HashSet<usize>,
    /// Types of `(type, field)`, where the field is no symbol of its own.
    fields: HashMap<(&'t str, &'t str), Type<'t>>,
    /// Fields that only an assignment or a parameter declares: type, name, line.
    assigned: Vec<(&'t str, &'t str, u32)>,
    symbol_types: Vec<(usize, Type<'t>)>,
    symbol_params: Vec<(usize, Vec<Option<Type<'t>>>)>,
    steps: Vec<(Type<'t>, &'t str)>,
    out: Analysis,
}

impl<'t> Binder<'t> {
    pub fn new(lang: Lang, source: &'t str) -> Self {
        Self {
            lang,
            source,
            scopes: vec![Scope {
                parent: None,
                kind: Kind::File,
                owner: None,
                names: HashMap::new(),
            }],
            pending: Vec::new(),
            declared: HashSet::new(),
            fields: HashMap::new(),
            assigned: Vec::new(),
            symbol_types: Vec::new(),
            symbol_params: Vec::new(),
            steps: Vec::new(),
            out: Analysis::default(),
        }
    }

    pub fn is_declared(&self, node: Node<'t>) -> bool {
        self.declared.contains(&node.id())
    }

    pub fn declares(&mut self, node: Node<'t>) {
        self.declared.insert(node.id());
    }

    fn text(&self, node: Node<'t>) -> &'t str {
        text_of(node, self.source)
    }

    fn push(&mut self, parent: usize, kind: Kind, owner: Option<&'t str>) -> usize {
        self.scopes.push(Scope {
            parent: Some(parent),
            kind,
            owner,
            names: HashMap::new(),
        });
        self.scopes.len() - 1
    }

    fn bind(&mut self, scope: usize, name: &'t str, what: What, ty: Option<Type<'t>>) {
        let entry = self.scopes[scope].names.entry(name);
        let binding = entry.or_insert(Binding { what, ty: None });
        if binding.ty.is_none() {
            binding.ty = ty;
        }
    }

    fn declare(&mut self, scope: usize, name: Node<'t>, line: u32, ty: Option<Type<'t>>) {
        self.declares(name);
        let text = self.text(name);
        let what = match (self.scopes[scope].kind, self.scopes[scope].owner) {
            (Kind::File, _) => What::Top,
            (Kind::Block, Some(module)) => What::In(module.to_string()),
            _ => What::Local(line),
        };
        self.bind(scope, text, what, ty);
    }

    fn step_type(&mut self, from: Type<'t>, step: &'t str) -> Type<'t> {
        self.steps.push((from, step));
        Type {
            shape: Shape::Step(self.steps.len() - 1),
            ..from
        }
    }

    /// Remembers the type of the definition `node`, for uses in other files: of
    /// a value the type it has, of a function what it returns.
    pub fn type_symbol(&mut self, index: usize, node: Node<'t>, scope: usize) {
        let assigned = field(node, "value").or_else(|| field(node, "right"));
        let function =
            assigned.filter(|v| matches!(v.kind(), "arrow_function" | "function_expression"));
        // `run: (options: Options) => Result`
        let signature = field(node, "type")
            .and_then(|t| t.named_child(0))
            .filter(|t| t.kind() == "function_type");
        let signature = function.or(signature);
        if let Some(list) = field(signature.unwrap_or(node), "parameters") {
            let of = |p: Node<'t>| Some(written(field(p, "type")?, scope));
            self.symbol_params
                .push((index, children(list).into_iter().map(of).collect()));
        }
        let ty = if let Some(function) = signature {
            field(function, "return_type")
                .map(|t| written(t, scope))
                .or_else(|| {
                    let body = field(function, "body")?;
                    (body.kind() != "statement_block").then(|| value(body, scope))
                })
        } else if node.kind() == "type_alias_declaration" {
            assigned.map(|t| written(t, scope))
        } else {
            let declared = field(node, "return_type").or_else(|| field(node, "type"));
            declared
                .filter(|_| node.kind() != "impl_item")
                .map(|t| written(t, scope))
                .or_else(|| Some(value(assigned?, scope)))
        };
        self.symbol_types.extend(ty.map(|ty| (index, ty)));
    }

    /// Whether a definition made in `scope` is out of reach of other files.
    pub fn is_local(&self, mut scope: usize) -> bool {
        loop {
            let here = &self.scopes[scope];
            match here.kind {
                Kind::File | Kind::Class => return false,
                Kind::Block if here.owner.is_some() => {}
                _ => return true,
            }
            match here.parent {
                Some(parent) => scope = parent,
                None => return false,
            }
        }
    }

    fn function_scope(&self, mut scope: usize) -> usize {
        while self.scopes[scope].kind == Kind::Block && self.scopes[scope].owner.is_none() {
            let Some(parent) = self.scopes[scope].parent else {
                break;
            };
            scope = parent;
        }
        scope
    }

    fn owner(&self, mut scope: usize) -> Option<(&'t str, usize)> {
        loop {
            let current = &self.scopes[scope];
            if current.kind == Kind::Class {
                return Some((current.owner?, current.parent?));
            }
            scope = current.parent?;
        }
    }

    fn lookup(&self, name: &str, from: usize) -> Option<&Binding<'t>> {
        let mut scope = from;
        loop {
            let current = &self.scopes[scope];
            // A Python method does not see the names of its class.
            let visible = scope == from || current.kind != Kind::Class || self.lang != Lang::Python;
            if let Some(binding) = current.names.get(name).filter(|_| visible) {
                return Some(binding);
            }
            scope = current.parent?;
        }
    }

    fn push_use(
        &mut self,
        node: Node<'t>,
        name: &'t str,
        receiver: Receiver<'t>,
        scope: usize,
        flags: u8,
    ) {
        self.pending.push(Pending {
            name,
            receiver,
            scope,
            line: line(node),
            flags,
        });
    }

    fn import(&mut self, spec: String, name: &str, local: &str) {
        self.out.imports.push(Import {
            spec,
            name: name.to_string(),
            local: local.to_string(),
        });
    }

    fn export(&mut self, name: &str, source: &str, spec: &str) {
        self.out.exports.push(Export {
            name: name.to_string(),
            source: source.to_string(),
            spec: spec.to_string(),
        });
    }

    /// Records what `node` declares and returns the scope of its children.
    /// `ancestors` ends with the parent of `node`.
    pub fn enter(&mut self, node: Node<'t>, ancestors: &[Node<'t>], scope: usize) -> usize {
        match self.lang {
            Lang::TypeScript | Lang::Tsx | Lang::JavaScript => {
                self.enter_js(node, ancestors, scope)
            }
            Lang::Python => self.enter_python(node, ancestors, scope),
            Lang::Rust => self.enter_rust(node, ancestors, scope),
            _ => {
                if let Some(path) = field(node, "path").filter(|_| node.kind() == "import_spec") {
                    self.import(unquote(self.text(path)), "", "");
                }
                scope
            }
        }
    }

    /// Records `node` as a use of its name.
    pub fn reference(&mut self, node: Node<'t>, ancestors: &[Node<'t>], scope: usize) {
        if self.is_declared(node) || self.text(node).is_empty() {
            return;
        }
        let name = self.text(node);
        let flags = flags(node, ancestors);
        if matches!(self.lang, Lang::TypeScript | Lang::Tsx | Lang::JavaScript) {
            if let Some(receiver) = self.key_receiver(node, ancestors, scope) {
                self.push_use(node, name, receiver, scope, 0);
                if node.kind() != "shorthand_property_identifier" {
                    return;
                }
            }
        }
        let receiver = match self.lang {
            Lang::TypeScript | Lang::Tsx | Lang::JavaScript => {
                self.js_receiver(node, ancestors, scope)
            }
            Lang::Python => self.python_receiver(node, ancestors, scope),
            Lang::Rust => self.rust_receiver(node, ancestors, scope),
            _ => match node.kind() {
                "field_identifier" => Some(Receiver::Unknown),
                _ => Some(Receiver::None),
            },
        };
        if let Some(receiver) = receiver {
            let called = self.lang == Lang::Rust
                && ancestors.last().is_some_and(|p| p.kind() == "token_tree")
                && self.source[node.end_byte()..].starts_with('(');
            // `Thing(size=1)`: a parameter, by convention also the attribute.
            let keyword = ancestors
                .last()
                .is_some_and(|p| p.kind() == "keyword_argument" && field(*p, "name") == Some(node));
            let flags =
                flags | if called { Use::CALL } else { 0 } | if keyword { Use::GUESS } else { 0 };
            self.push_use(node, name, receiver, scope, flags);
        }
    }

    /* --- JavaScript and TypeScript --- */

    fn enter_js(&mut self, node: Node<'t>, ancestors: &[Node<'t>], scope: usize) -> usize {
        let name = field(node, "name");
        match node.kind() {
            "function_declaration" | "generator_function_declaration" | "function_signature" => {
                if let Some(name) = name {
                    self.declare(scope, name, line(node), None);
                }
                self.push(scope, Kind::Function, None)
            }
            "function_expression" | "generator_function" | "arrow_function" => {
                let inner = self.push(scope, Kind::Function, None);
                if let Some(name) = name {
                    self.declare(inner, name, line(node), None);
                }
                if let Some(parameter) = field(node, "parameter") {
                    let with_self: Vec<Node> = ancestors.iter().copied().chain([node]).collect();
                    let ty = self.passed_to(&with_self, scope);
                    self.pattern(parameter, inner, ty, 0);
                }
                inner
            }
            "method_definition"
            | "method_signature"
            | "abstract_method_signature"
            | "call_signature"
            | "construct_signature"
            | "function_type"
            | "constructor_type"
            | "index_signature"
            | "type_alias_declaration"
            | "conditional_type"
            | "mapped_type_clause" => {
                if let (Some(name), "type_alias_declaration") = (name, node.kind()) {
                    self.declare(scope, name, line(node), None);
                }
                let inner = self.push(scope, Kind::Function, None);
                if let (Some(name), "mapped_type_clause") = (name, node.kind()) {
                    self.declare(inner, name, line(node), None);
                }
                inner
            }
            "class_declaration"
            | "abstract_class_declaration"
            | "interface_declaration"
            | "class" => {
                let owner = name.map(|n| self.text(n));
                if let (Some(name), true) = (name, node.kind() != "class") {
                    self.declare(scope, name, line(node), None);
                }
                // `const Foo = class { … }`
                let parent = ancestors
                    .last()
                    .filter(|p| p.kind() == "variable_declarator");
                let outer = parent.and_then(|p| field(*p, "name")).map(|n| self.text(n));
                self.push(scope, Kind::Class, owner.or(outer))
            }
            "enum_declaration" => {
                if let Some(name) = name {
                    self.declare(scope, name, line(node), None);
                }
                scope
            }
            "internal_module" => {
                let owner = name.filter(|n| n.kind() == "identifier");
                if let Some(name) = owner {
                    self.declare(scope, name, line(node), None);
                }
                let owner = owner.map(|n| self.text(n));
                self.push(scope, Kind::Block, owner)
            }
            "statement_block" | "for_statement" | "switch_body" => {
                self.push(scope, Kind::Block, None)
            }
            "for_in_statement" => {
                let inner = self.push(scope, Kind::Block, None);
                if let (Some(left), Some(kind)) = (field(node, "left"), field(node, "kind")) {
                    let var = kind.kind() == "var";
                    let target = if var {
                        self.function_scope(scope)
                    } else {
                        inner
                    };
                    let of = field(node, "operator").is_some_and(|o| o.kind() == "of");
                    let whole = field(node, "right").filter(|_| of).map(|r| value(r, scope));
                    let ty = whole.map(|w| self.step_type(w, "[]"));
                    self.pattern(left, target, ty, 0);
                }
                inner
            }
            "catch_clause" => {
                let inner = self.push(scope, Kind::Block, None);
                if let Some(parameter) = field(node, "parameter") {
                    self.pattern(parameter, inner, None, 0);
                }
                inner
            }
            "variable_declarator" => {
                let var = ancestors
                    .last()
                    .is_some_and(|p| p.kind() == "variable_declaration");
                let target = if var {
                    self.function_scope(scope)
                } else {
                    scope
                };
                let assigned = field(node, "value");
                match (name, assigned.and_then(|v| self.required_module(v))) {
                    (Some(name), Some(spec)) => self.require(name, spec, target),
                    (Some(name), None) => {
                        let ty = field(node, "type")
                            .map(|t| written(t, scope))
                            .or_else(|| Some(value(assigned?, scope)));
                        self.pattern(name, target, ty, 0);
                    }
                    _ => {}
                }
                scope
            }
            // `[input: T, opts?: U]` only labels its elements.
            "required_parameter" | "optional_parameter"
                if ancestors.last().is_some_and(|p| p.kind() == "tuple_type") =>
            {
                if let Some(label) = field(node, "name").or_else(|| field(node, "pattern")) {
                    self.declares(label);
                }
                scope
            }
            "required_parameter" | "optional_parameter" => {
                let ty = field(node, "type").map(|t| written(t, scope));
                let first = ancestors.last().and_then(|p| p.named_child(0)) == Some(node);
                let above = &ancestors[..ancestors.len().saturating_sub(1)];
                let ty = ty.or_else(|| self.passed_to(above, scope).filter(|_| first));
                if let Some(pattern) = field(node, "pattern") {
                    if pattern.kind() == "identifier" && has_child(node, "accessibility_modifier") {
                        if let Some((owner, _)) = self.owner(scope) {
                            let name = self.text(pattern);
                            self.assigned.push((owner, name, line(pattern)));
                            if let Some(ty) = ty {
                                self.fields.insert((owner, name), ty);
                            }
                        }
                    }
                    self.pattern(pattern, scope, ty, 0);
                }
                scope
            }
            // Plain JavaScript puts the patterns directly in here.
            "formal_parameters" => {
                for (i, child) in children(node).into_iter().enumerate() {
                    if is_js_pattern(child.kind()) {
                        let ty = self.passed_to(ancestors, scope).filter(|_| i == 0);
                        self.pattern(child, scope, ty, 0);
                    }
                }
                scope
            }
            "public_field_definition" | "field_definition" => {
                let ty = field(node, "type")
                    .map(|t| written(t, scope))
                    .or_else(|| Some(value(field(node, "value")?, scope)));
                let name = name.or_else(|| field(node, "property"));
                if let (Some(name), Some((owner, _)), Some(ty)) = (name, self.owner(scope), ty) {
                    self.fields.insert((owner, self.text(name)), ty);
                }
                scope
            }
            "type_parameter" => {
                if let Some(name) = name {
                    self.declare(scope, name, line(node), None);
                }
                scope
            }
            "infer_type" => {
                if let Some(name) = children(node)
                    .into_iter()
                    .find(|c| c.kind() == "type_identifier")
                {
                    self.declare(scope, name, line(node), None);
                }
                scope
            }
            "import_statement" => {
                self.js_import(node, scope);
                scope
            }
            "export_statement" => {
                self.js_export(node, scope);
                scope
            }
            "assignment_expression" => {
                self.js_assignment(node, scope);
                scope
            }
            "call_expression" => {
                if let Some(spec) = self.required_module(node) {
                    self.import(spec, "", "");
                }
                scope
            }
            _ => scope,
        }
    }

    /// `require("x")`, `import("x")` or either one awaited.
    fn required_module(&self, node: Node<'t>) -> Option<String> {
        let mut call = node;
        if matches!(node.kind(), "await_expression" | "parenthesized_expression") {
            call = node.named_child(0)?;
        }
        if call.kind() != "call_expression"
            || !matches!(self.text(field(call, "function")?), "require" | "import")
        {
            return None;
        }
        let argument = field(call, "arguments")?.named_child(0)?;
        (argument.kind() == "string").then(|| unquote(self.text(argument)))
    }

    fn require(&mut self, name: Node<'t>, spec: String, scope: usize) {
        if name.kind() == "identifier" {
            self.declares(name);
            let local = self.text(name);
            self.import(spec.clone(), "=", local);
            let name = "=".to_string();
            self.bind(scope, local, What::Import { spec, name }, None);
            return;
        }
        for item in children(name) {
            let (key, target) = match item.kind() {
                "shorthand_property_identifier_pattern" => (item, item),
                "pair_pattern" => match (field(item, "key"), field(item, "value")) {
                    (Some(key), Some(value)) if value.kind() == "identifier" => (key, value),
                    _ => continue,
                },
                _ => continue,
            };
            self.import_name(key, target, &spec, scope);
        }
    }

    /// Binds `local` to `name` of the module `spec` and records the mention.
    fn import_name(&mut self, name: Node<'t>, local: Node<'t>, spec: &str, scope: usize) {
        self.declares(name);
        self.declares(local);
        let (exported, local) = (unquote(self.text(name)), self.text(local));
        self.import(spec.to_string(), &exported, local);
        let receiver = Receiver::Module(spec.to_string());
        self.push_use(name, self.text(name), receiver, scope, Use::IMPORT);
        let what = What::Import {
            spec: spec.to_string(),
            name: exported,
        };
        self.bind(scope, local, what, None);
    }

    fn js_import(&mut self, node: Node<'t>, scope: usize) {
        let clause = children(node)
            .into_iter()
            .find(|c| matches!(c.kind(), "import_clause" | "import_require_clause"));
        let source = field(node, "source").or_else(|| field(clause?, "source"));
        let Some(spec) = source.map(|s| unquote(self.text(s))) else {
            return;
        };
        self.import(spec.clone(), "", "");
        let Some(clause) = clause else { return };
        for part in children(clause) {
            match part.kind() {
                "identifier" => {
                    let equals = clause.kind() == "import_require_clause";
                    let name = if equals { "=" } else { "default" };
                    self.declares(part);
                    let local = self.text(part);
                    self.import(spec.clone(), name, local);
                    let receiver = Receiver::Module(spec.clone());
                    self.push_use(part, "default", receiver, scope, Use::IMPORT);
                    let what = What::Import {
                        spec: spec.clone(),
                        name: name.to_string(),
                    };
                    self.bind(scope, local, what, None);
                }
                "namespace_import" => {
                    if let Some(name) = part.named_child(0) {
                        self.declares(name);
                        let local = self.text(name);
                        self.import(spec.clone(), "*", local);
                        let what = What::Import {
                            spec: spec.clone(),
                            name: "*".to_string(),
                        };
                        self.bind(scope, local, what, None);
                    }
                }
                "named_imports" => {
                    for item in children(part) {
                        if let Some(name) = field(item, "name") {
                            let local = field(item, "alias").unwrap_or(name);
                            self.import_name(name, local, &spec, scope);
                        }
                    }
                }
                _ => {}
            }
        }
    }

    fn js_export(&mut self, node: Node<'t>, scope: usize) {
        if scope != 0 {
            return;
        }
        let spec = field(node, "source").map(|s| unquote(self.text(s)));
        if let Some(spec) = &spec {
            self.import(spec.clone(), "", "");
        }
        let default = has_child(node, "default") || has_child(node, "=");
        if let Some(value) = field(node, "value").or_else(|| {
            children(node)
                .into_iter()
                .find(|c| c.kind() == "identifier")
        }) {
            if value.kind() == "identifier" {
                self.export("default", self.text(value), "");
            }
        }
        if let Some(declaration) = field(node, "declaration") {
            let mut names = Vec::new();
            match field(declaration, "name") {
                Some(name) => names.push(name),
                None => {
                    for declarator in children(declaration) {
                        if let Some(name) = field(declarator, "name") {
                            pattern_names(name, &mut names, 0);
                        }
                    }
                }
            }
            for name in names {
                let name = self.text(name);
                self.export(if default { "default" } else { name }, name, "");
            }
        }
        let mut star = has_child(node, "*");
        for part in children(node) {
            match (part.kind(), &spec) {
                ("namespace_export", Some(spec)) => {
                    star = false;
                    if let Some(name) = part.named_child(0) {
                        self.declares(name);
                        self.export(&unquote(self.text(name)), "*", spec);
                    }
                }
                ("export_clause", _) => {
                    for item in children(part) {
                        let Some(name) = field(item, "name") else {
                            continue;
                        };
                        let alias = field(item, "alias").unwrap_or(name);
                        self.declares(name);
                        self.declares(alias);
                        let (source, alias) = (self.text(name), unquote(self.text(alias)));
                        self.export(&alias, &unquote(source), spec.as_deref().unwrap_or(""));
                        let receiver = match &spec {
                            Some(spec) => Receiver::Module(spec.clone()),
                            None => Receiver::None,
                        };
                        self.push_use(name, source, receiver, scope, Use::IMPORT);
                    }
                }
                _ => {}
            }
        }
        if let (true, Some(spec)) = (star, spec) {
            self.export("*", "*", &spec);
        }
    }

    /// CommonJS exports, and fields that a constructor assigns.
    fn js_assignment(&mut self, node: Node<'t>, scope: usize) {
        let (Some(left), Some(right)) = (field(node, "left"), field(node, "right")) else {
            return;
        };
        let (Some(object), Some(property)) = (field(left, "object"), field(left, "property"))
        else {
            return;
        };
        let property = self.text(property);
        match (self.text(object), right.kind()) {
            ("module", "identifier") if property == "exports" => {
                self.export("default", self.text(right), "");
            }
            ("module", "object") if property == "exports" => {
                for item in children(right) {
                    let (key, value) = match item.kind() {
                        "shorthand_property_identifier" => (item, item),
                        "pair" => match (field(item, "key"), field(item, "value")) {
                            (Some(key), Some(value)) if value.kind() == "identifier" => {
                                (key, value)
                            }
                            _ => continue,
                        },
                        _ => continue,
                    };
                    self.export(&unquote(self.text(key)), self.text(value), "");
                }
            }
            ("exports" | "module.exports", kind) => {
                let source = if kind == "identifier" {
                    self.text(right)
                } else {
                    property
                };
                self.export(property, source, "");
            }
            ("this", _) => {
                if let Some((owner, _)) = self.owner(scope) {
                    let ty = value(right, scope);
                    self.fields.entry((owner, property)).or_insert(ty);
                    self.assigned.push((owner, property, line(left)));
                }
            }
            _ => {}
        }
    }

    /// Declares every name bound by a destructuring or plain pattern.
    fn pattern(&mut self, node: Node<'t>, scope: usize, ty: Option<Type<'t>>, depth: usize) {
        if depth > MAX_DEPTH {
            return;
        }
        match node.kind() {
            "identifier" => self.declare(scope, node, line(node), ty),
            "shorthand_property_identifier_pattern" => {
                // Declares a local and reads the property of the same name.
                let receiver = ty.map_or(Receiver::Unknown, Receiver::Typed);
                let name = self.text(node);
                self.push_use(node, name, receiver, scope, 0);
                let ty = ty.map(|whole| self.step_type(whole, name));
                self.declare(scope, node, line(node), ty);
            }
            "object_pattern" => {
                for child in children(node) {
                    let whole = ty.filter(|_| child.kind() != "rest_pattern");
                    self.pattern(child, scope, whole, depth + 1);
                }
            }
            "array_pattern" | "rest_pattern" => {
                for child in children(node) {
                    self.pattern(child, scope, None, depth + 1);
                }
            }
            "pair_pattern" => {
                if let Some(key) = field(node, "key").filter(|k| k.kind() == "property_identifier")
                {
                    let receiver = ty.map_or(Receiver::Unknown, Receiver::Typed);
                    self.declares(key);
                    self.push_use(key, self.text(key), receiver, scope, 0);
                }
                if let Some(target) = field(node, "value") {
                    let key = field(node, "key").map(|k| self.text(k));
                    let part = ty.zip(key).map(|(whole, key)| self.step_type(whole, key));
                    self.pattern(target, scope, part, depth + 1);
                }
            }
            "assignment_pattern" | "object_assignment_pattern" => {
                if let Some(left) = field(node, "left") {
                    self.pattern(left, scope, ty, depth + 1);
                }
            }
            _ => {}
        }
    }

    /// The type of the first parameter of a function given to `list.map(…)` or
    /// `promise.then(…)`. `above` ends with that function.
    fn passed_to(&mut self, above: &[Node<'t>], scope: usize) -> Option<Type<'t>> {
        let [.., call, arguments, _] = above else {
            return None;
        };
        if arguments.kind() != "arguments" {
            return None;
        }
        let function = field(*call, "function")?;
        let object = field(function, "object")?;
        let step = match self.text(field(function, "property")?) {
            "then" => "!",
            method if EACH.contains(&method) => "[]",
            _ => return None,
        };
        Some(self.step_type(value(object, scope), step))
    }

    /// The type that the surroundings of an expression ask of it: that of the
    /// variable, parameter, property or result it becomes. `above` ends with the
    /// expression itself.
    fn expected(&mut self, above: &[Node<'t>], scope: usize) -> Option<Type<'t>> {
        let [rest @ .., parent, node] = above else {
            return None;
        };
        let outer = &above[..above.len() - 1];
        let declared = |of: &Node<'t>| Some(written(field(*of, "type")?, scope));
        match parent.kind() {
            "variable_declarator"
            | "required_parameter"
            | "optional_parameter"
            | "public_field_definition" => declared(parent),
            "as_expression" | "satisfies_expression" => {
                Some(written(parent.named_child(1)?, scope))
            }
            "parenthesized_expression" | "ternary_expression" => self.expected(outer, scope),
            "assignment_expression" => Some(value(field(*parent, "left")?, scope)),
            "array" => {
                let whole = self.expected(outer, scope)?;
                Some(self.step_type(whole, "[]"))
            }
            "pair" => {
                let whole = self.expected(rest, scope)?;
                let key = self.text(field(*parent, "key")?);
                Some(self.step_type(whole, key))
            }
            "arguments" => {
                let callee = field(*rest.last()?, "function")?;
                let at = children(*parent).iter().position(|c| c == node)?;
                let step = ["(0)", "(1)", "(2)", "(3)", "(4)", "(5)"].get(at)?;
                Some(self.step_type(value(callee, scope), step))
            }
            "arrow_function" => {
                let result = written(field(*parent, "return_type")?, scope);
                Some(self.step_type(result, "!"))
            }
            "return_statement" => {
                let function = rest.iter().rev().find(|n| {
                    matches!(
                        n.kind(),
                        "arrow_function"
                            | "function_declaration"
                            | "function_expression"
                            | "method_definition"
                    )
                })?;
                let result = written(field(*function, "return_type")?, scope);
                Some(self.step_type(result, "!"))
            }
            _ => None,
        }
    }

    /// The receiver of a key in an object literal, or of a JSX attribute.
    fn key_receiver(
        &mut self,
        node: Node<'t>,
        ancestors: &[Node<'t>],
        scope: usize,
    ) -> Option<Receiver<'t>> {
        let parent = *ancestors.last()?;
        let ty = match (parent.kind(), node.kind()) {
            ("pair", _) if field(parent, "key") == Some(node) => {
                self.expected(&ancestors[..ancestors.len() - 1], scope)
            }
            ("object", "shorthand_property_identifier") => self.expected(ancestors, scope),
            ("jsx_attribute", _) => {
                let element = ancestors.iter().rev().nth(1)?;
                let component = field(*element, "name")?;
                Some(self.step_type(value(component, scope), "(0)"))
            }
            _ => return None,
        };
        Some(ty.map_or(Receiver::Unknown, Receiver::Typed))
    }

    /// How members of a value of type `node` are bound; see `via`.
    fn js_written(&self, node: Node<'t>, scope: usize, depth: usize) -> Option<String> {
        if depth > MAX_DEPTH {
            return None;
        }
        let inner = |node: Option<Node<'t>>| self.js_written(node?, scope, depth + 1);
        match node.kind() {
            "type_identifier" | "nested_type_identifier" => {
                self.how_path(&self.path(node)?, true, scope, &mut false, depth + 1)
            }
            "generic_type" => {
                let name = field(node, "name")?;
                let arguments = field(node, "type_arguments");
                let argument = |n: u32| arguments.and_then(|a| a.named_child(n));
                match self.text(name) {
                    "Promise" | "Awaited" | "PromiseLike" => {
                        Some(format!("{}{}", via::WRAPPED, inner(argument(0))?))
                    }
                    "Array" | "ReadonlyArray" | "Set" | "ReadonlySet" | "Iterable"
                    | "AsyncIterable" => Some(format!("{}{}", via::LIST, inner(argument(0))?)),
                    "Map" | "ReadonlyMap" | "Record" => {
                        Some(format!("{}{}", via::LIST, inner(argument(1))?))
                    }
                    "Partial" | "Readonly" | "Required" | "Omit" | "Pick" | "NonNullable" => {
                        inner(argument(0))
                    }
                    _ => inner(Some(name)),
                }
            }
            "array_type" => Some(format!("{}{}", via::LIST, inner(node.named_child(0))?)),
            "type_annotation" | "parenthesized_type" | "readonly_type" | "intersection_type" => {
                inner(node.named_child(0))
            }
            "type_query" => self.js_value(node.named_child(0)?, scope, &mut false, depth + 1),
            "lookup_type" => {
                let key = self.text(node.named_child(1)?);
                let quoted = key.starts_with(['"', '\'']);
                let whole = inner(node.named_child(0))?;
                quoted.then(|| step(&whole, key.trim_matches(['"', '\''])))?
            }
            "union_type" => {
                let kinds = children(node);
                let mut kinds = kinds
                    .into_iter()
                    .filter(|c| !matches!(self.text(*c), "null" | "undefined"));
                let only = kinds.next()?;
                if kinds.next().is_some() {
                    return None;
                }
                inner(Some(only))
            }
            _ => None,
        }
    }

    fn js_value(
        &self,
        node: Node<'t>,
        scope: usize,
        guess: &mut bool,
        depth: usize,
    ) -> Option<String> {
        if depth > MAX_DEPTH {
            return None;
        }
        match node.kind() {
            "identifier" | "this" => {
                self.how_path(&[self.text(node)], true, scope, guess, depth + 1)
            }
            "member_expression" => {
                let property = self.text(field(node, "property")?);
                let object = field(node, "object")?;
                self.member_type(
                    self.js_value(object, scope, guess, depth + 1)?,
                    property,
                    guess,
                    depth,
                )
            }
            "new_expression" => self.js_value(field(node, "constructor")?, scope, guess, depth + 1),
            "call_expression" => match self.required_module(node) {
                Some(spec) => Some(format!("{}{spec}", via::IMPORT)),
                None => self.js_value(field(node, "function")?, scope, guess, depth + 1),
            },
            "await_expression" => step(
                &self.js_value(node.named_child(0)?, scope, guess, depth + 1)?,
                "!",
            ),
            "subscript_expression" => step(
                &self.js_value(field(node, "object")?, scope, guess, depth + 1)?,
                "[]",
            ),
            "as_expression" | "satisfies_expression" => {
                self.js_written(node.named_child(1)?, scope, depth + 1)
            }
            "non_null_expression" | "parenthesized_expression" => {
                self.js_value(node.named_child(0)?, scope, guess, depth + 1)
            }
            "ternary_expression" => {
                self.js_value(field(node, "consequence")?, scope, guess, depth + 1)
            }
            "binary_expression" => {
                let either = matches!(self.text(field(node, "operator")?), "??" | "||");
                let left = field(node, "left").filter(|_| either)?;
                self.js_value(left, scope, guess, depth + 1)
            }
            _ => None,
        }
    }

    /// The type of the member `name` of something whose members are bound `how`.
    fn member_type(
        &self,
        how: String,
        name: &str,
        guess: &mut bool,
        depth: usize,
    ) -> Option<String> {
        if let Some(owner) = how.strip_prefix(via::MEMBER) {
            if let Some(ty) = self.fields.get(&(owner, name)) {
                if let Some(known) = self.how(ty, guess, depth + 1) {
                    return Some(known);
                }
            }
        }
        step(&how, name)
    }

    /// `a.b.c` as segments; `None` when a part is not a plain name.
    fn path(&self, node: Node<'t>) -> Option<Vec<&'t str>> {
        let mut segments = Vec::new();
        let mut current = node;
        for _ in 0..MAX_DEPTH {
            match current.kind() {
                "identifier" | "type_identifier" | "this" | "self" | "crate" | "super" => {
                    segments.push(self.text(current));
                    segments.reverse();
                    return Some(segments);
                }
                "member_expression" | "nested_identifier" => {
                    segments.push(self.text(field(current, "property")?));
                    current = field(current, "object")?;
                }
                "attribute" => {
                    segments.push(self.text(field(current, "attribute")?));
                    current = field(current, "object")?;
                }
                "field_expression" => {
                    segments.push(self.text(field(current, "field")?));
                    current = field(current, "value")?;
                }
                "scoped_identifier" | "scoped_type_identifier" => {
                    segments.push(self.text(field(current, "name")?));
                    current = field(current, "path")?;
                }
                "generic_type" => current = field(current, "type")?,
                "non_null_expression" => current = current.named_child(0)?,
                _ => return None,
            }
        }
        None
    }

    fn js_receiver(
        &self,
        node: Node<'t>,
        ancestors: &[Node<'t>],
        scope: usize,
    ) -> Option<Receiver<'t>> {
        let parent = *ancestors.last()?;
        let of = |object: Option<Node<'t>>| Some(Receiver::Typed(value(object?, scope)));
        match (node.kind(), parent.kind()) {
            (_, "member_expression" | "nested_identifier")
                if field(parent, "property") == Some(node) =>
            {
                of(field(parent, "object"))
            }
            ("type_identifier", "nested_type_identifier") => Some(
                self.path(field(parent, "module")?)
                    .map_or(Receiver::Unknown, Receiver::Path),
            ),
            ("property_identifier" | "private_property_identifier", _) => Some(Receiver::Unknown),
            // `<div>` is not a name of this program.
            (_, kind) if kind.starts_with("jsx_") => {
                let native = self
                    .text(node)
                    .starts_with(|c: char| c.is_ascii_lowercase());
                (!native).then_some(Receiver::None)
            }
            _ => Some(Receiver::None),
        }
    }

    /* --- Python --- */

    fn enter_python(&mut self, node: Node<'t>, ancestors: &[Node<'t>], scope: usize) -> usize {
        match node.kind() {
            "function_definition" => {
                if let Some(name) = field(node, "name") {
                    self.declare(scope, name, line(node), None);
                }
                let inner = self.push(scope, Kind::Function, None);
                let method = self.scopes[scope].kind == Kind::Class
                    && !ancestors.last().is_some_and(|p| {
                        p.kind() == "decorated_definition"
                            && self.text(*p).starts_with("@staticmethod")
                    });
                let parameters = field(node, "parameters").map(children).unwrap_or_default();
                for (i, parameter) in parameters.into_iter().enumerate() {
                    let own = self.owner(scope).filter(|_| method && i == 0);
                    let ty = own.map(|(owner, outside)| Type {
                        shape: Shape::Own(owner),
                        scope: outside,
                        guess: false,
                    });
                    self.python_parameter(parameter, inner, ty);
                }
                inner
            }
            "lambda" => {
                let inner = self.push(scope, Kind::Function, None);
                for parameter in field(node, "parameters").map(children).unwrap_or_default() {
                    self.python_parameter(parameter, inner, None);
                }
                inner
            }
            "class_definition" => {
                let name = field(node, "name");
                if let Some(name) = name {
                    self.declare(scope, name, line(node), None);
                }
                self.push(scope, Kind::Class, name.map(|n| self.text(n)))
            }
            "list_comprehension"
            | "set_comprehension"
            | "dictionary_comprehension"
            | "generator_expression" => {
                let inner = self.push(scope, Kind::Function, None);
                for clause in children(node) {
                    if let Some(left) =
                        field(clause, "left").filter(|_| clause.kind() == "for_in_clause")
                    {
                        let whole = field(clause, "right").map(|r| value(r, scope));
                        let ty = whole.map(|w| self.step_type(w, "[]"));
                        self.python_pattern(left, inner, ty, 0);
                    }
                }
                inner
            }
            "for_statement" => {
                if let Some(left) = field(node, "left") {
                    let whole = field(node, "right").map(|r| value(r, scope));
                    let ty = whole.map(|w| self.step_type(w, "[]"));
                    self.python_pattern(left, scope, ty, 0);
                }
                scope
            }
            "named_expression" => {
                if let Some(name) = field(node, "name") {
                    self.python_pattern(name, scope, None, 0);
                }
                scope
            }
            "assignment" => {
                let ty = field(node, "type")
                    .map(|t| written(t, scope))
                    .or_else(|| Some(value(field(node, "right")?, scope)));
                if let Some(left) = field(node, "left") {
                    self.python_pattern(left, scope, ty, 0);
                }
                scope
            }
            "as_pattern" => {
                // `with Thing() as t`: usually, not always, a Thing.
                let ty = node.named_child(0).map(|v| Type {
                    guess: v.kind() != "identifier",
                    ..value(v, scope)
                });
                if let Some(target) = field(node, "alias").and_then(|a| a.named_child(0)) {
                    self.python_pattern(target, scope, ty, 0);
                }
                scope
            }
            "global_statement" => {
                for name in children(node) {
                    self.bind(scope, self.text(name), What::Top, None);
                }
                scope
            }
            "import_statement" => {
                for item in children(node) {
                    let alias = field(item, "alias");
                    let module = field(item, "name").unwrap_or(item);
                    self.all_declared(item);
                    let module = self.text(module);
                    // `import a.b` binds `a`; `import a.b as c` binds `a.b`.
                    let (spec, local) = match alias {
                        Some(alias) => (module, self.text(alias)),
                        None => {
                            let first = module.split('.').next().unwrap_or(module);
                            (first, first)
                        }
                    };
                    self.import(module.to_string(), "", "");
                    self.import(spec.to_string(), "*", local);
                    let what = What::Import {
                        spec: spec.to_string(),
                        name: "*".to_string(),
                    };
                    self.bind(scope, local, what, None);
                }
                scope
            }
            "import_from_statement" => {
                self.python_from_import(node, scope);
                scope
            }
            _ => scope,
        }
    }

    fn python_from_import(&mut self, node: Node<'t>, scope: usize) {
        let Some(module) = field(node, "module_name") else {
            return;
        };
        self.all_declared(module);
        let spec = self.text(module).to_string();
        let joint = if spec.ends_with('.') { "" } else { "." };
        self.import(spec.clone(), "", "");
        if has_child(node, "wildcard_import") {
            self.export("*", "*", &spec);
        }
        let mut cursor = node.walk();
        let names: Vec<Node> = node.children_by_field_name("name", &mut cursor).collect();
        for item in names {
            let name = field(item, "name").unwrap_or(item);
            let Some(name) = name.named_child(0).or(Some(name)) else {
                continue;
            };
            let alias = field(item, "alias").unwrap_or(name);
            self.import_name(name, alias, &spec, scope);
            // The name may itself be a module.
            self.import(format!("{spec}{joint}{}", self.text(name)), "", "");
        }
    }

    fn all_declared(&mut self, node: Node<'t>) {
        self.declares(node);
        for child in children(node) {
            self.declares(child);
            for child in children(child) {
                self.declares(child);
            }
        }
    }

    fn python_parameter(&mut self, node: Node<'t>, scope: usize, own: Option<Type<'t>>) {
        let ty = field(node, "type").map(|t| written(t, scope)).or(own);
        match node.kind() {
            "identifier" => self.declare(scope, node, line(node), ty),
            "typed_parameter" => {
                if let Some(name) = node.named_child(0) {
                    let ty = ty.filter(|_| name.kind() == "identifier");
                    self.python_pattern(name, scope, ty, 0);
                }
            }
            _ => match field(node, "name") {
                Some(name) => self.python_pattern(name, scope, ty, 0),
                None => self.python_pattern(node, scope, None, 0),
            },
        }
    }

    fn python_pattern(&mut self, node: Node<'t>, scope: usize, ty: Option<Type<'t>>, depth: usize) {
        match node.kind() {
            "identifier" => self.declare(scope, node, line(node), ty),
            "attribute" => {
                // `self.field = …`
                let object = field(node, "object").map(|o| self.text(o));
                let class = object.and_then(|o| match self.lookup(o, scope)?.ty?.shape {
                    Shape::Own(class) => Some(class),
                    _ => None,
                });
                if let (Some(class), Some(name)) = (class, field(node, "attribute")) {
                    self.assigned.push((class, self.text(name), line(node)));
                    if let Some(ty) = ty {
                        self.fields.entry((class, self.text(name))).or_insert(ty);
                    }
                }
            }
            "pattern_list"
            | "tuple_pattern"
            | "list_pattern"
            | "list_splat_pattern"
            | "dictionary_splat_pattern"
            | "as_pattern_target"
            | "tuple"
            | "list"
            | "expression_list"
                if depth < MAX_DEPTH =>
            {
                for child in children(node) {
                    self.python_pattern(child, scope, None, depth + 1);
                }
            }
            _ => {}
        }
    }

    fn python_written(&self, node: Node<'t>, scope: usize, depth: usize) -> Option<String> {
        if depth > MAX_DEPTH {
            return None;
        }
        let inner = |node: Option<Node<'t>>| self.python_written(node?, scope, depth + 1);
        match node.kind() {
            "type" => inner(node.named_child(0)),
            "identifier" | "attribute" => {
                self.how_path(&self.path(node)?, true, scope, &mut false, depth + 1)
            }
            "string" => {
                let name = self.text(node).trim_matches(['"', '\'']);
                let plain = name.chars().all(|c| c.is_alphanumeric() || c == '_');
                (plain && !name.is_empty())
                    .then(|| self.how_path(&[name], true, scope, &mut false, depth + 1))?
            }
            "binary_operator" => {
                let (left, right) = (field(node, "left"), field(node, "right")?);
                (self.text(right) == "None").then(|| inner(left))?
            }
            "generic_type" => {
                let base = node.named_child(0)?;
                let argument = node.named_child(1).and_then(|a| a.named_child(0));
                match self
                    .text(base)
                    .trim_start_matches("typing.")
                    .trim_start_matches("t.")
                {
                    "Optional" | "Annotated" | "Final" | "ClassVar" => inner(argument),
                    "Awaitable" | "Coroutine" => {
                        Some(format!("{}{}", via::WRAPPED, inner(argument)?))
                    }
                    "list" | "List" | "set" | "Set" | "Sequence" | "Iterable" | "Iterator"
                    | "AsyncIterator" | "Generator" | "deque" | "frozenset" => {
                        Some(format!("{}{}", via::LIST, inner(argument)?))
                    }
                    _ => inner(Some(base)),
                }
            }
            _ => None,
        }
    }

    fn python_value(
        &self,
        node: Node<'t>,
        scope: usize,
        guess: &mut bool,
        depth: usize,
    ) -> Option<String> {
        if depth > MAX_DEPTH {
            return None;
        }
        match node.kind() {
            "identifier" => self.how_path(&[self.text(node)], true, scope, guess, depth + 1),
            "attribute" => {
                let name = self.text(field(node, "attribute")?);
                let object = self.python_value(field(node, "object")?, scope, guess, depth + 1)?;
                self.member_type(object, name, guess, depth)
            }
            "call" => self.python_value(field(node, "function")?, scope, guess, depth + 1),
            "await" => step(
                &self.python_value(node.named_child(0)?, scope, guess, depth + 1)?,
                "!",
            ),
            "subscript" => step(
                &self.python_value(field(node, "value")?, scope, guess, depth + 1)?,
                "[]",
            ),
            "parenthesized_expression" | "conditional_expression" | "boolean_operator" => {
                self.python_value(node.named_child(0)?, scope, guess, depth + 1)
            }
            _ => None,
        }
    }

    fn python_receiver(
        &self,
        node: Node<'t>,
        ancestors: &[Node<'t>],
        scope: usize,
    ) -> Option<Receiver<'t>> {
        let parent = *ancestors.last()?;
        match parent.kind() {
            "attribute" if field(parent, "attribute") == Some(node) => {
                Some(Receiver::Typed(value(field(parent, "object")?, scope)))
            }
            // `Thing(size=1)` sets a field of a dataclass.
            "keyword_argument" if field(parent, "name") == Some(node) => {
                let call = ancestors.iter().rev().nth(2).filter(|c| c.kind() == "call");
                let callee = call.and_then(|c| field(*c, "function"));
                Some(callee.map_or(Receiver::Unknown, |c| Receiver::Typed(value(c, scope))))
            }
            _ => Some(Receiver::None),
        }
    }

    /* --- Rust --- */

    fn enter_rust(&mut self, node: Node<'t>, ancestors: &[Node<'t>], scope: usize) -> usize {
        let name = field(node, "name");
        match node.kind() {
            "function_item" | "function_signature_item" => {
                if let Some(name) = name {
                    if self.scopes[scope].kind == Kind::Class {
                        self.declares(name);
                    } else {
                        self.declare(scope, name, line(node), None);
                    }
                }
                self.push(scope, Kind::Function, None)
            }
            "struct_item" | "enum_item" | "union_item" | "type_item" | "const_item"
            | "static_item" | "macro_definition" => {
                if let Some(name) = name {
                    if self.scopes[scope].kind != Kind::Class {
                        let ty = field(node, "type")
                            .filter(|_| matches!(node.kind(), "const_item" | "static_item"))
                            .map(|t| written(t, scope));
                        self.declare(scope, name, line(node), ty);
                    }
                    if matches!(node.kind(), "struct_item" | "enum_item" | "union_item") {
                        return self.push(scope, Kind::Class, Some(self.text(name)));
                    }
                }
                self.push(scope, Kind::Function, None)
            }
            "trait_item" => {
                if let Some(name) = name {
                    self.declare(scope, name, line(node), None);
                }
                self.push(scope, Kind::Class, name.map(|n| self.text(n)))
            }
            "impl_item" => {
                let mut ty = field(node, "type");
                while let Some(inner) = ty.and_then(|t| field(t, "type")) {
                    ty = Some(inner);
                }
                let owner = ty.and_then(|t| self.path(t)?.last().copied());
                self.push(scope, Kind::Class, owner)
            }
            "mod_item" => {
                let Some(name) = name else { return scope };
                if field(node, "body").is_some() {
                    self.declare(scope, name, line(node), None);
                    return self.push(scope, Kind::Block, Some(self.text(name)));
                }
                self.declares(name);
                let local = self.text(name);
                self.import(format!("mod {local}"), "", "");
                let what = What::Import {
                    spec: format!("self::{local}"),
                    name: "*".to_string(),
                };
                self.bind(scope, local, what, None);
                scope
            }
            "block" | "closure_expression" | "match_arm" | "if_expression" | "while_expression" => {
                self.push(scope, Kind::Block, None)
            }
            "for_expression" => {
                let inner = self.push(scope, Kind::Block, None);
                if let Some(pattern) = field(node, "pattern") {
                    let whole = field(node, "value").map(|v| value(v, scope));
                    let ty = whole.map(|w| self.step_type(w, "[]"));
                    self.rust_pattern(pattern, inner, ty, 0);
                }
                inner
            }
            "let_declaration" | "let_condition" | "parameter" => {
                let ty = field(node, "type")
                    .map(|t| written(t, scope))
                    .or_else(|| Some(value(field(node, "value")?, scope)));
                if let Some(pattern) = field(node, "pattern") {
                    self.rust_pattern(pattern, scope, ty, 0);
                }
                scope
            }
            "closure_parameters" => {
                for child in children(node) {
                    self.rust_pattern(child, scope, None, 0);
                }
                scope
            }
            "match_pattern" => {
                if let Some(pattern) = node.named_child(0) {
                    self.rust_pattern(pattern, scope, None, 0);
                }
                scope
            }
            "type_parameter" | "const_parameter" => {
                if let Some(name) = name {
                    self.declare(scope, name, line(node), None);
                }
                scope
            }
            "field_declaration" => {
                let ty = field(node, "type").map(|t| written(t, scope));
                if let (Some(name), Some((owner, _)), Some(ty)) = (name, self.owner(scope), ty) {
                    self.fields.insert((owner, self.text(name)), ty);
                }
                scope
            }
            // Inline paths (`crate::a::b()`) are dependencies too.
            "scoped_identifier" | "scoped_type_identifier"
                if !self.is_declared(node)
                    && !ancestors
                        .last()
                        .is_some_and(|p| p.kind().starts_with("scoped_")) =>
            {
                if let Some(path) = self
                    .path(node)
                    .filter(|p| matches!(p[0], "crate" | "super"))
                {
                    let spec = self.rust_spec(&path, scope);
                    self.import(spec, "", "");
                }
                scope
            }
            "use_declaration" => {
                if let Some(argument) = field(node, "argument") {
                    self.rust_use(argument, Vec::new(), scope, 0);
                }
                scope
            }
            _ => scope,
        }
    }

    /// Declares every leaf of `a::{b, c as d, e::*}`.
    fn rust_use(&mut self, node: Node<'t>, mut prefix: Vec<&'t str>, scope: usize, depth: usize) {
        self.declares(node);
        if depth > MAX_DEPTH {
            return;
        }
        match node.kind() {
            "scoped_use_list" => {
                if let Some(path) = field(node, "path") {
                    prefix.extend(self.rust_use_path(path));
                }
                if let Some(list) = field(node, "list") {
                    self.rust_use(list, prefix, scope, depth + 1);
                }
            }
            "use_list" => {
                for child in children(node) {
                    self.rust_use(child, prefix.clone(), scope, depth + 1);
                }
            }
            "use_wildcard" => {
                if let Some(path) = node.named_child(0) {
                    prefix.extend(self.rust_use_path(path));
                }
                let spec = self.rust_spec(&prefix, scope);
                self.import(spec.clone(), "", "");
                if spec != "self" {
                    self.export("*", "*", &spec);
                }
            }
            _ => {
                let (path, alias) = match node.kind() {
                    "use_as_clause" => (field(node, "path"), field(node, "alias")),
                    _ => (Some(node), None),
                };
                let Some(path) = path else { return };
                prefix.extend(self.rust_use_path(path));
                if prefix.last() == Some(&"self") {
                    prefix.pop();
                }
                let Some(name) = prefix.pop() else { return };
                let at = field(path, "name").unwrap_or(path);
                if let Some(alias) = alias {
                    self.declares(alias);
                }
                let local = alias.map_or(name, |a| self.text(a));
                let spec = self.rust_spec(&prefix, scope);
                let whole = if spec.is_empty() {
                    name.to_string()
                } else {
                    format!("{spec}::{name}")
                };
                self.import(whole, "", "");
                // `use super::x` in an inline module: found through the scopes.
                if spec == "self" && local == name {
                    return;
                }
                self.import(spec.clone(), name, local);
                let receiver = Receiver::Module(spec.clone());
                self.push_use(at, name, receiver, scope, Use::IMPORT);
                let name = name.to_string();
                self.bind(scope, local, What::Import { spec, name }, None);
            }
        }
    }

    fn rust_use_path(&mut self, node: Node<'t>) -> Vec<&'t str> {
        let mut current = Some(node);
        while let Some(part) = current {
            self.declares(part);
            if let Some(name) = field(part, "name") {
                self.declares(name);
            }
            current = field(part, "path");
        }
        self.path(node).unwrap_or_default()
    }

    /// `super` counts from the inline module it is written in; the stored form
    /// counts from the file. `self` alone means this file.
    fn rust_spec(&self, segments: &[&str], scope: usize) -> String {
        let mut segments = segments;
        let mut inside = false;
        let mut current = Some(scope);
        while let Some(at) = current {
            let here = &self.scopes[at];
            if here.kind == Kind::Block
                && here.owner.is_some()
                && segments.first() == Some(&"super")
            {
                segments = &segments[1..];
                inside = true;
            }
            current = here.parent;
        }
        if inside && segments.first() != Some(&"super") {
            return ["self"]
                .iter()
                .chain(segments)
                .copied()
                .collect::<Vec<_>>()
                .join("::");
        }
        segments.join("::")
    }

    fn rust_pattern(&mut self, node: Node<'t>, scope: usize, ty: Option<Type<'t>>, depth: usize) {
        if depth > MAX_DEPTH {
            return;
        }
        match node.kind() {
            // A capital letter means a constant or variant, which is a use.
            "identifier" if !self.text(node).starts_with(char::is_uppercase) => {
                self.declare(scope, node, line(node), ty);
            }
            "tuple_struct_pattern" => {
                let kind = field(node, "type");
                let wraps = kind.is_some_and(|k| matches!(self.text(k), "Some" | "Ok"));
                let ty = ty.filter(|_| wraps).map(|whole| self.step_type(whole, "!"));
                for child in children(node) {
                    if Some(child) != kind {
                        self.rust_pattern(child, scope, ty, depth + 1);
                    }
                }
            }
            "field_pattern" => {
                let name = field(node, "name");
                if let Some(name) = name.filter(|n| n.kind() == "shorthand_field_identifier") {
                    self.bind(scope, self.text(name), What::Local(line(name)), None);
                }
                if let Some(pattern) = field(node, "pattern") {
                    self.rust_pattern(pattern, scope, None, depth + 1);
                }
            }
            "mut_pattern" | "ref_pattern" | "reference_pattern" => {
                for child in children(node) {
                    self.rust_pattern(child, scope, ty, depth + 1);
                }
            }
            "tuple_pattern"
            | "slice_pattern"
            | "struct_pattern"
            | "or_pattern"
            | "captured_pattern"
            | "remaining_field_pattern" => {
                for child in children(node) {
                    self.rust_pattern(child, scope, None, depth + 1);
                }
            }
            _ => {}
        }
    }

    fn rust_written(&self, node: Node<'t>, scope: usize, depth: usize) -> Option<String> {
        if depth > MAX_DEPTH {
            return None;
        }
        let inner = |node: Option<Node<'t>>| self.rust_written(node?, scope, depth + 1);
        match node.kind() {
            "type_identifier" | "scoped_type_identifier" => {
                self.how_path(&self.path(node)?, false, scope, &mut false, depth + 1)
            }
            "reference_type" => inner(field(node, "type")),
            "dynamic_type" | "abstract_type" => inner(field(node, "trait")),
            "array_type" => Some(format!("{}{}", via::LIST, inner(field(node, "element"))?)),
            "generic_type" => {
                let base = field(node, "type")?;
                let mut arguments = children(field(node, "type_arguments")?);
                arguments.retain(|a| a.kind() != "lifetime");
                let first = arguments.first().copied();
                let last = arguments.last().copied();
                match self.path(base)?.last().copied()? {
                    // These pass method calls on to what they hold.
                    "Arc" | "Box" | "Rc" | "Cow" => inner(first),
                    "MutexGuard" | "Ref" | "RefMut" => inner(last),
                    "Option" | "Result" | "Mutex" | "RwLock" | "RefCell" | "OnceLock" => {
                        Some(format!("{}{}", via::WRAPPED, inner(first)?))
                    }
                    "Vec" | "VecDeque" | "HashSet" | "BTreeSet" => {
                        Some(format!("{}{}", via::LIST, inner(first)?))
                    }
                    "HashMap" | "BTreeMap" => Some(format!("{}{}", via::LIST, inner(last)?)),
                    _ => inner(Some(base)),
                }
            }
            _ => None,
        }
    }

    fn rust_value(
        &self,
        node: Node<'t>,
        scope: usize,
        guess: &mut bool,
        depth: usize,
    ) -> Option<String> {
        if depth > MAX_DEPTH {
            return None;
        }
        match node.kind() {
            "identifier" | "self" => {
                self.how_path(&[self.text(node)], true, scope, guess, depth + 1)
            }
            "field_expression" => {
                let name = self.text(field(node, "field")?);
                let whole = self.rust_value(field(node, "value")?, scope, guess, depth + 1)?;
                self.member_type(whole, name, guess, depth)
            }
            "struct_expression" => self.rust_written(field(node, "name")?, scope, depth + 1),
            "reference_expression" | "unary_expression" | "parenthesized_expression" => self
                .rust_value(
                    node.named_child(node.named_child_count().checked_sub(1)? as u32)?,
                    scope,
                    guess,
                    depth + 1,
                ),
            "try_expression" | "await_expression" => step(
                &self.rust_value(node.named_child(0)?, scope, guess, depth + 1)?,
                "!",
            ),
            "index_expression" => step(
                &self.rust_value(node.named_child(0)?, scope, guess, depth + 1)?,
                "[]",
            ),
            "call_expression" => {
                let function = field(node, "function")?;
                let argument = || field(node, "arguments")?.named_child(0);
                if !matches!(function.kind(), "scoped_identifier" | "identifier") {
                    return self.rust_value(function, scope, guess, depth + 1);
                }
                match self.path(function)?.as_slice() {
                    ["Some" | "Ok"] => {
                        let held = self.rust_value(argument()?, scope, guess, depth + 1)?;
                        Some(format!("{}{held}", via::WRAPPED))
                    }
                    ["Arc" | "Box" | "Rc", "new"] | ["Arc" | "Rc", "clone"] => {
                        self.rust_value(argument()?, scope, guess, depth + 1)
                    }
                    path => self.how_path(path, false, scope, guess, depth + 1),
                }
            }
            _ => None,
        }
    }

    fn rust_receiver(
        &self,
        node: Node<'t>,
        ancestors: &[Node<'t>],
        scope: usize,
    ) -> Option<Receiver<'t>> {
        let parent = *ancestors.last()?;
        let of_type = |ty: Option<Node<'t>>| {
            Some(ty.map_or(Receiver::Unknown, |t| Receiver::Typed(written(t, scope))))
        };
        match parent.kind() {
            "field_expression" if field(parent, "field") == Some(node) => {
                Some(Receiver::Typed(value(field(parent, "value")?, scope)))
            }
            "scoped_identifier" | "scoped_type_identifier"
                if field(parent, "name") == Some(node) =>
            {
                let Some(path) = field(parent, "path") else {
                    return Some(Receiver::Unknown);
                };
                Some(self.path(path).map_or(Receiver::Unknown, Receiver::Path))
            }
            "field_initializer" if field(parent, "field") == Some(node) => of_type(
                ancestors
                    .iter()
                    .rev()
                    .nth(2)
                    .and_then(|e| field(*e, "name")),
            ),
            "field_pattern" if field(parent, "name") == Some(node) => of_type(
                ancestors
                    .iter()
                    .rev()
                    .nth(1)
                    .and_then(|p| field(*p, "type")),
            ),
            "token_tree" => Some(self.macro_receiver(node)),
            _ => Some(match node.kind() {
                "field_identifier" | "shorthand_field_identifier" => Receiver::Unknown,
                _ => Receiver::None,
            }),
        }
    }

    /// Macro arguments are not parsed, so the text before the name is read.
    fn macro_receiver(&self, node: Node<'t>) -> Receiver<'t> {
        let word = |c: char| c.is_alphanumeric() || c == '_';
        let mut before = &self.source[..node.start_byte()];
        let mut path = Vec::new();
        let mut dotted = false;
        while path.len() < MAX_DEPTH {
            before = if let Some(rest) = before.strip_suffix("::") {
                rest
            } else if let Some(rest) = before.strip_suffix('.').filter(|r| r.ends_with(word)) {
                dotted = true;
                rest
            } else {
                break;
            };
            let start = before.trim_end_matches(word).len();
            path.push(&before[start..]);
            before = &before[..start];
        }
        path.reverse();
        match path.first() {
            None if before.ends_with('.') && !before.ends_with("..") => Receiver::Unknown,
            None => Receiver::None,
            Some(&"") => Receiver::Unknown,
            // `1.max` is not a variable.
            Some(first) if dotted && first.starts_with(|c: char| c.is_ascii_digit()) => {
                Receiver::Unknown
            }
            // Told apart from `a::b` by being stored as steps.
            Some(_) if dotted => Receiver::Dotted(path),
            Some(_) => Receiver::Path(path),
        }
    }

    /* --- joining it all --- */

    pub fn finish(mut self) -> Analysis {
        for item in std::mem::take(&mut self.pending) {
            let mut guess = false;
            let (name, via) = self.resolve(&item, &mut guess);
            let flags = item.flags | if guess { Use::GUESS } else { 0 };
            self.out.add(name, via, item.line, flags);
        }
        for (index, ty) in std::mem::take(&mut self.symbol_types) {
            if let Some(how) = self.how(&ty, &mut false, 0) {
                self.out.types.push((index, how));
            }
        }
        for (index, params) in std::mem::take(&mut self.symbol_params) {
            let params: Vec<String> = params
                .iter()
                .map(|ty| self.how(ty.as_ref()?, &mut false, 0))
                .map(Option::unwrap_or_default)
                .collect();
            if params.iter().any(|p| !p.is_empty()) {
                self.out.params.push((index, params.join("\u{1f}")));
            }
        }
        let mut seen = HashSet::new();
        for (owner, name, line) in std::mem::take(&mut self.assigned) {
            if seen.insert((owner, name)) {
                let ty = self.fields.get(&(owner, name));
                let ty = ty.and_then(|ty| self.how(ty, &mut false, 0));
                let field = (owner.to_string(), name.to_string(), line, ty);
                self.out.fields.push(field);
            }
        }
        let mut exports = std::mem::take(&mut self.out.exports);
        for export in &mut exports {
            if !export.spec.is_empty() {
                continue;
            }
            // `import { a } from "./x"; export { a }` is a re-export.
            if let Some(What::Import { spec, name }) = self.scopes[0]
                .names
                .get(export.source.as_str())
                .map(|b| &b.what)
            {
                export.spec = spec.clone();
                export.source = if name == "=" {
                    "default".to_string()
                } else {
                    name.clone()
                };
            }
        }
        if matches!(self.lang, Lang::Python | Lang::Rust) {
            // Here an imported name can be imported again from this file.
            for (local, binding) in &self.scopes[0].names {
                if let What::Import { spec, name } = &binding.what {
                    exports.push(Export {
                        name: (*local).to_string(),
                        source: name.clone(),
                        spec: spec.clone(),
                    });
                }
            }
        }
        exports.sort();
        exports.dedup();
        self.out.exports = exports;
        self.out.imports.sort();
        self.out.imports.dedup();
        self.out
    }

    fn resolve(&self, item: &Pending<'t>, guess: &mut bool) -> (String, String) {
        let name = item.name.to_string();
        // A list or promise is not a type of this workspace.
        let known = |how: Option<String>| {
            how.filter(|h| !h.starts_with([via::LIST, via::WRAPPED]))
                .unwrap_or_else(|| via::UNKNOWN.to_string())
        };
        match &item.receiver {
            Receiver::Unknown => (name, via::UNKNOWN.into()),
            Receiver::Module(spec) => (name, format!("{}{spec}", via::IMPORT)),
            Receiver::Typed(ty) => (name, known(self.how(ty, guess, 0))),
            Receiver::Path(path) => (
                name,
                known(self.how_path(path, false, item.scope, guess, 0)),
            ),
            Receiver::Dotted(path) => {
                (name, known(self.how_path(path, true, item.scope, guess, 0)))
            }
            Receiver::None => {
                let binding = self.lookup(item.name, item.scope);
                match binding.map(|b| &b.what) {
                    None if item.name == "Self" => (name, via::UNKNOWN.into()),
                    None => (name, via::FREE.into()),
                    Some(What::Top) => (name, via::OWN.into()),
                    Some(What::In(module)) => (name, format!("{}{module}", via::MEMBER)),
                    Some(What::Local(line)) => (name, format!("{}{line}", via::LOCAL)),
                    // The stored name is the exported one, so that a search for
                    // it also finds the uses under another name.
                    Some(What::Import {
                        spec,
                        name: exported,
                    }) => match exported.as_str() {
                        "*" => (name, via::LOCAL.to_string()),
                        "=" => ("default".into(), format!("{}{spec}", via::IMPORT)),
                        _ => (exported.clone(), format!("{}{spec}", via::IMPORT)),
                    },
                }
            }
        }
    }

    fn how(&self, ty: &Type<'t>, guess: &mut bool, depth: usize) -> Option<String> {
        if depth > MAX_DEPTH {
            return None;
        }
        *guess |= ty.guess;
        let next = depth + 1;
        match (ty.shape, self.lang) {
            (Shape::Own(owner), _) => self.how_path(&[owner], true, ty.scope, guess, next),
            (Shape::Step(at), _) => {
                let (whole, name) = &self.steps[at];
                self.member_type(self.how(whole, guess, next)?, name, guess, next)
            }
            (Shape::Written(node), Lang::Python) => self.python_written(node, ty.scope, next),
            (Shape::Written(node), Lang::Rust) => self.rust_written(node, ty.scope, next),
            (Shape::Written(node), _) => self.js_written(node, ty.scope, next),
            (Shape::Value(node), Lang::Python) => self.python_value(node, ty.scope, guess, next),
            (Shape::Value(node), Lang::Rust) => self.rust_value(node, ty.scope, guess, next),
            (Shape::Value(node), _) => self.js_value(node, ty.scope, guess, next),
        }
    }

    /// How members of what `path` names are bound. `dotted` tells `a.b` from the
    /// Rust `a::b`.
    fn how_path(
        &self,
        path: &[&'t str],
        dotted: bool,
        scope: usize,
        guess: &mut bool,
        depth: usize,
    ) -> Option<String> {
        if depth > MAX_DEPTH {
            return None;
        }
        let (first, rest) = path.split_first()?;
        let follow = |start: String, guess: &mut bool| {
            rest.iter()
                .try_fold(start, |how, name| self.member_type(how, name, guess, depth))
        };
        let modules = self.lang == Lang::Rust && !dotted;
        if modules && matches!(*first, "crate" | "super" | "self") {
            return Some(format!("{}{}", via::IMPORT, self.rust_spec(path, scope)));
        }
        let Some(binding) = self.lookup(first, scope) else {
            if matches!(*first, "this" | "self" | "Self") {
                let (owner, outside) = self.owner(scope)?;
                let own = if self.scopes[outside].names.contains_key(owner)
                    || self.lookup(owner, outside).is_some()
                {
                    self.how_path(&[owner], dotted, outside, guess, depth + 1)?
                } else {
                    // `const x = class { … }` or `impl` of a type out of sight.
                    format!("{}{owner}", via::MEMBER)
                };
                return follow(own, guess);
            }
            // Another crate, unless it is a type such as `String`.
            let module = modules && !first.starts_with(char::is_uppercase);
            return module.then(|| format!("{}{}", via::IMPORT, path.join("::")));
        };
        if let Some(ty) = &binding.ty {
            if let Some(how) = self.how(ty, guess, depth + 1) {
                return follow(how, guess);
            }
            if binding.what != What::Top {
                return None;
            }
        }
        match &binding.what {
            What::Local(_) => None,
            What::Top => follow(format!("{}{first}", via::MEMBER), guess),
            What::In(module) => follow(
                format!("{}{first}\n{}{module}", via::PATH, via::MEMBER),
                guess,
            ),
            What::Import { spec, name } if modules => {
                let mut whole: Vec<&str> = vec![spec];
                whole.extend((name != "*").then_some(name.as_str()));
                whole.extend(rest);
                let last = whole.pop().filter(|_| !whole.is_empty())?;
                if name == "*" && rest.is_empty() {
                    return Some(format!("{}{spec}", via::IMPORT));
                }
                Some(format!(
                    "{}{last}\n{}",
                    via::IMPORT_MEMBER,
                    whole.join("::")
                ))
            }
            What::Import { spec, name } if name == "*" || name == "=" => {
                follow(format!("{}{spec}", via::IMPORT), guess)
            }
            What::Import { spec, name } => {
                follow(format!("{}{name}\n{spec}", via::IMPORT_MEMBER), guess)
            }
        }
    }
}

/// The type of the member `name` of something bound `how`.
fn step(how: &str, name: &str) -> Option<String> {
    if let Some(known) = step_through(how, name) {
        return Some(known);
    }
    match how.chars().next()? {
        via::LIST | via::WRAPPED => None,
        via::PATH => {
            let (steps, start) = how.split_once('\n')?;
            Some(format!("{steps}.{name}\n{start}"))
        }
        via::IMPORT if !name.starts_with(['[', '(', '!']) => {
            Some(format!("{}{name}\n{}", via::IMPORT_MEMBER, &how[1..]))
        }
        _ => Some(format!("{}{name}\n{how}", via::PATH)),
    }
}

fn line(node: Node) -> u32 {
    super::parse::line_of(node.start_position().row)
}

fn children<'t>(node: Node<'t>) -> Vec<Node<'t>> {
    let mut cursor = node.walk();
    node.named_children(&mut cursor).collect()
}

fn has_child(node: Node, kind: &str) -> bool {
    let mut cursor = node.walk();
    let found = node.children(&mut cursor).any(|c| c.kind() == kind);
    found
}

fn is_js_pattern(kind: &str) -> bool {
    matches!(
        kind,
        "identifier" | "object_pattern" | "array_pattern" | "assignment_pattern" | "rest_pattern"
    )
}

fn pattern_names<'t>(node: Node<'t>, out: &mut Vec<Node<'t>>, depth: usize) {
    match node.kind() {
        "identifier" | "shorthand_property_identifier_pattern" => out.push(node),
        "pair_pattern" => {
            if let Some(value) = field(node, "value") {
                pattern_names(value, out, depth + 1);
            }
        }
        "object_pattern" | "array_pattern" | "rest_pattern" if depth < MAX_DEPTH => {
            for child in children(node) {
                pattern_names(child, out, depth + 1);
            }
        }
        _ => {}
    }
}

fn flags(node: Node, ancestors: &[Node]) -> u8 {
    let mut up = ancestors.iter().rev();
    let Some(mut parent) = up.next().copied() else {
        return 0;
    };
    let mut callee = node;
    // `a.b.name(…)` and `a::name(…)`: only the last segment is being called.
    if matches!(
        parent.kind(),
        "member_expression"
            | "field_expression"
            | "attribute"
            | "selector_expression"
            | "scoped_identifier"
    ) {
        if parent.end_byte() != node.end_byte() {
            return 0;
        }
        callee = parent;
        parent = match up.next() {
            Some(next) => *next,
            None => return 0,
        };
    }
    if parent.kind() == "generic_function" {
        callee = parent;
        parent = up.next().copied().unwrap_or(parent);
    }
    let called = match parent.kind() {
        "call_expression" | "call" => field(parent, "function") == Some(callee),
        "new_expression" => field(parent, "constructor") == Some(callee),
        "macro_invocation" => field(parent, "macro") == Some(callee),
        "jsx_opening_element" | "jsx_self_closing_element" => field(parent, "name") == Some(callee),
        _ => false,
    };
    if called {
        return Use::CALL;
    }
    if matches!(
        parent.kind(),
        "generic_type" | "nested_type_identifier" | "scoped_type_identifier"
    ) {
        if field(parent, "type").or_else(|| field(parent, "name")) != Some(callee) {
            return 0;
        }
        callee = parent;
        parent = up.next().copied().unwrap_or(parent);
    }
    let inherits = match parent.kind() {
        "extends_clause" | "implements_clause" | "extends_type_clause" | "class_heritage" => true,
        "impl_item" => field(parent, "trait") == Some(callee),
        "argument_list" => up.next().is_some_and(|p| p.kind() == "class_definition"),
        _ => false,
    };
    if inherits {
        Use::INHERITS
    } else {
        0
    }
}
