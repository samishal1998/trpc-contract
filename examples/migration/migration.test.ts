import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server';
import { checkContractConformance } from 'trpc-contract';
import { expect, expectTypeOf, it } from 'vitest';

import { billingContract } from './billing-contract';
import type { MigratedAppRouter } from './client-types';
import { appRouter } from './legacy-server';

it('migrated slice conforms; legacy slices are untouched', () => {
  // Check only the converted slice: the root has no contract yet.
  expect(
    checkContractConformance(appRouter._def.record.billing, billingContract),
  ).toEqual([]);
});

it('client type mixes legacy and contract slices', () => {
  type In = inferRouterInputs<MigratedAppRouter>;
  type Out = inferRouterOutputs<MigratedAppRouter>;
  expectTypeOf<Out['users']['byId']>().toEqualTypeOf<{
    id: string;
    name: string;
  }>();
  expectTypeOf<In['billing']['invoices']>().toEqualTypeOf<{
    customerId: string;
  }>();
  expectTypeOf<Out['billing']['invoices']>().toEqualTypeOf<
    { id: string; cents: number }[]
  >();
});
