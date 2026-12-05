import { initTRPC } from '@trpc/server';
import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';

import {
  assertContractConformance,
  c,
  checkContractConformance,
  type ContractRouter,
  createContractRouterFactory,
  defineContract,
  type ExtendRouter,
  type InferContractInputs,
  type InferContractOutputs,
  type OutputViolation,
  relaxContractOutputs,
} from './index';

type Meta = { note?: string };
const t = initTRPC.context<{ userId: string }>().meta<Meta>().create();
const pub = t.procedure;
const createContractRouter = createContractRouterFactory(t);

const contract = defineContract({
  getThing: {
    type: 'query',
    input: z.object({ id: z.string().uuid('must be a uuid') }),
    output: z.object({ name: z.string(), when: z.date() }),
  },
  setThing: {
    type: 'mutation',
    input: z.object({ page: z.number().default(1) }),
    output: z.object({ ok: z.boolean() }),
  },
  nested: {
    deep: {
      type: 'mutation',
      input: z.void(),
      output: z.object({ ok: z.boolean() }),
    },
  },
});

function conformingRouter() {
  return createContractRouter<typeof contract>({
    getThing: pub
      .input(contract.getThing.input)
      .output(contract.getThing.output)
      .query(() => ({ name: 'x', when: new Date() })),
    setThing: pub
      .input(contract.setThing.input)
      .output(contract.setThing.output)
      .mutation(() => ({ ok: true })),
    nested: createContractRouter<typeof contract.nested>({
      deep: pub
        .input(contract.nested.deep.input)
        .output(contract.nested.deep.output)
        .mutation(() => ({ ok: true })),
    }),
  });
}

describe('createContractRouterFactory (compile-time)', () => {
  it('builds a callable router from a conforming record', async () => {
    const router = conformingRouter();
    const caller = t.createCallerFactory(router)({ userId: 'u1' });
    await expect(
      caller.getThing({ id: '4ee3b6a4-6b7e-4a8e-9d3c-2f1a0b9c8d7e' }),
    ).resolves.toMatchObject({ name: 'x' });
    await expect(caller.nested.deep()).resolves.toEqual({ ok: true });
  });

  it('rejects missing / extra / wrong-kind procedures at the type level', () => {
    // @ts-expect-error missing `setThing` and `nested`
    createContractRouter<typeof contract>({
      getThing: pub
        .input(contract.getThing.input)
        .output(contract.getThing.output)
        .query(() => ({ name: 'x', when: new Date() })),
    });

    createContractRouter<typeof contract.nested>({
      deep: pub
        .input(contract.nested.deep.input)
        .output(contract.nested.deep.output)
        .mutation(() => ({ ok: true })),
      // @ts-expect-error not declared in the contract
      stray: pub.query(() => 1),
    });

    createContractRouter<typeof contract.nested>({
      // @ts-expect-error contract says mutation, this is a query
      deep: pub
        .input(contract.nested.deep.input)
        .output(contract.nested.deep.output)
        .query(() => ({ ok: true })),
    });
  });
});

describe('extra keys via a variable', () => {
  it('slip past the compiler but are caught by the runtime check', () => {
    const record = {
      deep: pub
        .input(contract.nested.deep.input)
        .output(contract.nested.deep.output)
        .mutation(() => ({ ok: true })),
      stray: pub.query(() => 1),
    };
    // No excess-property check on a non-literal — this compiles.
    const router = createContractRouter<typeof contract.nested>(record);
    expect(checkContractConformance(router, contract.nested)).toEqual([
      'stray: not declared in the contract',
    ]);
  });

  it('ignores Object.prototype names when matching keys', () => {
    const router = t.router({ toString: pub.query(() => 1) });
    expect(checkContractConformance(router, {})).toEqual([
      'toString: not declared in the contract',
    ]);
  });
});

