import { loadSnapshot } from './proposals/snapshot';
import { validateProposal } from './proposals/validate';
import 'server-only';

import { TRPCError } from '@trpc/server';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../generated/prisma/client';
import type { PlanningCategoryValue, TaskRow } from './tasks';
import { taskPatchSchema } from './record-schema';
import type { z } from 'zod';
import type { ViewConfig } from '@/lib/views/types';
import {
  DEFAULT_GENERATOR_OPTIONS,
  type GeneratorOptions,
  type TimeInterval,
} from './scheduling';

type TaskPatch = z.infer<typeof taskPatchSchema>;

type ThemePatch = {
  name?: string;
  brief?: string | null;
  color?: string | null;
  category?: PlanningCategoryValue;
  isActive?: boolean;
};

const toDate = (value: string | null | undefined) =>
  value ? new Date(`${value}T00:00:00.000Z`) : value;

function localMinuteToInstant(date: string, minute: number, timezone: string): Date {
  const [year, month, day] = date.split('-').map(Number);
  const target = new Date(Date.UTC(year, month - 1, day, 0, minute));
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  let instant = target.getTime();

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const parts = Object.fromEntries(
      formatter.formatToParts(new Date(instant)).map(({ type, value }) => [type, value])
    );
    const represented = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute)
    );
    const correction = target.getTime() - represented;
    if (correction === 0) {
      return new Date(instant);
    }
    instant += correction;
  }

  throw new TRPCError({
    code: 'BAD_REQUEST',
    message: `Availability time does not exist in timezone ${timezone}`,
  });
}

function timeToMinute(value: Date | null): number | null {
  return value ? value.getUTCHours() * 60 + value.getUTCMinutes() : null;
}

// Temporary hardcoded defaults; move these into user settings when availability settings are built.
function standardAvailabilityWindows(weekday: number) {
  return [0, 6].includes(weekday)
    ? [{ startMinute: 10 * 60, endMinute: 24 * 60 }]
    : [
        { startMinute: 8 * 60, endMinute: 8 * 60 + 45 },
        { startMinute: 12 * 60, endMinute: 13 * 60 },
        { startMinute: 17 * 60 + 15, endMinute: 24 * 60 },
      ];
}

function customAvailability(
  date: string,
  timezone: string,
  override: {
    startTime: Date | null;
    endTime: Date | null;
    availabilityWindows: { startMinute: number; endMinute: number }[];
  }
): TimeInterval[] {
  const windows = override.availabilityWindows.length
    ? override.availabilityWindows
    : (() => {
        const startMinute = timeToMinute(override.startTime);
        const endMinute = timeToMinute(override.endTime);
        return startMinute !== null && endMinute !== null ? [{ startMinute, endMinute }] : [];
      })();

  return windows
    .filter(({ startMinute, endMinute }) => endMinute > startMinute)
    .map(({ startMinute, endMinute }) => ({
      start: localMinuteToInstant(date, startMinute, timezone),
      end: localMinuteToInstant(date, endMinute, timezone),
    }));
}

function nextDate(date: string): string {
  return new Date(new Date(`${date}T00:00:00.000Z`).getTime() + 86_400_000)
    .toISOString()
    .slice(0, 10);
}

function localDateTimeToInstant(value: string, timezone: string): Date {
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!match) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid local date and time' });
  }
  const [, date, hour, minute, second = '0'] = match;
  const instant = localMinuteToInstant(date, Number(hour) * 60 + Number(minute), timezone);
  instant.setUTCSeconds(Number(second));
  return instant;
}

function assertSameDay(start: Date, end: Date, dayStart: Date, dayEnd: Date) {
  if (start < dayStart || end > dayEnd || end <= start) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Block must fit within the selected day' });
  }
}

