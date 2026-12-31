jest.mock('server-only', () => ({}), { virtual: true });
jest.mock('@/lib/prisma', () => ({ prisma: { $transaction: jest.fn() } }));

import { prisma } from '@/lib/prisma';
import { plannerService } from './service';

it.each(['DONE', 'SKIPPED'] as const)(
  'records a taskless leisure block as %s without changing task state',
  async (outcome) => {
    const update = jest.fn().mockResolvedValue({ id: 'leisure', status: outcome });
    const occurrenceUpdate = jest.fn();
    const taskUpdate = jest.fn();
    (prisma.$transaction as jest.Mock).mockImplementation((operation) =>
      operation({
        dailyBlock: {
          findFirst: jest.fn().mockResolvedValue({ id: 'leisure', taskOccurrenceId: null }),
          update,
        },
        taskOccurrence: { update: occurrenceUpdate },
        task: { updateMany: taskUpdate },
      })
    );

    await expect(
      plannerService.updateBlockOutcome('owner', {
        date: '2026-10-11',
        blockId: 'leisure',
        outcome,
        completeTask: true,
      })
    ).resolves.toEqual({ id: 'leisure', status: outcome });
    expect(occurrenceUpdate).not.toHaveBeenCalled();
    expect(taskUpdate).not.toHaveBeenCalled();
  }
);

const transaction = {
  dailyPlan: {
    findFirst: jest.fn(),
    update: jest.fn(),
  },
  dailyBlock: {
    deleteMany: jest.fn(),
  },
};

describe('plannerService.clearDayPlan', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    transaction.dailyPlan.findFirst.mockResolvedValue({ id: 'plan-id', dailyBlocks: [] });
    (prisma.$transaction as jest.Mock).mockImplementation(
      (operation: (client: typeof transaction) => unknown) => operation(transaction)
    );
  });

  it('removes planned blocks while preserving the current plan', async () => {
    await expect(plannerService.clearDayPlan('user-id', '2026-10-11')).resolves.toEqual({
      cleared: true,
    });

    expect(transaction.dailyBlock.deleteMany).toHaveBeenCalledWith({
      where: { planId: 'plan-id' },
    });
    expect(transaction.dailyPlan.update).not.toHaveBeenCalled();
  });
});

it('saves validated recurrence settings atomically for the authenticated owner', async () => {
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const db = { task: { updateMany } };
  (prisma.$transaction as jest.Mock).mockImplementation((operation) => operation(db));
  const recurrence = {
    isRecurring: true,
    recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO',
    recurrenceTz: 'Europe/Amsterdam',
  };
  await plannerService.updateTask('owner', 'task', { recurrence });
  expect(updateMany).toHaveBeenCalledWith({
    where: { userId: 'owner', id: 'task' },
    data: recurrence,
  });
  await expect(
    plannerService.updateTask('owner', 'task', {
      recurrence: { ...recurrence, recurrenceRule: 'FREQ=HOURLY' },
    })
  ).rejects.toThrow();
  expect(updateMany).toHaveBeenCalledTimes(1);
});

it('persists a calendar anchor and supports clearing it without modifying creation or occurrences', async () => {
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  (prisma.$transaction as jest.Mock).mockImplementation((operation) =>
    operation({ task: { updateMany } })
  );
  const recurrence = {
    isRecurring: true,
    recurrenceRule: 'FREQ=DAILY;INTERVAL=3',
    recurrenceTz: null,
  };
  await plannerService.updateTask('owner', 'task', {
    recurrence: { ...recurrence, recurrenceAnchorDate: '2026-02-02' },
  });
  expect(updateMany).toHaveBeenLastCalledWith({
    where: { id: 'task', userId: 'owner' },
    data: {
      ...recurrence,
      recurrenceAnchorDate: new Date('2026-02-02T00:00:00Z'),
    },
  });
  await plannerService.updateTask('owner', 'task', {
    recurrence: { ...recurrence, recurrenceAnchorDate: null },
  });
  expect(updateMany).toHaveBeenLastCalledWith({
    where: { id: 'task', userId: 'owner' },
    data: {
      ...recurrence,
      recurrenceAnchorDate: null,
    },
  });
});

it('retains a removed meal as a cancelled daily override so generation cannot recreate it', async () => {
  const update = jest.fn().mockResolvedValue({ id: 'meal', status: 'CANCELED' });
  const remove = jest.fn();
  (prisma.$transaction as jest.Mock).mockImplementation((operation) =>
    operation({
      dailyBlock: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'meal', taskOccurrenceId: null, mealKind: 'LUNCH' }),
        update,
        delete: remove,
      },
    })
  );
  await plannerService.removeBlockFromDay('owner', { date: '2030-01-07', blockId: 'meal' });
  expect(update).toHaveBeenCalledWith({ where: { id: 'meal' }, data: { status: 'CANCELED' } });
  expect(remove).not.toHaveBeenCalled();
});
