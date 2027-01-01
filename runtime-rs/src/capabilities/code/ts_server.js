// Answers type-aware questions about one worktree, one JSON line per question.
// Started by compiler.rs inside the sandbox: no network, nothing writable but a
// scratch directory. It only parses; no code, plugin or config of the repository
// is executed.
/* eslint-disable @typescript-eslint/no-require-imports -- `node -e` runs this as CommonJS */
"use strict";
const { readFileSync, statSync } = require("node:fs");
const { basename, dirname, join, relative, sep } = require("node:path");
const [libDir, root, maxRoots, dependencies] = process.argv.slice(1).slice(-4);
const ts = require(join(libDir, "typescript.js"));

const SOURCE = /\.([cm]?tsx?|[cm]?js|jsx)$/;
const inside = (file) => file.startsWith(root + sep);
const rel = (file) => relative(root, file).split(sep).join("/");
/** What the index lists. Nothing else of the worktree exists for the compiler,
 *  so files withheld as secrets stay withheld here. */
let listed = new Set();
let folders = new Set();
const external = (file) => !inside(file) || file.includes(`${sep}node_modules${sep}`);
/** These only steer how imports resolve and are never shown. Some repositories
 *  keep them in hidden folders, or ignore a manifest they track. */
const steers = (file) => /^(package|[jt]sconfig[^/]*)\.json$/.test(basename(file));
/** A worktree rarely has its dependencies installed; its repository often has. */
const borrowed = join(root, "node_modules");
// An empty folder is only the place where a sandbox mounts them.
const borrows = dependencies && !ts.sys.readDirectory(borrowed, undefined, undefined, undefined, 1).length && !ts.sys.getDirectories(borrowed).length;
const there = (file) => (borrows && (file === borrowed || file.startsWith(borrowed + sep)) ? dependencies + file.slice(borrowed.length) : file);
const exists = (file) => (external(file) || (steers(file) && !listed.has(rel(file))) ? ts.sys.fileExists(there(file)) : listed.has(rel(file)));

const stamps = new Map(); // file -> { version, text }
function stamp(file) {
  try {
    const s = statSync(file);
    return `${s.mtimeMs}:${s.ctimeMs}:${s.size}:${s.ino}`;
  } catch {
    return "gone";
  }
}
function read(file) {
  if (!exists(file)) return undefined;
  try {
    return readFileSync(there(file), "utf8").replace(/^\uFEFF/, "");
  } catch {
    return undefined;
  }
}
/** Text and version are taken together, stamp first: a write in between makes the
 *  stamp old, so the next question reads again. */
function loaded(file) {
  let known = stamps.get(file);
  if (!known) {
    const version = external(file) ? "external" : stamp(file);
    stamps.set(file, (known = { version, text: read(file) }));
  }
  return known;
}

/* --- options and module resolution --------------------------------------- */

const DEFAULTS = {
  allowJs: true, checkJs: false, strict: true, noEmit: true, skipLibCheck: true, esModuleInterop: true,
  moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext,
  jsx: ts.JsxEmit.Preserve, allowImportingTsExtensions: true,
};
const parseHost = {
  useCaseSensitiveFileNames: true, readDirectory: () => [], fileExists: exists,
  readFile: read, getCurrentDirectory: () => root,
};
const configs = new Map(); // config file -> options, and what was read for them
let configFiles = new Map(); // file -> stamp
function optionsOf(config) {
  if (!configs.has(config)) {
    configFiles.set(config, stamp(config));
    const json = ts.readConfigFile(config, read).config ?? {};
    const parsed = ts.parseJsonConfigFileContent(json, parseHost, dirname(config));
    configs.set(config, parsed.options);
  }
  return configs.get(config);
}
const nearest = new Map(); // folder -> config file or null
function configFor(folder) {
  if (nearest.has(folder)) return nearest.get(folder);
  let found = ["tsconfig.json", "jsconfig.json"].map((n) => join(folder, n)).find(exists) ?? null;
  if (!found && folder !== root && inside(folder)) found = configFor(dirname(folder));
  nearest.set(folder, found);
  return found;
}
function programOptions() {
  const config = configFor(root);
  const own = config ? optionsOf(config) : {};
  const { strict, noImplicitAny, strictNullChecks, noUncheckedIndexedAccess, exactOptionalPropertyTypes, jsx, jsxImportSource, jsxFactory, lib, types, experimentalDecorators, useDefineForClassFields } = own;
  const kept = Object.fromEntries(Object.entries({ strict, noImplicitAny, strictNullChecks, noUncheckedIndexedAccess, exactOptionalPropertyTypes, jsx, jsxImportSource, jsxFactory, lib, types, experimentalDecorators, useDefineForClassFields }).filter(([, v]) => v !== undefined));
  return { ...DEFAULTS, ...kept };
}