// Manual/planner occurrences return to the backlog; recurring ones reset to pending.
async function releaseOccurrences(
  transaction: Prisma.TransactionClient,
  userId: string,
  occurrenceIds: string[]
) {
  for (const id of new Set(occurrenceIds)) {
    const occurrence = await transaction.taskOccurrence.findFirst({
      where: { id, userId, status: { notIn: ['DONE', 'CANCELED'] } },
      select: { origin: true, taskId: true },
    });
    if (!occurrence) {
      continue;
    }
    const inUse = await transaction.dailyBlock.count({
      where: { taskOccurrenceId: id, status: { not: 'CANCELED' }, plan: { isCurrent: true } },
    });
    if (inUse > 0) {
      continue;
    }

    if (occurrence.origin === 'RECURRENCE') {
      await transaction.taskOccurrence.update({
        where: { id },
        data: { status: 'PENDING', completedAt: null, skippedAt: null, canceledAt: null },
      });
    } else {
      await transaction.taskOccurrence.delete({ where: { id } });
      // Nothing planned or done remains, so the task goes back to the backlog.
      await transaction.task.updateMany({
        where: {
          id: occurrence.taskId,
          userId,
          isRecurring: false,
          status: 'IN_PROGRESS',
          occurrences: { none: {} },
        },
        data: { status: 'BACKLOG' },
      });
    }
  }
}

// Planning work on a task puts it in progress; recurring tasks keep their status.
async function startTasks(
  transaction: Prisma.TransactionClient,
  userId: string,
  occurrenceIds: string[],
  from: TaskRow['status'][] = ['BACKLOG']
) {
  if (occurrenceIds.length === 0) {
    return;
  }
  await transaction.task.updateMany({
    where: {
      userId,
      isRecurring: false,
      status: { in: from },
      occurrences: { some: { id: { in: occurrenceIds } } },
    },
    data: { status: 'IN_PROGRESS' },
  });
}

async function cancelOpenOccurrences(
  transaction: Prisma.TransactionClient,
  userId: string,
  taskId: string
) {
  const open = await transaction.taskOccurrence.findMany({
    where: { userId, taskId, status: { in: ['PENDING', 'SCHEDULED'] } },
    select: { id: true },
  });
  if (open.length === 0) {
    return;
  }
  const ids = open.map(({ id }) => id);
  await transaction.dailyBlock.updateMany({
    where: { userId, taskOccurrenceId: { in: ids }, status: 'PLANNED' },
    data: { status: 'CANCELED' },
  });
  await transaction.taskOccurrence.updateMany({
    where: { id: { in: ids } },
    data: { status: 'CANCELED', canceledAt: new Date() },
  });
}

async function assertOwnsTheme(
  userId: string,
  themeId: string | null | undefined,
  db: Prisma.TransactionClient = prisma
) {
  if (!themeId) {
    return;
  }
  const theme = await db.theme.findFirst({
    where: { id: themeId, userId },
    select: { id: true },
  });
  if (!theme) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Theme not found' });
  }
}

