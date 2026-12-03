import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  type BoundaryRule,
  type DependencyKind,
  legacyBoundaries,
  moduleBoundaries,
} from "./module-boundary-policy";

const root = fileURLToPath(new URL("../", import.meta.url));
const canonicalFileName = ts.sys.useCaseSensitiveFileNames
  ? (file: string) => file
  : (file: string) => file.toLowerCase();

type Dependency = {
  from: string;
  to: string;
  kind: DependencyKind;
  line: number;
  specifier: string;
};

type Violation = {
  rule: BoundaryRule;
  dependency: Dependency;
  fix: string;
};

function projectPath(file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

function compilerOptions(): ts.CompilerOptions {
  const diagnostics: ts.Diagnostic[] = [];
  const config = ts.getParsedCommandLineOfConfigFile(
    path.join(root, "tsconfig.json"),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    },
  );
  diagnostics.push(...(config?.errors ?? []));
  if (!config || diagnostics.length) {
    throw new Error(ts.formatDiagnostics(diagnostics, ts.createCompilerHost({})));
  }
  return config.options;
}

function sourceFiles(): Map<string, string> {
  // Visit the actual application, Worker, tool and test sources, independently of
  // which TypeScript project type-checks a file. Generated and vendor files stay out.
  const files = ts.sys.readDirectory(
    root,
    [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
    ["**/node_modules/**"],
    ["src/**/*", "scripts/**/*", "tests/**/*", "*.ts", "*.js", "*.mjs"],
  );
  return new Map(
    files.filter((file) => !/\.d\.[cm]?ts$/.test(file)).map((file) => [projectPath(file), file]),
  );
}

function isRuntime(kind: DependencyKind): boolean {
  return kind !== "type" && kind !== "type re-export";
}

function readDependencies(
  files: ReadonlyMap<string, string>,
  options: ts.CompilerOptions,
): Dependency[] {
  const dependencies: Dependency[] = [];
  const cache = ts.createModuleResolutionCache(root, canonicalFileName, options);
  const canonicalPaths = new Map([...files.keys()].map((file) => [canonicalFileName(file), file]));

  for (const [from, filename] of files) {
    const text = ts.sys.readFile(filename);
    if (text === undefined) {
      throw new Error(`Cannot read ${from}`);
    }
    const source = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest, true);

    function record(specifier: ts.Node | undefined, kind: DependencyKind, requireMode = false) {
      while (
        specifier &&
        (ts.isParenthesizedExpression(specifier) ||
          ts.isAsExpression(specifier) ||
          ts.isTypeAssertionExpression(specifier) ||
          ts.isSatisfiesExpression(specifier) ||
          ts.isNonNullExpression(specifier))
      ) {
        specifier = specifier.expression;
      }
      if (!specifier || !ts.isStringLiteralLike(specifier)) {
        return;
      }
      const resolution = ts.resolveModuleName(
        specifier.text,
        filename,
        options,
        ts.sys,
        cache,
        undefined,
        requireMode
          ? ts.ModuleKind.CommonJS
          : ts.getModeForUsageLocation(source, specifier, options),
      );
      if (!resolution.resolvedModule) {
        return;
      }
      const resolved = projectPath(resolution.resolvedModule.resolvedFileName);
      const to = canonicalPaths.get(canonicalFileName(resolved));
      if (to) {
        dependencies.push({
          from,
          to,
          kind,
          line: source.getLineAndCharacterOfPosition(specifier.getStart(source)).line + 1,
          specifier: specifier.text,
        });
      }
    }

    function visit(node: ts.Node) {
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        const bindings = clause?.namedBindings;
        const onlyTypes =
          clause?.isTypeOnly ||
          (!options.verbatimModuleSyntax &&
            !clause?.name &&
            bindings &&
            ts.isNamedImports(bindings) &&
            bindings.elements.length > 0 &&
            bindings.elements.every((element) => element.isTypeOnly));
        record(node.moduleSpecifier, onlyTypes ? "type" : "import");
      } else if (ts.isExportDeclaration(node)) {
        const clause = node.exportClause;
        const onlyTypes =
          node.isTypeOnly ||
          (!options.verbatimModuleSyntax &&
            clause &&
            ts.isNamedExports(clause) &&
            clause.elements.length > 0 &&
            clause.elements.every((element) => element.isTypeOnly));
        record(node.moduleSpecifier, onlyTypes ? "type re-export" : "re-export");
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        record(node.argument.literal, "type");
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference)
      ) {
        record(node.moduleReference.expression, node.isTypeOnly ? "type" : "import", true);
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword
      ) {
        record(node.arguments[0], "dynamic import");
      }
      ts.forEachChild(node, visit);
    }

    visit(source);
  }
  return dependencies;
}

function visibilityViolations(dependencies: readonly Dependency[]): Violation[] {
  const violations: Violation[] = [];
  const boundaries = [...moduleBoundaries].sort(
    (left, right) => right.root.length - left.root.length,
  );

  for (const dependency of dependencies) {
    const boundary = boundaries.find(({ root }) => dependency.to.startsWith(`${root}/`));
    if (!boundary) {
      continue;
    }
    const importer = boundaries.find(({ root }) => dependency.from.startsWith(`${root}/`));
    if (importer !== boundary) {
      if (!boundary.publicFiles.some((file) => dependency.to === `${boundary.root}/${file}`)) {
        violations.push({
          rule: "private-import",
          dependency,
          fix: `Use a declared public entry point: ${boundary.publicFiles
            .map((file) => `${boundary.root}/${file}`)
            .join(", ")}.`,
        });
      }
    } else if (
      dependency.to.endsWith("/index.ts") &&
      dependency.from.startsWith(`${path.posix.dirname(dependency.to)}/`)
    ) {
      violations.push({
        rule: "own-barrel",
        dependency,
        fix: "Import the owning sibling file directly.",
      });
    }
  }
  return violations;
}

