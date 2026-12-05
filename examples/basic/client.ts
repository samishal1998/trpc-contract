/**
 * The client: typed from the contract alone. Note the imports: no server
 * file, only the contract (type-only) and @trpc packages.
 */
import { createTRPCClient, httpBatchLink } from '@trpc/client';
import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server';
import type { ContractRouter } from 'trpc-contract';

import type { todosContract } from './contract';

// The server has no data transformer, so pass `false` as the third argument
// (outputs are JSON-serialized: a Date would arrive as a string). With
// superjson on the server, leave it at the default `true`.
export type TodosRouter = ContractRouter<typeof todosContract, unknown, false>;

export type TodosInputs = inferRouterInputs<TodosRouter>;
export type TodosOutputs = inferRouterOutputs<TodosRouter>;

export function createTodosClient(url: string, userId?: string) {
  return createTRPCClient<TodosRouter>({
    links: [
      httpBatchLink({
        url,
        headers: () => (userId ? { 'x-user-id': userId } : {}),
      }),
    ],
  });
}
