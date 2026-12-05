/** Reusable base procedures in their own file, like a typical `./trpc`. */
import { initTRPC } from '@trpc/server';
import { z } from 'zod';

import { withPage } from './shared-schemas';

const t = initTRPC.create();
const orgId = z.string().min(1);

export const router = t.router;
export const withOrg = t.procedure.input(z.object({ orgId }));
/** `withPage` is a function, so it can't be inlined: it stays an import. */
export const paged = t.procedure.input(withPage({ q: z.string() }));
