# Examples

Each example is type-checked by `bun run typecheck` and runs as part of `bun run test`, so these files always match the current API. They import `trpc-contract` the way your code would; in this repo that name points at `src/`.

| Example | Shows |
| --- | --- |
| [`basic/`](./basic) | A contract (builder and plain forms, a nested router, a subscription, extra options, relaxed outputs), a server with auth middleware, a client typed only from the contract, and a test that runs a real HTTP round trip |
| [`migration/`](./migration) | Moving an existing app over one slice at a time: a contract router mounted next to plain tRPC routers, and `ExtendRouter` for the client type |

## `basic/`

- [`contract.ts`](./basic/contract.ts): the shared contract. Imports only zod and `trpc-contract`.
- [`server.ts`](./basic/server.ts): `createContractRouterFactory(t)` plus one procedure per contract entry. Auth is a middleware on the procedure, which the contract doesn't know about.
- [`client.ts`](./basic/client.ts): `ContractRouter<typeof todosContract, unknown, false>` (this server has no transformer) passed to `createTRPCClient`. The only imports are the contract types and `@trpc/*`.
- [`basic.test.ts`](./basic/basic.test.ts): the conformance test, type assertions, and calls over HTTP through tRPC's standalone adapter.

## `migration/`

- [`legacy-server.ts`](./migration/legacy-server.ts): an app router in which `users` is still plain tRPC and `billing` is contract-backed.
- [`client-types.ts`](./migration/client-types.ts): `ExtendRouter<AppRouter, { billing: ContractRouter<typeof billingContract> }>`.
- [`migration.test.ts`](./migration/migration.test.ts): a conformance check for just the converted slice, plus client type assertions covering both kinds of slice.

To generate a contract from an existing router, see [README §7](../README.md#7-generating-contracts-from-an-existing-router).
