/**
 * An existing app mid-migration. `billing` is converted to a contract; the
 * `users` slice is still plain tRPC.
 */
import { initTRPC } from '@trpc/server';
import { createContractRouterFactory } from 'trpc-contract';
import { z } from 'zod';

import { billingContract } from './billing-contract';

const t = initTRPC.create();
const createContractRouter = createContractRouterFactory(t);

export const appRouter = t.router({
  // Not migrated yet: types only exist as `typeof appRouter`.
  users: t.router({
    byId: t.procedure
      .input(z.object({ id: z.string() }))
      .query(({ input }) => ({ id: input.id, name: 'Ada' })),
  }),
  // Migrated: a contract router mounts anywhere an ordinary router does.
  billing: createContractRouter<typeof billingContract>({
    invoices: t.procedure
      .input(billingContract.invoices.input)
      .output(billingContract.invoices.output)
      .query(() => [{ id: 'inv_1', cents: 1200 }]),
  }),
});

export type AppRouter = typeof appRouter;
