/** Fixture router exercising every generator path. Never imported by src. */
import { initTRPC } from '@trpc/server';
import { z } from 'zod';

import { userModelSchema } from './allowed-models';
import { thingSchema, withPage } from './shared-schemas';

const t = initTRPC.context<{ userId: string }>().create();
const pub = t.procedure;

/** Local, non-exported — must be inlined in BOTH modes. */
const localOutput = z.object({ ok: z.boolean() });

/** Non-zod input: a hand-rolled Standard Schema (structurally typed). */
const countryInput = {
  '~standard': {
    version: 1 as const,
    vendor: 'fixture',
    validate: (value: unknown) => ({ value: String(value) }),
    types: undefined as unknown as { input: string; output: string },
  },
};

const nestedRouter = t.router({
  deep: pub
    .input(z.object({ id: z.string().uuid() }))
    .output(localOutput)
    .mutation(() => ({ ok: true })),
});

export const appRouter = t.router({
  getThing: pub
    .input(withPage({ id: z.string() }))
    .output(thingSchema)
    .query(() => ({ name: 'x', when: new Date() })),
  getUser: pub
    .input(z.object({ id: z.string() }))
    .output(userModelSchema)
    .query(({ input }) => ({ id: input.id, email: 'a@b.co' })),
  countThings: pub
    .input(z.object({ prefix: z.string() }))
    .query(() => ({ count: 1 })), // no .output() on purpose
  byCountry: pub
    .input(countryInput)
    .output(z.array(thingSchema))
    .query(() => []),
  watch: pub
    .input(z.object({ topic: z.string() }))
    .subscription(async function* () {
      yield { tick: 1 };
    }),
  nested: nestedRouter,
  inline: t.router({
    ping: pub
      .input(z.void())
      .output(z.literal('pong'))
      .query(() => 'pong' as const),
  }),
});