export const plannerService = {
  async listTasks(userId: string): Promise<TaskRow[]> {
    const now = new Date();
    const today = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));

    const tasks = await prisma.task.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }],
      include: {
        occurrences: {
          where: { status: { in: ['PENDING', 'SCHEDULED'] }, occurrenceDate: { gte: today } },
          orderBy: { occurrenceDate: 'asc' },
          take: 1,
          select: { occurrenceDate: true },
        },
      },
    });

    return tasks.map(({ occurrences, ...task }) => ({
      id: task.id,
      title: task.title,
      brief: task.brief,
      status: task.status,
      priority: task.priority,
      size: task.size,
      dueDate: task.dueDate,
      scheduledDate: occurrences[0]?.occurrenceDate ?? null,
      estimatedMinutes: task.estimatedMinutes,
      leadTimeDays: task.leadTimeDays,
      isRecurring: task.isRecurring,
      recurrenceRule: task.recurrenceRule,
      recurrenceAnchorDate: task.recurrenceAnchorDate,
      recurrenceTz: task.recurrenceTz,
      themeId: task.themeId,
      category: task.category,
      tags: task.tags,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    }));
  },

  async createTask(
    userId: string,
    input: { title: string; brief?: string; themeId?: string | null },
    db: Prisma.TransactionClient = prisma
  ) {
    await assertOwnsTheme(userId, input.themeId, db);
    return db.task.create({
      data: { userId, title: input.title, brief: input.brief, themeId: input.themeId ?? null },
    });
  },

  async updateTask(userId: string, id: string, patch: TaskPatch, tx?: Prisma.TransactionClient) {
    await assertOwnsTheme(userId, patch.themeId, tx);
    const { dueDate, recurrence, ...rest } = taskPatchSchema.parse(patch);
    const { recurrenceAnchorDate, ...recurrenceFields } = recurrence ?? {};
    const apply = async (transaction: Prisma.TransactionClient) => {
      const result = await transaction.task.updateMany({
        where: { id, userId },
        data: {
          ...rest,
          ...recurrenceFields,
          ...(recurrenceAnchorDate !== undefined && {
            recurrenceAnchorDate: toDate(recurrenceAnchorDate),
          }),
          ...(dueDate !== undefined && { dueDate: toDate(dueDate) }),
        },
      });
      if (!result.count) {
        throw new TRPCError({ code: 'NOT_FOUND' });
      }
      if (patch.status === 'DONE' || patch.status === 'ARCHIVED') {
        await cancelOpenOccurrences(transaction, userId, id);
      }
    };
    await (tx ? apply(tx) : prisma.$transaction(apply));
  },

  async deleteTask(userId: string, id: string, db: Prisma.TransactionClient = prisma) {
    await db.task.deleteMany({ where: { id, userId } });
  },

  async getTaskContent(userId: string, id: string) {
    const task = await prisma.task.findFirst({ where: { id, userId }, select: { content: true } });
    if (!task) {
      throw new TRPCError({ code: 'NOT_FOUND' });
    }
    return task.content as unknown[] | null;
  },

  async updateTaskContent(userId: string, id: string, content: unknown[]) {
    const result = await prisma.task.updateMany({
      where: { id, userId },
      data: { content: content as Prisma.InputJsonValue },
    });
    if (!result.count) {
      throw new TRPCError({ code: 'NOT_FOUND' });
    }
  },

  listThemes(userId: string) {
    return prisma.theme.findMany({
      where: { userId },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      select: {
        id: true,
        name: true,
        brief: true,
        color: true,
        category: true,
        isActive: true,
        sortOrder: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  },

  async createTheme(
    userId: string,
    input: { name: string },
    db: Prisma.TransactionClient = prisma
  ) {
    const last = await db.theme.aggregate({ where: { userId }, _max: { sortOrder: true } });
    return db.theme.create({
      data: { userId, name: input.name, sortOrder: (last._max.sortOrder ?? -1) + 1 },
    });
  },

  async updateTheme(
    userId: string,
    id: string,
    patch: ThemePatch,
    db: Prisma.TransactionClient = prisma
  ) {
    const result = await db.theme.updateMany({ where: { id, userId }, data: patch });
    if (!result.count) {
      throw new TRPCError({ code: 'NOT_FOUND' });
    }
  },

  async deleteTheme(userId: string, id: string, db: Prisma.TransactionClient = prisma) {
    await db.theme.deleteMany({ where: { id, userId } });
  },

  async reorderThemes(userId: string, orderedIds: string[]) {
    await prisma.$transaction(
      orderedIds.map((id, index) =>
        prisma.theme.updateMany({ where: { id, userId }, data: { sortOrder: index } })
      )
    );
  },

  async getThemeContent(userId: string, id: string) {
    const theme = await prisma.theme.findFirst({
      where: { id, userId },
      select: { content: true },
    });
    if (!theme) {
      throw new TRPCError({ code: 'NOT_FOUND' });
    }
    return theme.content as unknown[] | null;
  },

  async updateThemeContent(userId: string, id: string, content: unknown[]) {
    const result = await prisma.theme.updateMany({
      where: { id, userId },
      data: { content: content as Prisma.InputJsonValue },
    });
    if (!result.count) {
      throw new TRPCError({ code: 'NOT_FOUND' });
    }
  },

  async listViews(userId: string, scope: string) {
    const views = await prisma.savedView.findMany({
      where: { userId, scope },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
    return views.map((view) => ({
      id: view.id,
      scope: view.scope,
      name: view.name,
      config: view.config as ViewConfig,
    }));
  },

  createView(userId: string, input: { scope: string; name: string; config: ViewConfig }) {
    return prisma.savedView.create({ data: { userId, ...input } });
  },

  async updateView(userId: string, id: string, patch: { name?: string; config?: ViewConfig }) {
    const result = await prisma.savedView.updateMany({ where: { id, userId }, data: patch });
    if (!result.count) {
      throw new TRPCError({ code: 'NOT_FOUND' });
    }
  },

  async deleteView(userId: string, id: string) {
    await prisma.savedView.deleteMany({ where: { id, userId } });
  },

  async getGeneratorSettings(userId: string): Promise<GeneratorOptions> {
    const settings = await prisma.plannerGenerationSettings.findUnique({
      where: { userId },
      select: {
        workSessionMinutes: true,
        shortBreakMinutes: true,
        leisureMinutes: true,
        shortLeisureBlockMinutes: true,
        maxLeisureBlockMinutes: true,
        fillExistingPlan: true,
      },
    });
    return settings ?? DEFAULT_GENERATOR_OPTIONS;
  },

  saveGeneratorSettings(userId: string, settings: GeneratorOptions) {
    return prisma.plannerGenerationSettings.upsert({
      where: { userId },
      create: { userId, ...settings },
      update: settings,
      select: {
        workSessionMinutes: true,
        shortBreakMinutes: true,
        leisureMinutes: true,
        shortLeisureBlockMinutes: true,
        maxLeisureBlockMinutes: true,
        fillExistingPlan: true,
      },
    });
  },

  getPlan(userId: string, date: string) {
    return prisma.dailyPlan.findFirst({
      where: {
        userId,
        planDate: new Date(`${date}T00:00:00.000Z`),
        isCurrent: true,
      },
      include: {
        dailyBlocks: {
          orderBy: { startsAt: 'asc' },
          include: {
            taskOccurrence: { select: { taskId: true } },
            calendarEvent: { select: { id: true, isBusy: true } },
          },
        },
      },
    });
  },

  async getDayData(userId: string, date: string) {
    const planDate = new Date(`${date}T00:00:00.000Z`);
    const nextDay = nextDate(date);
    const user = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { timezone: true },
    });
    const start = localMinuteToInstant(date, 0, user.timezone);
    const end = localMinuteToInstant(nextDay, 0, user.timezone);
    const weekday = planDate.getUTCDay();
    const [plan, windows, override, events] = await Promise.all([
      this.getPlan(userId, date),
      prisma.availabilityWindow.findMany({
        where: { userId, weekday, isActive: true },
        orderBy: { startMinute: 'asc' },
      }),
      prisma.dayOverride.findUnique({
        where: { userId_overrideDate: { userId, overrideDate: planDate } },
        include: { availabilityWindows: { orderBy: { startMinute: 'asc' } } },
      }),
      prisma.calendarEvent.findMany({
        where: { userId, startsAt: { lt: end }, endsAt: { gt: start } },
        select: { id: true, title: true, startsAt: true, endsAt: true, isBusy: true },
        orderBy: { startsAt: 'asc' },
      }),
    ]);

    let availability: TimeInterval[] = [];
    if (override?.workMode === 'CUSTOM') {
      availability = customAvailability(date, user.timezone, override);
    } else if (override?.workMode !== 'NO_WORK' && override?.workMode !== 'PTO') {
      availability = windows
        .filter((window) => window.endMinute > window.startMinute)
        .map((window) => ({
          start: localMinuteToInstant(date, window.startMinute, user.timezone),
          end: localMinuteToInstant(date, window.endMinute, user.timezone),
        }));
    }

    return { plan, timezone: user.timezone, availability, override, events };
  },

  async applyStandardAvailability(
    userId: string,
    input: { date: string; scope: 'date' | 'recurring' }
  ) {
    const date = new Date(`${input.date}T00:00:00.000Z`);
    if (input.scope === 'date') {
      const intervals = standardAvailabilityWindows(date.getUTCDay());
      return prisma.dayOverride.upsert({
        where: { userId_overrideDate: { userId, overrideDate: date } },
        create: {
          userId,
          overrideDate: date,
          workMode: 'CUSTOM',
          availabilityWindows: {
            create: intervals,
          },
        },
        update: {
          workMode: 'CUSTOM',
          startTime: null,
          endTime: null,
          availabilityWindows: {
            deleteMany: {},
            create: intervals,
          },
        },
      });
    }

    const windows = Array.from({ length: 7 }, (_, weekday) => {
      return standardAvailabilityWindows(weekday).map(({ startMinute, endMinute }) => ({
        userId,
        weekday,
        startMinute,
        endMinute,
        isActive: true,
      }));
    }).flat();
    await prisma.$transaction([
      prisma.availabilityWindow.deleteMany({ where: { userId } }),
      prisma.availabilityWindow.createMany({ data: windows }),
    ]);
    return { scope: input.scope, windows };
  },

  async updateDayAvailability(
    userId: string,
    input: {
      date: string;
      windows: { startMinute: number; endMinute: number }[];
    }
  ) {
    const sortedWindows = [...input.windows].sort((a, b) => a.startMinute - b.startMinute);
    if (
      sortedWindows.some(
        ({ startMinute, endMinute }) =>
          startMinute < 0 ||
          startMinute >= endMinute ||
          endMinute > 24 * 60 ||
          startMinute % 15 !== 0 ||
          endMinute % 15 !== 0
      ) ||
      sortedWindows.some(
        (window, index) => index > 0 && window.startMinute < sortedWindows[index - 1].endMinute
      )
    ) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Availability slots must be valid, non-overlapping 15-minute intervals',
      });
    }

    const overrideDate = new Date(`${input.date}T00:00:00.000Z`);
    return prisma.dayOverride.upsert({
      where: { userId_overrideDate: { userId, overrideDate } },
      create: {
        userId,
        overrideDate,
        workMode: 'CUSTOM',
        availabilityWindows: { create: sortedWindows },
      },
      update: {
        workMode: 'CUSTOM',
        startTime: null,
        endTime: null,
        availabilityWindows: {
          deleteMany: {},
          create: sortedWindows,
        },
      },
    });
  },

  async createManualBlock(
    userId: string,
    input: { date: string; taskId: string; startsAt: string }
  ) {
    const planDate = new Date(`${input.date}T00:00:00.000Z`);
    const user = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { timezone: true },
    });
    const startsAt = localDateTimeToInstant(input.startsAt, user.timezone);
    const task = await prisma.task.findFirst({
      where: { id: input.taskId, userId, status: { notIn: ['DONE', 'ARCHIVED', 'PAUSED'] } },
      select: {
        id: true,
        title: true,
        firstStep: true,
        estimatedMinutes: true,
        category: true,
        theme: { select: { category: true } },
      },
    });
    if (!task) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Open task not found' });
    }
    const durationMinutes =
      task.estimatedMinutes && task.estimatedMinutes > 0 ? task.estimatedMinutes : 25;
    const endsAt = new Date(startsAt.getTime() + durationMinutes * 60_000);
    assertSameDay(
      startsAt,
      endsAt,
      localMinuteToInstant(input.date, 0, user.timezone),
      localMinuteToInstant(nextDate(input.date), 0, user.timezone)
    );

    return prisma.$transaction(async (transaction) => {
      let plan = await transaction.dailyPlan.findFirst({
        where: { userId, planDate, isCurrent: true },
        select: { id: true },
      });
      if (!plan) {
        const latest = await transaction.dailyPlan.findFirst({
          where: { userId, planDate },
          orderBy: { version: 'desc' },
          select: { version: true },
        });
        plan = await transaction.dailyPlan.create({
          data: {
            userId,
            planDate,
            timezone: user.timezone,
            version: (latest?.version ?? 0) + 1,
            isCurrent: true,
            generatedBy: 'MANUAL',
          },
          select: { id: true },
        });
      }

      const occurrence = await transaction.taskOccurrence.upsert({
        where: { taskId_occurrenceDate: { taskId: task.id, occurrenceDate: planDate } },
        create: { userId, taskId: task.id, occurrenceDate: planDate, origin: 'MANUAL' },
        update: {},
        select: { id: true, status: true },
      });
      // The task is open, so a closed occurrence on this day means it was reopened.
      const [overlap, calendarConflict, existingBlock] = await Promise.all([
        transaction.dailyBlock.findFirst({
          where: {
            userId,
            planId: plan.id,
            status: { in: ['PLANNED', 'IN_PROGRESS', 'DONE'] },
            startsAt: { lt: endsAt },
            endsAt: { gt: startsAt },
          },
          select: { id: true },
        }),
        transaction.calendarEvent.findFirst({
          where: {
            userId,
            isBusy: true,
            startsAt: { lt: endsAt },
            endsAt: { gt: startsAt },
          },
          select: { id: true },
        }),
        transaction.dailyBlock.findFirst({
          where: {
            planId: plan.id,
            taskOccurrenceId: occurrence.id,
            status: { in: ['PLANNED', 'IN_PROGRESS'] },
          },
          select: { id: true },
        }),
      ]);
      if (overlap || calendarConflict || existingBlock) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'The selected time is no longer available',
        });
      }

      const block = await transaction.dailyBlock.create({
        data: {
          userId,
          planId: plan.id,
          taskOccurrenceId: occurrence.id,
          title: task.title,
          brief: task.firstStep,
          category: task.category ?? task.theme?.category ?? 'WORK',
          startsAt,
          endsAt,
          durationMinutes,
          source: 'MANUAL',
          position: 0,
        },
      });
      await transaction.taskOccurrence.update({
        where: { id: occurrence.id },
        data: { status: 'SCHEDULED', completedAt: null, skippedAt: null, canceledAt: null },
      });
      await startTasks(transaction, userId, [occurrence.id]);
      return block;
    });
  },

  async updateBlockTime(
    userId: string,
    input: { date: string; blockId: string; startsAt: string; endsAt: string }
  ) {
    const planDate = new Date(`${input.date}T00:00:00.000Z`);
    const user = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { timezone: true },
    });
    const startsAt = localDateTimeToInstant(input.startsAt, user.timezone);
    const endsAt = localDateTimeToInstant(input.endsAt, user.timezone);
    assertSameDay(
      startsAt,
      endsAt,
      localMinuteToInstant(input.date, 0, user.timezone),
      localMinuteToInstant(nextDate(input.date), 0, user.timezone)
    );

    return prisma.$transaction(async (transaction) => {
      const block = await transaction.dailyBlock.findFirst({
        where: {
          id: input.blockId,
          userId,
          status: 'PLANNED',
          plan: { planDate, isCurrent: true },
        },
        select: { id: true, mealKind: true, startsAt: true },
      });
      if (!block) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Editable block not found' });
      }
      if (block.mealKind) {
        const snapshot = await loadSnapshot(transaction, userId, input.date);
        try {
          validateProposal(snapshot, {
            schemaVersion: 1,
            operations: [
              {
                type: startsAt.getTime() === block.startsAt.getTime() ? 'resize' : 'move',
                blockId: block.id,
                explicit: true,
                startsAt: startsAt.toISOString(),
                endsAt: endsAt.toISOString(),
                explanation: 'Individual meal time adjustment.',
              },
            ],
          });
        } catch (error) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: error instanceof Error ? error.message : 'Invalid meal adjustment.',
          });
        }
      }
      const [overlap, calendarConflict] = await Promise.all([
        transaction.dailyBlock.findFirst({
          where: {
            userId,
            plan: { planDate, isCurrent: true },
            id: { not: block.id },
            status: { in: ['PLANNED', 'IN_PROGRESS', 'DONE'] },
            startsAt: { lt: endsAt },
            endsAt: { gt: startsAt },
          },
          select: { id: true },
        }),
        transaction.calendarEvent.findFirst({
          where: { userId, isBusy: true, startsAt: { lt: endsAt }, endsAt: { gt: startsAt } },
          select: { id: true },
        }),
      ]);
      if (overlap || calendarConflict) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'The selected time overlaps another event',
        });
      }
      return transaction.dailyBlock.update({
        where: { id: block.id },
        data: {
          startsAt,
          endsAt,
          ...(block.mealKind ? { isFixed: true } : {}),
          durationMinutes: Math.round((endsAt.getTime() - startsAt.getTime()) / 60_000),
        },
      });
    });
  },

  async removeBlockFromDay(userId: string, input: { date: string; blockId: string }) {
    const planDate = new Date(`${input.date}T00:00:00.000Z`);
    return prisma.$transaction(async (transaction) => {
      const block = await transaction.dailyBlock.findFirst({
        where: {
          id: input.blockId,
          userId,
          plan: { planDate, isCurrent: true },
          status: { in: ['PLANNED', 'SKIPPED'] },
        },
        select: { id: true, taskOccurrenceId: true, mealKind: true },
      });
      if (!block) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Open block not found' });
      }

      if (block.mealKind) {
        return transaction.dailyBlock.update({
          where: { id: block.id },
          data: { status: 'CANCELED' },
        });
      }
      if (block.taskOccurrenceId) {
        await transaction.dailyBlock.delete({ where: { id: block.id } });
        await releaseOccurrences(transaction, userId, [block.taskOccurrenceId]);
        return block;
      }
      return transaction.dailyBlock.delete({ where: { id: block.id } });
    });
  },

  async updateBlockOutcome(
    userId: string,
    input: {
      date: string;
      blockId: string;
      outcome: 'DONE' | 'SKIPPED';
      completeTask?: boolean;
    }
  ) {
    const planDate = new Date(`${input.date}T00:00:00.000Z`);
    return prisma.$transaction(async (transaction) => {
      const block = await transaction.dailyBlock.findFirst({
        where: {
          id: input.blockId,
          userId,
          plan: { planDate, isCurrent: true },
          status: { in: ['PLANNED', 'IN_PROGRESS', 'DONE', 'SKIPPED'] },
        },
        select: { id: true, taskOccurrenceId: true },
      });
      if (!block) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Block not found' });
      }
      const completedAt = input.outcome === 'DONE' ? new Date() : null;
      const updated = await transaction.dailyBlock.update({
        where: { id: block.id },
        data: { status: input.outcome, completedAt },
      });
      if (block.taskOccurrenceId) {
        await transaction.taskOccurrence.update({
          where: { id: block.taskOccurrenceId },
          data:
            input.outcome === 'DONE'
              ? { status: 'DONE', completedAt }
              : { status: 'PENDING', completedAt: null, skippedAt: null },
        });
        if (input.outcome === 'DONE') {
          if (input.completeTask) {
            const occurrence = await transaction.taskOccurrence.findUniqueOrThrow({
              where: { id: block.taskOccurrenceId },
              select: { taskId: true },
            });
            const completed = await transaction.task.updateMany({
              where: {
                id: occurrence.taskId,
                userId,
                isRecurring: false,
                status: { in: ['BACKLOG', 'IN_PROGRESS'] },
              },
              data: { status: 'DONE' },
            });
            if (completed.count) {
              await cancelOpenOccurrences(transaction, userId, occurrence.taskId);
            }
          } else {
            await startTasks(transaction, userId, [block.taskOccurrenceId], ['BACKLOG', 'DONE']);
          }
        }
      }
      return updated;
    });
  },

  async unskipBlock(userId: string, input: { date: string; blockId: string }) {
    const planDate = new Date(`${input.date}T00:00:00.000Z`);
    return prisma.$transaction(async (transaction) => {
      const block = await transaction.dailyBlock.findFirst({
        where: {
          id: input.blockId,
          userId,
          plan: { planDate, isCurrent: true },
          status: 'SKIPPED',
        },
        select: { id: true, taskOccurrenceId: true },
      });
      if (!block) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Skipped block not found' });
      }

      const updated = await transaction.dailyBlock.update({
        where: { id: block.id },
        data: { status: 'PLANNED', completedAt: null },
      });
      if (block.taskOccurrenceId) {
        await transaction.taskOccurrence.update({
          where: { id: block.taskOccurrenceId },
          data: { status: 'SCHEDULED', completedAt: null, skippedAt: null, canceledAt: null },
        });
        await startTasks(transaction, userId, [block.taskOccurrenceId], ['BACKLOG', 'DONE']);
      }
      return updated;
    });
  },

  async acceptDraft(userId: string, date: string) {
    const planDate = new Date(`${date}T00:00:00.000Z`);
    return prisma.$transaction(async (transaction) => {
      const plan = await transaction.dailyPlan.findFirst({
        where: { userId, planDate, isCurrent: true },
        select: { id: true, status: true },
      });
      if (!plan) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Current plan not found' });
      }
      if (plan.status !== 'DRAFT') {
        throw new TRPCError({ code: 'CONFLICT', message: 'Current plan is not a draft' });
      }
      return transaction.dailyPlan.update({
        where: { id: plan.id },
        data: { status: 'ACTIVE' },
      });
    });
  },

  async clearDayPlan(userId: string, date: string) {
    const planDate = new Date(`${date}T00:00:00.000Z`);
    return prisma.$transaction(async (transaction) => {
      const plan = await transaction.dailyPlan.findFirst({
        where: { userId, planDate, isCurrent: true },
        select: {
          id: true,
          dailyBlocks: { select: { taskOccurrenceId: true } },
        },
      });
      if (!plan) {
        return { cleared: false };
      }

      await transaction.dailyBlock.deleteMany({ where: { planId: plan.id } });
      await releaseOccurrences(
        transaction,
        userId,
        plan.dailyBlocks.flatMap(({ taskOccurrenceId }) =>
          taskOccurrenceId ? [taskOccurrenceId] : []
        )
      );
      return { cleared: true };
    });
  },

};