// Tarjan's strongly connected components report every directed edge in a cycle,
// so adding an edge to an already cyclic component still trips the ratchet.
function runtimeComponents(
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, number> {
  const stack: string[] = [];
  const active = new Set<string>();
  const order = new Map<string, number>();
  const component = new Map<string, number>();
  let nextComponent = 0;

  function visit(file: string): number {
    const entered = order.size;
    order.set(file, entered);
    stack.push(file);
    active.add(file);
    let lowest = entered;

    for (const target of adjacency.get(file) ?? []) {
      const seen = order.get(target);
      if (seen === undefined) {
        lowest = Math.min(lowest, visit(target));
      } else if (active.has(target)) {
        lowest = Math.min(lowest, seen);
      }
    }

    if (lowest === entered) {
      for (let member = stack.pop(); member !== undefined; member = stack.pop()) {
        active.delete(member);
        component.set(member, nextComponent);
        if (member === file) {
          break;
        }
      }
      nextComponent++;
    }
    return lowest;
  }

  for (const file of adjacency.keys()) {
    if (!order.has(file)) {
      visit(file);
    }
  }
  return component;
}

function runtimeCycleViolations(dependencies: readonly Dependency[]): Violation[] {
  // Explicit type-only edges still obey visibility. Erased edges cannot create a
  // runtime cycle. Keep literal dynamic imports: they can load a dependency at runtime.
  const runtime = dependencies.filter(({ kind }) => isRuntime(kind));
  const adjacency = new Map<string, Set<string>>();
  for (const { from, to } of runtime) {
    const targets = adjacency.get(from) ?? new Set<string>();
    targets.add(to);
    adjacency.set(from, targets);
  }
  const components = runtimeComponents(adjacency);

  function returnPath({ from, to }: Dependency): string[] {
    const component = components.get(from);
    const visited = new Set<string>();

    function find(file: string): string[] | undefined {
      if (file === from) {
        return [file];
      }
      visited.add(file);
      for (const target of adjacency.get(file) ?? []) {
        if (!visited.has(target) && components.get(target) === component) {
          const tail = find(target);
          if (tail) {
            return [file, ...tail];
          }
        }
      }
      return undefined;
    }

    const cycle = find(to);
    if (!cycle) {
      throw new Error(`No return path from ${to} to ${from} in its runtime component`);
    }
    return cycle;
  }

  return runtime
    .filter(({ from, to }) => components.get(from) === components.get(to))
    .map((dependency) => ({
      rule: "runtime-cycle",
      dependency,
      fix: `Cycle: ${dependency.from} -> ${returnPath(dependency).join(" -> ")}. Break this loop; use a type-only import when it needs no runtime value.`,
    }));
}

function edgeKey(rule: BoundaryRule, kind: DependencyKind, from: string, to: string): string {
  return `${rule} | ${kind} | ${from} -> ${to}`;
}

function main() {
  const files = sourceFiles();
  for (const boundary of moduleBoundaries) {
    for (const entry of boundary.publicFiles) {
      const file = `${boundary.root}/${entry}`;
      if (!files.has(file)) {
        throw new Error(`Declared public entry point does not exist: ${file}`);
      }
    }
  }

  const dependencies = readDependencies(files, compilerOptions());
  const violations = new Map<string, Violation>();
  for (const violation of [
    ...visibilityViolations(dependencies),
    ...runtimeCycleViolations(dependencies),
  ]) {
    const { dependency, rule } = violation;
    const key = edgeKey(rule, dependency.kind, dependency.from, dependency.to);
    if (!violations.has(key)) {
      violations.set(key, violation);
    }
  }
  const legacy = new Set<string>();
  let failures = 0;
  for (const group of legacyBoundaries) {
    for (const [from, to, kind = "import"] of group.edges) {
      const key = edgeKey(group.rule, kind, from, to);
      if (legacy.has(key) || !violations.has(key)) {
        const issue = legacy.has(key) ? "Duplicate" : "Stale";
        console.error(
          `${issue} legacy boundary: ${key}. Remove it from scripts/module-boundary-policy.ts (${group.owner}: ${group.removeWhen}).`,
        );
        failures++;
      }
      legacy.add(key);
    }
  }
  for (const [key, { rule, dependency, fix }] of violations) {
    if (legacy.has(key)) {
      continue;
    }
    console.error(
      `${dependency.from}:${dependency.line} [${rule}] ${dependency.kind} "${dependency.specifier}" resolves to ${dependency.to}. ${fix}`,
    );
    failures++;
  }

  if (failures) {
    process.exitCode = 1;
  } else {
    console.log(
      `Module boundaries passed (${files.size} files, ${moduleBoundaries.length} declared modules, ${legacy.size} legacy edges).`,
    );
  }
}

main();
