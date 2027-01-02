import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const webApps = readdirSync(resolve(root, "apps")).filter(
  (app) =>
    app.endsWith("-web") &&
    existsSync(resolve(root, "apps", app, "tsconfig.json")),
);

// Web images use plain, repository-relative COPY instructions in deps and
// build. A single copied file (e.g. the admin test loader) grants no siblings.
function buildInputs(directory: string) {
  const dockerfile = readFileSync(resolve(directory, "Dockerfile"), "utf8");
  const build = dockerfile.split(/^FROM \S+ AS runtime$/im)[0]!;
  return [...build.matchAll(/^COPY[ \t]+(?!--from=)(.+)$/gim)].flatMap(
    ([, args]) =>
      args!
        .trim()
        .split(/\s+/)
        .slice(0, -1)
        .map((source) => resolve(root, source)),
  );
}

// Parse syntax only. TypeScript's preProcessFile misses namespace re-exports.
function references(file: string, text: string) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const paths = source.referencedFiles.map(({ fileName, pos }) => ({
    fileName: resolve(dirname(file), fileName),
    pos,
  }));
  function visit(node: ts.Node) {
    let ref: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      ref = node.moduleSpecifier;
    } else if (ts.isExternalModuleReference(node)) {
      ref = node.expression;
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument)
    ) {
      ref = node.argument.literal;
    } else if (
      ts.isCallExpression(node) &&
      ["import", "require", "require.resolve"].includes(
        node.expression.getText(source),
      )
    ) {
      ref = node.arguments[0];
    }
    if (ref && ts.isStringLiteralLike(ref)) {
      paths.push({ fileName: ref.text, pos: ref.getStart(source) });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return paths;
}

it.each(webApps)(
  "%s type-checks only imports available in its image",
  (app) => {
    const directory = resolve(root, "apps", app);
    const inputs = buildInputs(directory);
    const config = ts.getParsedCommandLineOfConfigFile(
      resolve(directory, "tsconfig.json"),
      {},
      {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic(error) {
          throw new Error(
            ts.flattenDiagnosticMessageText(error.messageText, "\n"),
          );
        },
      },
    )!;
    expect(config.errors).toEqual([]);
    const cache = ts.createModuleResolutionCache(
      root,
      (file) => file,
      config.options,
    );
    const missing: string[] = [];
    for (const file of config.fileNames) {
      const text = readFileSync(file, "utf8");
      for (const { fileName, pos } of references(file, text)) {
        const resolved = ts.resolveModuleName(
          fileName,
          file,
          config.options,
          ts.sys,
          cache,
        ).resolvedModule;
        const target =
          resolved?.resolvedFileName ??
          (fileName.startsWith(".") || isAbsolute(fileName)
            ? resolve(dirname(file), fileName)
            : undefined);
        if (!target || target.includes(`${sep}node_modules${sep}`)) continue;
        if (
          !inputs.some(
            (input) => target === input || target.startsWith(input + sep),
          )
        ) {
          const line = text.slice(0, pos).split("\n").length;
          missing.push(
            `${relative(root, file)}:${line} imports ${fileName} outside Dockerfile COPY`,
          );
        }
      }
    }
    expect(missing).toEqual([]);
  },
);
