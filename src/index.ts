import type {
  AnyTRPCProcedure,
  AnyTRPCRouter,
  TRPCBuiltRouter,
  TRPCMutationProcedure,
  TRPCQueryProcedure,
  TRPCRouterRecord,
  TRPCSubscriptionProcedure,
} from '@trpc/server';
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Contract shape
// ---------------------------------------------------------------------------

export type ContractType = 'query' | 'mutation' | 'subscription';

/**
 * A single procedure described as data.
 *
 * The contract is **only** about wire shape — it does not know or care
 * whether a procedure is public, protected, or wrapped in middleware. Those
 * decisions stay at the procedure-definition site in your router file.
 *
 * For `subscription`, `output` describes the shape of **each event** the
 * resolver yields (tRPC v11 `async function*` subscriptions) — not the
 * `AsyncIterable<...>` wrapper itself.
 */
export type ProcedureContract = {
  readonly type: ContractType;
  readonly input: z.ZodType;
  readonly output: z.ZodType;
};

/**
 * A router contract: procedure contracts keyed by name, with optional
 * recursive nesting for sub-routers.
 */
export type RouterContract = {
  readonly [key: string]: ProcedureContract | RouterContract;
};

/**
 * Identity helper that preserves literal types without `as const` and
 * validates the shape against `RouterContract`. The one blessed way to
 * author a contract:
 *
 * ```ts
 * export const thingsContract = defineContract({
 *   getThing: { type: 'query', input: ..., output: ... },
 * });
 * ```
 */
export function defineContract<const T extends RouterContract>(contract: T): T {
  return contract;
}

// ---------------------------------------------------------------------------
// Builder: author entries with tRPC's chain shape
// ---------------------------------------------------------------------------

/** Extra entry fields; `type` / `input` / `output` are owned by the builder. */
export type ExtraOptions = object & {
  type?: never;
  input?: never;
  output?: never;
};

/** The plain `{ type, input, output }` entry a builder terminal produces. */
export type ProcedureContractOf<
  TType extends ContractType,
  TInput extends z.ZodType,
  TOutput extends z.ZodType,
> = { readonly type: TType; readonly input: TInput; readonly output: TOutput };

/**
 * A built entry. `.extraOptions(extra)` returns a plain copy with `extra`
 * merged in — the same object as `{ type, input, output, ...extra }`.
 * (The method is non-enumerable, so spreading an entry never copies it.)
 */
export type BuiltProcedureContract<
  TType extends ContractType,
  TInput extends z.ZodType,
  TOutput extends z.ZodType,
> = ProcedureContractOf<TType, TInput, TOutput> & {
  extraOptions<const E extends ExtraOptions>(
    extra: E,
  ): ProcedureContractOf<TType, TInput, TOutput> & E;
};

export interface ContractBuilderWithOutput<
  TInput extends z.ZodType,
  TOutput extends z.ZodType,
> {
  query(): BuiltProcedureContract<'query', TInput, TOutput>;
  mutation(): BuiltProcedureContract<'mutation', TInput, TOutput>;
  /** `output` is the shape of each yielded event, as in the plain form. */
  subscription(): BuiltProcedureContract<'subscription', TInput, TOutput>;
}

/**
 * A schema declared only by type (`c.input<T>()`): `z.custom<T>()`, which
 * accepts any value at runtime. Use a real schema where validation matters.
 */
export type TypeOnlySchema<T> = z.ZodCustom<T, T>;

export interface ContractBuilderWithInput<TInput extends z.ZodType> {
  /** No schema: typed as `T`, not validated (`z.custom<T>()`). */
  output<T>(): ContractBuilderWithOutput<TInput, TypeOnlySchema<T>>;
  output<TOutput extends z.ZodType>(
    schema: TOutput,
  ): ContractBuilderWithOutput<TInput, TOutput>;
}

