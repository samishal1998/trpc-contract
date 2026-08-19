/**
 * Stand-in for a *generated* model-schema module (think prisma-zod output,
 * drizzle-zod select schemas, etc.) — the kind of module you allow-list in
 * flatten mode so the contract keeps importing it instead of inlining a
 * machine-generated blob.
 */
import { z } from 'zod';

export const userModelSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
});
