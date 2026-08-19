import { z } from 'zod';

const nameSchema = z.string().min(1);

export const thingSchema = z.object({
  name: nameSchema,
  when: z.date(),
});

/** A helper function — cannot be flattened textually, must stay an import. */
export function withPage<T extends z.ZodRawShape>(shape: T) {
  return z.object({ ...shape, page: z.number().default(1) });
}
