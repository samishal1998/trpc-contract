import { c, defineContract } from 'trpc-contract';
import { z } from 'zod';

export const billingContract = defineContract({
  invoices: c
    .input(z.object({ customerId: z.string() }))
    .output(z.array(z.object({ id: z.string(), cents: z.number().int() })))
    .query(),
});
