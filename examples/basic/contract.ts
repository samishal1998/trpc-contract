/**
 * The contract: plain data shared by server and client.
 * It imports zod and shared schemas only, never server code.
 */
import { c, defineContract, relaxContractOutputs } from 'trpc-contract';
import { z } from 'zod';

export const todoSchema = z.object({
  id: z.string(),
  title: z.string().min(1),
  done: z.boolean(),
});

// A partial chain is a reusable base, like a tRPC base procedure.
const byId = c.input(z.object({ id: z.string() }));

export const todosContract = defineContract({
  // Builder form
  list: c
    .input(z.object({ done: z.boolean().optional() }))
    .output(z.array(todoSchema))
    .query(),
  get: byId.output(todoSchema).query(),
  toggle: byId.output(todoSchema).mutation(),

  // Plain form, mixed in freely. `.default()` makes `done` optional on the
  // wire (clients see the z.input type) while the handler receives a boolean.
  create: {
    type: 'mutation',
    input: z.object({
      title: z.string().min(1),
      done: z.boolean().default(false),
    }),
    output: todoSchema,
  },

  // Subscriptions: `output` is the shape of EACH yielded event.
  changes: c
    .output(z.object({ id: z.string(), kind: z.enum(['created', 'toggled']) }))
    .subscription(),

  // A nested contract becomes a nested sub-router.
  admin: {
    // Extra fields ride along on the entry; the library ignores them, your
    // own tooling (docs, audit, codegen) can read them.
    reset: c
      .output(z.object({ removed: z.number() }))
      .mutation()
      .extraOptions({ audit: true }),
  },
});

/**
 * Optional: report output drift instead of throwing (a 500) in production.
 * Wrap where the contract is defined so server and client share the same
 * schema objects.
 */
export const relaxedTodosContract = relaxContractOutputs(todosContract, (v) => {
  console.warn(`[output drift] ${v.path}`, v.error.issues);
});
