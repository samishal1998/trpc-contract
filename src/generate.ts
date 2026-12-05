import ts from 'typescript';

/**
 * Contract generator: scan an existing tRPC router source file with the
 * TypeScript compiler API and emit a `defineContract(...)` module for it.
 *
 * - Detects each procedure's kind (`query` / `mutation` / `subscription`)
 *   and its `.input(...)` / `.output(...)` schema expressions.
 * - Detects which schema library each expression comes from (zod,
 *   Standard Schema, unknown) via the type checker.
 * - `flatten: false` (default): schema expressions are copied verbatim and
 *   the imports they need are re-emitted. Schemas declared *locally in the
 *   router file* are always inlined — the contract must never import the
 *   router.
 * - `flatten: true`: identifiers that resolve to `const` schema
 *   declarations in project source are recursively inlined, so the
 *   generated contract depends only on node_modules imports (`z`, helper
 *   packages). Functions, classes, enums, and type-only references cannot
 *   be inlined textually and are kept as imports with a warning.
 *
 * Built on the stable `typescript` compiler API. tsgo (typescript-go) does
 * not yet expose a stable public AST API, but the generated file can be
 * type-checked with either compiler.
 */

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type SchemaLib = 'zod' | 'standard-schema' | 'unknown' | 'none';

export interface GenerateOptions {
  /** Path to the router source file. */
  file: string;
  /** Name of the exported router variable. Default: every router found. */
  routerName?: string;
  /** Inline project-source schema declarations instead of importing them. */
  flatten?: boolean;
  /** Explicit tsconfig path. Default: nearest tsconfig.json above `file`. */
  tsconfigPath?: string;
  /** Import specifier for `defineContract`. Default: 'trpc-contract'. */
  packageName?: string;
  /**
   * Flatten-mode allow list: module-specifier patterns whose imports are
   * KEPT as imports instead of being inlined — e.g. generated model schemas
   * (`@prisma/client`, `~/generated/*`, a shared `@acme/db` package).
   * Exact match or a trailing `*` wildcard (`@prisma/*`). node_modules
   * imports are always kept regardless of this list.
   */
  allowImports?: string[];
}

export interface ProcedureReport {
  /** Dot path of the procedure inside the router, e.g. `nested.deep`. */
  path: string;
  kind: 'query' | 'mutation' | 'subscription';
  inputLib: SchemaLib;
  outputLib: SchemaLib;
  notes: string[];
}

export interface GenerateResult {
  /** The generated contract module source. */
  code: string;
  warnings: string[];
  procedures: ProcedureReport[];
}

// ---------------------------------------------------------------------------
// Internal model
// ---------------------------------------------------------------------------

const TERMINALS = new Set(['query', 'mutation', 'subscription']);

type ProcedureNode = {
  kind: 'procedure';
  type: 'query' | 'mutation' | 'subscription';
  inputExpr?: ts.Expression;
  outputExpr?: ts.Expression;
  resolverExpr?: ts.Expression;
  notes: string[];
};
type RouterNode = {
  kind: 'router';
  entries: Map<string, ContractNode>;
  notes: string[];
};
type TodoNode = { kind: 'todo'; notes: string[] };
type ContractNode = ProcedureNode | RouterNode | TodoNode;

type ImportRequest = {
  module: string;
  /** named import: exported name (may differ from local); default/namespace use markers. */
  name: string;
  local: string;
  form: 'named' | 'default' | 'namespace';
  typeOnly: boolean;
};

type Ctx = {
  checker: ts.TypeChecker;
  flatten: boolean;
  allow: string[];
  routerFile: ts.SourceFile;
  imports: Map<string, ImportRequest>;
  warnings: string[];
  stack: ts.Symbol[];
};

function matchesAllowList(module: string, allow: string[]): boolean {
  return allow.some((pattern) =>
    pattern.endsWith('*')
      ? module.startsWith(pattern.slice(0, -1))
      : module === pattern,
  );
}

// ---------------------------------------------------------------------------
// Program setup
// ---------------------------------------------------------------------------

