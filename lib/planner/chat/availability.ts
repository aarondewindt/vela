import 'server-only';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { Prisma } from '@/generated/prisma/client';
import { prisma } from '@/lib/prisma';
import { draftTransaction } from '../drafts/service';
import { fingerprint } from '../proposals/snapshot';
import {
  availabilitySnapshotHash,
  canonicalAvailabilitySnapshot,
  resolveEffectiveAvailability,
} from '../availability/resolver';
import {
  resolveAvailabilityWithClient,
  slotValueSchema,
  userToday,
  validateSlotSet,
} from '../availability/service';

const patchSchema = z
  .object({
    slotId: z.string().min(1),
    startMinute: z.number().int().min(0).max(1439).optional(),
    endMinute: z.number().int().min(1).max(1440).optional(),
    name: z.string().trim().min(1).max(120).nullable().optional(),
    guidance: z.string().trim().min(1).max(1000).nullable().optional(),
    policy: z
      .object({
        mode: z.enum(['ALL', 'ALLOW_ONLY', 'EXCLUDE']),
        categories: z.array(z.enum(['WORK', 'LIFE', 'LEISURE', 'REST'])).max(4),
      })
      .strict()
      .optional(),
  })
  .strict();
export const availabilityInstructionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('edit'), edits: z.array(patchSchema).min(1).max(100) }).strict(),
  z.object({ action: z.literal('template'), templateId: z.uuid() }).strict(),
  z.object({ action: z.literal('reset') }).strict(),
  z.object({ action: z.literal('unavailable') }).strict(),
]);
type Instruction = z.output<typeof availabilityInstructionSchema>;
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const dateValue = (date: string) => new Date(`${date}T00:00:00Z`);
const conflict = (message: string) => new TRPCError({ code: 'CONFLICT', message });

