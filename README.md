# trpc-contract

Contract-first routers for [tRPC](https://trpc.io) v11 — declare every procedure as data, type-check your server implementation against that declaration, and give clients a fully typed router **without importing any server code**.

```ts
// The contract is the single source of truth — plain data, shared by both sides.
export const thingsContract = defineContract({
  getThing: {
    type: 'query',
    input: z.object({ id: z.string().uuid() }),
    output: z.object({ name: z.string(), createdAt: z.date() }),
  },
});
```

## Why

In plain tRPC, `AppRouter` is `typeof appRouter` — the client's types are a *consequence* of the server implementation, and every client needs a type-only import of server code to see them. That couples client builds to the server's dependency graph and gives you no way to state what the API *should* be, only what it happens to be.

`trpc-contract` inverts the direction:

- **The contract is the source of truth.** Procedures are declared as `{ type, input, output }` data in a shared package.
- **The server proves conformance.** A contract-bound router builder makes missing procedures, extra procedures, wrong query/mutation kinds, and mismatched shapes compile errors — plus a one-line runtime check for what the type system structurally cannot see.
- **The client synthesizes its types from the contract.** `ContractRouter<typeof contract>` is a real tRPC router *type* usable with `createTRPCClient`, `inferRouterInputs`, and `inferRouterOutputs` — zero server imports.

It stays 100% tRPC: your procedures, middleware, context, auth, and adapters are untouched. The contract only describes wire shape; whether a procedure is public, protected, or audited remains a decision at the definition site. If you want a contract-first *framework*, look at [oRPC](https://orpc.dev) or [ts-rest](https://ts-rest.com) — this package is for teams with an existing tRPC codebase who want contracts without migrating.

## Documentation

- **This README:** the why, a quick start, the full guide and the API table.
- **[Recipes and troubleshooting](./docs/recipes.md):** project layout, superjson, TanStack Query, subscriptions, CI gates, and a table of common errors and their fixes.
- **[Changelog](./CHANGELOG.md):** what changed in each release.
- **[Examples](./examples):** complete, tested code, including a client that talks to the server over HTTP without importing it.
- **[`llms.txt`](./llms.txt) / [`llms-full.txt`](./llms-full.txt):** the same material for AI coding assistants. Both are also published in the npm package (`node_modules/trpc-contract/llms-full.txt`).

## Install

```sh
bun add trpc-contract        # or npm/pnpm/yarn
```

Peer dependencies: `@trpc/server@^11` and `zod@^4`. The generator also needs `typescript@^5.5`, an optional peer that's only used at dev time.

## Quick start

```ts
// contract.ts — in a package both server and client can import
import { defineContract } from 'trpc-contract';
import { z } from 'zod';

export const appContract = defineContract({
  things: {
    getThing: {
      type: 'query',
      input: z.object({ id: z.string().uuid() }),
      output: z.object({ name: z.string(), createdAt: z.date() }),
    },
    setThing: {
      type: 'mutation',
      input: z.object({ name: z.string().min(1) }),
      output: z.object({ ok: z.boolean() }),
    },
  },
});
```

```ts
// server.ts
import { initTRPC } from '@trpc/server';
import { createContractRouterFactory } from 'trpc-contract';
import { appContract } from './contract';

const t = initTRPC.context<Ctx>().create({ transformer: superjson });
const createContractRouter = createContractRouterFactory(t);

export const appRouter = createContractRouter<typeof appContract>({
  things: createContractRouter<typeof appContract.things>({
    getThing: t.procedure
      .input(appContract.things.getThing.input)
      .output(appContract.things.getThing.output)
      .query(({ input }) => db.things.get(input.id)),
    setThing: protectedProcedure // any base/middleware you like
      .input(appContract.things.setThing.input)
      .output(appContract.things.setThing.output)
      .mutation(({ input }) => db.things.set(input.name)),
  }),
});
```

```ts
// client.ts — no server imports anywhere
import { createTRPCClient, httpBatchLink } from '@trpc/client';
import type { ContractRouter } from 'trpc-contract';
import type { appContract } from './contract';

type AppRouter = ContractRouter<typeof appContract>;

const client = createTRPCClient<AppRouter>({
  links: [httpBatchLink({ url: '/api/trpc' })],
});

const thing = await client.things.getThing.query({ id });
//    ^? { name: string; createdAt: Date }
```

```ts
// app-router.test.ts — the runtime half of the guarantee
import { assertContractConformance } from 'trpc-contract';

test('appRouter conforms to appContract', () => {
  assertContractConformance(appRouter, appContract);
});
```

## Guide

### 1. Defining contracts

A contract is a plain object: procedure entries (`{ type, input, output }`) keyed by name, nested arbitrarily deep for sub-routers. `defineContract` is an identity function that preserves literal types (no `as const` needed) and validates the shape.

```ts
export const usersContract = defineContract({
  me: { type: 'query', input: z.void(), output: userSchema },
  admin: {
    // a nested sub-contract becomes a sub-router
    ban: { type: 'mutation', input: z.object({ userId: z.string() }), output: z.void() },
  },
});
```

#### Builder form

If you'd rather write entries the way you write tRPC procedures, `c` builds the same `{ type, input, output }` objects with the same chain. Both forms can be mixed in one contract:

```ts
import { c, defineContract } from 'trpc-contract';

// Every step returns a new builder, so partial chains are reusable bases.
const byOrg = c.input(z.object({ orgId: z.string() }));

export const projectsContract = defineContract({
  list: byOrg.output(z.array(projectSchema)).query(),
  remove: byOrg.output(z.void()).mutation().extraOptions({ audit: true }),
  health: c.output(z.literal('ok')).query(), // no .input() means z.void()
  // the plain form still works side by side:
  rename: { type: 'mutation', input: renameInput, output: projectSchema, audit: true },
});
```

- `.extraOptions(extra)` gives the same result as `{ type, input, output, ...extra }`. It can't set `type`, `input` or `output`.
- A contract entry has exactly one input, so `.input()` can only be called once. A query, mutation or subscription can only be built after `.output()`.
- Schemas are stored as-is, so `.input(projectsContract.list.input)` on the server still passes the conformance check.
- **Type-only entries:** call `.input<T>()` / `.output<T>()` with no schema and the entry gets `z.custom<T>()`, e.g. `c.input<GetUser>().output<User>().query()`. Clients get the types, but nothing is validated at runtime, so use real schemas at trust boundaries.

Rules of thumb:

- **Contracts describe the wire, nothing else.** No auth, no middleware, no HTTP concerns. One contract can back a mix of public and protected procedures.
- **Keep contracts in a shared package** (or at minimum a shared path) that both server and client build from. The contract file should import zod and your shared schemas — never server code.
- **`input` is what clients send** (`z.input`, pre-parse). If a schema has `.default()`, the field is optional on the wire. If it brands or transforms, clients pass the raw shape and your handler receives the parsed one — the handler's type comes from the real `.input()` call, not the contract.
- **For subscriptions, `output` is the per-event shape** — what each `yield` produces, not the `AsyncIterable` wrapper.

### 2. Implementing the server

Bind the builder to your tRPC instance once; the instance's `meta` type and `transformer` flag are inferred from `t` itself, so you can't declare them wrong:

```ts
const t = initTRPC.context<Ctx>().meta<Meta>().create({ transformer: superjson });
export const createContractRouter = createContractRouterFactory(t);
```

Then implement each contract with any procedure base you like:

```ts
export const thingsRouter = createContractRouter<typeof thingsContract>({
  getThing: publicProcedure
    .input(thingsContract.getThing.input)
    .output(thingsContract.getThing.output)
    .query(({ input }) => /* ... */),
});
```

The compiler rejects:

- a contract entry you forgot to implement,
- a procedure the contract doesn't declare (when the record is written inline: TypeScript only checks for extra keys in an object literal, so extra keys in a record built in a variable first are caught by the conformance check instead),
- `.query()` where the contract says `mutation` (and vice versa),
- inputs, outputs, or handler return types whose static shape doesn't match.

Two conventions to follow:

- **Always pass the contract's own schema objects** — `.input(contract.x.input).output(contract.x.output)` — never re-write the schema inline. The type system can't tell a lookalike from the real one; the conformance check (below) can.
- **Never call `.output()` on a subscription.** tRPC v11 infers subscription output from the generator; declare the per-event shape in the contract only.

### 3. Guaranteeing conformance at runtime

The type system checks *shapes*, and shapes are not schemas. Three things slip through structurally:

| Hole | Consequence |
| --- | --- |
| A lookalike schema with the same static shape (`z.string()` where the contract says `z.string().uuid()`) | Refinements, error messages, and defaults silently diverge between contract and server |
| A forgotten `.output()` | No runtime output validation; extra fields on the handler's return are serialized to the client |
| A router mounted at the root that the contract (or your client-facing type) doesn't know about — or vice versa | The API and its declared type silently drift apart |

`assertContractConformance(router, contract)` closes all three by walking the built router's runtime record against the contract: every contract key must be mounted, every mounted key must be declared, kinds must match, and each procedure's attached input/output parser must be **the contract's schema object itself** (reference equality). Run it once in a test — one test per root router covers the entire tree.

`checkContractConformance` is the non-throwing variant returning a `string[]` of violations, if you'd rather report than assert.

#### Relaxed output validation

Strict output schemas mean a drifted handler becomes a thrown error — a 500 — in production. If you'd rather **report than throw**, wrap the contract where it's defined:

```ts
export const thingsContract = relaxContractOutputs(
  defineContract({ ... }),
  ({ path, error }) => logger.error({ path, issues: error.issues }, 'output drift'),
);
```

Semantics, precisely:

- **Success path still validates for real**: defaults are applied, transforms run, and the parsed value is returned — relaxing costs you nothing when the handler is correct.
- **Failure path**: `onViolation` is called (default `console.error`; inject your logger/metrics) and the raw value is passed through unchanged, so the response still reaches the client.
- **Inputs are never relaxed** — rejecting bad input is the point.
- **Types are unchanged** — the contract keeps its exact type, so client/server inference is unaffected, and because you wrap at the definition site, the router attaches the wrapped schema objects and `assertContractConformance` still passes.

### 4. Typing clients without server imports

`ContractRouter<TContract, TMeta?, TTransformer?>` synthesizes the full tRPC router type from the contract:

```ts
import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server';

type AppRouter = ContractRouter<typeof appContract>;
type Inputs = inferRouterInputs<AppRouter>;
type Outputs = inferRouterOutputs<AppRouter>;
```

This is a real router type: it works with `createTRPCClient`, `@trpc/tanstack-react-query`'s `createTRPCContext<AppRouter>()`, and all of tRPC's inference helpers. Your client package depends on the contract package and `@trpc/server` **types** only.

**Set `TTransformer` to match your server.** It defaults to `true` (a data transformer like superjson is configured), which keeps non-JSON types such as `Date` intact. If your server has **no** transformer, pass `false` so outputs are correctly serialized (`Date` → `string`):

```ts
type AppRouter = ContractRouter<typeof appContract, unknown, false>;
```

Getting this wrong doesn't error — it silently gives clients the wrong output types.

### 5. Inference straight off the contract

When you want input/output types without going through tRPC's inference (e.g. in shared business logic or a non-tRPC consumer):

```ts
import type { InferContractInputs, InferContractOutputs } from 'trpc-contract';

type ThingsIn = InferContractInputs<typeof thingsContract>;   // { getThing: { id: string }, ... }
type ThingsOut = InferContractOutputs<typeof thingsContract>; // { getThing: { name: string, ... }, ... }
```

These read `z.input` / `z.output` directly and never touch the transformer conditional, so they're the safest standalone derivation.

### 6. Adopting incrementally in an existing app

You don't have to convert everything at once. Pick one sub-router:

1. Write its contract by transcribing the schemas the router already uses (move the schema definitions into the contract file; the router imports them back via `contract.x.input`), or generate it (§7).
2. Swap `t.router({...})` for `createContractRouter<typeof contract>({...})` and fix what the compiler surfaces.
3. Add the `assertContractConformance` test.
4. On the client, replace that slice of `typeof appRouter` usage with `ContractRouter<typeof contract>` when you're ready to cut the server import.

Converted and unconverted routers coexist freely — a contract-built router is an ordinary tRPC router and mounts anywhere.

**Merging router types on the client** is the part that needs type machinery, and `ExtendRouter` provides it. While migrating, your client type is the legacy `AppRouter` with converted slices overlaid:

```ts
import type { ContractRouter, ExtendRouter } from 'trpc-contract';
import type { AppRouter } from '../server/root';          // legacy, still imported — for now
import type { thingsContract } from '../contracts/things';

type MigratedAppRouter = ExtendRouter<AppRouter, {
  things: ContractRouter<typeof thingsContract>;          // converted slice
  billing: ContractRouter<typeof billingContract>;        // another one
}>;

export const { TRPCProvider, useTRPC } = createTRPCContext<MigratedAppRouter>();
```

Patch keys replace (or add) top-level slices; everything else keeps the base's types. Patch values can be `ContractRouter<...>` types, real router types, or plain procedure records — router values are decorated to their records exactly the way `t.router` does it. Two details that matter:

- **Root types come from the base** — ctx, errorShape, and crucially the **transformer** flag. The base's transformer governs inference for every slice, including patched ones, so a `ContractRouter` slice can't accidentally disagree with the app about `Date` serialization.
- **Nested partial overrides compose**: to replace only `admin.users`, extend the `admin` slice and patch that into the root — `ExtendRouter<AppRouter, { admin: ExtendRouter<RouterRecordOf<AppRouter>['admin'], { users: ContractRouter<typeof usersContract> }> }>`.

Once every slice is contract-backed, drop the base entirely: a root contract and `ContractRouter<typeof appContract>` replace `ExtendRouter`, and the client's last server-code import goes with them.

### 7. Generating contracts from an existing router

Writing contracts for a large existing router by hand is the boring part, so the package ships a generator that does step 1 of the migration for you. It scans a router file with the TypeScript compiler API, finds every procedure (including nested and identifier-referenced sub-routers), and emits a ready-to-review `defineContract(...)` module:

```sh
bunx trpc-contract generate src/server/routers/things.ts --out src/contracts/things.ts
```

What it does for you:

- **Detects each procedure's kind** and its `.input(...)` / `.output(...)` schema expressions, copying them verbatim.
- **Detects the schema library** per schema via the type checker — zod, [Standard Schema](https://standardschema.dev) (valibot, arktype, …), or unknown — and reports it. Non-zod schemas are still emitted, wrapped in an explicit `as unknown as z.ZodType` cast with a note, since this package's contract types are zod-typed.
- **Synthesizes what's missing.** No `.input()` becomes `z.void()`. No `.output()` becomes `z.unknown()` plus a `// TODO` carrying the checker-inferred handler return type (for subscriptions, the inferred per-event type), so you know exactly what schema to write.
- **Keeps your imports working.** Schemas imported by the router are re-imported by the contract; schemas declared *locally in the router file* are always inlined, because a contract must never import server code. Relative import paths are copied as-is with a warning to adjust them.

**Flatten mode** (`--flatten`) is for when the contract should not depend on your project's schema modules at all — e.g. it's moving into a standalone shared package. Identifiers that resolve to `const` schema declarations in project source are recursively inlined (a schema referencing another schema flattens all the way down); node_modules imports like `z` are kept. Functions, classes, enums, and type-only generics can't be inlined textually — they stay as imports with a warning.

The **allow list** (`--allow`) carves out modules that should stay imports even under `--flatten` — typically *generated* model schemas you'd never want expanded inline (prisma-zod output, drizzle-zod select schemas, a shared `@acme/db` package):

```sh
bunx trpc-contract generate src/server/routers/users.ts \
  --flatten \
  --allow '@prisma/client' --allow '~/generated/*' --allow '@acme/db'
```

Patterns are exact specifiers or a trailing-`*` prefix wildcard. The same options exist programmatically:

```ts
import { generateContractSource } from 'trpc-contract/generate';

const { code, warnings, procedures } = generateContractSource({
  file: 'src/server/routers/things.ts',
  flatten: true,
  allowImports: ['@prisma/client'],
});
```

`procedures` reports every procedure found with its detected schema library, so you can gate CI on e.g. "no `unknown` schemas". The generator needs `typescript` installed (it's an optional peer dependency, dev-time only). It's built on the stable TS compiler API — tsgo doesn't expose a stable AST API yet, though the generated file type-checks with either compiler.

**Base procedures.** If `.input()` or `.output()` is set on a reusable base (`const withOrg = t.procedure.input(...)`, in the same file or imported from another one), the generator follows the base variable and picks the schema up, with a note on that entry. A schema from another file is always flattened, because its imports are relative to that file. If such a schema has a relative import that can't be inlined, you get a warning to fix the path. If both the base and the procedure call `.input()`, tRPC merges the two, but the generator only keeps the base's input and adds a TODO so you can merge them by hand.

**Review before adopting.** The output is a starting point with explicit TODOs, not a finished source of truth — check every note, then wire the router through `createContractRouter` and add the conformance test.

## API

| Export | Kind | Purpose |
| --- | --- | --- |
| `defineContract(contract)` | function | Author a contract with literal types preserved |
| `c` | builder | Chain-style entries: `c.input(i).output(o).query()` / `.mutation()` / `.subscription()`, then optional `.extraOptions(extra)` |
| `createContractRouterFactory(t)` | function | Bind a contract-checked router builder to a tRPC instance (meta + transformer inferred from `t`) |
| `assertContractConformance(router, contract)` | function | Throw with all violations if the built router doesn't conform |
| `checkContractConformance(router, contract)` | function | Same walk, returns `string[]` of violations |
| `relaxContractOutputs(contract, onViolation?)` | function | Report-instead-of-throw output validation; parsed value on success, raw passthrough + report on failure |
| `ContractRouter<C, TMeta?, TTransformer?>` | type | Client-side router type synthesized from a contract |
| `ExtendRouter<TBase, TPatch>` | type | Base router type with patch slices replacing/adding keys — incremental client migration |
| `RouterRecordOf<R>` / `RouterRootTypesOf<R>` | type | Extract a router type's procedure record / root types |
| `ProcedureFor<C, TMeta?>` | type | tRPC procedure type for a single contract entry |
| `ContractRouterRecord<C, TMeta?>` | type | Router record derived from a contract |
| `InferContractInputs<C>` / `InferContractOutputs<C>` | type | Wire input/output maps read directly off the contract |
| `ProcedureContract` / `RouterContract` / `ContractType` | type | The contract shapes themselves |
| `OutputViolation` | type | What `relaxContractOutputs` passes to `onViolation`: `{ path, error, value }` |
| `ContractBuilder` / `ContractBuilderWithInput` / `ContractBuilderWithOutput` | type | The builder's states (`c`, after `.input()`, after `.output()`) |
| `BuiltProcedureContract<T, I, O>` / `ProcedureContractOf<T, I, O>` / `ExtraOptions` | type | A built entry (with `.extraOptions`), the plain entry it equals, and what `.extraOptions` accepts |
| `GenerateOptions` / `GenerateResult` / `ProcedureReport` / `SchemaLib` | type (`trpc-contract/generate`) | Generator options and results |
| `generateContractSource(options)` | function (`trpc-contract/generate`) | Scan a router file and emit a contract module (see Guide §7) |
| `trpc-contract generate <file>` | CLI | The same generator as a command: `--router`, `--flatten`, `--allow`, `--out`, `--tsconfig` |

## What this does *not* do

- **No extra runtime layer by default.** Attaching `.output(contract.x.output)` gives you tRPC's own output parsing; the conformance check verifies you did attach it. The only opt-in runtime behavior is `relaxContractOutputs`, which changes output-validation *failures* from thrown to reported.
- **No HTTP/OpenAPI concerns.** Contracts describe tRPC wire shape only. For REST-style contracts, use ts-rest or oRPC.
- **No auth or middleware declarations.** Deliberately — those stay in your procedure bases.
- **Zod only, for now.** The types lean on `z.input`/`z.output`.

## License

MIT