function createProgram(options: GenerateOptions): ts.Program {
  const file = ts.sys.resolvePath(options.file);
  const configPath =
    options.tsconfigPath ??
    ts.findConfigFile(file, ts.sys.fileExists, 'tsconfig.json');
  if (configPath) {
    const parsed = ts.getParsedCommandLineOfConfigFile(configPath, undefined, {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (d) => {
        throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n'));
      },
    });
    if (parsed) {
      const rootNames = parsed.fileNames.includes(file)
        ? parsed.fileNames
        : [...parsed.fileNames, file];
      return ts.createProgram(rootNames, { ...parsed.options, noEmit: true });
    }
  }
  return ts.createProgram([file], {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    skipLibCheck: true,
    noEmit: true,
  });
}

// ---------------------------------------------------------------------------
// Router discovery
// ---------------------------------------------------------------------------

function isRouterCall(expr: ts.Expression): expr is ts.CallExpression {
  if (!ts.isCallExpression(expr)) return false;
  const first = expr.arguments[0];
  if (!first || !ts.isObjectLiteralExpression(first)) return false;
  const callee = expr.expression.getText();
  return /router/i.test(callee);
}

function findRouters(
  sf: ts.SourceFile,
): { name: string; literal: ts.ObjectLiteralExpression }[] {
  const found: { name: string; literal: ts.ObjectLiteralExpression }[] = [];
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
      if (isRouterCall(decl.initializer)) {
        const literal = decl.initializer.arguments[0];
        if (literal && ts.isObjectLiteralExpression(literal)) {
          found.push({ name: decl.name.text, literal });
        }
      }
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Procedure-chain analysis
// ---------------------------------------------------------------------------

function analyzeChain(
  expr: ts.Expression,
  notes: string[],
  checker: ts.TypeChecker,
): ProcedureNode | null {
  let kind: ProcedureNode['type'] | undefined;
  let inputExpr: ts.Expression | undefined;
  let outputExpr: ts.Expression | undefined;
  let resolverExpr: ts.Expression | undefined;
  let cur: ts.Expression = expr;
  let base: string | undefined;
  const seen = new Set<ts.Node>();
  for (;;) {
    while (
      ts.isCallExpression(cur) &&
      ts.isPropertyAccessExpression(cur.expression)
    ) {
      const name = cur.expression.name.text;
      const arg = cur.arguments[0];
      if (TERMINALS.has(name) && !kind) {
        kind = name as ProcedureNode['type'];
        resolverExpr = arg;
      } else if (name === 'input' && arg) {
        if (inputExpr)
          notes.push(
            'TODO: multiple .input() calls — tRPC merges them, but only the innermost is used here; merge manually',
          );
        inputExpr = arg;
        if (base) notes.push(`input inherited from base procedure '${base}'`);
      } else if (name === 'output' && arg) {
        if (outputExpr)
          notes.push('multiple .output() calls; using the innermost');
        outputExpr = arg;
        if (base) notes.push(`output inherited from base procedure '${base}'`);
      }
      cur = cur.expression.expression;
    }
    // `withOrg.output(...).query(...)` — follow `withOrg` to its declaration
    // so `.input()`/`.output()` set on a reusable base are not dropped.
    // (`p.withOrg` via a namespace import too; `t.procedure` stops here
    // because its declaration is a property, not a variable.)
    const ref = ts.isIdentifier(cur)
      ? cur
      : ts.isPropertyAccessExpression(cur)
        ? cur.name
        : undefined;
    if (!ref) break;
    const sym = checker.getSymbolAtLocation(ref);
    const decl = sym && resolveAlias(checker, sym).valueDeclaration;
    if (
      !decl ||
      !ts.isVariableDeclaration(decl) ||
      !decl.initializer ||
      seen.has(decl)
    ) {
      break;
    }
    seen.add(decl);
    base = cur.getText();
    cur = decl.initializer;
  }
  if (!kind) return null;
  return {
    kind: 'procedure',
    type: kind,
    inputExpr,
    outputExpr,
    resolverExpr,
    notes,
  };
}

function resolveAlias(checker: ts.TypeChecker, sym: ts.Symbol): ts.Symbol {
  return sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym;
}

function buildRouterNode(
  literal: ts.ObjectLiteralExpression,
  ctx: Ctx,
): RouterNode {
  const node: RouterNode = { kind: 'router', entries: new Map(), notes: [] };
  for (const prop of literal.properties) {
    if (ts.isSpreadAssignment(prop)) {
      node.notes.push(
        `TODO: spread '...${prop.expression.getText()}' not expanded — merge its contract manually`,
      );
      continue;
    }
    if (!ts.isPropertyAssignment(prop) || !prop.name) continue;
    const key = ts.isIdentifier(prop.name)
      ? prop.name.text
      : ts.isStringLiteral(prop.name)
        ? prop.name.text
        : prop.name.getText();
    node.entries.set(key, buildEntry(prop.initializer, ctx));
  }
  return node;
}

function buildEntry(value: ts.Expression, ctx: Ctx): ContractNode {
  const notes: string[] = [];
  const proc = analyzeChain(value, notes, ctx.checker);
  if (proc) return proc;
  if (isRouterCall(value)) {
    const lit = value.arguments[0];
    if (lit && ts.isObjectLiteralExpression(lit))
      return buildRouterNode(lit, ctx);
  }
  if (ts.isObjectLiteralExpression(value)) return buildRouterNode(value, ctx);
  if (ts.isIdentifier(value) || ts.isPropertyAccessExpression(value)) {
    const sym = ctx.checker.getSymbolAtLocation(
      ts.isIdentifier(value) ? value : value.name,
    );
    const target = sym && resolveAlias(ctx.checker, sym);
    const decl = target?.valueDeclaration;
    if (
      decl &&
      ts.isVariableDeclaration(decl) &&
      decl.initializer &&
      isRouterCall(decl.initializer)
    ) {
      const lit = decl.initializer.arguments[0];
      if (lit && ts.isObjectLiteralExpression(lit))
        return buildRouterNode(lit, ctx);
    }
    return {
      kind: 'todo',
      notes: [`TODO: could not resolve sub-router '${value.getText()}'`],
    };
  }
  return {
    kind: 'todo',
    notes: [
      `TODO: could not interpret entry '${value.getText().slice(0, 60)}'`,
    ],
  };
}

// ---------------------------------------------------------------------------
// Schema-library detection
// ---------------------------------------------------------------------------

function detectSchemaLib(
  checker: ts.TypeChecker,
  expr: ts.Expression,
): SchemaLib {
  const type = checker.getTypeAtLocation(expr);
  const sym = type.aliasSymbol ?? type.getSymbol();
  const declFile = sym?.declarations?.[0]?.getSourceFile().fileName ?? '';
  if (/node_modules\/zod\//.test(declFile)) return 'zod';
  if (type.getProperty('~standard')) return 'standard-schema';
  if (type.getProperty('safeParse') && type.getProperty('parse')) return 'zod';
  return 'unknown';
}

// ---------------------------------------------------------------------------
// Expression rendering (verbatim copy + import collection, or flattening)
// ---------------------------------------------------------------------------

function importRequestFor(sym: ts.Symbol): ImportRequest | null {
  for (const decl of sym.declarations ?? []) {
    if (ts.isImportSpecifier(decl)) {
      const importDecl = decl.parent.parent.parent;
      const module = (importDecl.moduleSpecifier as ts.StringLiteral).text;
      return {
        module,
        name: (decl.propertyName ?? decl.name).text,
        local: decl.name.text,
        form: 'named',
        typeOnly: decl.isTypeOnly || decl.parent.parent.isTypeOnly,
      };
    }
    if (ts.isImportClause(decl) && decl.name) {
      const module = (decl.parent.moduleSpecifier as ts.StringLiteral).text;
      return {
        module,
        name: 'default',
        local: decl.name.text,
        form: 'default',
        typeOnly: decl.isTypeOnly,
      };
    }
    if (ts.isNamespaceImport(decl)) {
      const module = (decl.parent.parent.moduleSpecifier as ts.StringLiteral)
        .text;
      return {
        module,
        name: '*',
        local: decl.name.text,
        form: 'namespace',
        typeOnly: false,
      };
    }
  }
  return null;
}

function addImport(ctx: Ctx, req: ImportRequest): void {
  const key = `${req.module} ${req.form} ${req.name} ${req.local}`;
  const existing = ctx.imports.get(key);
  if (existing) {
    // A value import subsumes a type-only one.
    if (existing.typeOnly && !req.typeOnly) existing.typeOnly = false;
    return;
  }
  ctx.imports.set(key, { ...req });
}

function isInNodeModules(decl: ts.Declaration): boolean {
  const file = decl.getSourceFile();
  return file.fileName.includes('/node_modules/') || file.isDeclarationFile;
}

type Replacement = { start: number; end: number; text: string };

/** Free identifier references inside `expr` (value + type positions). */
function collectFreeIdentifiers(
  expr: ts.Node,
): { id: ts.Identifier; isType: boolean; shorthand: boolean }[] {
  const out: { id: ts.Identifier; isType: boolean; shorthand: boolean }[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      // `x.foo` — skip `foo`
      if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
        // still visit nothing; the expression side is visited separately
      } else if (ts.isPropertyAssignment(parent) && parent.name === node) {
        // `{ foo: ... }` — skip the key
      } else if (ts.isQualifiedName(parent) && parent.right === node) {
        // `Ns.Type` — skip the right side
      } else if (
        ts.isShorthandPropertyAssignment(parent) &&
        parent.name === node
      ) {
        out.push({ id: node, isType: false, shorthand: true });
      } else {
        const isType =
          ts.isTypeReferenceNode(parent) ||
          ts.isQualifiedName(parent) ||
          ts.isTypeQueryNode(parent);
        out.push({ id: node, isType, shorthand: false });
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(expr, visit);
  if (ts.isIdentifier(expr))
    out.push({ id: expr, isType: false, shorthand: false });
  return out;
}

/**
 * Render a top-level schema expression. One that lives outside the router
 * file (an `.input()` on a base procedure in `./trpc`) is rendered in flatten
 * mode: its imports are relative to *that* file and its locals are not
 * importable, so inlining project source is the only output that compiles.
 */
function renderSchema(expr: ts.Expression, ctx: Ctx): string {
  return expr.getSourceFile() === ctx.routerFile
    ? renderExpr(expr, ctx)
    : renderExpr(expr, { ...ctx, flatten: true });
}

function renderExpr(expr: ts.Expression, ctx: Ctx, depth = 0): string {
  const sf = expr.getSourceFile();
  const start = expr.getStart(sf);
  let text = expr.getText(sf);
  if (depth > 20) {
    ctx.warnings.push('flatten depth limit reached; leaving expression as-is');
    return text;
  }

  const replacements: Replacement[] = [];
  for (const { id, isType, shorthand } of collectFreeIdentifiers(expr)) {
    const symRaw = shorthand
      ? ctx.checker.getShorthandAssignmentValueSymbol(id.parent)
      : ctx.checker.getSymbolAtLocation(id);
    if (!symRaw) continue;
    const sym = resolveAlias(ctx.checker, symRaw);
    // Skip globals and anything declared inside the expression itself.
    const decl = sym.valueDeclaration ?? sym.declarations?.[0];
    if (!decl) continue;
    if (
      decl.getSourceFile() === sf &&
      decl.pos >= expr.pos &&
      decl.end <= expr.end
    ) {
      continue; // bound within the expression (arrow params etc.)
    }

    const imported = importRequestFor(symRaw);
    const rep = resolveReference(
      { id, isType, shorthand, sym, decl, imported },
      ctx,
      depth,
    );
    if (rep !== null) {
      replacements.push({
        start: id.getStart(sf) - start,
        end: id.getEnd() - start,
        text: shorthand ? `${id.text}: ${rep}` : rep,
      });
    }
  }

  replacements.sort((a, b) => b.start - a.start);
  for (const r of replacements) {
    text = text.slice(0, r.start) + r.text + text.slice(r.end);
  }
  return text;
}

/**
 * Decide what to do with one free identifier. Returns replacement text to
 * splice, or null to keep the identifier (an import may have been recorded).
 */
function resolveReference(
  ref: {
    id: ts.Identifier;
    isType: boolean;
    shorthand: boolean;
    sym: ts.Symbol;
    decl: ts.Declaration;
    imported: ImportRequest | null;
  },
  ctx: Ctx,
  depth: number,
): string | null {
  const { id, isType, sym, decl, imported } = ref;

  // Type-only references are never flattened textually; keep as type imports.
  if (isType) {
    if (imported) {
      addImport(ctx, { ...imported, typeOnly: true });
    } else if (!isInNodeModules(decl)) {
      ctx.warnings.push(
        `type '${id.text}' is declared in ${rel(decl)} — export it from a shared module or the contract will not compile`,
      );
    }
    return null;
  }

  if (imported) {
    const allowListed = matchesAllowList(imported.module, ctx.allow);
    if (!ctx.flatten || isInNodeModules(decl) || allowListed) {
      addImport(ctx, imported);
      if (
        !ctx.flatten &&
        !isInNodeModules(decl) &&
        imported.module.startsWith('.')
      ) {
        ctx.warnings.push(
          `relative import '${imported.module}' copied as-is — adjust the path if the contract file lives in a different directory (or use --flatten)`,
        );
      }
      return null;
    }
    // flatten: try to inline the imported declaration.
    const inlined = inlineDeclaration(id, sym, decl, ctx, depth);
    if (inlined !== null) return inlined;
    if (
      imported.module.startsWith('.') &&
      id.getSourceFile() !== ctx.routerFile
    ) {
      ctx.warnings.push(
        `relative import '${imported.module}' (from ${rel(id)}, not the router file) kept as-is — fix the path relative to the contract file`,
      );
    }
    return keepImport(imported, ctx);
  }

  // Globals and ambient declarations (Number, Date, lib.d.ts) — leave alone.
  if (isInNodeModules(decl)) return null;

  // Not imported: declared locally in the file the expression lives in.
  // The contract must never import the router file, so always inline.
  if (decl.getSourceFile() === ctx.routerFile || ctx.flatten) {
    const inlined = inlineDeclaration(id, sym, decl, ctx, depth);
    if (inlined !== null) return inlined;
    if (decl.getSourceFile() === ctx.routerFile) {
      ctx.warnings.push(
        `'${id.text}' is a local ${ts.SyntaxKind[decl.kind]} in the router file and cannot be inlined — move it to a shared module`,
      );
    }
  }
  return null;
}

function keepImport(imported: ImportRequest, ctx: Ctx): null {
  addImport(ctx, imported);
  return null;
}

function inlineDeclaration(
  id: ts.Identifier,
  sym: ts.Symbol,
  decl: ts.Declaration,
  ctx: Ctx,
  depth: number,
): string | null {
  if (!ts.isVariableDeclaration(decl) || !decl.initializer) {
    ctx.warnings.push(
      `cannot flatten '${id.text}' (${ts.SyntaxKind[decl.kind]} in ${rel(decl)}) — kept as a reference`,
    );
    return null;
  }
  if (ctx.stack.includes(sym)) {
    ctx.warnings.push(
      `circular reference through '${id.text}' — kept as a reference`,
    );
    return null;
  }
  ctx.stack.push(sym);
  const text = renderExpr(decl.initializer, ctx, depth + 1);
  ctx.stack.pop();
  return text;
}

function rel(decl: ts.Node): string {
  return decl.getSourceFile().fileName.split('/').slice(-2).join('/');
}

// ---------------------------------------------------------------------------
// Missing-output inference
// ---------------------------------------------------------------------------

function inferredReturnTypeText(
  checker: ts.TypeChecker,
  resolver: ts.Expression | undefined,
  kind: ProcedureNode['type'],
): string | null {
  if (!resolver) return null;
  const type = checker.getTypeAtLocation(resolver);
  const sig = type.getCallSignatures()[0];
  if (!sig) return null;
  let ret = sig.getReturnType();
  const awaited = checker.getAwaitedType(ret);
  if (awaited) ret = awaited;
  if (kind === 'subscription') {
    // AsyncGenerator<Event, ...> / AsyncIterable<Event> — surface the event type.
    const args = (ret as ts.TypeReference).typeArguments;
    if (args?.[0]) ret = args[0];
  }
  const text = checker.typeToString(
    ret,
    undefined,
    ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.InTypeAlias,
  );
  return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}

// ---------------------------------------------------------------------------
// Printing
// ---------------------------------------------------------------------------

function indentBlock(text: string, indent: string): string {
  return text
    .split('\n')
    .map((line, i) => (i === 0 ? line : indent + line))
    .join('\n');
}

function printNode(
  key: string | null,
  node: ContractNode,
  ctx: Ctx,
  path: string[],
  reports: ProcedureReport[],
  indent: string,
): string {
  const pad = indent;
  const open = key
    ? `${pad}${JSON.stringify(key).replace(/^"([A-Za-z_$][\w$]*)"$/, '$1')}: {`
    : `${pad}{`;
  if (node.kind === 'todo') {
    return node.notes.map((n) => `${pad}// ${n}`).join('\n');
  }
  if (node.kind === 'router') {
    const lines: string[] = [...node.notes.map((n) => `${pad}// ${n}`), open];
    for (const [k, child] of node.entries) {
      lines.push(printNode(k, child, ctx, [...path, k], reports, `${pad}  `));
    }
    lines.push(`${pad}},`);
    return lines.join('\n');
  }

  const notes = [...node.notes];
  const inputLib: SchemaLib = node.inputExpr
    ? detectSchemaLib(ctx.checker, node.inputExpr)
    : 'none';
  const outputLib: SchemaLib = node.outputExpr
    ? detectSchemaLib(ctx.checker, node.outputExpr)
    : 'none';

  let inputText: string;
  if (node.inputExpr) {
    inputText = renderSchema(node.inputExpr, ctx);
    if (inputLib !== 'zod') {
      notes.push(
        `input schema detected as '${inputLib}' — trpc-contract types expect zod; cast added, replace with a zod schema`,
      );
      inputText = `(${inputText}) as unknown as z.ZodType`;
    }
  } else {
    inputText = 'z.void()';
  }

  let outputText: string;
  if (node.outputExpr) {
    outputText = renderSchema(node.outputExpr, ctx);
    if (outputLib !== 'zod') {
      notes.push(
        `output schema detected as '${outputLib}' — trpc-contract types expect zod; cast added, replace with a zod schema`,
      );
      outputText = `(${outputText}) as unknown as z.ZodType`;
    }
    if (node.type === 'subscription') {
      notes.push(
        `subscription had an explicit .output(); the contract's output must be the PER-EVENT shape — verify`,
      );
    }
  } else if (node.type === 'subscription') {
    const inferred = inferredReturnTypeText(
      ctx.checker,
      node.resolverExpr,
      node.type,
    );
    outputText = 'z.unknown()';
    notes.push(
      `TODO: write the per-event schema${inferred ? ` — resolver yields: ${inferred}` : ''}`,
    );
  } else {
    const inferred = inferredReturnTypeText(
      ctx.checker,
      node.resolverExpr,
      node.type,
    );
    outputText = 'z.unknown()';
    notes.push(
      `TODO: no .output() on the procedure${inferred ? ` — handler returns: ${inferred}` : ''}`,
    );
  }

  reports.push({
    path: path.join('.'),
    kind: node.type,
    inputLib,
    outputLib,
    notes,
  });

  const lines = [
    ...notes.map((n) => `${pad}// ${n}`),
    open,
    `${pad}  type: '${node.type}',`,
    `${pad}  input: ${indentBlock(inputText, `${pad}  `)},`,
    `${pad}  output: ${indentBlock(outputText, `${pad}  `)},`,
    `${pad}},`,
  ];
  return lines.join('\n');
}

function printImports(ctx: Ctx, packageName: string): string {
  const byModule = new Map<string, ImportRequest[]>();
  for (const req of ctx.imports.values()) {
    const list = byModule.get(req.module) ?? [];
    list.push(req);
    byModule.set(req.module, list);
  }
  const lines: string[] = [`import { defineContract } from '${packageName}';`];
  if (!byModule.has('zod')) byModule.set('zod', []);
  const zodList = byModule.get('zod');
  if (zodList && !zodList.some((r) => r.local === 'z')) {
    zodList.push({
      module: 'zod',
      name: 'z',
      local: 'z',
      form: 'named',
      typeOnly: false,
    });
  }
  for (const [module, reqs] of [...byModule.entries()].sort()) {
    for (const req of reqs.filter((r) => r.form === 'namespace')) {
      lines.push(`import * as ${req.local} from '${module}';`);
    }
    for (const req of reqs.filter((r) => r.form === 'default')) {
      lines.push(
        `import ${req.typeOnly ? 'type ' : ''}${req.local} from '${module}';`,
      );
    }
    const named = reqs.filter((r) => r.form === 'named');
    if (named.length > 0) {
      const parts = named
        .sort((a, b) => a.local.localeCompare(b.local))
        .map((r) => {
          const spec = r.name === r.local ? r.local : `${r.name} as ${r.local}`;
          return r.typeOnly ? `type ${spec}` : spec;
        });
      lines.push(
        `import { ${[...new Set(parts)].join(', ')} } from '${module}';`,
      );
    }
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function generateContractSource(
  options: GenerateOptions,
): GenerateResult {
  const program = createProgram(options);
  // Creating the checker binds every file, which sets the parent pointers
  // that node.getText() / symbol resolution rely on. Do it before any walk.
  const checker = program.getTypeChecker();
  const filePath = ts.sys.resolvePath(options.file);
  const sf = program.getSourceFile(filePath);
  if (!sf) throw new Error(`could not load ${options.file}`);

  const routers = findRouters(sf).filter(
    (r) => !options.routerName || r.name === options.routerName,
  );
  if (routers.length === 0) {
    const all = findRouters(sf).map((r) => r.name);
    throw new Error(
      options.routerName
        ? `router '${options.routerName}' not found in ${options.file}${all.length > 0 ? ` (found: ${all.join(', ')})` : ''}`
        : `no router definitions found in ${options.file}`,
    );
  }

  const ctx: Ctx = {
    checker,
    flatten: options.flatten ?? false,
    allow: options.allowImports ?? [],
    routerFile: sf,
    imports: new Map(),
    warnings: [],
    stack: [],
  };
  const reports: ProcedureReport[] = [];
  const packageName = options.packageName ?? 'trpc-contract';

  const rendered: { name: string; notes: string[]; entryLines: string[] }[] =
    [];
  for (const router of routers) {
    const contractName = /router$/i.test(router.name)
      ? router.name.replace(/router$/i, 'Contract')
      : `${router.name}Contract`;
    const tree = buildRouterNode(router.literal, ctx);
    const entryLines: string[] = [];
    for (const [k, child] of tree.entries) {
      entryLines.push(printNode(k, child, ctx, [k], reports, '  '));
    }
    rendered.push({ name: contractName, notes: tree.notes, entryLines });
  }

  // Rendering is done, so every import local is known — dodge collisions
  // (e.g. a router that already imports an identically-named contract).
  const importLocals = new Set([...ctx.imports.values()].map((r) => r.local));
  const bodies = rendered.map(({ name, notes, entryLines }) => {
    let finalName = name;
    while (importLocals.has(finalName)) {
      finalName = `${finalName}Generated`;
      ctx.warnings.push(
        `contract name '${name}' collides with an import — emitted as '${finalName}'`,
      );
    }
    return [
      ...notes.map((n) => `// ${n}`),
      `export const ${finalName} = defineContract({`,
      ...entryLines,
      '});',
    ].join('\n');
  });

  const header = [
    `// Generated by trpc-contract from ${options.file}`,
    `// mode: ${ctx.flatten ? 'flatten (project-source schemas inlined)' : 'preserve imports'}${ctx.allow.length > 0 ? ` — allow list: ${ctx.allow.join(', ')}` : ''}`,
    '// Review every TODO before adopting this contract as the source of truth.',
  ].join('\n');

  const code = `${header}\n${printImports(ctx, packageName)}\n\n${bodies.join('\n\n')}\n`;
  return { code, warnings: [...new Set(ctx.warnings)], procedures: reports };
}
