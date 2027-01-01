/** @jest-environment node */
jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => {
  const { PrismaClient } = jest.requireActual('@/generated/prisma/client');
  const { PrismaPg } = jest.requireActual('@prisma/adapter-pg');
  const schema = `planner_availability_chat_${require('node:crypto').randomBytes(8).toString('hex')}`;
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
import { availabilityService } from '../availability/service';
import { draftService } from '../drafts/service';
import { workspaceAvailability } from './availability';
const { schema } = jest.requireMock('@/lib/prisma');
const suite = process.env.VELA_AVAILABILITY_CHAT_DB_TESTS === '1' ? describe : describe.skip;
const date = '2030-01-07';
const now = new Date('2027-01-01T12:00:00Z');
const slot = {
  startMinute: 540,
  endMinute: 720,
  name: 'Focus',
  guidance: 'Prioritize work',
  policy: { mode: 'ALLOW_ONLY' as const, categories: ['WORK' as const] },
};
suite('reviewed Planner availability on PostgreSQL', () => {
  let owner: string;
  let other: string;
  let conversationId: string;
  const messageId = 'synthetic-turn';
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
    other = randomUUID();
    conversationId = randomUUID();
    await prisma.user.createMany({
      data: [owner, other].map((id) => ({
        id,
        name: 'Synthetic',
        email: `${id}@example.test`,
        timezone: 'UTC',
      })),
    });
    await prisma.aiConversation.create({
      data: {
        id: conversationId,
        userId: owner,
        scope: 'planner',
        provider: 'ollama',
        modelId: 'fixture',
      },
    });
    await prisma.aiMessage.create({
      data: { conversationId, id: messageId, role: 'user', parts: [], position: 0 },
    });
    await availabilityService.setDateOverride(owner, { date, slots: [slot] }, now);
  });
  afterAll(async () => {
    try {
      await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await prisma.$disconnect();
    }
  });
  it('previews owned slot edits and applies once without touching the open draft', async () => {
    const before = await availabilityService.resolve(owner, date);
    await draftService.begin(owner, {
      date,
      requestId: randomUUID(),
      draftId: null,
      expectedVersion: 0,
    });
    const draftBefore = (await draftService.read(owner, date)).draft!;
    const proposal = await workspaceAvailability.propose(
      owner,
      conversationId,
      randomUUID(),
      date,
      { action: 'edit', edits: [{ slotId: before.snapshot.slots[0].id, guidance: 'Deep focus' }] },
      messageId
    );
    expect((await availabilityService.resolve(owner, date)).hash).toBe(before.hash);
    await expect(
      workspaceAvailability.get(other, conversationId, proposal.id)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await Promise.all([
      workspaceAvailability.resolve(owner, conversationId, proposal.id, 'apply'),
      workspaceAvailability.resolve(owner, conversationId, proposal.id, 'apply'),
    ]);
    expect((await availabilityService.resolve(owner, date)).snapshot.slots[0]).toMatchObject({
      id: before.snapshot.slots[0].id,
      name: 'Focus',
      guidance: 'Deep focus',
      policy: { mode: 'ALLOW_ONLY', categories: ['WORK'] },
    });
    const draftAfter = (await draftService.read(owner, date)).draft!;
    expect(draftAfter.state).toEqual(draftBefore.state);
    expect(draftAfter.version).toBe(draftBefore.version);
    expect(draftAfter.guidanceOnlyAvailabilityChange).toBe(true);
    expect((await draftService.snapshot(owner, date, true)).draft?.stale).toBe(true);
    expect(await prisma.dailyPlan.count({ where: { userId: owner } })).toBe(0);
  });
  it('rejects stale proposals and foreign or invented references', async () => {
    const before = await availabilityService.resolve(owner, date);
    await expect(
      workspaceAvailability.propose(
        owner,
        conversationId,
        randomUUID(),
        date,
        { action: 'edit', edits: [{ slotId: randomUUID(), name: 'wrong' }] },
        messageId
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    const proposal = await workspaceAvailability.propose(
      owner,
      conversationId,
      randomUUID(),
      date,
      { action: 'unavailable' },
      messageId
    );
    await availabilityService.setDateOverride(
      owner,
      { date, slots: [{ ...slot, guidance: 'Changed' }] },
      now
    );
    await expect(
      workspaceAvailability.resolve(owner, conversationId, proposal.id, 'apply')
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await availabilityService.resolve(owner, date)).hash).not.toBe(before.hash);
    expect((await workspaceAvailability.get(owner, conversationId, proposal.id)).status).toBe(
      'PENDING'
    );
  });
  it('reviews time, name, guidance and category policy changes together', async () => {
    const before = await availabilityService.resolve(owner, date);
    const proposal = await workspaceAvailability.propose(
      owner,
      conversationId,
      randomUUID(),
      date,
      {
        action: 'edit',
        edits: [
          {
            slotId: before.snapshot.slots[0].id,
            startMinute: 600,
            endMinute: 780,
            name: 'Afternoon',
            guidance: null,
            policy: { mode: 'EXCLUDE', categories: ['LEISURE'] },
          },
        ],
      },
      messageId
    );
    await workspaceAvailability.resolve(owner, conversationId, proposal.id, 'apply');
    expect((await availabilityService.resolve(owner, date)).snapshot.slots[0]).toMatchObject({
      id: before.snapshot.slots[0].id,
      startMinute: 600,
      endMinute: 780,
      name: 'Afternoon',
      guidance: null,
      policy: { mode: 'EXCLUDE', categories: ['LEISURE'] },
    });
  });
  it('recommends keeping the schedule for a guidance edit detached from an inherited slot', async () => {
    await availabilityService.resetDateOverride(owner, date, now);
    const template = await availabilityService.createTemplate(
      owner,
      { name: 'Weekly', effectiveDate: '2029-01-01', slots: [slot] },
      now
    );
    await availabilityService.assignWeekday(
      owner,
      { weekday: 1, templateId: template.template.id, effectiveDate: '2029-01-01' },
      now
    );
    const before = await availabilityService.resolve(owner, date);
    await draftService.begin(owner, {
      date,
      requestId: randomUUID(),
      draftId: null,
      expectedVersion: 0,
    });
    const proposal = await workspaceAvailability.propose(
      owner,
      conversationId,
      randomUUID(),
      date,
      {
        action: 'edit',
        edits: [{ slotId: before.snapshot.slots[0].id, guidance: 'New guidance' }],
      },
      messageId
    );
    await workspaceAvailability.resolve(owner, conversationId, proposal.id, 'apply');
    const draft = (await draftService.read(owner, date)).draft!;
    expect(draft.guidanceOnlyAvailabilityChange).toBe(true);
    expect((await draftService.snapshot(owner, date, true)).draft?.stale).toBe(true);
  });
  it('applies owned templates as detached snapshots, resets, and marks a date unavailable', async () => {
    const owned = await availabilityService.createTemplate(
      owner,
      { name: 'Weekday', effectiveDate: '2029-01-01', slots: [slot] },
      now
    );
    const foreign = await availabilityService.createTemplate(
      other,
      { name: 'Foreign', effectiveDate: '2029-01-01', slots: [slot] },
      now
    );
    await expect(
      workspaceAvailability.propose(
        owner,
        conversationId,
        randomUUID(),
        date,
        { action: 'template', templateId: foreign.template.id },
        messageId
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await availabilityService.assignWeekday(
      owner,
      { weekday: 1, templateId: owned.template.id, effectiveDate: '2029-01-01' },
      now
    );
    const apply = await workspaceAvailability.propose(
      owner,
      conversationId,
      randomUUID(),
      date,
      { action: 'template', templateId: owned.template.id },
      messageId
    );
    await workspaceAvailability.resolve(owner, conversationId, apply.id, 'apply');
    expect((await availabilityService.resolve(owner, date)).snapshot.origin).toBe('DATE_OVERRIDE');
    const reset = await workspaceAvailability.propose(
      owner,
      conversationId,
      randomUUID(),
      date,
      { action: 'reset' },
      messageId
    );
    await workspaceAvailability.resolve(owner, conversationId, reset.id, 'apply');
    expect((await availabilityService.resolve(owner, date)).snapshot.origin).toBe(
      'WEEKLY_ASSIGNMENT'
    );
    const empty = await workspaceAvailability.propose(
      owner,
      conversationId,
      randomUUID(),
      date,
      { action: 'unavailable' },
      messageId
    );
    await workspaceAvailability.resolve(owner, conversationId, empty.id, 'apply');
    expect((await availabilityService.resolve(owner, date)).snapshot).toMatchObject({
      origin: 'DATE_OVERRIDE',
      slots: [],
    });
  });
  it('rejects a reset preview if the hidden weekly assignment changes', async () => {
    const first = await availabilityService.createTemplate(
      owner,
      { name: 'First', effectiveDate: '2029-01-01', slots: [slot] },
      now
    );
    const second = await availabilityService.createTemplate(
      owner,
      { name: 'Second', effectiveDate: '2029-01-01', slots: [{ ...slot, name: 'Other' }] },
      now
    );
    await availabilityService.assignWeekday(
      owner,
      { weekday: 1, templateId: first.template.id, effectiveDate: '2029-01-01' },
      now
    );
    const proposal = await workspaceAvailability.propose(
      owner,
      conversationId,
      randomUUID(),
      date,
      { action: 'reset' },
      messageId
    );
    await availabilityService.assignWeekday(
      owner,
      { weekday: 1, templateId: second.template.id, effectiveDate: '2029-12-31' },
      now
    );
    await expect(
      workspaceAvailability.resolve(owner, conversationId, proposal.id, 'apply')
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await availabilityService.resolve(owner, date)).snapshot.origin).toBe('DATE_OVERRIDE');
  });
  it('rolls back the availability write if saving the application fails', async () => {
    const before = await availabilityService.resolve(owner, date);
    const proposal = await workspaceAvailability.propose(
      owner,
      conversationId,
      randomUUID(),
      date,
      { action: 'unavailable' },
      messageId
    );
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "${schema}".planner_availability_proposals ADD CONSTRAINT reject_availability_apply CHECK (status <> 'APPLIED') NOT VALID`
    );
    try {
      await expect(
        workspaceAvailability.resolve(owner, conversationId, proposal.id, 'apply')
      ).rejects.toThrow();
      expect((await availabilityService.resolve(owner, date)).hash).toBe(before.hash);
      expect((await workspaceAvailability.get(owner, conversationId, proposal.id)).status).toBe(
        'PENDING'
      );
    } finally {
      await prisma.$executeRawUnsafe(
        `ALTER TABLE "${schema}".planner_availability_proposals DROP CONSTRAINT reject_availability_apply`
      );
    }
  });
});
