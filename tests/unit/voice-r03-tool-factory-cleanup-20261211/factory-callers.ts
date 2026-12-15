import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

export interface FactoryTarget {
  name: string;
  definitionFile: string;
}

export interface ReferenceSite {
  file: string;
  line: number;
}

export type FactoryStatus =
  | "missing_definition"
  | "formal_caller"
  | "test_only"
  | "unreferenced";

export interface FactoryAnalysis {
  name: string;
  definitionFile: string;
  definitionFound: boolean;
  definitionLine: number | null;
  formalCallSites: ReferenceSite[];
  testCallSites: ReferenceSite[];
  indirectReferences: ReferenceSite[];
  status: FactoryStatus;
}

const SKIP_DIRECTORY_NAMES = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".turbo",
  ".next",
  "coverage",
]);

const SOURCE_EXTENSIONS = [".ts", ".tsx"];

/**
 * Lists candidate source files under the given repo-relative root
 * directories. This is a cheap filesystem walk only; classification of
 * what counts as a "caller" always happens later via AST/symbol
 * resolution, never from this file list alone.
 */
export function listCandidateFiles(
  repoRoot: string,
  rootDirs: string[] = ["apps", "packages", "tests"],
): string[] {
  const results: string[] = [];

  const walk = (absDir: string): void => {
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORY_NAMES.has(entry.name)) continue;
        walk(path.join(absDir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      if (!SOURCE_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) continue;
      results.push(path.join(absDir, entry.name));
    }
  };

  for (const dir of rootDirs) {
    walk(path.resolve(repoRoot, dir));
  }
  return results;
}

/**
 * A reference site counts as a test reference when it sits under any
 * `tests` directory segment, or the file itself is a `*.test.ts(x)` /
 * `*.spec.ts(x)` file (which may live outside a `tests/` tree, e.g. an
 * app-local `tests/` folder or a colocated spec).
 */
export function isTestPath(relFile: string): boolean {
  const normalized = relFile.split(path.sep).join("/");
  const segments = normalized.split("/");
  if (segments.slice(0, -1).includes("tests")) return true;
  return /\.(test|spec)\.tsx?$/.test(normalized);
}

const sourceFileCache = new Map<string, ts.SourceFile | null>();

function parseFileCached(absFile: string): ts.SourceFile | null {
  if (sourceFileCache.has(absFile)) {
    return sourceFileCache.get(absFile) ?? null;
  }
  let source: ts.SourceFile | null = null;
  try {
    const text = readFileSync(absFile, "utf8");
    const scriptKind = absFile.endsWith(".tsx")
      ? ts.ScriptKind.TSX
      : ts.ScriptKind.TS;
    source = ts.createSourceFile(
      absFile,
      text,
      ts.ScriptTarget.Latest,
      /* setParentNodes */ true,
      scriptKind,
    );
  } catch {
    source = null;
  }
  sourceFileCache.set(absFile, source);
  return source;
}

/** Clears the per-process source parse cache. Tests use fresh temp-dir
 * paths per case, so this is only needed if a test reuses a file path. */
export function clearAnalysisCache(): void {
  sourceFileCache.clear();
}

function resolveModuleSpecifier(
  importerAbsFile: string,
  specifierText: string,
): string | null {
  if (!specifierText.startsWith(".")) return null;
  const importerDir = path.dirname(importerAbsFile);
  const basePath = path.resolve(importerDir, specifierText);
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    path.join(basePath, "index.ts"),
    path.join(basePath, "index.tsx"),
  ];
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return (ts.getModifiers(node) ?? []).some(
    (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
  );
}

function findExportedDeclaration(
  source: ts.SourceFile,
  name: string,
): ts.Statement | null {
  for (const stmt of source.statements) {
    if (!hasExportModifier(stmt)) continue;
    if (
      (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) &&
      stmt.name?.text === name
    ) {
      return stmt;
    }
    if (ts.isVariableStatement(stmt)) {
      const hit = stmt.declarationList.declarations.some(
        (decl) => ts.isIdentifier(decl.name) && decl.name.text === name,
      );
      if (hit) return stmt;
    }
  }
  return null;
}

interface ExportOrigin {
  file: string;
  line: number;
}

/**
 * Resolves where `exportedName` imported from `absFile` ultimately comes
 * from, following `export { x } from "./y"`, `export * from "./y"`, and
 * local re-export (`import { x }; export { x };`) chains. Returns null
 * when the chain does not resolve to a real declaration (e.g. a bare
 * package specifier, or a dangling re-export) rather than throwing, so a
 * removed/renamed factory shows up as "not found" instead of crashing.
 */