/** Packages of this repository by name. In a worktree without node_modules, or
 *  before a build, their manifests point at files that do not exist. */
let packages = null;
function workspacePackages() {
  if (packages) return packages;
  packages = new Map();
  for (const folder of [".", ...folders]) {
    const file = join(root, folder, "package.json");
    if (!exists(file)) continue;
    configFiles.set(file, stamp(file));
    try {
      const manifest = JSON.parse(read(file) ?? "{}");
      if (typeof manifest.name === "string") packages.set(manifest.name, { folder: dirname(file), manifest });
    } catch {
      // An unreadable manifest names no package.
    }
  }
  return packages;
}
const ENDINGS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js"];
const withEnding = (base) => (SOURCE.test(base) && exists(base) ? base : ENDINGS.map((e) => base + e).find(exists));
function inWorkspace(name) {
  const known = workspacePackages();
  const parts = name.split("/");
  const own = parts.slice(0, name.startsWith("@") ? 2 : 1).join("/");
  const found = known.get(own);
  if (!found) return undefined;
  const sub = parts.slice(own.split("/").length).join("/");
  const entry = found.manifest.exports;
  const target = sub ? entry?.[`./${sub}`] : (entry?.["."] ?? entry ?? found.manifest.types ?? found.manifest.module ?? found.manifest.main);
  const guesses = [];
  const collect = (value) => {
    if (typeof value === "string") {
      const bare = value.replace(/^\.\//, "").replace(/(\.d)?\.[cm]?[jt]sx?$/, "");
      guesses.push(bare, bare.replace(/^(dist|build|lib|out)\//, "src/"), bare.replace(/^(dist|build|lib|out)\/(types|esm|cjs|mjs)\//, "src/"));
    } else if (value && typeof value === "object") Object.values(value).forEach(collect);
  };
  collect(target);
  guesses.push(...(sub ? [`src/${sub}`, sub] : ["src/index", "index"]));
  return guesses.map((g) => withEnding(join(found.folder, g))).find(Boolean);
}

const host = {
  getScriptFileNames: () => [...roots],
  getScriptVersion: (file) => loaded(file).version,
  getScriptSnapshot: (file) => {
    const { text } = loaded(file);
    return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
  },
  getCurrentDirectory: () => root,
  getCompilationSettings: programOptions,
  getDefaultLibFileName: (options) => join(libDir, ts.getDefaultLibFileName(options)),
  fileExists: exists,
  readFile: read,
  directoryExists: (dir) => (external(dir + sep) || dir === root ? ts.sys.directoryExists(there(dir)) : folders.has(rel(dir))),
  getDirectories: (dir) => (external(dir + sep) || dir.endsWith("node_modules") ? ts.sys.getDirectories(there(dir)) : []),
  realpath: (path) => ts.sys.realpath(there(path)),
  resolveModuleNameLiterals: (literals, from, _redirect, options) => {
    // Path aliases belong to the package the importing file is in.
    const config = external(from) ? null : configFor(dirname(from));
    const own = config ? optionsOf(config) : {};
    const local = { ...options, paths: own.paths, baseUrl: own.baseUrl, pathsBasePath: own.pathsBasePath, customConditions: own.customConditions };
    return literals.map((literal) => {
      const found = ts.resolveModuleName(literal.text, from, local, host).resolvedModule;
      if (found && !/\.d\.[cm]?ts$/.test(found.resolvedFileName)) return { resolvedModule: found };
      const source = literal.text.startsWith(".") ? undefined : inWorkspace(literal.text);
      if (!source) return { resolvedModule: found };
      return { resolvedModule: { resolvedFileName: source, extension: /\.[^.]+$/.exec(source)[0], isExternalLibraryImport: false } };
    });
  },
};

/* --- the program --------------------------------------------------------- */

let roots = new Set();
let service = null;
function forget() {
  service?.dispose();
  service = null;
  configs.clear();
  nearest.clear();
  configFiles = new Map();
  packages = null;
}
function refresh(question) {
  if (question.files) {
    listed = new Set(question.files);
    folders = new Set();
    for (const path of listed) {
      for (let dir = dirname(path); dir !== "." && !folders.has(dir); dir = dirname(dir)) folders.add(dir);
    }
    roots = new Set([...roots].filter((file) => listed.has(rel(file))));
    forget(); // An import may lead elsewhere now. Parsed files are kept by the registry.
  }
  for (const [file, was] of configFiles) if (stamp(file) !== was) { forget(); break; }
  for (const [file, known] of stamps) if (known.version !== "external" && stamp(file) !== known.version) stamps.delete(file);
  const all = [...listed].filter((path) => SOURCE.test(path) && !/\.min\./.test(path));
  // A small repository is loaded whole. Of a large one, only what was asked about
  // and what that imports.
  const wanted = all.length <= Number(maxRoots) ? all : [question.path, ...Object.keys(question.candidates ?? {}), ...(question.paths ?? [])];
  for (const path of wanted) if (path && listed.has(path) && SOURCE.test(path)) roots.add(join(root, path));
  if (roots.size > Number(maxRoots)) throw new Error(`too many files for the compiler: ${roots.size}`);
  service ??= ts.createLanguageService(host, registry);
  return service.getProgram();
}
const registry = ts.createDocumentRegistry(true, root);

const lineOf = (file, position) => file.getLineAndCharacterOfPosition(position).line + 1;
/** The identifiers spelled `name` that start on a line. */
function namesOn(file, line, name) {
  const starts = file.getLineStarts();
  if (line < 1 || line > starts.length) return [];
  const [from, to] = [starts[line - 1], starts[line] ?? file.text.length];
  const found = [];
  for (let at = file.text.indexOf(name, from); at >= 0 && at < to; at = file.text.indexOf(name, at + name.length)) {
    const node = ts.getTouchingPropertyName(file, at);
    if (node && node.getStart(file) === at && node.text === name && !(node.flags & ts.NodeFlags.JSDoc)) found.push(node);
  }
  return found;
}
/** The declaration's own name on the line, or the first mention there. */
function declared(program, { path, line, name }) {
  const file = program.getSourceFile(join(root, path));
  const found = file ? namesOn(file, line, name) : [];
  const node = found.find((n) => n.parent && n.parent.name === n) ?? found[0];
  if (!node) throw new Error("the compiler sees no such name there");
  return { file, node, position: node.getStart(file) };
}
/** Named like declarations, but these use what is declared elsewhere. */
const mentions = (parent) =>
  [ts.isImportSpecifier, ts.isExportSpecifier, ts.isImportClause, ts.isNamespaceImport, ts.isBindingElement, ts.isJsxAttribute].some((is) => is(parent)) ||
  ts.isObjectLiteralExpression(parent.parent);
const isDeclaration = (node) => ts.isDeclarationName ? ts.isDeclarationName(node) : node.parent?.name === node;

const answers = {
  /** `exact`: the compiler resolves it here. `unresolved`: it cannot say, since
   *  the value has no known type. Candidates in neither belong to something else. */
  references(program, question) {
    const { file, position } = declared(program, question);
    const exact = new Map();
    const definitions = new Set();
    for (const group of service.findReferences(file.fileName, position) ?? []) {
      for (const r of group.references) {
        if (external(r.fileName)) continue;
        const at = program.getSourceFile(r.fileName);
        const node = ts.getTouchingPropertyName(at, r.textSpan.start);
        if (node.flags & ts.NodeFlags.JSDoc) continue;
        const key = `${rel(r.fileName)}:${lineOf(at, r.textSpan.start)}`;
        if (isDeclaration(node) && !mentions(node.parent)) definitions.add(key);
        else exact.set(key, ts.isCallOrNewExpression(calledFrom(node)) || exact.get(key) === true);
      }
    }
    const checker = program.getTypeChecker();
    const unresolved = [];
    for (const [path, lines] of Object.entries(question.candidates ?? {})) {
      const at = program.getSourceFile(join(root, path));
      if (!at) {
        for (const line of lines) unresolved.push([path, line]);
        continue;
      }
      for (const line of lines) {
        const key = `${path}:${line}`;
        if (exact.has(key) || definitions.has(key)) continue;
        if (namesOn(at, line, question.name).some((n) => unknown(checker, n))) unresolved.push([path, line]);
      }
    }
    const pairs = (keys) => [...keys].map((k) => [k.slice(0, k.lastIndexOf(":")), Number(k.slice(k.lastIndexOf(":") + 1))]);
    return { exact: pairs(exact.keys()).map((p, i) => [...p, [...exact.values()][i]]), definitions: pairs(definitions), unresolved };
  },
  implementations(program, question) {
    const { file, position } = declared(program, question);
    const found = service.getImplementationAtPosition(file.fileName, position) ?? [];
    return {
      implementations: found
        .filter((f) => !external(f.fileName))
        .map((f) => [rel(f.fileName), lineOf(program.getSourceFile(f.fileName), f.textSpan.start)]),
    };
  },
  hover(program, question) {
    const { file, position } = declared(program, question);
    const info = service.getQuickInfoAtPosition(file.fileName, position);
    return { type: ts.displayPartsToString(info?.displayParts), documentation: ts.displayPartsToString(info?.documentation).slice(0, 2000) };
  },
  /** Whole lines before and after, so that applying them can check the "before". */
  rename(program, question) {
    const { file, position } = declared(program, question);
    const can = service.getRenameInfo(file.fileName, position, {});
    if (!can.canRename) throw new Error(can.localizedErrorMessage ?? "this name cannot be renamed");
    const places = service.findRenameLocations(file.fileName, position, false, false, { providePrefixAndSuffixTextForRename: true }) ?? [];
    const files = new Map();
    for (const place of places) {
      if (external(place.fileName)) throw new Error("it is also declared outside this repository");
      files.set(place.fileName, [...(files.get(place.fileName) ?? []), place]);
    }
    const edits = [];
    for (const [name, inFile] of files) {
      const at = program.getSourceFile(name);
      const starts = at.getLineStarts();
      const lines = new Map();
      for (const place of inFile.sort((a, b) => b.textSpan.start - a.textSpan.start)) {
        const line = lineOf(at, place.textSpan.start);
        const from = starts[line - 1];
        const old = at.text.slice(from, starts[line] ?? at.text.length).replace(/\r?\n$/, "");
        const now = lines.get(line)?.new ?? old;
        const [a, b] = [place.textSpan.start - from, place.textSpan.start - from + place.textSpan.length];
        lines.set(line, { line, old, new: now.slice(0, a) + (place.prefixText ?? "") + question.newName + (place.suffixText ?? "") + now.slice(b) });
      }
      edits.push({ path: rel(name), replacements: [...lines.values()].sort((a, b) => a.line - b.line) });
    }
    // A property read from a value without a type is a use this cannot see.
    const { unresolved } = answers.references(program, question);
    // Neither are `keyof` strings, reflection, and members of a base class whose
    // package is not installed.
    const known = new Set(places.map((p) => `${p.fileName}:${p.textSpan.start}`));
    for (const place of service.findRenameLocations(file.fileName, position, true, false, {}) ?? []) {
      const at = program.getSourceFile(place.fileName);
      const [before, after] = [at.text[place.textSpan.start - 1], at.text[place.textSpan.start + place.textSpan.length]];
      // Only a string that is the name and nothing else.
      if (known.has(`${place.fileName}:${place.textSpan.start}`) || before !== after || !/["'`]/.test(before)) continue;
      unresolved.push([rel(place.fileName), lineOf(at, place.textSpan.start)]);
    }
    const checker = program.getTypeChecker();
    for (const place of places) {
      const at = program.getSourceFile(place.fileName);
      const owner = ts.getTouchingPropertyName(at, place.textSpan.start).parent?.parent;
      const isClass = owner && ts.isClassLike(owner);
      if (isClass && owner.heritageClauses?.some((h) => h.types.some((t) => checker.getTypeAtLocation(t.expression).flags & ts.TypeFlags.Any))) {
        unresolved.push([rel(place.fileName), lineOf(at, owner.getStart(at))]);
      }
    }
    return { edits, places: places.length, unresolved };
  },
  diagnostics(program, question) {
    const out = [];
    let unresolvedImports = 0;
    const checked = [];
    // Those that mention what was changed get more time. The others can only break
    // through one of them, and `checked` tells which were left out.
    const started = Date.now();
    for (const [n, path] of question.paths.entries()) {
      if (checked.length && Date.now() > started + (n < question.likely ? 8000 : 2000)) break;
      const file = program.getSourceFile(join(root, path));
      if (!file) continue;
      checked.push(path);
      for (const d of [...service.getSyntacticDiagnostics(file.fileName), ...service.getSemanticDiagnostics(file.fileName)]) {
        // Dependencies are often not installed in a worktree.
        if ([2307, 2792, 7016, 2688, 2875].includes(d.code)) unresolvedImports++;
        else if (d.category <= 1 && out.length < 200)
          out.push({ path, line: lineOf(file, d.start ?? 0), code: `TS${d.code}`, severity: d.category === 1 ? "error" : "warning", message: ts.flattenDiagnosticMessageText(d.messageText, " ").slice(0, 500) });
      }
    }
    const config = configFor(root);
    return { diagnostics: out, checked, unresolvedImports, options: config ? rel(config) : "defaults" };
  },
};
function calledFrom(node) {
  let at = node;
  while (at.parent && (ts.isPropertyAccessExpression(at.parent) && at.parent.name === at)) at = at.parent;
  return at.parent && at.parent.expression === at ? at.parent : at;
}
/** True where the compiler has no opinion: no symbol, and a receiver of type any. */
function unknown(checker, node) {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    return !checker.getSymbolAtLocation(node) && !!(checker.getTypeAtLocation(parent.expression).flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown));
  }
  if (ts.isBindingElement(parent) && (parent.propertyName ?? parent.name) === node) {
    return !!(checker.getTypeAtLocation(parent.parent).flags & ts.TypeFlags.Any);
  }
  if (ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)) {
    const wanted = checker.getContextualType(parent.parent);
    return !wanted ? false : !!(wanted.flags & ts.TypeFlags.Any);
  }
  return false;
}

let rest = "";
process.stdin.setEncoding("utf8").on("data", (part) => {
  rest += part;
  for (let end = rest.indexOf("\n"); end >= 0; end = rest.indexOf("\n")) {
    const line = rest.slice(0, end);
    rest = rest.slice(end + 1);
    let reply;
    try {
      const question = JSON.parse(line);
      const program = refresh(question);
      reply = { ok: { ...answers[question.op](program, question), loaded: roots.size } };
    } catch (error) {
      reply = { error: String(error?.message ?? error).slice(0, 500) };
    }
    process.stdout.write(JSON.stringify(reply) + "\n");
  }
});
process.stdin.on("end", () => process.exit(0));
