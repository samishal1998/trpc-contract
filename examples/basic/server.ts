/** The server: an ordinary tRPC router, type-checked against the contract. */
import { initTRPC, TRPCError } from '@trpc/server';
import { createContractRouterFactory } from 'trpc-contract';

import { todosContract as k } from './contract';

type Todo = { id: string; title: string; done: boolean };
export type Ctx = { userId: string | null };

const t = initTRPC.context<Ctx>().create();
// Bind once. meta type and transformer flag are inferred from `t`.
const createContractRouter = createContractRouterFactory(t);
export const createCallerFactory = t.createCallerFactory;

// Auth stays a server decision: the contract doesn't know about it.
const publicProcedure = t.procedure;
const authedProcedure = t.procedure.use(({ ctx, next }) => {
  if (!ctx.userId) throw new TRPCError({ code: 'UNAUTHORIZED' });
  return next({ ctx: { userId: ctx.userId } });
});

export function createTodosRouter(store = new Map<string, Todo>()) {
  const listeners = new Set<
    (e: { id: string; kind: 'created' | 'toggled' }) => void
  >();
  const emit = (e: { id: string; kind: 'created' | 'toggled' }) => {
    for (const l of listeners) l(e);
  };
  const find = (id: string) => {
    const todo = store.get(id);
    if (!todo) throw new TRPCError({ code: 'NOT_FOUND' });
    return todo;
  };

  // Always pass the contract's own schema objects to .input()/.output().
  return createContractRouter<typeof k>({
    list: publicProcedure
      .input(k.list.input)
      .output(k.list.output)
      .query(({ input }) =>
        [...store.values()].filter(
          (t) => input.done === undefined || t.done === input.done,
        ),
      ),
    get: publicProcedure
      .input(k.get.input)
      .output(k.get.output)
      .query(({ input }) => find(input.id)),
    toggle: authedProcedure
      .input(k.toggle.input)
      .output(k.toggle.output)
      .mutation(({ input }) => {
        const todo = find(input.id);
        todo.done = !todo.done;
        emit({ id: todo.id, kind: 'toggled' });
        return todo;
      }),
    create: authedProcedure
      .input(k.create.input)
      .output(k.create.output)
      .mutation(({ input }) => {
        const todo = { id: String(store.size + 1), ...input };
        store.set(todo.id, todo);
        emit({ id: todo.id, kind: 'created' });
        return todo;
      }),
    // No .output() on subscriptions: tRPC infers it from the generator, and
    // the compiler checks each yield against the contract's per-event schema.
    changes: publicProcedure
      .input(k.changes.input)
      .subscription(async function* ({ signal }) {
        const queue: { id: string; kind: 'created' | 'toggled' }[] = [];
        let wake: (() => void) | undefined;
        const listener = (e: (typeof queue)[number]) => {
          queue.push(e);
          wake?.();
        };
        listeners.add(listener);
        signal?.addEventListener('abort', () => wake?.());
        try {
          while (!signal?.aborted) {
            const next = queue.shift();
            if (next) yield next;
            else await new Promise<void>((r) => (wake = r));
          }
        } finally {
          listeners.delete(listener);
        }
      }),
    // Nested contract → nested contract router.
    admin: createContractRouter<typeof k.admin>({
      reset: authedProcedure
        .input(k.admin.reset.input)
        .output(k.admin.reset.output)
        .mutation(() => {
          const removed = store.size;
          store.clear();
          return { removed };
        }),
    }),
  });
}
