# Recipes and troubleshooting

Practical patterns that build on the [README guide](../README.md#guide). The [`examples/`](../examples) folder has complete, tested versions of the core ones.

- [Project layout](#project-layout)
- [Using a data transformer (superjson)](#using-a-data-transformer-superjson)
- [React with TanStack Query](#react-with-tanstack-query)
- [Subscriptions end to end](#subscriptions-end-to-end)
- [Auth, middleware and meta](#auth-middleware-and-meta)
- [Sharing schemas and bases](#sharing-schemas-and-bases)
- [Using extra options in your own tooling](#using-extra-options-in-your-own-tooling)
- [Testing](#testing)
- [Gating CI on the generator](#gating-ci-on-the-generator)
- [Troubleshooting](#troubleshooting)

## Project layout

A contract is useful when server and client can both import it without importing each other. In a monorepo:

```
packages/contracts/     # zod, trpc-contract, your shared schemas. No server code.
  src/todos.ts          # export const todosContract = defineContract({...})
  src/index.ts          # export const appContract = defineContract({ todos: todosContract, ... })
apps/server/            # depends on contracts, implements them with createContractRouter
apps/web/               # depends on contracts, types its client with ContractRouter
```

- At runtime, `trpc-contract` only imports `zod`, so the contracts package stays light. `@trpc/server` is still needed as a (peer) dependency for the router **types**.
- Compose contracts by nesting: `defineContract({ todos: todosContract, billing: billingContract })`. A nested contract becomes a nested router on the server and a nested namespace on the client.
- Not a monorepo? Any shared folder works, as long as nothing in it imports server code.

## Using a data transformer (superjson)

The transformer flag must match on both sides, or client output types are silently wrong (a `Date` typed as `Date` but arriving as a string, or the other way round).

```ts
// server
const t = initTRPC.context<Ctx>().create({ transformer: superjson });
const createContractRouter = createContractRouterFactory(t); // flag inferred from t

// client
type AppRouter = ContractRouter<typeof appContract>; // default: transformer = true
createTRPCClient<AppRouter>({
  links: [httpBatchLink({ url, transformer: superjson })], // the link now requires it
});
```

With **no** transformer on the server, use `ContractRouter<typeof appContract, unknown, false>`. Output types are then the JSON-serialized shapes, and the link doesn't ask for a transformer.

## React with TanStack Query

`ContractRouter` is an ordinary router type, so the React integration takes it like `typeof appRouter`:

```ts
import { createTRPCContext } from '@trpc/tanstack-react-query';
import type { ContractRouter } from 'trpc-contract';
import type { appContract } from '@acme/contracts';

export type AppRouter = ContractRouter<typeof appContract>;
export const { TRPCProvider, useTRPC } = createTRPCContext<AppRouter>();
```

Everything downstream (`useTRPC().todos.list.queryOptions(...)`, `inferRouterOutputs<AppRouter>`) works unchanged.

## Subscriptions end to end

```ts
// contract: `output` is the shape of ONE event
changes: c.input(z.object({ room: z.string() })).output(messageSchema).subscription(),

// server: no .output(); each yield is checked against messageSchema's type
changes: publicProcedure
  .input(contract.changes.input)
  .subscription(async function* ({ input, signal }) {
    for await (const msg of messages.on(input.room, { signal })) yield msg;
  }),

// client: route subscriptions to an SSE link
createTRPCClient<AppRouter>({
  links: [
    splitLink({
      condition: (op) => op.type === 'subscription',
      true: httpSubscriptionLink({ url }),
      false: httpBatchLink({ url }),
    }),
  ],
});
```

Calling `.output()` on a subscription procedure is a type error (`Subscription output could not be inferred`). Declare the per-event shape in the contract only. Because of this, the conformance check doesn't look at subscription outputs.

## Auth, middleware and meta

Contracts only describe wire shape. Public vs. protected, rate limits and logging all stay on the procedure:

```ts
export const todosRouter = createContractRouter<typeof todosContract>({
  list: publicProcedure.input(k.list.input).output(k.list.output).query(...),
  create: authedProcedure.input(k.create.input).output(k.create.output).mutation(...),
});
```

If your instance uses `initTRPC.meta<Meta>()`, the factory infers `Meta` from `t`. On the client, `ContractRouter<typeof contract, Meta>` is only needed if something reads meta from the router type. Input and output inference ignore it.

## Sharing schemas and bases

- **Shared schemas:** define them once in the contracts package and reference them from several entries. Each entry still exposes the object it was given, so `.input(contract.x.input)` stays identity-equal.
- **Shared builder bases** mirror tRPC base procedures:

  ```ts
  const byOrg = c.input(z.object({ orgId: z.string() }));
  export const projects = defineContract({
    list: byOrg.output(z.array(project)).query(),
    archive: byOrg.output(project).mutation(),
  });
  ```

  A builder entry has exactly one input. To add fields per procedure, build the combined schema yourself (`orgInput.extend({ id: z.string() })`) rather than relying on tRPC's input merging.

## Using extra options in your own tooling

Extra fields on an entry (`.extraOptions({...})`, or extra keys in the plain form) are ignored by this library and kept by `relaxContractOutputs`. That makes the contract a good single place for API metadata your own tools read:

```ts
import { c, defineContract, type RouterContract } from 'trpc-contract';

export const appContract = defineContract({
  deleteUser: c.input(idInput).output(z.void()).mutation().extraOptions({ audit: true, scope: 'admin' }),
});

// e.g. list every audited procedure for a docs page or a permissions test
function walk(node: RouterContract, path: string[] = []): string[] {
  return Object.entries(node).flatMap(([key, value]) =>
    'type' in value && 'input' in value
      ? (value as { audit?: boolean }).audit ? [[...path, key].join('.')] : []
      : walk(value as RouterContract, [...path, key]),
  );
}
```

## Testing

- **One conformance test per root router.** It walks the whole tree:

  ```ts
  test('appRouter conforms', () => assertContractConformance(appRouter, appContract));
  ```

- **Partial migrations:** check just the converted slice, e.g. `checkContractConformance(appRouter._def.record.billing, billingContract)`.
- **Type tests:** `expectTypeOf<inferRouterOutputs<ContractRouter<typeof c>>['x']>()` pins the client-visible types, so a schema change that breaks clients fails CI.

## Gating CI on the generator

`generateContractSource` reports every procedure it finds with the schema library it detected. A small script can stop new procedures from shipping without output schemas:

```ts
import { generateContractSource } from 'trpc-contract/generate';

const { procedures } = generateContractSource({ file: 'src/server/routers/legacy.ts' });
const missing = procedures.filter((p) => p.outputLib === 'none' && p.kind !== 'subscription');
if (missing.length > 0) {
  console.error('procedures without .output():', missing.map((p) => p.path));
  process.exit(1);
}
```

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Type 'QueryProcedure<...>' is not assignable to type 'never'` on every entry | `createContractRouter({...})` called without the contract type argument | `createContractRouter<typeof contract>({...})` |
| `Object literal may only specify known properties, and 'x' does not exist in type 'ContractRouterRecord<...>'` | The key isn't in the contract (or is misspelled) | Add it to the contract or remove it from the router |
| `Type 'MutationProcedure<...>' is not assignable to type 'QueryProcedure<...>'` (`'_def.type' are incompatible`) | Kind mismatch | Use the verb the contract declares |
| `Subscription output could not be inferred`, often with `No overload matches this call` on the generator | `.output()` was called on a subscription | Remove it; the contract's `output` is the per-event shape |
| A handler-return error like `'number' is not assignable to 'MaybePromise<string>'` | The handler's return type doesn't match the contract output | Fix the handler or the contract |
| Client sees `string` where the server returns `Date` (or the reverse) | `TTransformer` doesn't match the server | See [transformer](#using-a-data-transformer-superjson) |
| `httpBatchLink` demands a `transformer` | `ContractRouter` defaults to `transformer: true` | Pass the same transformer as the server, or use `ContractRouter<C, unknown, false>` |
| Conformance: `.input() is missing or is not the contract's schema object` | A lookalike schema was written inline, or the server uses the strict contract while the test uses the relaxed one (or the reverse) | Pass `contract.x.input` itself, and use the same contract object everywhere |
| Conformance: `.output() is missing ...` | No `.output()` on a query/mutation | Add `.output(contract.x.output)` |
| Conformance: `not declared in the contract` for a key the compiler accepted | The record was built in a variable, so TypeScript skipped its extra-key check | Remove the key, or add it to the contract |
| Conformance: `expected a procedure, found a router` | A contract entry is implemented by a sub-router | Match the contract's nesting |
| Conformance: `not a router or procedure record` | The contract nests a sub-contract here, but the router has a procedure (or something else) | Match the contract's nesting |
| `relaxed.x.output.parse(...)` throws an async error | The schema has async refinements (zod requires async parsing) | Use `parseAsync`; tRPC already parses outputs asynchronously |
| Generator emits `z.unknown()` with a TODO | The procedure has no `.output()` | Write the schema; the TODO shows the inferred handler type |
| Generator warns about a relative import | The import path was copied from another file's location | Fix the path, or use `--flatten` |