export interface ContractBuilder {
  /** A contract has exactly one input, so `.input()` is offered once. */
  /** No schema: typed as `T`, not validated (`z.custom<T>()`). */
  input<T>(): ContractBuilderWithInput<TypeOnlySchema<T>>;
  input<TInput extends z.ZodType>(
    schema: TInput,
  ): ContractBuilderWithInput<TInput>;
  /** Skipping `.input()` means `z.void()`. No schema: see `input<T>()`. */
  output<T>(): ContractBuilderWithOutput<z.ZodVoid, TypeOnlySchema<T>>;
  output<TOutput extends z.ZodType>(
    schema: TOutput,
  ): ContractBuilderWithOutput<z.ZodVoid, TOutput>;
}

function built<
  TType extends ContractType,
  TInput extends z.ZodType,
  TOutput extends z.ZodType,
>(
  type: TType,
  input: TInput,
  output: TOutput,
): BuiltProcedureContract<TType, TInput, TOutput> {
  const entry = { type, input, output };
  Object.defineProperty(entry, 'extraOptions', {
    value: (extra: ExtraOptions) => ({ ...extra, type, input, output }),
  });
  return entry as BuiltProcedureContract<TType, TInput, TOutput>;
}

function withOutput<TInput extends z.ZodType, TOutput extends z.ZodType>(
  input: TInput,
  output: TOutput,
): ContractBuilderWithOutput<TInput, TOutput> {
  return {
    query: () => built('query', input, output),
    mutation: () => built('mutation', input, output),
    subscription: () => built('subscription', input, output),
  };
}

/**
 * Builder for contract entries, mirroring tRPC's procedure chain. Every step
 * returns a new builder, so partial chains are reusable bases:
 *
 * ```ts
 * const byOrg = c.input(z.object({ orgId: z.string() }));
 * export const contract = defineContract({
 *   list: byOrg.output(z.array(item)).query(),
 *   remove: byOrg.output(z.void()).mutation().extraOptions({ audit: true }),
 *   health: c.output(z.literal('ok')).query(), // input defaults to z.void()
 * });
 * ```
 *
 * Schemas are stored as-is (no cloning), so `.input(contract.x.input)` on
 * the server still passes {@link assertContractConformance}.
 */
export const c: ContractBuilder = {
  input: (input: z.ZodType = z.custom()) => ({
    output: (output: z.ZodType = z.custom()) => withOutput(input, output),
  }),
  output: (output: z.ZodType = z.custom()) => withOutput(z.void(), output),
} as ContractBuilder;

// ---------------------------------------------------------------------------
// Procedure / record / router type derivation
// ---------------------------------------------------------------------------

/**
 * The tRPC procedure type derived from a single leaf contract entry.
 *
 * - `input` is `z.input<C['input']>` — the PRE-parse wire shape, because that
 *   is what clients send (and what `inferRouterInputs` exposes). For a
 *   branded schema, clients keep passing the unbranded base type.
 * - `output` for query/mutation is `z.output<C['output']>` (post-parse).
 *   For subscription it is wrapped in `AsyncIterable<...>` to match what
 *   tRPC v11 stores for an `async function*` resolver. Do **not** call
 *   `.output(...)` on a subscription procedure — declare the per-event shape
 *   in the contract and let generator inference carry it.
 * - `TMeta` must match the meta type of your tRPC instance
 *   (`initTRPC.meta<TMeta>()`), or the derived procedure types will not be
 *   assignable.
 */
export type ProcedureFor<
  C extends ProcedureContract,
  TMeta = unknown,
> = C['type'] extends 'query'
  ? TRPCQueryProcedure<{
      meta: TMeta;
      input: z.input<C['input']>;
      output: z.output<C['output']>;
    }>
  : C['type'] extends 'mutation'
    ? TRPCMutationProcedure<{
        meta: TMeta;
        input: z.input<C['input']>;
        output: z.output<C['output']>;
      }>
    : C['type'] extends 'subscription'
      ? TRPCSubscriptionProcedure<{
          meta: TMeta;
          input: z.input<C['input']>;
          // biome-ignore lint/suspicious/noExplicitAny: matches tRPC's subscription generic bounds for the AsyncIterable $Return/$Next parameters.
          output: AsyncIterable<z.output<C['output']>, any, any>;
        }>
      : never;

