//! Joins what `bind` found in single files into answers about the workspace.
//!
//! Every use is reported with how it was established:
//! - `exact`: scopes, imports, re-exports and declared types lead to the
//!   definition.
//! - `likely`: one step rests on a convention, or nothing else in the workspace
//!   has a member of that name.
//! - `possible`: a member of the same name on a value of unknown type.

use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::rc::Rc;

use rusqlite::params;

use super::bind::{step_through, via};
use super::index::Result;
use super::parse::{decode, Lang, Use};
use super::query::{Definition, Workspace};
use super::resolve::ImportGraph;

const MAX_RELATED_TYPES: usize = 300;
const MAX_HOPS: usize = 30;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Certainty {
    Exact,
    Likely,
    Possible,
}

impl Certainty {
    pub fn name(self) -> &'static str {
        match self {
            Certainty::Exact => "exact",
            Certainty::Likely => "likely",
            Certainty::Possible => "possible",
        }
    }
}

#[derive(Debug, Clone)]
pub struct Mention {
    pub path: String,
    pub blob: i64,
    pub line: u32,
    pub flags: u8,
    pub certainty: Certainty,
}

/// A name in a file: what importers of that file can ask for.
type Name = (String, String);

/// What a stored `via` leads to.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Place {
    Type(Name),
    Module(String),
}

type Places = HashMap<(String, String), Option<Place>>;

/// What one question has already looked up. Its definitions mostly share a name,
/// and so the same uses and types.
#[derive(Default)]
pub struct Memo {
    places: RefCell<Places>,
    rows: RefCell<HashMap<String, Rc<Vec<Row>>>>,
    members: RefCell<HashMap<(Name, String), Vec<Definition>>>,
    bases: RefCell<HashMap<Name, Vec<Name>>>,
}

struct Row {
    path: String,
    blob: i64,
    name: String,
    via: String,
    lines: String,
}

impl Definition {
    pub fn is_type(&self) -> bool {
        matches!(
            self.kind.as_str(),
            "class" | "interface" | "trait" | "struct" | "enum" | "type"
        )
    }
}

fn implicit_exports(path: &str) -> bool {
    matches!(Lang::of(path), Lang::Python | Lang::Rust)
}