async function authorize(tx: Prisma.TransactionClient, userId: string, conversationId: string) {
  const conversation = await tx.aiConversation.findFirst({
    where: { id: conversationId, userId, scope: 'planner' },
  });
  if (!conversation) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Planner conversation not found.' });
  }
  return conversation;
}
async function transaction<T>(operation: (tx: Prisma.TransactionClient) => Promise<T>) {
  return draftTransaction(async (tx) => {
    await tx.$executeRaw`LOCK TABLE "ai_conversations", "ai_messages", "planner_availability_proposals" IN SHARE ROW EXCLUSIVE MODE`;
    return operation(tx);
  }, true);
}
async function build(
  tx: Prisma.TransactionClient,
  userId: string,
  date: string,
  instruction: Instruction
) {
  if (date < (await userToday(tx, userId, new Date())).today) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Past availability cannot be edited.' });
  }
  const current = await resolveAvailabilityWithClient(tx, userId, date);
  const before = canonicalAvailabilitySnapshot(current);
  let afterSlots = current.slots.map((slot) => ({
    startMinute: slot.startMinute,
    endMinute: slot.endMinute,
    name: slot.name,
    guidance: slot.guidance,
    policy: slot.policy,
    sourceTemplateId: slot.sourceTemplateId ?? current.templateId,
    sourceTemplateRevisionId: slot.sourceTemplateRevisionId ?? current.templateRevisionId,
    sourceLogicalSlotId: slot.sourceLogicalSlotId ?? slot.logicalSlotId,
  }));
  let afterOrigin = 'DATE_OVERRIDE';
  let templateName: string | null = null;
  let weeklyHash: string | null = null;
  if (instruction.action === 'edit') {
    const ids = instruction.edits.map((edit) => edit.slotId);
    if (
      new Set(ids).size !== ids.length ||
      ids.some((id) => !current.slots.some((slot) => slot.id === id))
    ) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Choose existing slots from this date; do not guess slot identities.',
      });
    }
    afterSlots = afterSlots.map((slot, index) => {
      const edit = instruction.edits.find((item) => item.slotId === current.slots[index].id);
      if (!edit) {
        return slot;
      }
      const { slotId: _id, ...patch } = edit;
      return { ...slot, ...patch };
    });
  } else if (instruction.action === 'template') {
    const revision = await tx.availabilityTemplateRevision.findFirst({
      where: {
        templateId: instruction.templateId,
        effectiveDate: { lte: dateValue(date) },
        template: { userId, archivedAt: null },
      },
      orderBy: { effectiveDate: 'desc' },
      include: { slots: { orderBy: { position: 'asc' } } },
    });
    if (!revision) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'An available owned template for this date was not found.',
      });
    }
    templateName = revision.name;
    afterSlots = revision.slots.map((slot) => ({
      startMinute: slot.startMinute,
      endMinute: slot.endMinute,
      name: slot.name,
      guidance: slot.guidance,
      policy: { mode: slot.policyMode, categories: slot.policyCategories },
      sourceTemplateId: revision.templateId,
      sourceTemplateRevisionId: revision.id,
      sourceLogicalSlotId: slot.logicalSlotId,
    }));
  } else if (instruction.action === 'reset') {
    const weekly = await resolveAvailabilityWithClient(tx, userId, date, true);
    weeklyHash = availabilitySnapshotHash(weekly);
    afterOrigin = weekly.origin;
    templateName = weekly.templateName;
    afterSlots = weekly.slots.map((slot) => ({
      startMinute: slot.startMinute,
      endMinute: slot.endMinute,
      name: slot.name,
      guidance: slot.guidance,
      policy: slot.policy,
      sourceTemplateId: slot.sourceTemplateId ?? weekly.templateId,
      sourceTemplateRevisionId: slot.sourceTemplateRevisionId ?? weekly.templateRevisionId,
      sourceLogicalSlotId: slot.sourceLogicalSlotId ?? slot.logicalSlotId,
    }));
  } else {
    afterSlots = [];
  }
  const validated = afterSlots.map((slot) => {
    const result = slotValueSchema.safeParse({
      startMinute: slot.startMinute,
      endMinute: slot.endMinute,
      name: slot.name,
      guidance: slot.guidance,
      policy: slot.policy,
    });
    if (!result.success) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: result.error.issues[0]?.message ?? 'Invalid availability.',
      });
    }
    return { ...slot, ...result.data };
  });
  try {
    validateSlotSet(validated);
    resolveEffectiveAvailability({
      date,
      timezonePeriods: [{ effectiveDate: date, timezone: current.timezone }],
      weeklyAssignments: [],
      templates: [],
      dateOverrides: [
        {
          id: 'preview',
          date,
          slots: validated.map((slot, position) => ({ ...slot, id: String(position), position })),
        },
      ],
    });
  } catch (error) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: error instanceof Error ? error.message : 'Invalid availability.',
    });
  }
  const after = { origin: afterOrigin, templateName, slots: validated };
  const baseHash = availabilitySnapshotHash(current);
  const comparisonHash = fingerprint({ baseHash, after, weeklyHash });
  return {
    date,
    timezone: current.timezone,
    action: instruction.action,
    before,
    after,
    baseHash,
    comparisonHash,
  };
}