function resolveExportOrigin(
  absFile: string,
  exportedName: string,
  visited: Set<string> = new Set(),
): ExportOrigin | null {
  const visitKey = `${absFile}::${exportedName}`;
  if (visited.has(visitKey)) return null;
  visited.add(visitKey);

  const source = parseFileCached(absFile);
  if (!source) return null;

  const direct = findExportedDeclaration(source, exportedName);
  if (direct) {
    const { line } = source.getLineAndCharacterOfPosition(
      direct.getStart(source),
    );
    return { file: absFile, line: line + 1 };
  }

  for (const stmt of source.statements) {
    if (!ts.isExportDeclaration(stmt)) continue;

    if (
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const element of stmt.exportClause.elements) {
        if (element.name.text !== exportedName) continue;
        const targetFile = resolveModuleSpecifier(
          absFile,
          stmt.moduleSpecifier.text,
        );
        if (!targetFile) continue;
        const innerName = element.propertyName?.text ?? element.name.text;
        const resolved = resolveExportOrigin(targetFile, innerName, visited);
        if (resolved) return resolved;
      }
      continue;
    }

    if (
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      !stmt.exportClause
    ) {
      const targetFile = resolveModuleSpecifier(
        absFile,
        stmt.moduleSpecifier.text,
      );
      if (!targetFile) continue;
      const resolved = resolveExportOrigin(targetFile, exportedName, visited);
      if (resolved) return resolved;
      continue;
    }

    if (
      !stmt.moduleSpecifier &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const element of stmt.exportClause.elements) {
        if (element.name.text !== exportedName) continue;
        const localName = element.propertyName?.text ?? element.name.text;
        const binding = findImportBinding(source, absFile, localName);
        if (!binding) continue;
        const resolved = resolveExportOrigin(
          binding.file,
          binding.importedName,
          visited,
        );
        if (resolved) return resolved;
      }
    }
  }

  return null;
}

function findImportBinding(
  source: ts.SourceFile,
  absFile: string,
  localName: string,
): { file: string; importedName: string } | null {
  for (const stmt of source.statements) {
    if (
      !ts.isImportDeclaration(stmt) ||
      !stmt.moduleSpecifier ||
      !ts.isStringLiteral(stmt.moduleSpecifier) ||
      !stmt.importClause?.namedBindings ||
      !ts.isNamedImports(stmt.importClause.namedBindings)
    ) {
      continue;
    }
    for (const element of stmt.importClause.namedBindings.elements) {
      if (element.name.text !== localName) continue;
      const targetFile = resolveModuleSpecifier(
        absFile,
        stmt.moduleSpecifier.text,
      );
      if (!targetFile) continue;
      return {
        file: targetFile,
        importedName: element.propertyName?.text ?? element.name.text,
      };
    }
  }
  return null;
}

interface TargetBindings {
  namedLocals: Set<string>;
  namespaceLocals: Set<string>;
}

/**
 * Determines, for a single candidate file, which local identifiers (if
 * any) are genuinely bound to `targetName` as declared in
 * `definitionFileAbs` — via a direct named import (including aliasing)
 * or a namespace import, each verified through `resolveExportOrigin`.
 * A file that merely contains the text `targetName` (a comment, a
 * string, or an unrelated same-named local declaration) yields empty
 * sets here, so it contributes no reference sites downstream.
 */
function collectBindingsForTarget(
  source: ts.SourceFile,
  absFile: string,
  targetName: string,
  definitionFileAbs: string,
): TargetBindings {
  const namedLocals = new Set<string>();
  const namespaceLocals = new Set<string>();
  const normalizedDefinitionFile = path.resolve(definitionFileAbs);

  for (const stmt of source.statements) {
    if (
      !ts.isImportDeclaration(stmt) ||
      !stmt.moduleSpecifier ||
      !ts.isStringLiteral(stmt.moduleSpecifier) ||
      !stmt.importClause
    ) {
      continue;
    }
    const specifierText = stmt.moduleSpecifier.text;
    if (!specifierText.startsWith(".")) continue;
    const targetFile = resolveModuleSpecifier(absFile, specifierText);
    if (!targetFile) continue;

    const bindings = stmt.importClause.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        const importedName = element.propertyName?.text ?? element.name.text;
        const origin = resolveExportOrigin(targetFile, importedName);
        if (origin && path.resolve(origin.file) === normalizedDefinitionFile) {
          namedLocals.add(element.name.text);
        }
      }
    } else if (bindings && ts.isNamespaceImport(bindings)) {
      const origin = resolveExportOrigin(targetFile, targetName);
      if (origin && path.resolve(origin.file) === normalizedDefinitionFile) {
        namespaceLocals.add(bindings.name.text);
      }
    }
  }

  return { namedLocals, namespaceLocals };
}

interface RawSite {
  line: number;
}

/**
 * Walks the AST (skipping import-declaration subtrees so the import
 * statement itself is never counted as a usage) looking for identifiers
 * that resolved to a genuine binding for the target factory. A usage is
 * a "call" only when it is the callee of a CallExpression; any other
 * usage (passed as a value, reassigned, re-exported without a local
 * call, etc.) is reported as "indirect" rather than guessed at.
 */
