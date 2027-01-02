import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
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
  return [...build.matchAll(/^COPY (?!--from=)(.+)$/gim)].flatMap(([, args]) =>
    args!
      .trim()
      .split(/\s+/)
      .slice(0, -1)
      .map((source) => resolve(root, source)),
  );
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
      const { importedFiles, referencedFiles } = ts.preProcessFile(
        text,
        true,
        true,
      );
      for (const { fileName, pos } of [...importedFiles, ...referencedFiles]) {
        const resolved = ts.resolveModuleName(
          fileName,
          file,
          config.options,
          ts.sys,
          cache,
        ).resolvedModule;
        const target =
          resolved?.resolvedFileName ??
          (fileName.startsWith(".")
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
