/** Procedures whose `.input()` lives on a base procedure. Never imported by src. */
import { initTRPC } from '@trpc/server';
import { z } from 'zod';

import * as base from './base-procedures';
import { router, withOrg } from './base-procedures';

const t = initTRPC.create();
const withTeam = t.procedure.input(z.object({ teamId: z.string() }));

export const baseRouter = router({
  list: withOrg.output(z.array(z.string())).query(() => []),
  search: base.paged.output(z.number()).query(() => 1),
  members: withTeam.output(z.number()).query(() => 1),
  both: withTeam
    .input(z.object({ extra: z.string() }))
    .output(z.number())
    .query(() => 1),
});