impl Workspace<'_> {
    fn rows(&self, name: &str) -> Result<Rc<Vec<Row>>> {
        if let Some(known) = self.memo.rows.borrow().get(name) {
            return Ok(known.clone());
        }
        let rows: Vec<Row> = self.index.read(|c| {
            c.prepare_cached(
                "select f.path,r.blob,r.via,r.lines from refs r join files f on f.blob=r.blob
                 where r.name=?2 and f.root=?1",
            )?
            .query_map([&self.key, name], |r| {
                Ok(Row {
                    path: r.get(0)?,
                    blob: r.get(1)?,
                    name: name.to_string(),
                    via: r.get(2)?,
                    lines: r.get(3)?,
                })
            })?
            .collect()
        })?;
        let rows = Rc::new(rows);
        let mut memo = self.memo.rows.borrow_mut();
        memo.insert(name.to_string(), rows.clone());
        Ok(rows)
    }

    /// Every (file, name) under which the top-level `name` of `path` can be
    /// imported, following re-exports.
    fn exposed(&self, graph: &ImportGraph, path: &str, name: &str) -> Result<HashSet<Name>> {
        let mut seen: HashSet<Name> = HashSet::new();
        let mut queue: VecDeque<Name> = VecDeque::new();
        if implicit_exports(path) {
            queue.push_back((path.to_string(), name.to_string()));
        }
        let own: Vec<String> = self.index.read(|c| {
            c.prepare_cached(
                "select e.name from exports e join files f on f.blob=e.blob
                 where f.root=?1 and f.path=?2 and e.spec='' and e.source=?3",
            )?
            .query_map([&self.key, path, name], |r| r.get(0))?
            .collect()
        })?;
        queue.extend(own.into_iter().map(|name| (path.to_string(), name)));
        while let Some(item) = queue.pop_front() {
            if !seen.insert(item.clone()) {
                continue;
            }
            for passed in graph.reexports.get(&item.0).into_iter().flatten() {
                let whole = passed.name == "*" && item.1 != "default";
                if whole || passed.source == item.1 {
                    let name = if whole { &item.1 } else { &passed.name };
                    queue.push_back((passed.from.clone(), name.clone()));
                }
            }
        }
        Ok(seen)
    }

    /// Where the `name` that `path` exports is really defined.
    pub fn origin(&self, graph: &ImportGraph, path: &str, name: &str) -> Result<Option<Name>> {
        let mut queue = VecDeque::from([(path.to_string(), name.to_string())]);
        let mut seen: HashSet<Name> = HashSet::new();
        while let Some((path, name)) = queue.pop_front() {
            if seen.len() > MAX_HOPS || !seen.insert((path.clone(), name.clone())) {
                continue;
            }
            if implicit_exports(&path) && self.defines(&path, None, &name)? {
                return Ok(Some((path, name)));
            }
            let passed: Vec<(String, String, String)> = self.index.read(|c| {
                c.prepare_cached(
                    "select e.name,e.source,e.spec from exports e join files f on f.blob=e.blob
                     where f.root=?1 and f.path=?2 and e.name in (?3,'*') order by e.name='*'",
                )?
                .query_map([&self.key, &path, &name], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })?
                .collect()
            })?;
            for (exported, source, spec) in passed {
                if spec.is_empty() {
                    return Ok(Some((path, source)));
                }
                let found = graph.resolver.locate(Lang::of(&path), &path, &spec);
                if let Some((file, [])) = found.as_ref().map(|(f, items)| (*f, items.as_slice())) {
                    let source = if exported == "*" {
                        name.clone()
                    } else {
                        source
                    };
                    queue.push_back((file.to_string(), source));
                }
            }
        }
        Ok(None)
    }

    fn defines(&self, path: &str, container: Option<&str>, name: &str) -> Result<bool> {
        self.index.read(|c| {
            c.prepare_cached(
                "select exists(select 1 from symbols s join files f on f.blob=s.blob
                 where f.root=?1 and f.path=?2 and s.container is ?3 and s.name=?4 collate binary
                   and s.kind<>'impl')",
            )?
            .query_row(params![self.key, path, container, name], |r| r.get(0))
        })
    }

    /// The definition that a stored use leads to: file, container and name.
    fn target(
        &self,
        graph: &ImportGraph,
        path: &str,
        name: &str,
        how: &str,
    ) -> Result<Option<(String, Option<String>, String)>> {
        let lang = Lang::of(path);
        let mut kind = how.chars();
        let top = |found: Option<Name>| found.map(|(path, name)| (path, None, name));
        Ok(match (kind.next(), kind.as_str()) {
            (Some('T'), _) => Some((path.to_string(), None, name.to_string())),
            (Some('U'), _) => top(self.origin(graph, path, name)?.filter(|(p, _)| p != path)),
            (Some(via::IMPORT), spec) => match graph.resolver.locate(lang, path, spec) {
                Some((file, items)) => match items.last() {
                    None => top(self.origin(graph, file, name)?),
                    Some(owner) => self
                        .origin(graph, file, owner)?
                        .map(|(path, owner)| (path, Some(owner), name.to_string())),
                },
                None => None,
            },
            (Some(via::MEMBER | via::IMPORT_MEMBER | via::PATH), _) => {
                match self.place(graph, &mut Places::new(), path, how, 0)? {
                    Some(Place::Type((path, owner))) => Some((path, Some(owner), name.to_string())),
                    Some(Place::Module(file)) => top(self.origin(graph, &file, name)?),
                    None => None,
                }
            }
            _ => None,
        })
    }

    /// What `local` was imported as in `path`.
    pub fn imported_as(
        &self,
        graph: &ImportGraph,
        path: &str,
        local: &str,
    ) -> Result<Option<Name>> {
        let bound: Vec<(String, String)> = self.index.read(|c| {
            c.prepare_cached(
                "select i.spec,i.name from imports i join files f on f.blob=i.blob
                 where f.root=?1 and f.path=?2 and i.local=?3 and i.name not in ('','*')",
            )?
            .query_map([&self.key, path, local], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect()
        })?;
        for (spec, name) in bound {
            let name = if name == "=" { "default" } else { &name };
            if let Some((file, _)) = graph.resolver.locate(Lang::of(path), path, &spec) {
                return self.origin(graph, file, name);
            }
        }
        Ok(None)
    }

    /// Follows a `via` across files, through the declared types of what it names.
    fn place(
        &self,
        graph: &ImportGraph,
        cache: &mut Places,
        path: &str,
        how: &str,
        depth: usize,
    ) -> Result<Option<Place>> {
        if depth > MAX_HOPS {
            return Ok(None);
        }
        let key = (path.to_string(), how.to_string());
        if let Some(known) = cache.get(&key) {
            return Ok(known.clone());
        }
        // Also ends a type that is defined through itself.
        cache.insert(key.clone(), None);
        let found = match self.reduced(graph, cache, path, how, depth)? {
            Some((path, how)) => self.place_of(graph, cache, &path, &how, depth)?,
            None => None,
        };
        cache.insert(key, found.clone());
        Ok(found)
    }

    /// Resolves the steps of a path `how`, giving one without steps.
    fn reduced(
        &self,
        graph: &ImportGraph,
        cache: &mut Places,
        path: &str,
        how: &str,
        depth: usize,
    ) -> Result<Option<(String, String)>> {
        // Checked on entry: a value defined through itself never stops descending.
        if depth > MAX_HOPS {
            return Ok(None);
        }
        self.go_on()?;
        let mut at = path.to_string();
        let Some((steps, start)) = how.strip_prefix(via::PATH).and_then(|h| h.split_once('\n'))
        else {
            return Ok(Some((at, how.to_string())));
        };
        let mut how = start.to_string();
        let mut steps = steps.split('.').peekable();
        while let Some(step) = steps.next() {
            if step.starts_with('(') {
                let Some((path, ty)) = self.parameter(graph, &at, &how, step)? else {
                    return Ok(None);
                };
                match self.reduced(graph, cache, &path, &ty, depth + 1)? {
                    Some(next) => (at, how) = next,
                    _ => return Ok(None),
                }
                continue;
            }
            // Only a value whose type is itself spelled as steps needs reducing.
            for _ in 0..MAX_HOPS {
                let Some((path, ty)) = self.value_type(graph, &at, &how)? else {
                    break;
                };
                (at, how) = match self.reduced(graph, cache, &path, &ty, depth + 1)? {
                    Some(next) => next,
                    _ => return Ok(None),
                };
            }
            if let Some(next) = step_through(&how, step) {
                how = next;
                continue;
            }
            let member = match self.place(graph, cache, &at, &how, depth + 1)? {
                Some(Place::Type(ty)) => self.member(graph, ty, step)?.into_iter().next(),
                Some(Place::Module(file)) => {
                    let Some((path, name)) = self.origin(graph, &file, step)? else {
                        return Ok(None);
                    };
                    let mut found = self.definitions_in(Some(&path), &name)?;
                    found.retain(|d| d.path == path && d.name == name && d.container.is_none());
                    found.into_iter().next()
                }
                None => None,
            };
            let Some(member) = member else {
                return Ok(None);
            };
            if let Some(at_parameter) = steps.next_if(|next| next.starts_with('(')) {
                let Some(ty) = nth_parameter(member.params.as_deref(), at_parameter) else {
                    return Ok(None);
                };
                match self.reduced(graph, cache, &member.path, &ty, depth + 1)? {
                    Some(next) => (at, how) = next,
                    _ => return Ok(None),
                }
                continue;
            }
            (at, how) = match member.ty {
                Some(ty) if !member.is_type() || member.kind == "type" => (member.path, ty),
                _ if member.is_type() => (member.path, format!("{}{}", via::MEMBER, member.name)),
                _ => return Ok(None),
            };
            match self.reduced(graph, cache, &at, &how, depth + 1)? {
                Some(next) => (at, how) = next,
                _ => return Ok(None),
            }
        }
        Ok(Some((at, how)))
    }

    /// The top-level definition that `how` names directly.
    fn named(&self, graph: &ImportGraph, path: &str, how: &str) -> Result<Option<Name>> {
        Ok(match how.chars().next() {
            Some(via::MEMBER) => Some((path.to_string(), how[1..].to_string())),
            Some(via::IMPORT_MEMBER) => match how[1..].split_once('\n') {
                Some((name, spec)) => match graph.resolver.locate(Lang::of(path), path, spec) {
                    Some((file, items)) if items.is_empty() => self.origin(graph, file, name)?,
                    _ => None,
                },
                None => None,
            },
            _ => None,
        })
    }

    /// When `how` names a function or variable rather than a type: its type.
    fn value_type(&self, graph: &ImportGraph, path: &str, how: &str) -> Result<Option<Name>> {
        // `use a::Client; Client::connect()`: a member rather than a file's export.
        if let Some((name, spec)) = how
            .strip_prefix(via::IMPORT_MEMBER)
            .and_then(|rest| rest.split_once('\n'))
        {
            let found = graph.resolver.locate(Lang::of(path), path, spec);
            if let Some((file, [.., owner])) = found.as_ref().map(|(f, i)| (*f, i.as_slice())) {
                let Some(ty) = self.origin(graph, file, owner)? else {
                    return Ok(None);
                };
                let found = self.member(graph, ty, name)?.into_iter().next();
                // `bind` drops the `.await?` after a call it cannot see into.
                let ty = |d: Definition| {
                    let ty = d.ty?.trim_start_matches(via::WRAPPED).to_string();
                    Some((d.path, ty))
                };
                return Ok(found.and_then(ty));
            }
        }
        let Some((path, name)) = self.named(graph, path, how)? else {
            return Ok(None);
        };
        let ty = self.top_level_column("ty", &path, &name)?;
        Ok(ty.map(|ty| (path, ty)))
    }

    /// The type of parameter `at` of the function that `how` names.
    fn parameter(
        &self,
        graph: &ImportGraph,
        path: &str,
        how: &str,
        at: &str,
    ) -> Result<Option<Name>> {
        let Some((path, name)) = self.named(graph, path, how)? else {
            return Ok(None);
        };
        let params = self.top_level_column("params", &path, &name)?;
        Ok(nth_parameter(params.as_deref(), at).map(|ty| (path, ty)))
    }

    fn top_level_column(
        &self,
        column: &'static str,
        path: &str,
        name: &str,
    ) -> Result<Option<String>> {
        self.index.read(|c| {
            let mut statement = c.prepare_cached(&format!(
                "select s.{column} from symbols s join files f on f.blob=s.blob
                 where f.root=?1 and f.path=?2 and s.container is null and s.name=?3 collate binary
                   and s.{column} is not null and s.kind in ('constant','function','type') limit 1"
            ))?;
            let mut rows = statement.query([&self.key, path, name])?;
            rows.next()?.map(|r| r.get(0)).transpose()
        })
    }

    fn place_of(
        &self,
        graph: &ImportGraph,
        cache: &mut Places,
        path: &str,
        how: &str,
        depth: usize,
    ) -> Result<Option<Place>> {
        if let Some((path, ty)) = self.value_type(graph, path, how)? {
            return self.place(graph, cache, &path, &ty, depth + 1);
        }
        let lang = Lang::of(path);
        let rest = how.get(1..).unwrap_or("");
        Ok(match how.chars().next() {
            Some(via::MEMBER) => {
                let home = match self.defines(path, None, rest)? {
                    true => None,
                    false => self.imported_as(graph, path, rest)?,
                };
                Some(Place::Type(
                    home.unwrap_or((path.to_string(), rest.to_string())),
                ))
            }
            Some(via::IMPORT) => match graph.resolver.locate(lang, path, rest) {
                Some((file, items)) => match items.last() {
                    None => Some(Place::Module(file.to_string())),
                    Some(owner) => self.origin(graph, file, owner)?.map(Place::Type),
                },
                None => None,
            },
            Some(via::IMPORT_MEMBER) => {
                let Some((name, spec)) = rest.split_once('\n') else {
                    return Ok(None);
                };
                if let Some(file) = module_below(graph, lang, path, spec, name) {
                    return Ok(Some(Place::Module(file)));
                }
                match graph.resolver.locate(lang, path, spec) {
                    Some((file, _)) => match self.origin(graph, file, name)? {
                        Some(ty) => Some(Place::Type(ty)),
                        // `module.exports = { … }` taken as a whole.
                        None if name == "default" => Some(Place::Module(file.to_string())),
                        None => None,
                    },
                    None => None,
                }
            }
            _ => None,
        })
    }

    /// The type `of` and every type it shares `member` with through inheritance.
    pub fn related_types(
        &self,
        graph: &ImportGraph,
        of: Name,
        member: &str,
    ) -> Result<HashSet<Name>> {
        let mut related: HashSet<Name> = HashSet::new();
        // Up: only to types that declare the member as well.
        let mut queue = VecDeque::from([of]);
        while let Some(ty) = queue.pop_front() {
            if related.len() > MAX_HOPS || !related.insert(ty.clone()) {
                continue;
            }
            for base in self.bases(graph, &ty)? {
                if self.defines(&base.0, Some(&base.1), member)? {
                    queue.push_back(base);
                }
            }
        }
        // Down: everything that inherits it.
        let mut queue: VecDeque<Name> = related.iter().cloned().collect();
        while let Some(ty) = queue.pop_front() {
            for (heir, _) in self.heirs(graph, &ty)? {
                if related.len() < MAX_RELATED_TYPES && related.insert(heir.clone()) {
                    queue.push_back(heir);
                }
            }
        }
        Ok(related)
    }

    fn bases(&self, graph: &ImportGraph, of: &Name) -> Result<Vec<Name>> {
        if let Some(known) = self.memo.bases.borrow().get(of) {
            return Ok(known.clone());
        }
        let found = self.find_bases(graph, of)?;
        let mut memo = self.memo.bases.borrow_mut();
        memo.insert(of.clone(), found.clone());
        Ok(found)
    }

    fn find_bases(&self, graph: &ImportGraph, (path, name): &Name) -> Result<Vec<Name>> {
        let ranges: Vec<(u32, u32)> = self.index.read(|c| {
            c.prepare_cached(
                "select s.line,s.end_line from symbols s join files f on f.blob=s.blob
                 where f.root=?1 and f.path=?2 and s.container is null and s.name=?3 collate binary",
            )?
            .query_map([&self.key, path, name], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect()
        })?;
        let rows: Vec<(String, String, String)> = self.index.read(|c| {
            c.prepare_cached(
                "select r.name,r.via,r.lines from refs r join files f on f.blob=r.blob
                 where f.root=?1 and f.path=?2 and r.lines like '%h%'",
            )?
            .query_map([&self.key, path], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect()
        })?;
        let mut out = Vec::new();
        for (base, how, lines) in rows {
            let here = decode(&lines).any(|(line, flags)| {
                let inside = ranges.iter().any(|(from, to)| (from..=to).contains(&&line));
                flags & Use::INHERITS != 0 && inside
            });
            if !here {
                continue;
            }
            if let Some((file, None, name)) = self.target(graph, path, &base, &how)? {
                out.push((file, name));
            }
        }
        Ok(out)
    }

    /// The member itself, or the nearest inherited one.
    fn member(&self, graph: &ImportGraph, of: Name, name: &str) -> Result<Vec<Definition>> {
        let key = (of, name.to_string());
        if let Some(known) = self.memo.members.borrow().get(&key) {
            return Ok(known.clone());
        }
        let found = self.find_member(graph, key.0.clone(), name)?;
        self.memo.members.borrow_mut().insert(key, found.clone());
        Ok(found)
    }

    fn find_member(&self, graph: &ImportGraph, of: Name, name: &str) -> Result<Vec<Definition>> {
        let mut queue = VecDeque::from([of]);
        let mut seen: HashSet<Name> = HashSet::new();
        let mut assigned = Vec::new();
        while let Some(ty) = queue.pop_front() {
            if seen.len() > MAX_HOPS || !seen.insert(ty.clone()) {
                continue;
            }
            let mut found = self.definitions_in(Some(&ty.0), name)?;
            found.retain(|d| {
                d.path == ty.0 && d.name == name && d.container.as_ref() == Some(&ty.1)
            });
            let python = Lang::of(&ty.0) == Lang::Python;
            if python && found.iter().any(|d| d.kind == "property") {
                // `self.x = …` declares `x` only if no base class does.
                assigned = found;
            } else if !found.is_empty() {
                return Ok(found);
            }
            queue.extend(self.bases(graph, &ty)?);
        }
        Ok(assigned)
    }

    /// Types that name this one as a base, with the line on which they do.
    pub fn heirs(&self, graph: &ImportGraph, (path, name): &Name) -> Result<Vec<(Name, u32)>> {
        let mut out = Vec::new();
        for mention in self.top_level_uses(graph, path, name)? {
            if mention.flags & Use::INHERITS == 0 {
                continue;
            }
            let heir: Option<String> = self.index.read(|c| {
                let mut statement = c.prepare_cached(
                    "select name from symbols where blob=?1 and line<=?2 and end_line>=?2
                       and kind in ('class','interface','impl') order by line desc limit 1",
                )?;
                let mut rows = statement.query(params![mention.blob, mention.line])?;
                rows.next()?.map(|r| r.get(0)).transpose()
            })?;
            if let Some(heir) = heir {
                // `impl Trait for Imported`: the type itself lives elsewhere.
                let home = match self.defines(&mention.path, None, &heir)? {
                    true => None,
                    false => self.imported_as(graph, &mention.path, &heir)?,
                };
                out.push((home.unwrap_or((mention.path, heir)), mention.line));
            }
        }
        Ok(out)
    }

    fn top_level_uses(&self, graph: &ImportGraph, path: &str, name: &str) -> Result<Vec<Mention>> {
        let exposed = self.exposed(graph, path, name)?;
        let mut names: HashSet<&str> = exposed.iter().map(|(_, n)| n.as_str()).collect();
        names.insert(name);
        // Without imports and exports a script shares its names with the others.
        let global =
            Lang::of(path) != Lang::Go && exposed.is_empty() && !graph.imports.contains_key(path);
        let mut out = Vec::new();
        // `const x = require("./x")` is stored as uses of what it imports.
        let bound: Vec<(String, String)> = self.index.read(|c| {
            c.prepare_cached(
                "select i.name,i.spec from imports i join files f on f.blob=i.blob
                 where f.root=?1 and f.path=?2 and i.local=?3 and i.name<>'*'",
            )?
            .query_map([&self.key, path, name], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect()
        })?;
        // Only there does such an import share its line with a declaration.
        let scripts = matches!(
            Lang::of(path),
            Lang::JavaScript | Lang::TypeScript | Lang::Tsx
        );
        for (imported, spec) in bound.into_iter().filter(|_| scripts) {
            let stored = if imported == "=" {
                "default"
            } else {
                &imported
            };
            for row in self.rows(stored)?.iter() {
                if row.path == path && row.via.strip_prefix(via::IMPORT) == Some(&spec) {
                    push(&mut out, row, Certainty::Exact);
                }
            }
        }
        for asked in names {
            for row in self.rows(asked)?.iter() {
                let shown = |file: &str| exposed.contains(&(file.to_string(), row.name.clone()));
                let lang = Lang::of(&row.path);
                let mut kind = row.via.chars();
                let certainty = match (kind.next(), kind.as_str()) {
                    (Some('T'), _) if row.path == path && row.name == name => Certainty::Exact,
                    (Some(via::IMPORT), spec) => match graph.resolver.locate(lang, &row.path, spec)
                    {
                        Some((file, items)) if items.is_empty() && shown(file) => Certainty::Exact,
                        _ => continue,
                    },
                    (Some(via::IMPORT_MEMBER), rest) => {
                        let Some((owner, spec)) = rest.split_once('\n') else {
                            continue;
                        };
                        match module_below(graph, lang, &row.path, spec, owner) {
                            Some(file) if shown(&file) => Certainty::Exact,
                            Some(_) => continue,
                            // A CommonJS module imported as a default.
                            None if owner == "default"
                                && graph
                                    .resolver
                                    .resolve(lang, &row.path, spec)
                                    .is_some_and(&shown) =>
                            {
                                Certainty::Likely
                            }
                            None => continue,
                        }
                    }
                    (Some('U'), _) if shown(&row.path) && row.path != path => Certainty::Exact,
                    (Some('U'), _) if global && lang != Lang::Go => Certainty::Likely,
                    // Go shares names within a directory; its types are not read.
                    (Some('U'), _)
                        if lang == Lang::Go
                            && super::resolve::parent(&row.path)
                                == super::resolve::parent(path) =>
                    {
                        Certainty::Likely
                    }
                    (Some('M'), _) if lang == Lang::Go && Lang::of(path) == Lang::Go => {
                        Certainty::Possible
                    }
                    _ => continue,
                };
                push(&mut out, row, certainty);
            }
        }
        Ok(out)
    }

    /// Every use of one definition.
    pub fn uses(&self, graph: &ImportGraph, of: &Definition) -> Result<Vec<Mention>> {
        let mut out = Vec::new();
        if of.local {
            let local = format!("{}{}", via::LOCAL, of.line);
            for row in self.rows(&of.name)?.iter() {
                if row.via == local && row.path == of.path {
                    push(&mut out, row, Certainty::Exact);
                }
            }
            return Ok(out);
        }
        let Some(container) = &of.container else {
            out = self.top_level_uses(graph, &of.path, &of.name)?;
            sort(&mut out);
            return Ok(out);
        };
        let mut owner = (of.path.clone(), container.clone());
        if !self.defines(&of.path, None, container)? {
            // `impl Imported { … }`
            owner = self
                .imported_as(graph, &of.path, container)?
                .unwrap_or(owner);
        }
        let types = self.related_types(graph, owner.clone(), &of.name)?;
        let rust = Lang::of(&of.path) == Lang::Rust;
        let callable = |kind: &str| matches!(kind, "method" | "function");
        let method = callable(&of.kind);
        // Not an enum variant, which is called to make one.
        let field = !method && of.name.starts_with(char::is_lowercase);
        // `x.path()` and `x.path` name two different things when a type has both.
        let twins = rust
            && self
                .definitions_in(Some(&of.path), &of.name)?
                .iter()
                .any(|d| {
                    d.path == of.path && d.container == of.container && callable(&d.kind) != method
                });
        let mut places = self.memo.places.take();
        let mut reached: HashMap<Name, Option<Certainty>> = HashMap::new();
        let mut undecided = Vec::new();
        let rows = self.rows(&of.name)?;
        for row in rows.iter() {
            self.go_on()?;
            let kind = row.via.chars().next().unwrap_or(' ');
            if !same_family(&row.path, &of.path) {
                continue;
            }
            if row.via == via::UNKNOWN {
                undecided.push(row);
                continue;
            }
            if !matches!(
                kind,
                via::MEMBER | via::IMPORT | via::IMPORT_MEMBER | via::PATH
            ) {
                continue;
            }
            match self.place(graph, &mut places, &row.path, &row.via, 0)? {
                Some(Place::Type(ty)) if types.contains(&ty) => {
                    let how = match reached.get(&ty) {
                        Some(known) => *known,
                        None => {
                            let how = self.reaches(graph, &ty, &owner, of)?;
                            reached.insert(ty, how);
                            how
                        }
                    };
                    if let Some(certainty) = how {
                        push(&mut out, row, certainty);
                    }
                }
                // Known to be the member of something else, unless that type has
                // no such member and is only a name for a shape.
                Some(Place::Type(ty)) if !self.member(graph, ty.clone(), &of.name)?.is_empty() => {}
                Some(Place::Module(_)) => {}
                _ if kind == via::IMPORT => {}
                _ => undecided.push(row),
            }
        }
        self.memo.places.replace(places);
        if !undecided.is_empty() {
            let rivals = self.has_rivals(graph, &of.name, &types)?;
            let mut reach: HashSet<String> = HashSet::new();
            if !rivals {
                let seeds: Vec<String> = types.iter().map(|(path, _)| path.clone()).collect();
                reach.extend(graph.dependents(&seeds).into_iter().map(|(path, _)| path));
                reach.extend(seeds);
            }
            for row in &undecided {
                let likely = !rivals && reach.contains(&row.path);
                push(
                    &mut out,
                    row,
                    if likely {
                        Certainty::Likely
                    } else {
                        Certainty::Possible
                    },
                );
            }
        }
        if rust && (twins || field) {
            out.retain(|mention| (mention.flags & Use::CALL != 0) == method);
        }
        sort(&mut out);
        Ok(out)
    }

    /// Whether `x.name` on an `x` of type `ty` means `of`, a member of `owner`.
    fn reaches(
        &self,
        graph: &ImportGraph,
        ty: &Name,
        owner: &Name,
        of: &Definition,
    ) -> Result<Option<Certainty>> {
        // TypeScript itself treats a member and its overrides as one symbol.
        if ty == owner || !matches!(Lang::of(&of.path), Lang::Python | Lang::Rust) {
            return Ok(Some(Certainty::Exact));
        }
        let found = self.member(graph, ty.clone(), &of.name)?;
        if found.is_empty()
            || found
                .iter()
                .any(|d| d.path == of.path && d.container == of.container)
        {
            return Ok(Some(Certainty::Exact));
        }
        // An implementation is reached through its trait, whatever the type.
        if Lang::of(&of.path) == Lang::Rust && self.is_below(graph, ty, owner)? {
            return Ok(Some(Certainty::Exact));
        }
        // Declared by a base: the value may be an `owner` when it runs.
        Ok(self
            .is_below(graph, owner, ty)?
            .then_some(Certainty::Likely))
    }

    fn is_below(&self, graph: &ImportGraph, ty: &Name, base: &Name) -> Result<bool> {
        let mut queue = VecDeque::from([ty.clone()]);
        let mut seen: HashSet<Name> = HashSet::new();
        while let Some(at) = queue.pop_front() {
            if at == *base {
                return Ok(true);
            }
            if seen.len() <= MAX_HOPS && seen.insert(at.clone()) {
                queue.extend(self.bases(graph, &at)?);
            }
        }
        Ok(false)
    }

    /// Whether a member of this name exists on any other type.
    fn has_rivals(&self, graph: &ImportGraph, name: &str, types: &HashSet<Name>) -> Result<bool> {
        for other in self.definitions(name)? {
            let Some(container) = other.container.filter(|_| other.name == name) else {
                continue;
            };
            let here = (other.path, container);
            if !types.contains(&here) {
                let home = self.imported_as(graph, &here.0, &here.1)?;
                if !home.is_some_and(|h| types.contains(&h)) {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    /// What the lines of `of` call, as far as it can be told.
    pub fn callees(&self, graph: &ImportGraph, of: &Definition) -> Result<Vec<Callee>> {
        let rows: Vec<(String, String, String)> = self.index.read(|c| {
            c.prepare_cached(
                "select r.name,r.via,r.lines from refs r join files f on f.blob=r.blob
                 where f.root=?1 and f.path=?2 and r.lines like '%c%'",
            )?
            .query_map([&self.key, &of.path], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })?
            .collect()
        })?;
        let mut out: BTreeMap<(u32, String), Callee> = BTreeMap::new();
        for (name, how, lines) in rows {
            let calls = decode(&lines).filter(|(line, flags)| {
                flags & Use::CALL != 0 && (of.line..=of.end_line).contains(line)
            });
            let calls: Vec<(u32, u8)> = calls.collect();
            let Some((line, flags)) = calls.first().copied() else {
                continue;
            };
            let target = self.target(graph, &of.path, &name, &how)?;
            let mut found = match target {
                Some((path, Some(owner), name)) => self.member(graph, (path, owner), &name)?,
                Some((path, None, name)) => {
                    let mut found = self.definitions_in(Some(&path), &name)?;
                    found.retain(|d| d.path == path && d.name == name && d.container.is_none());
                    found
                }
                None => Vec::new(),
            };
            let certainty = match found.first() {
                Some(_) if flags & Use::GUESS != 0 => Certainty::Likely,
                Some(_) => Certainty::Exact,
                None => {
                    if how != via::UNKNOWN {
                        continue;
                    }
                    found = self.definitions(&name)?;
                    found.retain(|d| d.name == name && d.container.is_some());
                    if found.is_empty() || found.len() > 5 {
                        continue;
                    }
                    Certainty::Possible
                }
            };
            out.insert(
                (line, name.clone()),
                Callee {
                    name,
                    line,
                    certainty,
                    targets: found,
                },
            );
        }
        Ok(out.into_values().collect())
    }
}

pub struct Callee {
    pub name: String,
    pub line: u32,
    pub certainty: Certainty,
    pub targets: Vec<Definition>,
}

/// `(1)` picks the second of the stored parameter types.
fn nth_parameter(params: Option<&str>, at: &str) -> Option<String> {
    let at: usize = at.trim_matches(['(', ')']).parse().ok()?;
    let ty = params?.split('\u{1f}').nth(at)?;
    (!ty.is_empty()).then(|| ty.to_string())
}

/// `from pkg import module` and `use crate::module`: the "name" is a file.
fn module_below(
    graph: &ImportGraph,
    lang: Lang,
    from: &str,
    spec: &str,
    name: &str,
) -> Option<String> {
    let whole = match lang {
        Lang::Python if spec.ends_with('.') => format!("{spec}{name}"),
        Lang::Python => format!("{spec}.{name}"),
        Lang::Rust => format!("{spec}::{name}"),
        _ => return None,
    };
    let (file, items) = graph.resolver.locate(lang, from, &whole)?;
    items.is_empty().then(|| file.to_string())
}

/// A Python attribute is never a use of a TypeScript method.
fn same_family(a: &str, b: &str) -> bool {
    let family = |path: &str| match Lang::of(path) {
        Lang::TypeScript | Lang::Tsx | Lang::JavaScript => 0,
        other => other as u8 + 1,
    };
    family(a) == family(b)
}

fn push(out: &mut Vec<Mention>, row: &Row, certainty: Certainty) {
    for (line, flags) in decode(&row.lines) {
        let guessed = flags & Use::GUESS != 0 && certainty == Certainty::Exact;
        out.push(Mention {
            path: row.path.clone(),
            blob: row.blob,
            line,
            flags,
            certainty: if guessed {
                Certainty::Likely
            } else {
                certainty
            },
        });
    }
}

/// Surest first within a file and line, each line once.
fn sort(mentions: &mut Vec<Mention>) {
    let mut best: HashMap<(String, u32), Mention> = HashMap::new();
    for mention in mentions.drain(..) {
        match best.entry((mention.path.clone(), mention.line)) {
            std::collections::hash_map::Entry::Vacant(slot) => {
                slot.insert(mention);
            }
            std::collections::hash_map::Entry::Occupied(mut slot) => {
                let known = slot.get_mut();
                known.flags |= mention.flags;
                known.certainty = known.certainty.min(mention.certainty);
            }
        }
    }
    mentions.extend(best.into_values());
    mentions.sort_by(|a, b| {
        (a.certainty, super::query::is_test(&a.path), &a.path, a.line).cmp(&(
            b.certainty,
            super::query::is_test(&b.path),
            &b.path,
            b.line,
        ))
    });
}
