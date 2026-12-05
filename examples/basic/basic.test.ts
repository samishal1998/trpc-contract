import type { AddressInfo } from 'node:net';

import { createHTTPServer } from '@trpc/server/adapters/standalone';
import { assertContractConformance } from 'trpc-contract';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  expectTypeOf,
  it,
} from 'vitest';

import {
  createTodosClient,
  type TodosInputs,
  type TodosOutputs,
} from './client';
import { relaxedTodosContract, todosContract } from './contract';
import { createCallerFactory, createTodosRouter } from './server';

// The one test every contract-backed router should have: it catches
// lookalike schemas, a missing .output(), and unmounted/undeclared keys.
it('router conforms to its contract', () => {
  assertContractConformance(createTodosRouter(), todosContract);
});

it('client types come from the contract', () => {
  expectTypeOf<TodosInputs['create']>().toEqualTypeOf<{
    title: string;
    done?: boolean | undefined;
  }>();
  expectTypeOf<TodosOutputs['admin']['reset']>().toEqualTypeOf<{
    removed: number;
  }>();
});

describe('over HTTP', () => {
  const server = createHTTPServer({
    router: createTodosRouter(),
    createContext: ({ req }) => ({
      userId: (req.headers['x-user-id'] as string) ?? null,
    }),
  });
  let url = '';
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('round-trips through a client that never imported the server', async () => {
    const client = createTodosClient(url, 'u1');
    const created = await client.create.mutate({ title: 'write docs' });
    expect(created).toEqual({ id: '1', title: 'write docs', done: false });
    await client.toggle.mutate({ id: '1' });
    expect(await client.list.query({ done: true })).toHaveLength(1);
  });

  it('input validation comes from the contract schema', async () => {
    const client = createTodosClient(url, 'u1');
    await expect(client.create.mutate({ title: '' })).rejects.toThrow();
  });

  it('auth stays a server concern', async () => {
    const anonymous = createTodosClient(url);
    await expect(anonymous.admin.reset.mutate()).rejects.toThrow(
      /UNAUTHORIZED/,
    );
  });
});

it('subscriptions yield the contract per-event shape', async () => {
  const ac = new AbortController();
  const caller = createCallerFactory(createTodosRouter())(
    { userId: 'u1' },
    { signal: ac.signal },
  );
  const events = (await caller.changes())[Symbol.asyncIterator]();
  const first = events.next(); // starts the generator, which subscribes
  await caller.create({ title: 'a' });
  expect((await first).value).toEqual({ id: '1', kind: 'created' });
  ac.abort();
});

it('relaxed outputs report drift instead of throwing', () => {
  const drifted = { id: '1', title: '', done: 'nope' }; // fails todoSchema
  // console.warn is the example's reporter; silence it here.
  const warn = console.warn;
  console.warn = () => {};
  try {
    expect(relaxedTodosContract.get.output.parse(drifted)).toBe(drifted);
    expect(() => todosContract.get.output.parse(drifted)).toThrow();
  } finally {
    console.warn = warn;
  }
});