/**
 * The tRPC router record (procedures keyed by name) derived from a contract.
 * Recursively descends into nested contracts so a sub-contract becomes a
 * record that `t.router` accepts as a sub-router.
 */
export type ContractRouterRecord<
  TContract extends RouterContract,
  TMeta = unknown,
> = {
  [K in keyof TContract]: TContract[K] extends ProcedureContract
    ? ProcedureFor<TContract[K], TMeta>
    : TContract[K] extends RouterContract
      ? ContractRouterRecord<TContract[K], TMeta>
      : never;
};

/**
 * The full tRPC `BuiltRouter` type derived from a contract — the type a
 * client can use with `createTRPCClient<...>` / `inferRouterInputs` /
 * `inferRouterOutputs` **without importing any server code**.
 *
 * `TTransformer` mirrors your tRPC instance's transformer setting:
 * - `true` (default) if you use a data transformer (e.g. superjson) —
 *   non-JSON output types like `Date` stay as-is.
 * - `false` if you don't — output types are serialized (`Date` → `string`).
 *
 * Getting this wrong silently degrades client output types, so match it to
 * `initTRPC...create({ transformer })`.
 */
export type ContractRouter<
  TContract extends RouterContract,
  TMeta = unknown,
  TTransformer extends boolean = true,
> = TRPCBuiltRouter<
  // ctx / errorShape are irrelevant to input/output inference; `any` keeps
  // the type consumable from any client without knowing server internals.
  // biome-ignore lint/suspicious/noExplicitAny: see above.
  { ctx: any; meta: TMeta; errorShape: any; transformer: TTransformer },
  // `AsRouterRecord` (a deferred conditional) proves the record satisfies
  // tRPC's RouterRecord constraint WITHOUT intersecting the index signature
  // in — an `& TRPCRouterRecord` intersection would widen `keyof` to
  // `string | number` and break exact-key inference for consumers.
  AsRouterRecord<ContractRouterRecord<TContract, TMeta>>
>;

/**
 * Prove `T` satisfies tRPC's `RouterRecord` constraint without changing it.
 * (A plain `& TRPCRouterRecord` would satisfy the constraint too, but its
 * string index signature widens `keyof` and poisons key-level inference.)
 */
type AsRouterRecord<T> = T extends infer R extends TRPCRouterRecord ? R : never;

// ---------------------------------------------------------------------------
// Inference helpers (read directly off a contract, not a router)
// ---------------------------------------------------------------------------

/**
 * `{ procName: wireInput }` for a contract, recursing into nested contracts.
 * Uses `z.input`, matching what clients send (pre-parse). Unlike
 * `inferRouterInputs<ContractRouter<...>>` this never touches tRPC's
 * transformer conditional, so it is the safest standalone derivation.
 */
export type InferContractInputs<TContract extends RouterContract> = {
  [K in keyof TContract]: TContract[K] extends ProcedureContract
    ? z.input<TContract[K]['input']>
    : TContract[K] extends RouterContract
      ? InferContractInputs<TContract[K]>
      : never;
};

/**
 * `{ procName: wireOutput }` for a contract, recursing into nested
 * contracts. Uses `z.output`, matching what clients receive (post-parse).
 */
export type InferContractOutputs<TContract extends RouterContract> = {
  [K in keyof TContract]: TContract[K] extends ProcedureContract
    ? z.output<TContract[K]['output']>
    : TContract[K] extends RouterContract
      ? InferContractOutputs<TContract[K]>
      : never;
};

// ---------------------------------------------------------------------------
// Relaxed output validation
// ---------------------------------------------------------------------------

