// @effect-diagnostics nodeBuiltinImport:off - Knip and the TypeScript compiler host use synchronous Node paths.
import * as NodePath from "node:path";
import type { Preprocessor } from "knip";
// Knip needs the legacy compiler API, which TypeScript 7 no longer exports.
import ts from "typescript-legacy";

const schemaTypeId = "~effect/Schema/Schema";

const preprocess: Preprocessor = (options) => {
  const categories = ["exports", "nsExports", "duplicates"] as const;
  const projects = new Map<string | undefined, Set<string>>();
  for (const category of categories) {
    for (const [filePath, issues] of Object.entries(options.issues[category])) {
      if (Object.keys(issues).length === 0) continue;
      const configPath = ts.findConfigFile(
        NodePath.dirname(NodePath.resolve(options.cwd, filePath)),
        ts.sys.fileExists,
      );
      const files = projects.get(configPath) ?? new Set<string>();
      files.add(filePath);
      projects.set(configPath, files);
    }
  }

  // The projects share most of their files (Effect's declarations above all),
  // so each file is parsed once rather than once per project.
  const sourceFiles = new Map<string, ts.SourceFile>();
  for (const [configPath, files] of projects) {
    const config = configPath
      ? ts.getParsedCommandLineOfConfigFile(
          configPath,
          {},
          {
            ...ts.sys,
            onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
              throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
            },
          },
        )
      : undefined;
    if (config?.errors.length) {
      throw new Error(
        config.errors
          .map((error) => ts.flattenDiagnosticMessageText(error.messageText, "\n"))
          .join("\n"),
      );
    }
    const compilerOptions = {
      module: ts.ModuleKind.NodeNext,
      allowJs: true,
      ...config?.options,
      noEmit: true,
    };
    const host = ts.createCompilerHost(compilerOptions);
    const readSourceFile = host.getSourceFile;
    host.getSourceFile = (fileName, languageVersion, ...rest) => {
      const settings =
        typeof languageVersion === "object"
          ? [languageVersion.languageVersion, languageVersion.impliedNodeFormat]
          : [languageVersion];
      const key = [
        fileName,
        ...settings,
        compilerOptions.jsx,
        compilerOptions.moduleDetection,
        compilerOptions.alwaysStrict,
      ].join("\0");
      let sourceFile = sourceFiles.get(key);
      if (!sourceFile) {
        sourceFile = readSourceFile(fileName, languageVersion, ...rest);
        if (sourceFile) sourceFiles.set(key, sourceFile);
      }
      return sourceFile;
    };
    const program = ts.createProgram(
      [...files].map((file) => NodePath.resolve(options.cwd, file)),
      compilerOptions,
      host,
    );
    const checker = program.getTypeChecker();
    for (const filePath of files) {
      const source = program.getSourceFile(NodePath.resolve(options.cwd, filePath));
      const module = source && checker.getSymbolAtLocation(source);
      if (!source || !module) continue;
      // Resolving an Effect schema's type is the expensive step, so only the
      // exports Knip flagged are checked, not every export of the file.
      const flagged = new Set(
        categories.flatMap((category) =>
          Object.values(options.issues[category][filePath] ?? {}).flatMap(
            (issue) => issue.symbols?.map(({ symbol }) => symbol) ?? [issue.symbol],
          ),
        ),
      );
      const schemas = new Set(
        checker
          .getExportsOfModule(module)
          .filter((symbol) => flagged.has(symbol.name))
          .flatMap((symbol) => {
            const exported =
              symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
            const target =
              exported.flags & ts.SymbolFlags.Value
                ? exported
                : checker.resolveName(symbol.name, source, ts.SymbolFlags.Value, false);
            if (!target) return [];
            const type = checker.getTypeOfSymbolAtLocation(
              target,
              target.valueDeclaration ?? source,
            );
            const marker = type.getProperty(schemaTypeId);
            if (!marker) return [];
            const markerType = checker.getTypeOfSymbolAtLocation(marker, source);
            return markerType.isStringLiteral() && markerType.value === schemaTypeId
              ? [symbol.name]
              : [];
          }),
      );
      for (const category of categories) {
        const issues = options.issues[category][filePath];
        if (!issues) continue;
        for (const [key, issue] of Object.entries(issues)) {
          const symbols = issue.symbols ?? [{ symbol: issue.symbol }];
          if (symbols.length > 0 && symbols.every(({ symbol }) => schemas.has(symbol))) {
            delete issues[key];
            options.counters[category]--;
          }
        }
        if (Object.keys(issues).length === 0) delete options.issues[category][filePath];
      }
    }
  }
  return options;
};

export default preprocess;
