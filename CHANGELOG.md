# Changelog

Notable changes to `trpc-contract`. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [semantic versioning](https://semver.org/). Before 1.0, minor versions may include breaking changes, and these are called out below.

## [Unreleased]

## [0.3.0] - 2026-12-05

### Added

- `c.input<T>()` and `.output<T>()` can be called without a schema. The entry then holds `z.custom<T>()`: clients get the types, but values are not validated at runtime. New exported type: `TypeOnlySchema<T>`.

## [0.2.0] - 2026-12-05

### Added

- **`c` builder** for contract entries, mirroring tRPC's procedure chain: `c.input(i).output(o).query()` / `.mutation()` / `.subscription()`. Calling `c.output(o)` without `.input()` gives `z.void()` input. Each step returns a new builder, so partial chains can be reused as bases. `.extraOptions(extra)` gives the same result as `{ type, input, output, ...extra }`. The builder and plain object forms can be mixed in one contract.
- New exported types: `ContractBuilder`, `ContractBuilderWithInput`, `ContractBuilderWithOutput`, `BuiltProcedureContract`, `ProcedureContractOf`, `ExtraOptions`.
- **Generator:** follows `.input()` / `.output()` set on reusable base procedures, whether they are in the same file, imported, or reached through a namespace import (`base.withOrg`). A schema that comes from a base in another file is flattened. A warning is printed when a relative import from such a base has to be kept as is.
- Examples in `examples/` that are type-checked and run as tests, including a client that talks to the server over HTTP without importing server code.
- `docs/recipes.md`, covering project layout, superjson, TanStack Query, subscriptions, testing and CI gates, with a troubleshooting table.
- `llms.txt` and `llms-full.txt` for AI coding assistants. Both are included in the npm package.

### Changed

- **Breaking (types only):** `createContractRouter` now takes a single type parameter, `<TContract>`. The second parameter, `TProcedures`, was never inferred. Calls written as `createContractRouter<typeof contract>({...})` are unaffected.
- **Generator:** when a base procedure and the procedure itself both call `.input()`, the output now has a `TODO` explaining that tRPC merges the two inputs. The previous note was easy to miss.

### Fixed

- `relaxContractOutputs` no longer fails on output schemas with async refinements or transforms. Before this fix, such a schema made the request fail, which is the error relaxed mode exists to prevent. Calling `.parse()` synchronously on a schema without async parts still works.
- Calling `relaxContractOutputs` on a contract built with `c` no longer drops the `.extraOptions` method from its entries.
- `checkContractConformance` used to treat names inherited from `Object.prototype` (such as `toString`) as if they were declared in the contract. Keys are now matched with `Object.hasOwn`.
- **Generator:** an `.input()` set on a base procedure (`withOrg.output(...).query(...)`) used to be silently replaced with `z.void()`.

### Documented

- TypeScript only catches extra keys passed to `createContractRouter` when the record is written inline. Extra keys in a record built in a variable first are reported by `checkContractConformance` at runtime.

## [0.1.2] - 2026-08-19

- Version bump only.

## [0.1.1] - 2026-08-19

### Added

- npm metadata (author, repository, homepage, bugs) and the `release:patch` / `release:minor` / `release:major` scripts.

## [0.1.0] - 2026-08-19

### Added

- First release:
  - `defineContract`
  - `createContractRouterFactory`
  - `ContractRouter`
  - `InferContractInputs` / `InferContractOutputs`
  - `ExtendRouter`
  - `assertContractConformance` / `checkContractConformance`
  - `relaxContractOutputs`
  - the contract generator (`trpc-contract/generate`), with the `trpc-contract generate` CLI command

[Unreleased]: https://github.com/samishal1998/trpc-contract/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/samishal1998/trpc-contract/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/samishal1998/trpc-contract/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/samishal1998/trpc-contract/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/samishal1998/trpc-contract/compare/d2fa6f1...v0.1.1
[0.1.0]: https://github.com/samishal1998/trpc-contract/commit/d2fa6f1