describe('builder (c)', () => {
  const item = z.object({ id: z.string() });
  const byOrg = c.input(z.object({ orgId: z.string() }));
  const audit = { audit: true, tags: ['x'] } as const;

  const built = defineContract({
    list: byOrg.output(z.array(item)).query(),
    remove: byOrg
      .output(z.object({ ok: z.boolean() }))
      .mutation()
      .extraOptions(audit),
    health: c.output(z.literal('ok')).query(),
    flagged: c.output(z.number()).query().extraOptions({ audit: true }),
    feed: c
      .input(z.object({ topic: z.string() }))
      .output(item)
      .subscription(),
    nested: { deep: c.output(z.number()).mutation() },
  });
  const plain = defineContract({
    list: {
      type: 'query',
      input: z.object({ orgId: z.string() }),
      output: z.array(item),
    },
    remove: {
      type: 'mutation',
      input: z.object({ orgId: z.string() }),
      output: z.object({ ok: z.boolean() }),
      ...audit,
    },
    health: { type: 'query', input: z.void(), output: z.literal('ok') },
    // inline extras (no spread), as shown in the README:
    flagged: {
      type: 'query',
      input: z.void(),
      output: z.number(),
      audit: true,
    },
    feed: {
      type: 'subscription',
      input: z.object({ topic: z.string() }),
      output: item,
    },
    nested: { deep: { type: 'mutation', input: z.void(), output: z.number() } },
  });

  it('produces the same client types as the plain form', () => {
    expectTypeOf<
      inferRouterInputs<ContractRouter<typeof built>>
    >().toEqualTypeOf<inferRouterInputs<ContractRouter<typeof plain>>>();
    expectTypeOf<
      inferRouterOutputs<ContractRouter<typeof built>>
    >().toEqualTypeOf<inferRouterOutputs<ContractRouter<typeof plain>>>();
    expectTypeOf<InferContractInputs<typeof built>>().toEqualTypeOf<
      InferContractInputs<typeof plain>
    >();
    expectTypeOf<InferContractOutputs<typeof built>>().toEqualTypeOf<
      InferContractOutputs<typeof plain>
    >();
    expectTypeOf(built.list.type).toEqualTypeOf<'query'>();
    expectTypeOf(built.remove.audit).toEqualTypeOf<true>();
  });

  it('produces plain data equal to the literal form, keeping schema identity', () => {
    expect({ ...built.remove }).toEqual({
      type: 'mutation',
      input: built.list.input,
      output: built.remove.output,
      audit: true,
      tags: ['x'],
    });
    expect(built.remove.input).toBe(built.list.input); // shared base, same object
    expect(Object.keys(built.health)).toEqual(['type', 'input', 'output']);
  });

  it('rejects builder-owned keys in extraOptions and a second .input()', () => {
    // Type-level only: never called.
    const _typeOnly = () => {
      // @ts-expect-error `type` is owned by the builder
      c.output(z.number()).query().extraOptions({ type: 'mutation' });
      // @ts-expect-error a contract has one input
      byOrg.input(z.string());
      // @ts-expect-error terminals need an output first
      byOrg.query();
    };
    expect(_typeOnly).toBeTypeOf('function');
  });

  it('works with createContractRouter and the conformance check', () => {
    const router = createContractRouter<typeof built>({
      list: pub
        .input(built.list.input)
        .output(built.list.output)
        .query(() => []),
      remove: pub
        .input(built.remove.input)
        .output(built.remove.output)
        .mutation(() => ({ ok: true })),
      health: pub
        .input(built.health.input)
        .output(built.health.output)
        .query(() => 'ok' as const),
      flagged: pub
        .input(built.flagged.input)
        .output(built.flagged.output)
        .query(() => 1),
      feed: pub.input(built.feed.input).subscription(async function* () {
        yield { id: '1' };
      }),
      nested: createContractRouter<typeof built.nested>({
        deep: pub
          .input(built.nested.deep.input)
          .output(built.nested.deep.output)
          .mutation(() => 1),
      }),
    });
    expect(() => assertContractConformance(router, built)).not.toThrow();
  });

  it('keeps extras through relaxContractOutputs', () => {
    const relaxed = relaxContractOutputs(built, () => {});
    expect(relaxed.remove.audit).toBe(true);
    expect(relaxed.remove.input).toBe(built.remove.input);
    // an un-extended builder entry keeps a working .extraOptions, carrying
    // the relaxed output:
    const extended = relaxed.health.extraOptions({ audit: true });
    expect(extended.output).toBe(relaxed.health.output);
    expect(extended.output).not.toBe(built.health.output);
    expect(extended.audit).toBe(true);
  });

  it('accepts type-only input/output via generics (z.custom<T>())', () => {
    type Q = { id: string };
    type R = { name: string };
    const typed = defineContract({
      get: c.input<Q>().output<R>().query(),
      ping: c.output<'pong'>().query(),
      mixed: c
        .input(z.object({ n: z.number() }))
        .output<R>()
        .mutation(),
    });
    type In = InferContractInputs<typeof typed>;
    expectTypeOf<In['get']>().toEqualTypeOf<Q>();
    expectTypeOf<In['mixed']>().toEqualTypeOf<{ n: number }>();
    expectTypeOf(typed.ping.input).toEqualTypeOf<z.ZodVoid>();
    type Out = InferContractOutputs<typeof typed>;
    expectTypeOf<Out['get']>().toEqualTypeOf<R>();
    expectTypeOf<Out['ping']>().toEqualTypeOf<'pong'>();
    expectTypeOf<Out['mixed']>().toEqualTypeOf<R>();
    // runtime: unvalidated passthrough
    expect(typed.get.input.parse({ anything: 1 })).toEqual({ anything: 1 });
    expect(typed.ping.input.parse(undefined)).toBeUndefined();

    const router = createContractRouter<typeof typed>({
      get: pub
        .input(typed.get.input)
        .output(typed.get.output)
        .query(({ input }) => ({ name: input.id })),
      ping: pub
        .input(typed.ping.input)
        .output(typed.ping.output)
        .query(() => 'pong' as const),
      mixed: pub
        .input(typed.mixed.input)
        .output(typed.mixed.output)
        .mutation(() => ({ name: 'x' })),
    });
    expect(() => assertContractConformance(router, typed)).not.toThrow();
  });
});

