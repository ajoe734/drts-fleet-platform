import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

interface FactoryTarget {
  name: string;
  definitionFile: string;
}

// R03 §8, VOICE-R03-TEST-ONLY-TOOL-FACTORY-CLEANUP-20261211. These are
// questions for each new index, including after a factory or file is removed.
function targets(module: string, ...names: string[]): FactoryTarget[] {
  const definitionFile = `apps/api/src/modules/voice-booking/${module}.ts`;
  return names.map((name) => ({ name, definitionFile }));
}

const voiceFactories = [
  ...targets(
    "voice-booking-create-tools",
    "createVoiceBookingCreateToolPort",
    "createVoiceBookingCreateEffectHandler",
  ),
  ...targets(
    "voice-booking-change-tools",
    "createVoiceBookingChangeToolPort",
    "createVoiceBookingChangeEffectHandler",
    "createVoiceBookingCancellationEffectHandler",
  ),
  ...targets("voice-booking-query-tools", "createVoiceBookingQueryToolPort"),
  ...targets(
    "voice-callback-tools",
    "createVoiceCallbackToolPort",
    "createVoiceCallbackEffectHandler",
  ),
  ...targets("voice-identity-tool-ports", "createVoiceIdentityToolPort"),
  ...targets(
    "voice-refund-tools",
    "createVoiceRefundToolPort",
    "createVoiceRefundAutoEffectHandler",
  ),
  ...targets("voice-handoff-tool-ports", "createVoiceHandoffCoordinationPort"),
  ...targets("voice-confirmation.service", "createVoiceConfirmationPort"),
  ...targets("voice-booking.repository", "createVoiceStatePersistencePort"),
];

interface ReferenceSite {
  file: string;
  line: number;
}

export interface FactoryAnalysis extends FactoryTarget {
  definitionLine: number | null;
  formalCallSites: ReferenceSite[];
  testCallSites: ReferenceSite[];
  formalIndirectReferences: ReferenceSite[];
  testIndirectReferences: ReferenceSite[];
}

export function isTestPath(file: string): boolean {
  return /(^|\/)tests\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
}

type Sources = ReadonlyMap<string, string>;

// Build the reverse import graph before binding. This keeps the unit test
// small while still following renamed barrels whose users never spell the
// factory name. Both passes resolve modules against the same indexed sources.
function factoryProgram(
  sources: Sources,
  targets: FactoryTarget[],
  paths: ts.MapLike<string[]>,
) {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    baseUrl: "/",
    paths,
    allowJs: true,
    jsx: ts.JsxEmit.ReactJSX,
    noLib: true,
    types: [],
    noResolve: true,
  };
  const host: ts.ModuleResolutionHost = {
    fileExists: (file) => sources.has(file.slice(1)),
    readFile: (file) => sources.get(file.slice(1)),
  };
  const cache = ts.createModuleResolutionCache("/", (file) => file, options);
  const importers = new Map<string, Set<string>>();
  for (const [file, text] of sources) {
    for (const specifier of ts.preProcessFile(text, true, true).importedFiles) {
      const dependency = ts.resolveModuleName(
        specifier.fileName,
        "/" + file,
        options,
        host,
        cache,
      ).resolvedModule;
      if (!dependency) continue;
      const key = dependency.resolvedFileName;
      if (!importers.has(key)) importers.set(key, new Set());
      importers.get(key)?.add("/" + file);
    }
  }

  const files = new Map<string, ts.SourceFile>();
  const providers = new Set(
    targets.map((target) => "/" + target.definitionFile),
  );
  function addFile(file: string) {
    const text = host.readFile(file);
    if (text === undefined || files.has(file)) return;
    const source = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.ES2022,
      true,
    );
    files.set(file, source);
    // Only re-exports can forward the same binding to another module.
    // Assigning a factory to a new variable is already an indirect reference.
    if (
      source.statements.some(
        (s) => ts.isExportDeclaration(s) || ts.isExportAssignment(s),
      )
    ) {
      providers.add(file);
    }
  }
  // Set iteration includes newly added barrels and terminates on cycles.
  for (const file of providers) {
    addFile(file);
    for (const importer of importers.get(file) ?? []) addFile(importer);
  }
  return ts.createProgram([...files.keys()], options, {
    ...host,
    getSourceFile: (file) => files.get(file),
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (file) => file,
    useCaseSensitiveFileNames: () => true,
    getDefaultLibFileName: () => "",
    getNewLine: () => "\n",
    writeFile: () => {},
  });
}