export type OutputViolation = {
  /** Dot path of the procedure, e.g. `nested.deep`. */
  path: string;
  error: z.ZodError;
  /** The raw value the handler returned. */
  value: unknown;
};

/**
 * Wrap every output schema in a contract so an output-schema mismatch is
 * **reported instead of thrown** — for teams that don't want a drifted
 * output schema to turn into a 500 in production.
 *
 * Unlike a validation-off passthrough, the success path still runs the real
 * schema: defaults are applied, transforms run, and the **parsed** value is
 * returned. Only on failure is the raw value passed through unchanged,
 * after `onViolation` is called (wire it to your logger/metrics; the
 * default is `console.error`).
 *
 * Apply it where the contract is defined, so server and client share the
 * same (wrapped) schema objects and `assertContractConformance` still
 * passes:
 *
 * ```ts
 * export const thingsContract = relaxContractOutputs(
 *   defineContract({ ... }),
 *   (v) => logger.error({ path: v.path, issues: v.error.issues }, 'output drift'),
 * );
 * ```
 *
 * Inputs are never relaxed — rejecting bad input is the point of input
 * validation. TypeScript types are unchanged: the contract keeps its exact
 * type, so client/server inference is unaffected.
 */
export function relaxContractOutputs<T extends RouterContract>(
  contract: T,
  onViolation: (violation: OutputViolation) => void = ({ path, error }) => {
    // biome-ignore lint/suspicious/noConsole: documented default; inject your own handler.
    console.error(
      `[trpc-contract] output validation failed for "${path}" (relaxed mode)`,
      error.issues,
    );
  },
): T {
  return relaxNode(contract, [], onViolation) as T;
}

function relaxNode(
  node: RouterContract,
  path: string[],
  onViolation: (violation: OutputViolation) => void,
): RouterContract {
  const result: Record<string, ProcedureContract | RouterContract> = {};
  for (const [key, value] of Object.entries(node)) {
    if (isProcedureContract(value)) {
      const output = relaxedSchema(
        value.output,
        [...path, key].join('.'),
        onViolation,
      );
      // A builder entry's non-enumerable `.extraOptions` would be lost to a
      // spread; such an entry has no other keys, so rebuild it instead.
      result[key] =
        'extraOptions' in value
          ? built(value.type, value.input, output)
          : { ...value, output };
    } else {
      result[key] = relaxNode(value, [...path, key], onViolation);
    }
  }
  return result;
}

function relaxedSchema(
  schema: z.ZodType,
  path: string,
  onViolation: (violation: OutputViolation) => void,
): z.ZodType {
  const settle = (
    value: unknown,
    result: { success: boolean; data?: unknown; error?: z.ZodError },
  ) => {
    if (result.success) return result.data;
    onViolation({ path, error: result.error as z.ZodError, value });
    return value;
  };
  return z.any().transform((value) => {
    // Stay sync so `.parse()` keeps working; zod throws $ZodAsyncError for
    // schemas with async refinements/transforms, which take the async path.
    try {
      return settle(value, schema.safeParse(value));
    } catch (error) {
      if (!(error instanceof z.core.$ZodAsyncError)) throw error;
      return schema.safeParseAsync(value).then((r) => settle(value, r));
    }
  }) as unknown as z.ZodType;
}

// ---------------------------------------------------------------------------
// Client-side incremental migration: merge router types
// ---------------------------------------------------------------------------

/** The procedure record of a router type (what `t.router(...)` was given). */
export type RouterRecordOf<TRouter extends AnyTRPCRouter> =
  TRouter['_def']['record'];

/** The root types (ctx, meta, errorShape, transformer) of a router type. */
export type RouterRootTypesOf<TRouter extends AnyTRPCRouter> =
  TRouter['_def']['_config']['$types'];