describe('client-side type synthesis', () => {
  type R = ContractRouter<typeof contract, Meta>;
  type In = inferRouterInputs<R>;
  type Out = inferRouterOutputs<R>;

  it('keeps Date as Date with transformer: true and serializes with false', () => {
    expectTypeOf<Out['getThing']['when']>().toEqualTypeOf<Date>();
    type SerializedOut = inferRouterOutputs<
      ContractRouter<typeof contract, Meta, false>
    >;
    expectTypeOf<SerializedOut['getThing']['when']>().toEqualTypeOf<string>();
  });

  it('uses the pre-parse wire shape for inputs (.default() becomes optional)', () => {
    expectTypeOf<In['setThing']>().toEqualTypeOf<{
      page?: number | undefined;
    }>();
  });

  it('resolves nested contracts', () => {
    expectTypeOf<Out['nested']['deep']>().toEqualTypeOf<{ ok: boolean }>();
  });

  it('is accepted by createTRPCClient without any server import', async () => {
    const { createTRPCClient, httpBatchLink } = await import('@trpc/client');
    const client = createTRPCClient<R>({
      links: [
        httpBatchLink({
          url: 'http://127.0.0.1:0',
          // `ContractRouter` declares transformer: true, so the link
          // correctly *requires* one — proof the TTransformer flag reaches
          // the client. An identity transformer keeps the test dep-free.
          transformer: { serialize: (v) => v, deserialize: (v) => v },
        }),
      ],
    });
    expectTypeOf(client.getThing.query).parameter(0).toEqualTypeOf<{
      id: string;
    }>();
    expectTypeOf(client.nested.deep.mutate).returns.resolves.toEqualTypeOf<{
      ok: boolean;
    }>();
  });

  it('InferContractInputs/Outputs read straight off the contract', () => {
    type CIn = InferContractInputs<typeof contract>;
    type COut = InferContractOutputs<typeof contract>;
    expectTypeOf<CIn['getThing']>().toEqualTypeOf<{ id: string }>();
    expectTypeOf<COut['nested']['deep']>().toEqualTypeOf<{ ok: boolean }>();
  });
});

