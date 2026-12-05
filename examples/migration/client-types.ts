/**
 * Client-side router type during the migration: the legacy router type with
 * converted slices overlaid from their contracts. When every slice is
 * converted, replace all of this with `ContractRouter<typeof appContract>`
 * and the server import below goes away.
 */
import type { ContractRouter, ExtendRouter } from 'trpc-contract';

import type { billingContract } from './billing-contract';
import type { AppRouter } from './legacy-server'; // type-only, temporary

export type MigratedAppRouter = ExtendRouter<
  AppRouter,
  {
    // The base has no transformer; ExtendRouter takes root types (including
    // the transformer flag) from the base, so this slice follows it.
    billing: ContractRouter<typeof billingContract>;
  }
>;