export const workspaceAvailability = {
  async listTemplates(userId: string, conversationId: string, date: string) {
    await authorize(prisma, userId, conversationId);
    const templates = await prisma.availabilityTemplate.findMany({
      where: { userId, archivedAt: null },
      include: {
        revisions: {
          where: { effectiveDate: { lte: dateValue(date) } },
          orderBy: { effectiveDate: 'desc' },
          take: 1,
        },
      },
      take: 100,
    });
    return templates.flatMap((template) =>
      template.revisions[0] ? [{ id: template.id, name: template.revisions[0].name }] : []
    );
  },
  async propose(
    userId: string,
    conversationId: string,
    id: string,
    date: string,
    raw: Instruction,
    messageId: string
  ) {
    const instruction = availabilityInstructionSchema.parse(raw);
    return transaction(async (tx) => {
      await authorize(tx, userId, conversationId);
      const inputHash = fingerprint({ conversationId, date, instruction });
      const existing = await tx.plannerAvailabilityProposal.findUnique({ where: { id } });
      if (existing) {
        if (existing.conversationId !== conversationId || existing.inputHash !== inputHash) {
          throw conflict('This request ID was used for another preview.');
        }
        return existing;
      }
      const latest = await tx.aiMessage.findFirst({
        where: { conversationId, role: 'user' },
        orderBy: { position: 'desc' },
        select: { id: true },
      });
      if (latest?.id !== messageId) {
        throw conflict('This turn is no longer current. Send a new message.');
      }
      const preview = await build(tx, userId, date, instruction);
      await tx.plannerAvailabilityProposal.updateMany({
        where: { conversationId, status: 'PENDING' },
        data: { status: 'SUPERSEDED' },
      });
      return tx.plannerAvailabilityProposal.create({
        data: {
          id,
          conversationId,
          inputHash,
          instruction: json(instruction),
          preview: json(preview),
        },
      });
    });
  },
  async get(userId: string, conversationId: string, id: string) {
    await authorize(prisma, userId, conversationId);
    const row = await prisma.plannerAvailabilityProposal.findFirst({
      where: { id, conversationId },
    });
    if (!row) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Availability preview not found.' });
    }
    return row;
  },
  async resolve(userId: string, conversationId: string, id: string, action: 'apply' | 'discard') {
    return transaction(async (tx) => {
      const conversation = await authorize(tx, userId, conversationId);
      const row = await tx.plannerAvailabilityProposal.findFirst({ where: { id, conversationId } });
      if (!row) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Availability preview not found.' });
      }
      if (
        (action === 'apply' && row.status === 'APPLIED') ||
        (action === 'discard' && row.status === 'DISCARDED')
      ) {
        return row;
      }
      if (row.status !== 'PENDING') {
        throw conflict('This preview is no longer pending.');
      }
      if (
        conversation.activeGenerationId &&
        conversation.generationStartedAt &&
        conversation.generationStartedAt.getTime() > Date.now() - 180000
      ) {
        throw conflict('Wait for the response to finish before applying a preview.');
      }
      if (action === 'apply') {
        const saved = row.preview as { date: string; comparisonHash: string };
        const instruction = availabilityInstructionSchema.parse(row.instruction);
        const fresh = await build(tx, userId, saved.date, instruction);
        if (fresh.comparisonHash !== saved.comparisonHash) {
          throw conflict('Availability or the selected template changed. Request a new preview.');
        }
        if (instruction.action === 'reset') {
          await tx.dateAvailabilityOverride.deleteMany({
            where: { userId, date: dateValue(saved.date) },
          });
        } else {
          const slots = fresh.after.slots.map((slot, position) => ({
            position,
            startMinute: slot.startMinute,
            endMinute: slot.endMinute,
            name: slot.name,
            guidance: slot.guidance,
            policyMode: slot.policy.mode,
            policyCategories: slot.policy.categories,
            sourceTemplateId: slot.sourceTemplateId,
            sourceTemplateRevisionId: slot.sourceTemplateRevisionId,
            sourceLogicalSlotId: slot.sourceLogicalSlotId,
          }));
          if (instruction.action === 'edit' && fresh.before.origin === 'DATE_OVERRIDE') {
            for (let index = 0; index < slots.length; index += 1) {
              await tx.dateAvailabilitySlot.update({
                where: { id: fresh.before.slots[index].id },
                data: slots[index],
              });
            }
          } else {
            await tx.dateAvailabilityOverride.upsert({
              where: { userId_date: { userId, date: dateValue(saved.date) } },
              create: {
                userId,
                date: dateValue(saved.date),
                source: 'planner-chat',
                slots: { create: slots },
              },
              update: { source: 'planner-chat', slots: { deleteMany: {}, create: slots } },
            });
          }
          await resolveAvailabilityWithClient(tx, userId, saved.date);
        }
      }
      return tx.plannerAvailabilityProposal.update({
        where: { id },
        data: { status: action === 'apply' ? 'APPLIED' : 'DISCARDED' },
      });
    });
  },
};