describe('checkContractConformance (runtime)', () => {
  it('passes for a conforming router', () => {
    expect(checkContractConformance(conformingRouter(), contract)).toEqual([]);
    expect(() =>
      assertContractConformance(conformingRouter(), contract),
    ).not.toThrow();
  });

  it('flags a lookalike input schema that is not the contract object', () => {
    const router = t.router({
      getThing: pub
        .input(z.object({ id: z.string() })) // same static shape, no .uuid()
        .output(contract.getThing.output)
        .query(() => ({ name: 'x', when: new Date() })),
    });
    expect(
      checkContractConformance(router, { getThing: contract.getThing }),
    ).toEqual([
      "getThing: .input() is missing or is not the contract's schema object",
    ]);
  });

  it('flags a missing .output()', () => {
    const router = t.router({
      getThing: pub
        .input(contract.getThing.input)
        .query(() => ({ name: 'x', when: new Date(), leaked: 'secret' })),
    });
    expect(
      checkContractConformance(router, { getThing: contract.getThing }),
    ).toEqual([
      "getThing: .output() is missing or is not the contract's schema object",
    ]);
  });

  it('flags missing, extra, and wrong-kind procedures', () => {
    const router = t.router({
      getThing: pub
        .input(contract.getThing.input)
        .output(contract.getThing.output)
        .mutation(() => ({ name: 'x', when: new Date() })),
      stray: pub.query(() => 1),
    });
    const violations = checkContractConformance(router, {
      getThing: contract.getThing,
      setThing: contract.setThing,
    });
    expect(violations).toEqual([
      'stray: not declared in the contract',
      "getThing: contract says 'query', procedure is 'mutation'",
      'setThing: declared in the contract but not mounted',
    ]);
  });

  it('recurses into nested sub-routers and aggregates in the thrown error', () => {
    const router = t.router({
      getThing: pub
        .input(contract.getThing.input)
        .output(contract.getThing.output)
        .query(() => ({ name: 'x', when: new Date() })),
      setThing: pub
        .input(contract.setThing.input)
        .output(contract.setThing.output)
        .mutation(() => ({ ok: true })),
      nested: t.router({
        deep: pub
          .input(z.void()) // lookalike, not the contract's schema
          .output(contract.nested.deep.output)
          .mutation(() => ({ ok: true })),
      }),
    });
    expect(checkContractConformance(router, contract)).toEqual([
      "nested.deep: .input() is missing or is not the contract's schema object",
    ]);
    expect(() => assertContractConformance(router, contract)).toThrow(
      /nested\.deep/,
    );
  });

  it('exempts subscriptions from the output check', () => {
    const subContract = defineContract({
      feed: {
        type: 'subscription',
        input: z.object({ topic: z.string() }),
        output: z.object({ event: z.string() }),
      },
    });
    const router = t.router({
      feed: pub.input(subContract.feed.input).subscription(async function* () {
        yield { event: 'hello' };
      }),
    });
    expect(checkContractConformance(router, subContract)).toEqual([]);
  });
});

