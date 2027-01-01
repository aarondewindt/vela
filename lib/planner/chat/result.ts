import { z } from 'zod';
import { reviewResultSchema } from '../review/schema';
export const planningResultSchema = z.object({
  date: z.iso.date(),
  draftUpdated: z.boolean().optional(),
  draftFailed: z.boolean().optional(),
  recordProposalId: z.uuid().optional(),
  availabilityProposalId: z.uuid().optional(),
  matches: z
    .array(z.object({ id: z.string(), label: z.string() }))
    .max(30)
    .optional(),
  proposalId: z.uuid().optional(),
  reply: z.string().max(16000),
  summary: z.string().max(16000).optional(),
  review: reviewResultSchema.optional(),
});