function collectUsages(
  source: ts.SourceFile,
  bindings: TargetBindings,
  targetName: string,
): { calls: RawSite[]; indirect: RawSite[] } {
  const calls: RawSite[] = [];
  const indirect: RawSite[] = [];

  const lineOf = (node: ts.Node): number =>
    source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

  const isCallCallee = (node: ts.Node): boolean =>
    node.parent !== undefined &&
    ts.isCallExpression(node.parent) &&
    node.parent.expression === node;

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) return;

    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      bindings.namespaceLocals.has(node.expression.text) &&
      node.name.text === targetName
    ) {
      (isCallCallee(node) ? calls : indirect).push({ line: lineOf(node) });
      return;
    }

    if (ts.isIdentifier(node) && bindings.namedLocals.has(node.text)) {
      (isCallCallee(node) ? calls : indirect).push({ line: lineOf(node) });
    }

    ts.forEachChild(node, visit);
  };

  visit(source);
  return { calls, indirect };
}

/**
 * Scans `definitionFiles` (repo-relative) for exported top-level
 * functions/consts/classes whose name matches `namePattern`. Used to
 * discover the current set of factories instead of hard-coding the 14
 * names as a permanently-required list: if an upstream cleanup task
 * removes or renames one, discovery reflects that automatically.
 */
export function discoverFactoryExports(
  repoRoot: string,
  definitionFiles: string[],
  namePattern: RegExp = /^create[A-Z]/,
): FactoryTarget[] {
  const targets: FactoryTarget[] = [];
  for (const relFile of definitionFiles) {
    const absFile = path.resolve(repoRoot, relFile);
    const source = parseFileCached(absFile);
    if (!source) continue;
    for (const stmt of source.statements) {
      if (!hasExportModifier(stmt)) continue;
      const names: string[] = [];
      if (
        (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) &&
        stmt.name
      ) {
        names.push(stmt.name.text);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) names.push(decl.name.text);
        }
      }
      for (const name of names) {
        if (namePattern.test(name)) {
          targets.push({ name, definitionFile: relFile });
        }
      }
    }
  }
  return targets;
}

/**
 * Core analysis entry point. For each target factory: locates its
 * definition (gracefully reporting "missing_definition" instead of
 * throwing when it is gone), then scans candidate files for genuine
 * call sites, bucketed into production ("formal") vs test callers, plus
 * any indirect (non-call) references reported separately so they are
 * never silently folded into either bucket.
 */
export function analyzeFactoryCallers(
  repoRoot: string,
  targets: FactoryTarget[],
  candidateFiles?: string[],
): FactoryAnalysis[] {
  const files = candidateFiles ?? listCandidateFiles(repoRoot);
  const fileTextCache = new Map<string, string>();
  const readCached = (absFile: string): string => {
    const cached = fileTextCache.get(absFile);
    if (cached !== undefined) return cached;
    let text = "";
    try {
      text = readFileSync(absFile, "utf8");
    } catch {
      text = "";
    }
    fileTextCache.set(absFile, text);
    return text;
  };

  return targets.map((target) => {
    const definitionFileAbs = path.resolve(repoRoot, target.definitionFile);
    const definitionSource = parseFileCached(definitionFileAbs);
    const definitionStmt = definitionSource
      ? findExportedDeclaration(definitionSource, target.name)
      : null;
    const definitionFound =
      definitionStmt !== null && definitionSource !== null;
    const definitionLine =
      definitionFound && definitionSource && definitionStmt
        ? definitionSource.getLineAndCharacterOfPosition(
            definitionStmt.getStart(definitionSource),
          ).line + 1
        : null;

    const formalCallSites: ReferenceSite[] = [];
    const testCallSites: ReferenceSite[] = [];
    const indirectReferences: ReferenceSite[] = [];

    if (definitionFound) {
      for (const absFile of files) {
        if (path.resolve(absFile) === definitionFileAbs) continue;
        // Cheap text pre-filter only selects which files are worth the
        // expensive AST parse+resolution below; it never decides the
        // caller/test/indirect classification by itself.
        const text = readCached(absFile);
        if (!text.includes(target.name)) continue;

        const source = parseFileCached(absFile);
        if (!source) continue;

        const bindings = collectBindingsForTarget(
          source,
          absFile,
          target.name,
          definitionFileAbs,
        );
        if (
          bindings.namedLocals.size === 0 &&
          bindings.namespaceLocals.size === 0
        ) {
          continue;
        }

        const { calls, indirect } = collectUsages(
          source,
          bindings,
          target.name,
        );
        const relFile = path
          .relative(repoRoot, absFile)
          .split(path.sep)
          .join("/");
        const test = isTestPath(relFile);

        for (const call of calls) {
          (test ? testCallSites : formalCallSites).push({
            file: relFile,
            line: call.line,
          });
        }
        for (const ref of indirect) {
          indirectReferences.push({ file: relFile, line: ref.line });
        }
      }
    }

    let status: FactoryStatus;
    if (!definitionFound) {
      status = "missing_definition";
    } else if (formalCallSites.length > 0) {
      status = "formal_caller";
    } else if (testCallSites.length > 0) {
      status = "test_only";
    } else {
      status = "unreferenced";
    }

    return {
      name: target.name,
      definitionFile: target.definitionFile,
      definitionFound,
      definitionLine,
      formalCallSites,
      testCallSites,
      indirectReferences,
      status,
    };
  });
}