describe('relaxContractOutputs', () => {
  const strict = defineContract({
    getStat: {
      type: 'query',
      input: z.void(),
      output: z.object({
        label: z.string().transform((s) => s.toUpperCase()),
        weight: z.number().default(1),
      }),
    },
    nested: {
      deep: {
        type: 'mutation',
        input: z.void(),
        output: z.object({ ok: z.boolean() }),
      },
    },
  });

  it('keeps the contract type identical', () => {
    const relaxed = relaxContractOutputs(strict);
    expectTypeOf(relaxed).toEqualTypeOf(strict);
  });

  it('applies defaults and transforms on the success path', () => {
    const relaxed = relaxContractOutputs(strict, () => {});
    expect(relaxed.getStat.output.parse({ label: 'ok' })).toEqual({
      label: 'OK',
      weight: 1,
    });
  });

  it('reports and passes the raw value through on failure', () => {
    const violations: OutputViolation[] = [];
    const relaxed = relaxContractOutputs(strict, (v) => violations.push(v));
    const garbage = { totally: 'wrong' };
    expect(relaxed.getStat.output.parse(garbage)).toBe(garbage);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.path).toBe('getStat');
    expect(violations[0]?.value).toBe(garbage);
  });

  it('recurses into nested contracts with dotted paths', () => {
    const violations: OutputViolation[] = [];
    const relaxed = relaxContractOutputs(strict, (v) => violations.push(v));
    relaxed.nested.deep.output.parse('nope');
    expect(violations[0]?.path).toBe('nested.deep');
  });

  it('handles schemas with async refinements (sync .parse() unaffected, see above)', async () => {
    const violations: OutputViolation[] = [];
    const relaxed = relaxContractOutputs(
      defineContract({
        a: {
          type: 'query',
          input: z.void(),
          output: z.string().refine(async (s) => s === 'ok'),
        },
      }),
      (v) => violations.push(v),
    );
    await expect(relaxed.a.output.parseAsync('ok')).resolves.toBe('ok');
    await expect(relaxed.a.output.parseAsync('bad')).resolves.toBe('bad');
    expect(violations.map((v) => v.path)).toEqual(['a']);

    const router = t.router({
      a: pub
        .input(relaxed.a.input)
        .output(relaxed.a.output)
        .query(() => 'bad'),
    });
    await expect(
      t.createCallerFactory(router)({ userId: 'u1' }).a(),
    ).resolves.toBe('bad');
  });

  it('end to end: a drifted handler reports instead of throwing', async () => {
    const violations: OutputViolation[] = [];
    const relaxed = relaxContractOutputs(strict, (v) => violations.push(v));
    const router = t.router({
      getStat: pub
        .input(relaxed.getStat.input)
        .output(relaxed.getStat.output)
        // Handler return type is checked against z.output, so simulate
        // runtime drift (a wider DB row) past the compiler:
        .query(() => ({ label: 'x', weight: 'oops' }) as never),
    });
    const caller = t.createCallerFactory(router)({ userId: 'u1' });
    await expect(caller.getStat()).resolves.toEqual({
      label: 'x',
      weight: 'oops',
    });
    expect(violations[0]?.path).toBe('getStat');
    // conformance still holds against the relaxed contract:
    expect(
      checkContractConformance(router, { getStat: relaxed.getStat }),
    ).toEqual([]);
  });
});

describe('ExtendRouter (incremental client migration)', () => {
  const legacyRouter = t.router({
    routerA: t.router({
      hello: pub
        .input(z.void())
        .output(z.string())
        .query(() => 'hi'),
    }),
    routerB: t.router({
      old: pub
        .input(z.void())
        .output(z.number())
        .query(() => 1),
    }),
  });
  type Legacy = typeof legacyRouter;
  type Migrated = ExtendRouter<
    Legacy,
    { routerB: ContractRouter<typeof contract, Meta> }
  >;
  type Out = inferRouterOutputs<Migrated>;

  it('keeps untouched slices and replaces overridden ones', () => {
    expectTypeOf<Out['routerA']['hello']>().toEqualTypeOf<string>();
    expectTypeOf<Out['routerB']['setThing']>().toEqualTypeOf<{ ok: boolean }>();
    // the legacy routerB.old procedure is gone:
    expectTypeOf<keyof Out['routerB'] & 'old'>().toBeNever();
  });

  it('is accepted by createTRPCClient', async () => {
    const { createTRPCClient, httpBatchLink } = await import('@trpc/client');
    const client = createTRPCClient<Migrated>({
      links: [httpBatchLink({ url: 'http://127.0.0.1:0' })],
    });
    expectTypeOf(
      client.routerA.hello.query,
    ).returns.resolves.toEqualTypeOf<string>();
    expectTypeOf(client.routerB.getThing.query).parameter(0).toEqualTypeOf<{
      id: string;
    }>();
  });

  it("root types come from the base — the base's transformer governs patched slices", () => {
    // `t` has no transformer, so even though the patch slice was written as
    // ContractRouter<..., true>, the merged root serializes Date → string.
    expectTypeOf<Out['routerB']['getThing']['when']>().toEqualTypeOf<string>();
  });
});