/**
 * A router type whose record is `TBase`'s with `TPatch`'s keys replacing /
 * adding slices — the client-side counterpart of swapping sub-routers one
 * at a time on the server.
 *
 * Use it to migrate a client off `typeof appRouter` gradually: keep the
 * legacy `AppRouter` type as the base and overlay each contract-derived
 * slice as you convert it:
 *
 * ```ts
 * type MigratedAppRouter = ExtendRouter<AppRouter, {
 *   things: ContractRouter<typeof thingsContract>;
 * }>;
 * createTRPCContext<MigratedAppRouter>();
 * ```
 *
 * Root types (ctx, errorShape, **transformer**) come from `TBase`, and they
 * are what govern client inference for every slice — including the patched
 * ones. Patch values can be `ContractRouter<...>` types, real router types,
 * or plain procedure records; nested partial overrides compose:
 *
 * ```ts
 * type Migrated = ExtendRouter<AppRouter, {
 *   admin: ExtendRouter<
 *     RouterRecordOf<AppRouter>['admin'],
 *     { users: ContractRouter<typeof usersContract> }
 *   >;
 * }>;
 * ```
 */
/** What a patch slice may be: a router type, a single procedure, or a plain record. */
type ExtendRouterPatch = {
  [key: string]: AnyTRPCRouter | AnyTRPCProcedure | TRPCRouterRecord;
};

/**
 * Router values in a patch are replaced by their records — the same
 * decoration `t.router(...)` applies to nested routers — so the merged
 * record contains only procedures and records.
 */
type DecoratePatch<TPatch extends ExtendRouterPatch> = {
  [K in keyof TPatch]: TPatch[K] extends AnyTRPCRouter
    ? RouterRecordOf<TPatch[K]>
    : TPatch[K];
};

export type ExtendRouter<
  TBase extends AnyTRPCRouter,
  TPatch extends ExtendRouterPatch,
> = TRPCBuiltRouter<
  RouterRootTypesOf<TBase>,
  AsRouterRecord<
    Omit<RouterRecordOf<TBase>, keyof TPatch> & DecoratePatch<TPatch>
  >
>;

// ---------------------------------------------------------------------------
// Server-side: contract-checked router factory
// ---------------------------------------------------------------------------

/**
 * Bind the contract-checked router builder to your tRPC instance once:
 *
 * ```ts
 * const t = initTRPC.context<Ctx>().meta<Meta>().create({ ... });
 * export const createContractRouter = createContractRouterFactory(t);
 * ```
 *
 * The instance's `meta` type and `transformer` flag are **inferred from `t`**
 * (via `t._config.$types`), so the derived procedure types and the returned
 * `ContractRouter` always match your actual tRPC configuration.
 *
 * The returned builder is `t.router` with the procedures statically locked
 * to the contract. Compile errors fire on:
 * - **Missing key** — a contract entry with no matching procedure.
 * - **Extra key** — a procedure not declared in the contract.
 * - **Wrong kind** — `.query(...)` where the contract says `mutation`.
 * - **Static shape mismatch** — input/output/handler types that don't match
 *   the contract's schemas.
 *
 * What the type system canNOT catch (see README): passing a *different*
 * schema object with the same static shape, or omitting `.output(...)`.
 * Cover those with {@link assertContractConformance} in a test.
 */
export function createContractRouterFactory<
  TMeta,
  TTransformer extends boolean,
>(t: {
  router: (record: TRPCRouterRecord) => AnyTRPCRouter;
  // biome-ignore lint/style/useNamingConvention: matches tRPC internals.
  _config: { $types: { meta: TMeta; transformer: TTransformer } };
}) {
  // Extra keys are caught by TypeScript's excess-property check, which only
  // applies to an inline object literal. A record built in a variable first
  // can smuggle extra keys past the compiler — checkContractConformance
  // catches those at runtime.
  return function createContractRouter<TContract extends RouterContract>(
    procedures: ContractRouterRecord<TContract, TMeta>,
  ): ContractRouter<TContract, TMeta, TTransformer> {
    return t.router(
      procedures as unknown as TRPCRouterRecord,
    ) as ContractRouter<TContract, TMeta, TTransformer>;
  };
}

