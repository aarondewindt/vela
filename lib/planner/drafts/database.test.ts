/** @jest-environment node */
jest.mock('server-only', () => ({}));
jest.mock('@/lib/ai/structured', () => ({ generateStructured: jest.fn() }));
jest.mock('@/lib/model-settings/service', () => ({ requireModelSelection: jest.fn() }));
jest.mock('@/lib/task-search/service', () => ({
  taskCollection: { status: jest.fn(), search: jest.fn() },
}));
jest.mock('@/lib/task-reviews/service', () => ({
  taskReviewService: { schedulerContext: jest.fn() },
}));
jest.mock('@/lib/prisma', () => {
  const { PrismaClient } = jest.requireActual('@/generated/prisma/client');
  const { PrismaPg } = jest.requireActual('@prisma/adapter-pg');
  const schema = `planner_drafts_${require('node:crypto').randomBytes(8).toString('hex')}`;
  return {
    schema,
    prisma: new PrismaClient({
      adapter: new PrismaPg(
        { connectionString: process.env.DATABASE_URL, options: `-c search_path=${schema},public` },
        { schema }
      ),
    }),
  };
});
import { readFileSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { prisma } from '@/lib/prisma';
import { Prisma } from '@/generated/prisma/client';
import { draftService } from './service';
import { editWorkingDraft } from './manual';
import { generateWorkingDraft } from './generation';
import { draftInstructions } from './planning';
import { draftCommandSchema } from './schema';
import type { z } from 'zod';
import { generateStructured } from '@/lib/ai/structured';
import { requireModelSelection } from '@/lib/model-settings/service';
import { AiError } from '@/lib/ai/errors';
import { plannerService } from '../service';
import { availabilityService } from '../availability/service';
const { schema } = jest.requireMock('@/lib/prisma');
const suite = process.env.VELA_PLANNER_DRAFT_DB_TESTS === '1' ? describe : describe.skip;
const date = '2030-01-07';
const at = (time: string) => new Date(`${date}T${time}:00Z`);
suite('persistent draft lifecycle on isolated PostgreSQL', () => {
  let owner: string;
  let taskId: string;
  const command = async (): Promise<z.input<typeof draftCommandSchema>> => {
    const { draft } = await draftService.read(owner, date);
    return {
      date,
      requestId: randomUUID(),
      draftId: draft?.id ?? null,
      expectedVersion: draft?.version ?? 0,
    };
  };
  const add = async () => ({
    ...(await command()),
    origin: 'manual' as const,
    label: 'Place work',
    document: {
      schemaVersion: 1 as const,
      operations: [
        {
          type: 'add' as const,
          explanation: 'Place task',
          block: {
            kind: 'TASK' as const,
            taskId,
            occurrenceId: null,
            startsAt: at('10:00').toISOString(),
            endsAt: at('10:30').toISOString(),
          },
        },
      ],
    },
  });
  beforeAll(async () => {
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`SET search_path TO "${schema}", public`);
      for (const dir of readdirSync('prisma/migrations')
        .sort()
        .filter((d) => d.startsWith('20'))) {
        await client.query(readFileSync(`prisma/migrations/${dir}/migration.sql`, 'utf8'));
      }
    } finally {
      await client.end();
    }
  }, 30000);
  beforeEach(async () => {
    owner = randomUUID();
    await prisma.user.create({
      data: {
        id: owner,
        name: 'Synthetic Planner',
        email: `${owner}@example.test`,
        timezone: 'UTC',
      },
    });
    taskId = (
      await prisma.task.create({
        data: { userId: owner, title: 'Synthetic work', estimatedMinutes: 60 },
      })
    ).id;
    await prisma.availabilityWindow.create({
      data: { userId: owner, weekday: 1, startMinute: 540, endMinute: 1020 },
    });
    await prisma.plannerTimezonePeriod.create({
      data: { userId: owner, effectiveDate: new Date('2000-01-01T00:00:00Z'), timezone: 'UTC' },
    });
    await prisma.availabilityTemplate
      .create({
        data: {
          userId: owner,
          logicalSlots: {
            create: {
              id: randomUUID(),
            },
          },
        },
      })
      .then(async (template) => {
        const logical = await prisma.availabilityTemplateSlot.findFirstOrThrow({
          where: { templateId: template.id },
        });
        await prisma.availabilityTemplateRevision.create({
          data: {
            templateId: template.id,
            effectiveDate: new Date('2000-01-01T00:00:00Z'),
            name: 'Default',
            slots: {
              create: {
                logicalSlotId: logical.id,
                position: 0,
                startMinute: 540,
                endMinute: 1020,
              },
            },
          },
        });
        await prisma.weeklyAvailabilityAssignment.create({
          data: {
            userId: owner,
            weekday: 1,
            effectiveDate: new Date('2000-01-01T00:00:00Z'),
            templateId: template.id,
          },
        });
      });
  });
  afterAll(async () => {
    try {
      await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await prisma.$disconnect();
    }
  });
  it('starts empty, applies initiating edit, persists history, truncates redo and cancels safely', async () => {
    expect((await draftService.read(owner, date)).draft).toBeNull();
    const input = await add();
    const receipt = await draftService.apply(owner, input);
    expect(await draftService.apply(owner, input)).toEqual(receipt);
    expect(await prisma.dailyPlan.count({ where: { userId: owner } })).toBe(0);
    expect(await prisma.taskOccurrence.count({ where: { userId: owner } })).toBe(0);
    let draft = (await draftService.read(owner, date)).draft!;
    expect(draft.state.blocks).toHaveLength(1);
    expect(draft.canUndo).toBe(true);
    await expect(draftService.cancel(owner, await command())).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    await draftService.history(owner, await command(), 'undo');
    draft = (await draftService.read(owner, date)).draft!;
    expect(draft.modified).toBe(false);
    expect(draft.canRedo).toBe(true);
    await draftService.history(owner, await command(), 'redo');
    await draftService.history(owner, await command(), 'undo');
    await draftService.apply(owner, await add());
    expect((await draftService.read(owner, date)).draft?.canRedo).toBe(false);
    await draftService.cancel(owner, { ...(await command()), confirmed: true });
    expect((await draftService.read(owner, date)).draft).toBeNull();
    expect(await prisma.dailyPlan.count({ where: { userId: owner } })).toBe(0);
  });
  it.each(['DONE', 'SKIPPED'] as const)(
    'accepts taskless leisure and records %s without changing tasks',
    async (outcome) => {
      await editWorkingDraft(owner, {
        ...(await command()),
        action: 'addLeisure',
        startsAt: `${date} 14:00:00`,
        endsAt: `${date} 14:30:00`,
      });
      await draftService.accept(owner, await command());
      const block = await prisma.dailyBlock.findFirstOrThrow({
        where: { userId: owner, category: 'LEISURE' },
      });
      expect(block).toMatchObject({ title: 'Leisure', taskOccurrenceId: null, source: 'MANUAL' });
      await plannerService.updateBlockOutcome(owner, {
        date,
        blockId: block.id,
        outcome,
        completeTask: true,
      });
      expect((await prisma.dailyBlock.findUniqueOrThrow({ where: { id: block.id } })).status).toBe(
        outcome
      );
      expect((await prisma.task.findUniqueOrThrow({ where: { id: taskId } })).status).toBe(
        'BACKLOG'
      );
      expect(await prisma.taskOccurrence.count({ where: { userId: owner } })).toBe(0);
    }
  );
  it('races create and edits without lost writes; rejects key reuse and foreign owners', async () => {
    const input = await add();
    const results = await Promise.allSettled([
      draftService.apply(owner, input),
      draftService.apply(owner, { ...input, requestId: randomUUID() }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await prisma.plannerDraft.count({ where: { userId: owner, status: 'OPEN' } })).toBe(1);
    await expect(
      draftService.apply(owner, { ...input, label: 'Different payload' })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const other = randomUUID();
    await prisma.user.create({
      data: { id: other, name: 'Other', email: `${other}@example.test` },
    });
    await prisma.plannerTimezonePeriod.create({
      data: { userId: other, effectiveDate: new Date('2000-01-01T00:00:00Z'), timezone: 'UTC' },
    });
    await expect(draftService.accept(other, await command())).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });
  it('accepts atomically once, preserves old plan/checkins and never changes existing progress', async () => {
    const occurrence = await prisma.taskOccurrence.create({
      data: {
        userId: owner,
        taskId,
        occurrenceDate: at('00:00'),
        origin: 'MANUAL',
        status: 'SCHEDULED',
      },
    });
    const plan = await prisma.dailyPlan.create({
      data: { userId: owner, planDate: at('00:00'), timezone: 'UTC', status: 'ACTIVE' },
    });
    const block = await prisma.dailyBlock.create({
      data: {
        userId: owner,
        planId: plan.id,
        title: 'Original work',
        taskOccurrenceId: occurrence.id,
        startsAt: at('10:00'),
        endsAt: at('10:30'),
        durationMinutes: 30,
        source: 'PLANNER',
        category: 'WORK',
      },
    });
    const checkin = await prisma.checkin.create({
      data: {
        userId: owner,
        planId: plan.id,
        blockId: block.id,
        taskOccurrenceId: occurrence.id,
        brief: 'Synthetic historical check-in',
      },
    });
    const input = {
      ...(await command()),
      origin: 'manual' as const,
      label: 'Move task',
      document: {
        schemaVersion: 1 as const,
        operations: [
          {
            type: 'move' as const,
            blockId: block.id,
            startsAt: at('11:00').toISOString(),
            endsAt: at('11:30').toISOString(),
            explanation: 'Move work',
          },
        ],
      },
    };
    await draftService.apply(owner, input);
    expect(
      (await prisma.dailyBlock.findUniqueOrThrow({ where: { id: block.id } })).startsAt
    ).toEqual(at('10:00'));
    const accept = await command();
    const receipts = await Promise.all([
      draftService.accept(owner, accept),
      draftService.accept(owner, accept),
    ]);
    expect(receipts[0]).toEqual(receipts[1]);
    expect(await prisma.checkin.findUnique({ where: { id: checkin.id } })).toEqual(checkin);
    expect(await prisma.dailyPlan.count({ where: { userId: owner, isCurrent: true } })).toBe(1);
    expect(await prisma.dailyPlan.count({ where: { userId: owner } })).toBe(2);
    expect(
      await prisma.dailyPlan.findFirstOrThrow({ where: { userId: owner, isCurrent: true } })
    ).toMatchObject({
      availabilityHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      availabilitySnapshot: expect.objectContaining({ schemaVersion: 1 }),
    });
    expect(
      (await prisma.dailyBlock.findUniqueOrThrow({ where: { id: block.id } })).startsAt
    ).toEqual(at('10:00'));
    expect(await prisma.taskOccurrence.findUnique({ where: { id: occurrence.id } })).toEqual(
      occurrence
    );
    expect((await prisma.task.findUniqueOrThrow({ where: { id: taskId } })).status).toBe('BACKLOG');
    const active = await prisma.dailyBlock.findFirstOrThrow({
      where: { userId: owner, plan: { isCurrent: true } },
    });
    expect(active).toMatchObject({
      taskOccurrenceId: occurrence.id,
      manualOverride: true,
      startsAt: at('11:00'),
    });
  });
  it('keeps stale drafts intact, supports explicit safe input refresh and rejects changed active bases', async () => {
    await draftService.apply(owner, await add());
    await prisma.task.update({ where: { id: taskId }, data: { estimatedMinutes: 75 } });
    expect((await draftService.read(owner, date)).draft?.conflicts.length).toBeGreaterThan(0);
    expect((await draftService.snapshot(owner, date, true)).draft?.stale).toBe(true);
    await expect(draftService.snapshot(owner, date)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(draftService.accept(owner, await command())).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    const observed = (await draftService.read(owner, date)).draft!.availabilityHash;
    await prisma.dateAvailabilityOverride.create({
      data: { userId: owner, date: at('00:00') },
    });
    await expect(
      draftService.refresh(owner, { ...(await command()), expectedAvailabilityHash: observed })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await draftService.refresh(owner, {
      ...(await command()),
      expectedAvailabilityHash: (await draftService.read(owner, date)).draft!.availabilityHash,
    });
    expect((await draftService.read(owner, date)).draft?.conflicts).toEqual([]);
    await prisma.dailyPlan.create({
      data: { userId: owner, planDate: at('00:00'), timezone: 'UTC', status: 'ACTIVE' },
    });
    await expect(
      draftService.refresh(owner, {
        ...(await command()),
        expectedAvailabilityHash: (await draftService.read(owner, date)).draft!.availabilityHash,
      })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect((await draftService.read(owner, date)).draft?.state.blocks).toHaveLength(1);
  });
  it.each(['changed task', 'older draft'])(
    'keeps %s editable and stale through edits, reload, undo and redo',
    async (scenario) => {
      await draftService.apply(owner, await add());
      const before = (await draftService.read(owner, date)).draft!;
      if (scenario === 'changed task') {
        await prisma.task.update({ where: { id: taskId }, data: { estimatedMinutes: 75 } });
      } else {
        await prisma.plannerDraft.update({
          where: { id: before.id },
          data: { baseAvailabilitySnapshot: Prisma.DbNull },
        });
        await prisma.dateAvailabilityOverride.create({
          data: { userId: owner, date: at('00:00') },
        });
      }
      await editWorkingDraft(owner, {
        ...(await command()),
        action: 'move',
        blockId: before.state.blocks[0].id,
        startsAt: `${date} 11:00`,
        endsAt: `${date} 11:30`,
      });
      expect((await draftService.snapshot(owner, date, true)).draft?.stale).toBe(true);
      await draftService.history(owner, await command(), 'undo');
      expect((await draftService.snapshot(owner, date, true)).draft?.stale).toBe(true);
      await draftService.history(owner, await command(), 'redo');
      expect((await draftService.read(owner, date)).draft?.state.blocks[0].startsAt).toBe(
        at('11:00').toISOString()
      );
      await expect(draftService.accept(owner, await command())).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      await expect(draftService.snapshot(owner, date)).rejects.toMatchObject({ code: 'CONFLICT' });
      jest.mocked(generateStructured).mockClear();
      await expect(
        generateWorkingDraft(owner, { ...(await command()), mode: 'ai' })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(generateStructured).not.toHaveBeenCalled();
      if (scenario === 'changed task') {
        await prisma.task.update({ where: { id: taskId }, data: { estimatedMinutes: 60 } });
      } else {
        await prisma.dateAvailabilityOverride.deleteMany({
          where: { userId: owner, date: at('00:00') },
        });
      }
      expect((await draftService.snapshot(owner, date, true)).draft?.stale).toBe(true);
      const current = (await draftService.read(owner, date)).draft!;
      await draftService.refresh(owner, {
        ...(await command()),
        expectedAvailabilityHash: current.availabilityHash,
      });
      expect((await draftService.snapshot(owner, date)).draft?.stale).toBe(false);
      expect((await draftService.read(owner, date)).draft?.state.blocks[0].startsAt).toBe(
        at('11:00').toISOString()
      );
    }
  );
  it('records a baseline for an older draft only while its inputs are still fresh', async () => {
    await draftService.apply(owner, await add());
    const draft = (await draftService.read(owner, date)).draft!;
    await prisma.plannerDraft.update({
      where: { id: draft.id },
      data: { baseAvailabilitySnapshot: Prisma.DbNull },
    });
    await editWorkingDraft(owner, {
      ...(await command()),
      action: 'move',
      blockId: draft.state.blocks[0].id,
      startsAt: `${date} 11:00`,
      endsAt: `${date} 11:30`,
    });
    expect((await draftService.read(owner, date)).draft!.canRestoreAvailability).toBe(true);
    await prisma.dateAvailabilityOverride.create({ data: { userId: owner, date: at('00:00') } });
    const current = (await draftService.read(owner, date)).draft!;
    await draftService.keepAvailability(owner, {
      ...(await command()),
      expectedAvailabilityHash: current.availabilityHash,
    });
    expect((await draftService.snapshot(owner, date)).draft?.stale).toBe(false);
  });
  it('keeps a draft editable if the active schedule changes after it was opened', async () => {
    await draftService.apply(owner, await add());
    const before = (await draftService.read(owner, date)).draft!;
    await prisma.dailyPlan.create({
      data: { userId: owner, planDate: at('00:00'), timezone: 'UTC', status: 'ACTIVE' },
    });
    await editWorkingDraft(owner, {
      ...(await command()),
      action: 'move',
      blockId: before.state.blocks[0].id,
      startsAt: `${date} 11:00`,
      endsAt: `${date} 11:30`,
    });
    await draftService.history(owner, await command(), 'undo');
    await draftService.history(owner, await command(), 'redo');
    expect((await draftService.snapshot(owner, date, true)).draft?.stale).toBe(true);
    await expect(draftService.accept(owner, await command())).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });
  it('adopts a changed Planner timezone while preserving every draft block', async () => {
    await draftService.apply(owner, await add());
    const before = (await draftService.read(owner, date)).draft!;
    await prisma.plannerTimezonePeriod.create({
      data: { userId: owner, effectiveDate: at('00:00'), timezone: 'Europe/Amsterdam' },
    });
    const current = (await draftService.read(owner, date)).draft!;
    await draftService.refresh(owner, {
      ...(await command()),
      expectedAvailabilityHash: current.availabilityHash,
    });
    const after = (await draftService.read(owner, date)).draft!;
    expect(after.state).toEqual(before.state);
    expect(after.timezone).toBe('Europe/Amsterdam');
    expect((await draftService.snapshot(owner, date)).draft?.stale).toBe(false);
  });
  it('keeps blocks outside the new local day visible as hard conflicts after timezone reconciliation', async () => {
    await draftService.apply(owner, await add());
    const block = (await draftService.read(owner, date)).draft!.state.blocks[0];
    await editWorkingDraft(owner, {
      ...(await command()),
      action: 'move',
      blockId: block.id,
      startsAt: `${date} 23:00`,
      endsAt: `${date} 23:30`,
    });
    await prisma.plannerTimezonePeriod.create({
      data: { userId: owner, effectiveDate: at('00:00'), timezone: 'Pacific/Auckland' },
    });
    await editWorkingDraft(owner, {
      ...(await command()),
      action: 'move',
      blockId: block.id,
      startsAt: `${date} 22:00`,
      endsAt: `${date} 22:30`,
    });
    const before = (await draftService.read(owner, date)).draft!;
    expect((await draftService.snapshot(owner, date, true)).draft?.stale).toBe(true);
    const changed = (await draftService.read(owner, date)).draft!;
    await draftService.refresh(owner, {
      ...(await command()),
      expectedAvailabilityHash: changed.availabilityHash,
    });
    const after = (await draftService.read(owner, date)).draft!;
    expect(after.state).toEqual(before.state);
    expect(after.timezone).toBe('Pacific/Auckland');
    expect(after.conflicts.some((message) => message.includes('invalid interval'))).toBe(true);
    await expect(draftService.accept(owner, await command())).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await editWorkingDraft(owner, {
      ...(await command()),
      action: 'move',
      blockId: block.id,
      startsAt: `${date} 10:00`,
      endsAt: `${date} 10:30`,
    });
    expect((await draftService.read(owner, date)).draft!.conflicts).toEqual([]);
  });
  it('keeps original blocks editable after the active plan is replaced', async () => {
    const occurrence = await prisma.taskOccurrence.create({
      data: {
        userId: owner,
        taskId,
        occurrenceDate: at('00:00'),
        origin: 'MANUAL',
        status: 'SCHEDULED',
      },
    });
    const plan = await prisma.dailyPlan.create({
      data: { userId: owner, planDate: at('00:00'), timezone: 'UTC', status: 'ACTIVE' },
    });
    const block = await prisma.dailyBlock.create({
      data: {
        userId: owner,
        planId: plan.id,
        title: 'Original work',
        taskOccurrenceId: occurrence.id,
        startsAt: at('10:00'),
        endsAt: at('10:30'),
        durationMinutes: 30,
        source: 'PLANNER',
        category: 'WORK',
      },
    });
    await draftService.begin(owner, await command());
    await prisma.dailyPlan.update({ where: { id: plan.id }, data: { isCurrent: false } });
    await prisma.dailyPlan.create({
      data: { userId: owner, planDate: at('00:00'), timezone: 'UTC', status: 'ACTIVE', version: 2 },
    });
    await editWorkingDraft(owner, {
      ...(await command()),
      action: 'move',
      blockId: block.id,
      startsAt: `${date} 11:00`,
      endsAt: `${date} 11:30`,
    });
    expect((await draftService.read(owner, date)).draft!.state.blocks[0].startsAt).toBe(
      at('11:00').toISOString()
    );
    await draftService.history(owner, await command(), 'undo');
    await draftService.history(owner, await command(), 'redo');
    await expect(draftService.accept(owner, await command())).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });
  it('allows editing and removing a stale draft block whose task was deleted', async () => {
    await draftService.apply(owner, await add());
    const block = (await draftService.read(owner, date)).draft!.state.blocks[0];
    await prisma.task.delete({ where: { id: taskId } });
    await editWorkingDraft(owner, {
      ...(await command()),
      action: 'move',
      blockId: block.id,
      startsAt: `${date} 11:00`,
      endsAt: `${date} 11:30`,
    });
    expect((await draftService.snapshot(owner, date, true)).draft?.stale).toBe(true);
    expect(
      (await draftService.read(owner, date)).draft!.conflicts.some((message) =>
        message.includes('task that no longer exists')
      )
    ).toBe(true);
    await editWorkingDraft(owner, { ...(await command()), action: 'remove', blockId: block.id });
    const draft = (await draftService.read(owner, date)).draft!;
    expect(draft.state.blocks).toHaveLength(0);
    await draftService.refresh(owner, {
      ...(await command()),
      expectedAvailabilityHash: draft.availabilityHash,
    });
    expect((await draftService.snapshot(owner, date)).draft?.stale).toBe(false);
  });
  it('recommends keeping the schedule for guidance-only changes', async () => {
    await draftService.apply(owner, await add());
    const slot = await prisma.availabilityTemplateRevisionSlot.findFirstOrThrow({
      where: { revision: { template: { userId: owner } } },
      include: { revision: true },
    });
    await prisma.availabilityTemplateRevision.create({
      data: {
        templateId: slot.revision.templateId,
        effectiveDate: new Date('2029-01-01T00:00:00Z'),
        name: slot.revision.name,
        slots: {
          create: {
            logicalSlotId: slot.logicalSlotId,
            position: slot.position,
            startMinute: slot.startMinute,
            endMinute: slot.endMinute,
            guidance: 'Prioritize focused work.',
          },
        },
      },
    });
    const draft = (await draftService.read(owner, date)).draft!;
    expect(draft.guidanceOnlyAvailabilityChange).toBe(true);
    expect(draft.conflicts).toContain('The active schedule or relevant planning inputs changed.');
    await draftService.refresh(owner, {
      ...(await command()),
      expectedAvailabilityHash: draft.availabilityHash,
    });
    expect((await draftService.read(owner, date)).draft!.state.blocks).toHaveLength(1);
  });
  it('shows availability and category mismatches as advice after keeping the schedule', async () => {
    await draftService.apply(owner, await add());
    await prisma.dateAvailabilityOverride.create({
      data: { userId: owner, date: at('00:00') },
    });
    let draft = (await draftService.read(owner, date)).draft!;
    await draftService.refresh(owner, {
      ...(await command()),
      expectedAvailabilityHash: draft.availabilityHash,
    });
    draft = (await draftService.read(owner, date)).draft!;
    expect(draft.conflicts).toEqual([]);
    expect(draft.advisories).toEqual([
      expect.objectContaining({ code: 'AVAILABILITY', blockId: draft.state.blocks[0].id }),
    ]);
    const override = await prisma.dateAvailabilityOverride.findFirstOrThrow({
      where: { userId: owner },
    });
    await prisma.dateAvailabilitySlot.create({
      data: {
        overrideId: override.id,
        position: 0,
        startMinute: 540,
        endMinute: 1020,
        policyMode: 'EXCLUDE',
        policyCategories: ['WORK'],
      },
    });
    draft = (await draftService.read(owner, date)).draft!;
    await draftService.refresh(owner, {
      ...(await command()),
      expectedAvailabilityHash: draft.availabilityHash,
    });
    draft = (await draftService.read(owner, date)).draft!;
    expect(draft.advisories).toEqual([
      expect.objectContaining({ code: 'CATEGORY_POLICY', blockId: draft.state.blocks[0].id }),
    ]);
    await expect(draftService.accept(owner, await command())).resolves.toMatchObject({
      draftId: draft.id,
    });
  });
  it('keeps availability changes stale through manual edits and history navigation', async () => {
    await draftService.apply(owner, await add());
    await prisma.dateAvailabilityOverride.create({
      data: { userId: owner, date: at('00:00') },
    });
    const block = (await draftService.read(owner, date)).draft!.state.blocks[0];
    await editWorkingDraft(owner, {
      ...(await command()),
      action: 'move',
      blockId: block.id,
      startsAt: `${date} 11:00`,
      endsAt: `${date} 11:30`,
    });
    expect((await draftService.snapshot(owner, date, true)).draft?.stale).toBe(true);
    await draftService.history(owner, await command(), 'undo');
    expect((await draftService.snapshot(owner, date, true)).draft?.stale).toBe(true);
    await draftService.history(owner, await command(), 'redo');
    expect((await draftService.snapshot(owner, date, true)).draft?.stale).toBe(true);
    await expect(draftService.accept(owner, await command())).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });
  it('restores draft availability as a date override without changing blocks', async () => {
    await draftService.apply(owner, await add());
    const before = (await draftService.read(owner, date)).draft!.state;
    await prisma.dateAvailabilityOverride.create({ data: { userId: owner, date: at('00:00') } });
    const request = {
      ...(await command()),
      expectedAvailabilityHash: (await draftService.snapshot(owner, date, true)).snapshot
        .availabilityHash,
    };
    await expect(draftService.keepAvailability(randomUUID(), request)).rejects.toBeDefined();
    await expect(
      draftService.keepAvailability(owner, {
        ...request,
        expectedAvailabilityHash: '0'.repeat(64),
        requestId: randomUUID(),
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await draftService.keepAvailability(owner, request);
    const result = await draftService.read(owner, date);
    expect(result.draft?.state).toEqual(before);
    expect((await draftService.snapshot(owner, date)).draft?.stale).toBe(false);
    const override = await prisma.dateAvailabilityOverride.findUniqueOrThrow({
      where: { userId_date: { userId: owner, date: at('00:00') } },
      include: { slots: true },
    });
    expect(override.slots).toEqual([
      expect.objectContaining({ startMinute: 540, endMinute: 1020 }),
    ]);
    await expect(
      draftService.keepAvailability(owner, { ...request, requestId: randomUUID() })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
  it('restores saved availability after manual edits with other changed inputs', async () => {
    await draftService.apply(owner, await add());
    const block = (await draftService.read(owner, date)).draft!.state.blocks[0];
    await prisma.task.update({ where: { id: taskId }, data: { estimatedMinutes: 75 } });
    await prisma.dateAvailabilityOverride.create({ data: { userId: owner, date: at('00:00') } });
    await editWorkingDraft(owner, {
      ...(await command()),
      action: 'move',
      blockId: block.id,
      startsAt: `${date} 11:00`,
      endsAt: `${date} 11:30`,
    });
    const before = (await draftService.read(owner, date)).draft!;
    await draftService.keepAvailability(owner, {
      ...(await command()),
      expectedAvailabilityHash: before.availabilityHash,
    });
    const after = (await draftService.read(owner, date)).draft!;
    expect(after.state).toEqual(before.state);
    expect((await draftService.snapshot(owner, date)).draft?.stale).toBe(false);
    expect((await availabilityService.resolve(owner, date)).snapshot.slots).toEqual([
      expect.objectContaining({ startMinute: 540, endMinute: 1020 }),
    ]);
  });
  it('leaves the stale draft and saved availability intact when reconciliation generation fails', async () => {
    await draftService.apply(owner, await add());
    await prisma.dateAvailabilityOverride.create({
      data: {
        userId: owner,
        date: at('00:00'),
        slots: { create: { position: 0, startMinute: 600, endMinute: 900 } },
      },
    });
    const before = (await draftService.read(owner, date)).draft!;
    jest
      .mocked(requireModelSelection)
      .mockResolvedValue({ provider: 'ollama', modelId: 'fixture' });
    jest.mocked(generateStructured).mockRejectedValue(new Error('Synthetic model failure'));
    await expect(
      generateWorkingDraft(owner, {
        ...(await command()),
        mode: 'ai',
        reconcileAvailability: true,
        expectedAvailabilityHash: before.availabilityHash,
      })
    ).rejects.toThrow();
    const after = (await draftService.read(owner, date)).draft!;
    expect(after.state).toEqual(before.state);
    expect(after.version).toBe(before.version);
    expect((await draftService.snapshot(owner, date, true)).draft?.stale).toBe(true);
    expect(
      await prisma.dateAvailabilitySlot.count({
        where: { override: { userId: owner, date: at('00:00') } },
      })
    ).toBe(1);
  });
  it('reconciles an unavailable day by removing automatic blocks and preserving manual blocks without a model call', async () => {
    await draftService.apply(owner, { ...(await add()), origin: 'ai' });
    await editWorkingDraft(owner, {
      ...(await command()),
      action: 'addLeisure',
      startsAt: `${date} 15:00`,
      endsAt: `${date} 15:30`,
    });
    const before = (await draftService.read(owner, date)).draft!;
    const automatic = before.state.blocks.find((block) => block.taskId === taskId)!;
    const manual = before.state.blocks.find((block) => block.source === 'MANUAL')!;
    await prisma.dateAvailabilityOverride.create({ data: { userId: owner, date: at('00:00') } });
    const changed = (await draftService.read(owner, date)).draft!;
    jest.mocked(generateStructured).mockClear();
    await generateWorkingDraft(owner, {
      ...(await command()),
      mode: 'ai',
      reconcileAvailability: true,
      expectedAvailabilityHash: changed.availabilityHash,
    });
    expect(generateStructured).not.toHaveBeenCalled();
    const after = (await draftService.read(owner, date)).draft!;
    expect(after.state.blocks.some((block) => block.id === automatic.id)).toBe(false);
    expect(after.state.blocks.some((block) => block.id === manual.id)).toBe(true);
    expect((await draftService.snapshot(owner, date)).draft?.stale).toBe(false);
    await draftService.history(owner, await command(), 'undo');
    expect(
      (await draftService.read(owner, date)).draft!.state.blocks.some(
        (block) => block.id === automatic.id
      )
    ).toBe(true);
    await draftService.history(owner, await command(), 'redo');
    expect(
      (await draftService.read(owner, date)).draft!.state.blocks.some(
        (block) => block.id === automatic.id
      )
    ).toBe(false);
  });
  it('saves an unavailable-day reconciliation with free-time constraints exactly once', async () => {
    await draftService.apply(owner, { ...(await add()), origin: 'ai' });
    await prisma.dateAvailabilityOverride.create({ data: { userId: owner, date: at('00:00') } });
    const before = (await draftService.read(owner, date)).draft!;
    const input = {
      ...(await command()),
      mode: 'ai' as const,
      reconcileAvailability: true,
      expectedAvailabilityHash: before.availabilityHash,
      freeTimes: [{ startTime: '18:00', endTime: '19:00' }],
    };
    const receipt = await generateWorkingDraft(owner, input);
    expect(await generateWorkingDraft(owner, input)).toEqual(receipt);
    const after = (await draftService.read(owner, date)).draft!;
    expect(after.version).toBe(before.version + 1);
    expect(after.state.blocks).toHaveLength(0);
    expect(after.state.freeIntervals).toHaveLength(1);
    expect((await draftService.snapshot(owner, date)).draft?.stale).toBe(false);
  });
  it('regenerates after changed inputs without losing a manual stale edit', async () => {
    await draftService.apply(owner, await add());
    const block = (await draftService.read(owner, date)).draft!.state.blocks[0];
    await prisma.task.update({ where: { id: taskId }, data: { estimatedMinutes: 75 } });
    await editWorkingDraft(owner, {
      ...(await command()),
      action: 'move',
      blockId: block.id,
      startsAt: `${date} 11:00`,
      endsAt: `${date} 11:30`,
    });
    const before = (await draftService.read(owner, date)).draft!;
    jest
      .mocked(requireModelSelection)
      .mockResolvedValue({ provider: 'ollama', modelId: 'fixture' });
    jest.mocked(generateStructured).mockRejectedValueOnce(new Error('Synthetic model failure'));
    const input = {
      ...(await command()),
      mode: 'ai' as const,
      reconcileAvailability: true,
      expectedAvailabilityHash: before.availabilityHash,
    };
    await expect(generateWorkingDraft(owner, input)).rejects.toThrow();
    expect((await draftService.read(owner, date)).draft).toMatchObject({
      version: before.version,
      state: before.state,
    });
    expect((await draftService.snapshot(owner, date, true)).draft?.stale).toBe(true);
    jest.mocked(generateStructured).mockImplementation(async ({ prompt }) => {
      const request = JSON.parse(prompt) as { availabilitySlots: { slotId: string }[] };
      return {
        summary: 'No automatic work',
        slots: request.availabilitySlots.map((slot) => ({
          slotId: slot.slotId,
          targetTaskMinutes: 0,
          reason: 'No work',
          tasks: [],
        })),
      };
    });
    await generateWorkingDraft(owner, { ...input, requestId: randomUUID() });
    const after = (await draftService.read(owner, date)).draft!;
    expect(after.state.blocks.find((item) => item.id === block.id)).toMatchObject({
      startsAt: at('11:00').toISOString(),
      manualOverride: true,
    });
    expect((await draftService.snapshot(owner, date)).draft?.stale).toBe(false);
  });
  it('rolls promotion back if any later write fails', async () => {
    await draftService.apply(owner, await add());
    // Isolated-schema trigger exercises a real failure after plan/blocks are written.
    await prisma.$executeRawUnsafe(
      `CREATE FUNCTION "${schema}".reject_draft_accept() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status = 'ACCEPTED' THEN RAISE EXCEPTION 'synthetic rollback'; END IF; RETURN NEW; END $$`
    );
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER reject_draft_accept BEFORE UPDATE ON "${schema}".planner_drafts FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_draft_accept()`
    );
    try {
      await expect(draftService.accept(owner, await command())).rejects.toThrow();
    } finally {
      await prisma.$executeRawUnsafe(
        `DROP TRIGGER reject_draft_accept ON "${schema}".planner_drafts`
      );
    }
    expect(await prisma.dailyPlan.count({ where: { userId: owner } })).toBe(0);
    expect(await prisma.taskOccurrence.count({ where: { userId: owner } })).toBe(0);
    expect((await draftService.read(owner, date)).draft?.state.blocks).toHaveLength(1);
  });
  it('routes manual add/move/resize through drafts, regenerates safely and retains manual placements', async () => {
    jest
      .mocked(requireModelSelection)
      .mockResolvedValue({ provider: 'ollama', modelId: 'fixture' });
    jest.mocked(generateStructured).mockImplementation(async ({ prompt }) => {
      const input = JSON.parse(prompt) as {
        availabilitySlots: { slotId: string; eligibleCandidateKeys: string[] }[];
      };
      return {
        summary: 'Selected work',
        slots: input.availabilitySlots.map((slot) => ({
          slotId: slot.slotId,
          targetTaskMinutes: 60,
          reason: 'Available work',
          tasks: slot.eligibleCandidateKeys.map((key) => ({ key, reason: 'Selected' })),
        })),
      };
    });
    const input = {
      ...(await command()),
      action: 'add' as const,
      taskId,
      startsAt: `${date} 10:00:00`,
    };
    const first = await editWorkingDraft(owner, input);
    expect(await editWorkingDraft(owner, input)).toEqual(first);
    const before = (await draftService.read(owner, date)).draft!;
    const block = before.state.blocks[0];
    await editWorkingDraft(owner, {
      ...(await command()),
      action: 'time',
      blockId: block.id,
      startsAt: `${date} 11:00:00`,
      endsAt: `${date} 12:00:00`,
    });
    await editWorkingDraft(owner, {
      ...(await command()),
      action: 'time',
      blockId: block.id,
      startsAt: `${date} 11:00:00`,
      endsAt: `${date} 11:30:00`,
    });
    await draftService.apply(owner, {
      ...(await command()),
      origin: 'manual',
      label: 'Add leisure',
      document: {
        schemaVersion: 1,
        operations: [
          {
            type: 'add',
            explanation: 'Manual leisure',
            block: {
              kind: 'LEISURE',
              startsAt: at('15:00').toISOString(),
              endsAt: at('15:30').toISOString(),
            },
          },
        ],
      },
    });
    const manualLeisure = (await draftService.read(owner, date)).draft!.state.blocks.find(
      (item) => item.category === 'LEISURE' && item.source === 'MANUAL'
    )!;
    const generate = { ...(await command()), mode: 'ai' as const };
    const receipt = await generateWorkingDraft(owner, generate);
    expect(await generateWorkingDraft(owner, generate)).toEqual(receipt);
    const generatedDraft = await prisma.plannerDraft.findFirstOrThrow({
      where: { userId: owner, status: 'OPEN' },
    });
    expect(
      await prisma.plannerDraftRevision.findUniqueOrThrow({
        where: {
          draftId_sequence: { draftId: generatedDraft.id, sequence: generatedDraft.cursor },
        },
      })
    ).toMatchObject({
      generationAvailabilityHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      generationAvailabilitySnapshot: expect.objectContaining({ schemaVersion: 1 }),
    });
    const draft = (await draftService.read(owner, date)).draft!;
    expect(draft.state.blocks.find((b) => b.id === block.id)).toMatchObject({
      startsAt: at('11:00').toISOString(),
      endsAt: at('11:30').toISOString(),
      manualOverride: true,
    });
    expect(draft.state.blocks.find((b) => b.id === manualLeisure.id)).toMatchObject({
      source: 'MANUAL',
      manualOverride: true,
    });
    const generatedLeisure = draft.state.blocks.find(
      (b) => b.category === 'LEISURE' && b.source === 'PLANNER'
    );
    expect(generatedLeisure).toBeDefined();
    await prisma.dateAvailabilityOverride.create({
      data: {
        userId: owner,
        date: at('00:00'),
        slots: { create: { position: 0, startMinute: 540, endMinute: 1020 } },
      },
    });
    await generateWorkingDraft(owner, {
      ...(await command()),
      mode: 'ai',
      reconcileAvailability: true,
      expectedAvailabilityHash: (await draftService.read(owner, date)).draft!.availabilityHash,
    });
    expect((await draftService.snapshot(owner, date)).draft?.stale).toBe(false);
    const regenerated = (await draftService.read(owner, date)).draft!;
    expect(regenerated.state.blocks.some((b) => b.id === manualLeisure.id)).toBe(true);
    expect(regenerated.state.blocks.some((b) => b.id === generatedLeisure!.id)).toBe(false);
    await draftService.history(owner, await command(), 'undo');
    expect(
      (await draftService.read(owner, date)).draft!.state.blocks.some(
        (b) => b.id === generatedLeisure!.id
      )
    ).toBe(true);
    await draftService.history(owner, await command(), 'redo');
    expect(
      (await draftService.read(owner, date)).draft!.state.blocks.some(
        (b) => b.id === manualLeisure.id
      )
    ).toBe(true);
    expect(await prisma.dailyPlan.count({ where: { userId: owner } })).toBe(0);
    expect(await prisma.taskOccurrence.count({ where: { userId: owner } })).toBe(0);
    await generateWorkingDraft(owner, {
      ...(await command()),
      mode: 'ai',
      rebuild: true,
    });
    const rebuilt = (await draftService.read(owner, date)).draft!;
    expect(rebuilt.state.blocks.some((b) => b.id === block.id)).toBe(false);
    expect(rebuilt.state.blocks.some((b) => b.taskId === taskId)).toBe(true);
  });
  it('leaves a missing draft absent on model failure and stores only bounded diagnostics', async () => {
    jest.mocked(requireModelSelection).mockResolvedValue({
      provider: 'ollama',
      modelId: 'unavailable-model',
    });
    jest.mocked(generateStructured).mockImplementation(async ({ onDiagnostics }) => {
      onDiagnostics?.({
        provider: 'ollama',
        modelId: 'unavailable-model',
        startedAt: new Date().toISOString(),
        durationMs: 1,
        maxOutputTokens: 4096,
        timeoutMs: 120000,
      });
      throw new AiError('PROVIDER_UNAVAILABLE', 'private provider detail');
    });
    await expect(
      generateWorkingDraft(owner, { ...(await command()), mode: 'ai' })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(await prisma.plannerDraft.count({ where: { userId: owner } })).toBe(0);
    expect(
      await prisma.plannerGenerationAttempt.findFirstOrThrow({ where: { userId: owner } })
    ).toMatchObject({
      stage: 'MODEL',
      errorCode: 'PROVIDER_UNAVAILABLE',
      provider: 'ollama',
      modelId: 'unavailable-model',
      detail: expect.not.stringMatching(/private provider detail/i),
    });
    jest.mocked(generateStructured).mockReset();
    jest.mocked(requireModelSelection).mockReset();
  });
  it('rejects generation when canonical inputs change during inference', async () => {
    jest.mocked(requireModelSelection).mockResolvedValue({
      provider: 'ollama',
      modelId: 'fixture-model',
    });
    jest.mocked(generateStructured).mockImplementation(async () => {
      const before = (await draftService.snapshot(owner, date)).snapshot;
      await prisma.dateAvailabilityOverride.create({
        data: { userId: owner, date: at('00:00') },
      });
      return {
        summary: 'Leave the slot intentionally empty.',
        slots: [
          {
            slotId: before.effectiveAvailability.slots[0].id,
            targetTaskMinutes: 0,
            tasks: [],
            reason: 'No suitable work.',
          },
        ],
      };
    });
    await expect(
      generateWorkingDraft(owner, { ...(await command()), mode: 'ai' })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await prisma.plannerDraft.count({ where: { userId: owner } })).toBe(0);
  });
  it('keeps an existing draft unchanged when a date is explicitly unavailable', async () => {
    await prisma.dateAvailabilityOverride.create({
      data: { userId: owner, date: at('00:00') },
    });
    await draftService.apply(owner, await add());
    const before = (await draftService.read(owner, date)).draft!;
    const result = await generateWorkingDraft(owner, {
      date,
      requestId: randomUUID(),
      draftId: before.id,
      expectedVersion: before.version,
      mode: 'ai',
      rebuild: true,
    });
    expect(result).toMatchObject({ draftId: before.id, version: before.version, unchanged: true });
    const after = await prisma.plannerDraft.findUniqueOrThrow({ where: { id: before.id } });
    expect(after.version).toBe(before.version);
  });
  it('applies a multi-part conversational edit as exactly one persistent undo step', async () => {
    await draftService.apply(owner, await add());
    const before = (await draftService.read(owner, date)).draft!;
    const block = before.state.blocks[0];
    await draftInstructions(
      owner,
      randomUUID(),
      [
        {
          type: 'edit',
          date,
          action: 'move',
          blockQuery: block.id,
          candidateQuery: null,
          startTime: '11:00',
          endTime: '11:30',
          explanation: 'Move work',
        },
        {
          type: 'edit',
          date,
          action: 'resize',
          blockQuery: block.id,
          candidateQuery: null,
          startTime: '11:00',
          endTime: '11:45',
          explanation: 'Longer work',
        },
      ],
      'UTC'
    );
    const after = (await draftService.read(owner, date)).draft!;
    expect(after.version).toBe(before.version + 1);
    expect(after.state.blocks[0]).toMatchObject({
      taskId,
      startsAt: at('11:00').toISOString(),
      durationMinutes: 45,
    });
    await draftService.history(owner, await command(), 'undo');
    expect((await draftService.read(owner, date)).draft?.state.blocks[0].startsAt).toBe(
      at('10:00').toISOString()
    );
  });
  it('races distinct acceptance requests without producing two active versions', async () => {
    await draftService.apply(owner, await add());
    const first = await command();
    const results = await Promise.allSettled([
      draftService.accept(owner, first),
      draftService.accept(owner, { ...first, requestId: randomUUID() }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await prisma.dailyPlan.count({ where: { userId: owner, isCurrent: true } })).toBe(1);
  });
  it('retains unaccepted past-day drafts without promoting them', async () => {
    const past = '2000-01-03';
    await draftService.begin(owner, {
      date: past,
      requestId: randomUUID(),
      draftId: null,
      expectedVersion: 0,
    });
    const draft = (await draftService.read(owner, past)).draft!;
    await expect(
      draftService.accept(owner, {
        date: past,
        requestId: randomUUID(),
        draftId: draft.id,
        expectedVersion: draft.version,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect((await draftService.read(owner, past)).draft?.id).toBe(draft.id);
    expect(
      await prisma.dailyPlan.count({
        where: { userId: owner, planDate: new Date(`${past}T00:00:00Z`), isCurrent: true },
      })
    ).toBe(0);
  });
});