function isDirectCall(node: ts.Node): boolean {
  let expression = node;
  if (
    (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) ||
    (ts.isStringLiteral(node) &&
      ts.isElementAccessExpression(node.parent) &&
      node.parent.argumentExpression === node)
  ) {
    expression = node.parent;
  }
  while (
    ts.isParenthesizedExpression(expression.parent) ||
    ts.isNonNullExpression(expression.parent) ||
    ts.isAsExpression(expression.parent) ||
    ts.isTypeAssertionExpression(expression.parent) ||
    ts.isSatisfiesExpression(expression.parent)
  ) {
    expression = expression.parent;
  }
  return (
    ts.isCallExpression(expression.parent) &&
    expression.parent.expression === expression
  );
}

export function analyzeFactoryCallers(
  sources: Sources,
  targets: FactoryTarget[] = voiceFactories,
  paths: ts.MapLike<string[]> = {},
): FactoryAnalysis[] {
  const program = factoryProgram(sources, targets, paths);
  const checker = program.getTypeChecker();
  function resolve(symbol: ts.Symbol) {
    return symbol.flags & ts.SymbolFlags.Alias
      ? checker.getAliasedSymbol(symbol)
      : symbol;
  }
  function isTypeOnly(binding: ts.Symbol | undefined) {
    const seen = new Set<ts.Symbol>();
    while (
      binding &&
      binding.flags & ts.SymbolFlags.Alias &&
      !seen.has(binding)
    ) {
      seen.add(binding);
      if (binding.declarations?.some(ts.isTypeOnlyImportOrExportDeclaration))
        return true;
      binding = checker.getImmediateAliasedSymbol(binding);
    }
    return false;
  }

  const bySymbol = new Map<ts.Symbol, FactoryAnalysis>();
  const rows = targets.map((target) => {
    const row: FactoryAnalysis = {
      ...target,
      definitionLine: null,
      formalCallSites: [],
      testCallSites: [],
      formalIndirectReferences: [],
      testIndirectReferences: [],
    };
    const source = program.getSourceFile("/" + target.definitionFile);
    const module = source && checker.getSymbolAtLocation(source);
    const named =
      module &&
      checker.getExportsOfModule(module).find((s) => s.name === target.name);
    const symbol = named && resolve(named);
    const declaration = symbol?.valueDeclaration;
    if (
      source &&
      symbol &&
      declaration &&
      declaration.getSourceFile() === source &&
      (ts.isFunctionDeclaration(declaration) ||
        ts.isVariableDeclaration(declaration)) &&
      checker.getTypeOfSymbolAtLocation(symbol, declaration).getCallSignatures()
        .length
    ) {
      row.definitionLine =
        source.getLineAndCharacterOfPosition(declaration.getStart()).line + 1;
      bySymbol.set(symbol, row);
    }
    return row;
  });

  // Limit expensive type queries on unrelated properties. All local import
  // aliases and renamed exports are candidates, including namespace members.
  const names = new Set([...bySymbol.keys()].map((symbol) => symbol.name));
  for (const source of program.getSourceFiles()) {
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement)) {
        const clause = statement.importClause;
        if (clause?.name) names.add(clause.name.text);
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const item of clause.namedBindings.elements) {
            if (item.propertyName) names.add(item.name.text);
          }
        }
      } else if (
        ts.isExportDeclaration(statement) &&
        statement.exportClause &&
        ts.isNamedExports(statement.exportClause)
      ) {
        for (const item of statement.exportClause.elements)
          names.add(item.name.text);
      }
    }
  }
  for (const source of program.getSourceFiles()) {
    const file = source.fileName.slice(1);
    const test = isTestPath(file);
    function record(node: ts.Node, binding: ts.Symbol | undefined) {
      const symbol = binding && resolve(binding);
      const row = symbol && bySymbol.get(symbol);
      if (!row || symbol.valueDeclaration === node.parent) return;
      const site = {
        file,
        line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      };
      const namespace =
        ts.isPropertyAccessExpression(node.parent) ||
        ts.isElementAccessExpression(node.parent)
          ? checker.getSymbolAtLocation(node.parent.expression)
          : undefined;
      if (
        isDirectCall(node) &&
        !isTypeOnly(binding) &&
        !isTypeOnly(namespace)
      ) {
        (test ? row.testCallSites : row.formalCallSites).push(site);
      } else {
        (test ? row.testIndirectReferences : row.formalIndirectReferences).push(
          site,
        );
      }
    }
    function visit(node: ts.Node) {
      if (ts.isImportDeclaration(node)) return;
      if (ts.isExportSpecifier(node)) {
        record(node, checker.getExportSpecifierLocalTargetSymbol(node));
        return;
      }
      if (
        ts.isIdentifier(node) ||
        (ts.isStringLiteral(node) && ts.isElementAccessExpression(node.parent))
      ) {
        if (!names.has(node.text)) return;
        const parent = node.parent;
        if (ts.isShorthandPropertyAssignment(parent)) {
          record(node, checker.getShorthandAssignmentValueSymbol(parent));
        } else if (
          ts.isBindingElement(parent) &&
          parent.name === node &&
          !parent.propertyName &&
          ts.isObjectBindingPattern(parent.parent)
        ) {
          // The binding itself is a fresh local. Its source property is the reference.
          record(
            node,
            checker.getTypeAtLocation(parent.parent).getProperty(node.text),
          );
        } else {
          record(node, checker.getSymbolAtLocation(node));
        }
        return;
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return rows;
}

// Use the index even for a tracked file edited or removed in the worktree.
// Report staged changes explicitly so HEAD alone never labels a different tree.
export function readSourceIndex(root = path.resolve(__dirname, "../../..")) {
  function git(...args: string[]) {
    return execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 8 * 1024 * 1024,
    });
  }
  const sha = git("rev-parse", "HEAD").trim();
  const staged = git("diff", "--cached", "--name-only", "-z", sha)
    .split("\0")
    .filter(Boolean);
  const modified = new Set(git("diff", "--name-only", "-z").split("\0"));
  const read = (file: string) =>
    modified.has(file)
      ? git("show", ":" + file)
      : readFileSync(path.join(root, file), "utf8");
  const sources = new Map<string, string>();
  for (const file of git("ls-files", "-z").split("\0")) {
    if (/\.[cm]?[jt]sx?$/.test(file)) sources.set(file, read(file));
  }
  const config = ts.readConfigFile("tsconfig.json", read);
  if (config.error)
    throw new Error(
      ts.flattenDiagnosticMessageText(config.error.messageText, "\n"),
    );
  const paths: ts.MapLike<string[]> =
    config.config.compilerOptions?.paths ?? {};
  return { sha, staged, sources, paths };
}

export function analyzeIndexedFactories(index = readSourceIndex()) {
  const { sha, staged, sources, paths } = index;
  const factories = analyzeFactoryCallers(sources, voiceFactories, paths);
  const missingDefinitions = factories
    .filter((row) => row.definitionLine === null)
    .map((row) => row.name);
  return {
    sha,
    staged,
    sourceCount: sources.size,
    factories,
    missingDefinitions,
  };
}