// ---------------------------------------------------------------------------
// Runtime conformance check
// ---------------------------------------------------------------------------

function isProcedureContract(
  value: ProcedureContract | RouterContract,
): value is ProcedureContract {
  return 'type' in value && 'input' in value && 'output' in value;
}

type ProcedureDefLike = {
  procedure?: boolean;
  type?: string;
  inputs?: unknown[];
  output?: unknown;
  record?: Record<string, unknown>;
};

function defOf(value: unknown): ProcedureDefLike | null {
  if (typeof value !== 'object' && typeof value !== 'function') return null;
  if (value === null) return null;
  const def = (value as { _def?: ProcedureDefLike })._def;
  return typeof def === 'object' && def !== null ? def : null;
}

/** Unwrap a record entry that may be a procedure, a built sub-router, or a plain nested record. */
function recordOf(value: unknown): Record<string, unknown> | null {
  const def = defOf(value);
  if (def?.record) return def.record;
  if (def) return null; // a procedure, not a router
  if (typeof value === 'object' && value !== null) {
    return value as Record<string, unknown>;
  }
  return null;
}

/**
 * Walk a built router's runtime record against its contract and collect
 * every violation. Returns `[]` when the router conforms.
 *
 * This closes the gaps the type system structurally cannot:
 * - a procedure whose `.input()`/`.output()` schema is not the contract's
 *   **actual schema object** (a lookalike with the same static shape),
 * - a missing `.output(...)` (no runtime output validation, extra handler
 *   fields silently shipped to the client),
 * - contract keys not mounted / mounted keys not in the contract.
 *
 * Schema identity is checked by reference (`===`): the convention this
 * package enforces is `.input(contract.x.input).output(contract.x.output)`.
 * Subscriptions are exempt from the output check (tRPC v11 requires
 * omitting `.output()` on them).
 */
export function checkContractConformance(
  router: unknown,
  contract: RouterContract,
  path: string[] = [],
): string[] {
  const violations: string[] = [];
  const record = recordOf(router);
  if (!record) {
    return [`${path.join('.') || '<root>'}: not a router or procedure record`];
  }

  for (const key of Object.keys(record)) {
    if (!Object.hasOwn(contract, key)) {
      violations.push(
        `${[...path, key].join('.')}: not declared in the contract`,
      );
    }
  }

  for (const [key, entry] of Object.entries(contract)) {
    const at = [...path, key].join('.');
    const value = record[key];
    if (value === undefined) {
      violations.push(`${at}: declared in the contract but not mounted`);
      continue;
    }
    if (isProcedureContract(entry)) {
      const def = defOf(value);
      if (!def?.procedure) {
        violations.push(`${at}: expected a procedure, found a router`);
        continue;
      }
      if (def.type !== entry.type) {
        violations.push(
          `${at}: contract says '${entry.type}', procedure is '${def.type}'`,
        );
      }
      if (!def.inputs?.includes(entry.input)) {
        violations.push(
          `${at}: .input() is missing or is not the contract's schema object`,
        );
      }
      if (entry.type !== 'subscription' && def.output !== entry.output) {
        violations.push(
          `${at}: .output() is missing or is not the contract's schema object`,
        );
      }
    } else {
      violations.push(
        ...checkContractConformance(value, entry, [...path, key]),
      );
    }
  }
  return violations;
}

/**
 * {@link checkContractConformance}, but throws an aggregated `Error` when the
 * router does not conform. Call it once from a test:
 *
 * ```ts
 * test('router conforms to contract', () => {
 *   assertContractConformance(thingsRouter, thingsContract);
 * });
 * ```
 */
export function assertContractConformance(
  router: unknown,
  contract: RouterContract,
): void {
  const violations = checkContractConformance(router, contract);
  if (violations.length > 0) {
    throw new Error(
      `Router does not conform to its contract:\n  - ${violations.join('\n  - ')}`,
    );
  }
}
