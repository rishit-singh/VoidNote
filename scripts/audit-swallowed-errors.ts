import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const sourceRoots = ["src", "scripts", "tests"];
const rootFiles = ["worker.ts", "recording-workflow.ts"];
const reportedNames = /^(?:report|reportDiagnostic|log|logger|capture|track|console)$/i;

type Candidate = {
  file: string;
  line: number;
  kind: "catch-clause" | "promise-catch";
  reason: string;
};

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") {
          return [];
        }
        return sourceFiles(entryPath);
      }
      return /\.(?:ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts") ? [entryPath] : [];
    }),
  );
  return nested.flat();
}

function hasFailureHandling(node: ts.Node): boolean {
  let handled = false;
  const inspect = (current: ts.Node) => {
    if (ts.isThrowStatement(current)) {
      handled = true;
      return;
    }
    if (
      ts.isCallExpression(current) &&
      ts.isIdentifier(current.expression) &&
      reportedNames.test(current.expression.text)
    ) {
      handled = true;
      return;
    }
    if (
      ts.isCallExpression(current) &&
      ts.isPropertyAccessExpression(current.expression) &&
      reportedNames.test(current.expression.name.text)
    ) {
      handled = true;
      return;
    }
    ts.forEachChild(current, inspect);
  };
  inspect(node);
  return handled;
}

function isPromiseCatch(node: ts.Node): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "catch"
  );
}

function addCandidate(
  candidates: Candidate[],
  source: ts.SourceFile,
  node: ts.Node,
  kind: Candidate["kind"],
  body: ts.Node,
) {
  if (hasFailureHandling(body)) {
    return;
  }
  const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
  candidates.push({
    file: path.relative(root, source.fileName),
    line: line + 1,
    kind,
    reason:
      "No syntactic rethrow or recognizable reporting call; review ownership and intentional fallback.",
  });
}

function inspectSource(source: ts.SourceFile): Candidate[] {
  const candidates: Candidate[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCatchClause(node)) {
      addCandidate(candidates, source, node, "catch-clause", node.block);
    } else if (isPromiseCatch(node)) {
      const handler = node.arguments[0];
      if (handler && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler))) {
        addCandidate(candidates, source, node, "promise-catch", handler.body);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return candidates;
}

async function main() {
  const files = (
    await Promise.all(sourceRoots.map((directory) => sourceFiles(path.join(root, directory))))
  ).flat();
  files.push(...rootFiles.map((file) => path.join(root, file)));
  const candidates: Candidate[] = [];
  for (const file of files) {
    const text = await readFile(file, "utf8");
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    candidates.push(...inspectSource(source));
  }
  candidates.sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line);
  console.log(JSON.stringify({ candidates, count: candidates.length }, null, 2));
}

await main();
