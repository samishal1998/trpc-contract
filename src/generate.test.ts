import { unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { afterAll, describe, expect, it } from 'vitest';

import { generateContractSource } from './generate';

const FIXTURE = fileURLToPath(
  new URL('./__fixtures__/basic-router.ts', import.meta.url),
);

describe('generateContractSource (preserve-imports mode)', () => {
  const result = generateContractSource({ file: FIXTURE });

  it('finds every procedure with the right kind', () => {
    const byPath = Object.fromEntries(
      result.procedures.map((p) => [p.path, p]),
    );
    expect(byPath['getThing']?.kind).toBe('query');
    expect(byPath['countThings']?.kind).toBe('query');
    expect(byPath['watch']?.kind).toBe('subscription');
    expect(byPath['nested.deep']?.kind).toBe('mutation');
    expect(byPath['inline.ping']?.kind).toBe('query');
  });

  it('detects schema libraries per procedure', () => {
    const byPath = Object.fromEntries(
      result.procedures.map((p) => [p.path, p]),
    );
    expect(byPath['getThing']?.outputLib).toBe('zod');
    expect(byPath['byCountry']?.inputLib).toBe('standard-schema');
    expect(byPath['countThings']?.outputLib).toBe('none');
  });

  it('keeps imports for shared schemas and warns about relative paths', () => {
    expect(result.code).toContain(
      "import { thingSchema, withPage } from './shared-schemas';",
    );
    expect(result.code).toContain("import { z } from 'zod';");
    expect(result.warnings.join('\n')).toContain(
      "relative import './shared-schemas'",
    );
  });

  it('inlines local non-exported schemas even without --flatten', () => {
    // `localOutput` lives in the router file — the contract must not import it.
    expect(result.code).not.toContain('localOutput');
    expect(result.code).toContain('z.object({ ok: z.boolean() })');
  });

  it('synthesizes z.void() input and TODO z.unknown() output with the inferred type', () => {
    expect(result.code).toContain(
      "ping: {\n      type: 'query',\n      input: z.void(),",
    );
    expect(result.code).toMatch(
      /no \.output\(\) on the procedure — handler returns: .*count/,
    );
    expect(result.code).toMatch(
      /TODO: write the per-event schema — resolver yields: .*tick/,
    );
  });

  it('resolves a sub-router referenced by identifier', () => {
    expect(result.code).toContain('nested: {');
    expect(result.code).toContain('deep: {');
  });

  it('names the contract after the router', () => {
    expect(result.code).toContain(
      'export const appContract = defineContract({',
    );
  });
});

describe('generateContractSource (flatten mode)', () => {
  const result = generateContractSource({
    file: FIXTURE,
    flatten: true,
    allowImports: ['./allowed-models'],
  });

  it('inlines project-source schemas recursively', () => {
    // thingSchema is no longer referenced — its definition is inlined,
    // including the nested nameSchema reference inside it. (withPage, a
    // function, legitimately remains imported — covered below.)
    expect(result.code).not.toContain('thingSchema');
    expect(result.code).toContain('name: z.string().min(1)');
  });

  it('keeps allow-listed imports as imports', () => {
    expect(result.code).toContain(
      "import { userModelSchema } from './allowed-models';",
    );
    expect(result.code).not.toContain('email: z.string().email()');
  });

  it('keeps functions as imports and warns', () => {
    // withPage is a function — cannot be inlined textually.
    expect(result.code).toContain('withPage');
    expect(result.warnings.join('\n')).toContain("cannot flatten 'withPage'");
  });
});

describe('generated contract compiles', () => {
  const genPath = fileURLToPath(
    new URL('./__fixtures__/generated-preserve.gen.ts', import.meta.url),
  );
  afterAll(() => unlinkSync(genPath));

  it('produces a file with no syntax or semantic errors', () => {
    const { code } = generateContractSource({
      file: FIXTURE,
      packageName: '../index',
    });
    // Strip TODO placeholders' unknown-ness from the compile gate? No —
    // z.unknown() is valid zod; the file must compile exactly as generated.
    writeFileSync(genPath, code);
    const program = ts.createProgram([genPath], {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      skipLibCheck: true,
      noEmit: true,
    });
    const diagnostics = ts
      .getPreEmitDiagnostics(program)
      .filter((d) => d.file?.fileName.endsWith('generated-preserve.gen.ts'))
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
    expect(diagnostics).toEqual([]);
  });
});

describe('option handling', () => {
  it('throws a helpful error for an unknown router name', () => {
    expect(() =>
      generateContractSource({ file: FIXTURE, routerName: 'nope' }),
    ).toThrow(/router 'nope' not found.*appRouter/);
  });
});
