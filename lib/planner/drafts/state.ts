import { randomUUID } from 'node:crypto';
import { fingerprint, type Snapshot } from '../proposals/snapshot';
import {
  existingBlocks,
  validateProposal,
  type ProposalBlock,
  type ValidationPolicy,
} from '../proposals/validate';
import type { Addition, ProposalDocument, ProposalOperation } from '../proposals/schema';
import { wallInstant } from '../proposals/time';
import { draftStateSchema, type DraftState } from './schema';
import type { CanonicalAvailabilitySnapshot } from '../availability/resolver';
import { candidateAllowedInSlot } from '../generation/slot-intent';

/** Identify metadata-only slot changes for the lightweight reconciliation recommendation. */
export function guidanceOnlyAvailabilityChange(
  before: CanonicalAvailabilitySnapshot,
  after: CanonicalAvailabilitySnapshot,
  sources: { sourceTemplateId: string | null; sourceLogicalSlotId: string | null }[] = []
) {
  if (
    before.schemaVersion !== after.schemaVersion ||
    before.date !== after.date ||
    before.timezone !== after.timezone ||
    before.slots.length !== after.slots.length
  ) {
    return false;
  }
  let metadataChanged = false;
  for (const [index, slot] of before.slots.entries()) {
    const current = after.slots[index];
    const source = sources[index];
    const sameIdentity = slot.id === current.id && slot.origin === current.origin;
    const detachedCopy =
      slot.origin === 'TEMPLATE_REVISION' &&
      current.origin === 'DATE_OVERRIDE' &&
      source?.sourceTemplateId === before.templateId &&
      source?.sourceLogicalSlotId === slot.id;
    if (
      (!sameIdentity && !detachedCopy) ||
      slot.position !== current.position ||
      slot.startMinute !== current.startMinute ||
      slot.endMinute !== current.endMinute ||
      slot.startsAt !== current.startsAt ||
      slot.endsAt !== current.endsAt ||
      slot.policy.mode !== current.policy.mode ||
      fingerprint(slot.policy.categories) !== fingerprint(current.policy.categories)
    ) {
      return false;
    }
    metadataChanged ||= slot.name !== current.name || slot.guidance !== current.guidance;
  }
  return metadataChanged;
}

export function initialState(s: Snapshot): DraftState {
  return draftStateSchema.parse({
    blocks: JSON.parse(JSON.stringify(existingBlocks(s))),
  });
}
// Ignore ordering and intent annotations when deciding whether cancellation needs confirmation.
export function scheduleHash(state: DraftState) {
  return fingerprint({
    blocks: state.blocks
      .map(({ id: _, manualOverride: __, source: ___, ...b }) => b)
      .sort((a, b) => fingerprint(a).localeCompare(fingerprint(b))),
    freeIntervals: state.freeIntervals ?? [],
    taskLimits: state.taskLimits ?? [],
  });
}

/** Only authoritative inputs relevant to this day and its scheduled tasks. */
export function inputHash(s: Snapshot, state: DraftState) {
  const ids = new Set(state.blocks.flatMap((b) => (b.taskId ? [b.taskId] : [])));
  const start = wallInstant(s.date, 0, s.timezone);
  const end = wallInstant(s.date, 1440, s.timezone);
  return fingerprint({
    plan: s.plan && {
      id: s.plan.id,
      version: s.plan.version,
      status: s.plan.status,
      timezone: s.plan.timezone,
    },
    active: initialState(s),
    timezone: s.user.timezone,
    tasks: s.tasks
      .filter((t) => ids.has(t.id))
      .map((t) => ({
        id: t.id,
        status: t.status,
        estimatedMinutes: t.estimatedMinutes,
        earliestStartAt: t.earliestStartAt,
        isRecurring: t.isRecurring,
        recurrenceRule: t.recurrenceRule,
        recurrenceAnchorDate: t.recurrenceAnchorDate,
        category: t.category,
        themeCategory: t.theme?.category,
      })),
    occurrences: s.occurrences
      .filter((o) => ids.has(o.taskId))
      .map(({ updatedAt: _, createdAt: __, ...o }) => o),
    dependencies: s.dependencies
      .filter((d) => ids.has(d.blockedTaskId))
      .map((d) => ({
        id: d.id,
        blockedTaskId: d.blockedTaskId,
        dependsOnTaskId: d.dependsOnTaskId,
        isHardBlock: d.isHardBlock,
        prerequisite: d.dependsOnTask,
      })),
    availability: s.availabilitySnapshot,
    events: s.events
      .filter((e) => e.isBusy && e.startsAt < end && e.endsAt > start)
      .map((e) => ({ id: e.id, startsAt: e.startsAt, endsAt: e.endsAt })),
    settings: {
      workSessionMinutes: s.settings.workSessionMinutes,
      shortBreakMinutes: s.settings.shortBreakMinutes,
      maxLeisureBlockMinutes: s.settings.maxLeisureBlockMinutes,
      mealPreferences: s.settings.mealPreferences,
    },
    commitments: s.blocks
      .filter(
        (b) =>
          b.planId !== s.plan?.id &&
          s.occurrences.some((o) => o.id === b.taskOccurrenceId && ids.has(o.taskId))
      )
      .map((b) => ({
        id: b.id,
        startsAt: b.startsAt,
        endsAt: b.endsAt,
        status: b.status,
        occurrenceId: b.taskOccurrenceId,
      })),
  });
}

/** Adapt a complete draft to the existing scheduler/validator snapshot contract. No DB writes. */
export function withDraft(s: Snapshot, state: DraftState): Snapshot {
  const planId = s.plan?.id ?? 'draft';
  const stamp = new Date(0);
  return {
    ...s,
    draftTaskIds: Object.fromEntries(
      state.blocks.flatMap((b) => (b.taskId ? [[b.id, b.taskId]] : []))
    ),
    plan: {
      ...(s.plan ?? {
        id: planId,
        userId: s.userId,
        planDate: new Date(`${s.date}T00:00:00Z`),
        timezone: s.timezone,
        status: 'DRAFT',
        version: 0,
        isCurrent: false,
        generatedBy: 'MANUAL',
        explanationJson: null,
        createdAt: stamp,
        updatedAt: stamp,
        finalizedAt: null,
      }),
    },
    blocks: [
      ...s.blocks.filter((b) => b.planId !== s.plan?.id),
      ...state.blocks.map((b) => ({
        id: b.id,
        userId: s.userId,
        planId,
        taskOccurrenceId: b.occurrenceId,
        calendarEventId: b.calendarEventId,
        category: b.category,
        title: b.title,
        brief: null,
        content: null,
        mealKind: b.mealKind ?? null,
        startsAt: new Date(b.startsAt),
        endsAt: new Date(b.endsAt),
        durationMinutes: b.durationMinutes,
        status: b.status,
        source: b.source,
        position: null,
        isFixed: b.isFixed,
        manualOverride: b.manualOverride,
        isLocked: b.isLocked,
        completedAt: null,
        createdAt: stamp,
        updatedAt: stamp,
      })),
    ],
    planningExclusions: state.freeIntervals?.map((f) => ({
      startsAt: new Date(f.startsAt),
      endsAt: new Date(f.endsAt),
    })),
    planningTaskLimits: state.taskLimits,
  };
}
function addition(b: DraftState['blocks'][number]): Addition {
  const times = { startsAt: b.startsAt, endsAt: b.endsAt };
  return b.taskId
    ? { kind: 'TASK', taskId: b.taskId, occurrenceId: b.occurrenceId, ...times }
    : b.mealKind
      ? { kind: 'MEAL', mealKind: b.mealKind, ...times }
      : b.category === 'LEISURE'
        ? { kind: 'LEISURE', ...times }
        : { kind: 'REST', ...times };
}

/** Revalidate the complete net change, rather than replaying now-obsolete intermediate edits. */
export function netDocument(base: DraftState, state: DraftState): ProposalDocument {
  const operations: ProposalOperation[] = [];
  const explanation = 'Accept working draft.';
  for (const before of base.blocks) {
    const after = state.blocks.find((b) => b.id === before.id);
    if (!after) {
      operations.push({ type: 'remove', blockId: before.id, explicit: true, explanation });
    } else if (before.startsAt !== after.startsAt || before.endsAt !== after.endsAt) {
      if (before.startsAt === after.startsAt || before.durationMinutes === after.durationMinutes) {
        operations.push({
          type: before.startsAt === after.startsAt ? 'resize' : 'move',
          blockId: before.id,
          startsAt: after.startsAt,
          endsAt: after.endsAt,
          explicit: true,
          explanation,
        });
      } else {
        operations.push({
          type: 'retime',
          blockId: before.id,
          startsAt: after.startsAt,
          endsAt: after.endsAt,
          explicit: true,
          explanation,
        });
      }
    }
  }
  for (const b of state.blocks.filter((b) => !base.blocks.some((old) => old.id === b.id))) {
    operations.push({ type: 'add', block: addition(b), explanation });
  }
  return {
    schemaVersion: 1,
    operations,
    freeIntervals: state.freeIntervals,
    taskLimits: state.taskLimits,
  };
}

export function validateDraft(
  s: Snapshot,
  base: DraftState,
  state: DraftState,
  now = new Date(),
  policy: ValidationPolicy = 'acceptance'
) {
  const validated = validateProposal(s, netDocument(base, state), now, { policy });
  if (policy === 'acceptance') {
    const conflicts = draftAcceptanceConflicts(s, state, now);
    if (conflicts.length) {
      throw new Error(`Draft acceptance conflicts:\n- ${conflicts.join('\n- ')}`);
    }
  }
  return validated;
}

const overlaps = (a: { startsAt: Date; endsAt: Date }, b: { startsAt: Date; endsAt: Date }) =>
  a.startsAt < b.endsAt && b.startsAt < a.endsAt;

const localRange = (startsAt: Date, endsAt: Date, timezone: string) => {
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  return `${format.format(startsAt)}–${format.format(endsAt)}`;
};

/** Hard active-schedule consistency, intentionally excluding scheduler guidance. */
export function draftAcceptanceConflicts(s: Snapshot, state: DraftState, _now = new Date()) {
  const conflicts: string[] = [];
  const start = wallInstant(s.date, 0, s.timezone);
  const end = wallInstant(s.date, 1440, s.timezone);
  const occupied = state.blocks.filter((block) => {
    const event = block.calendarEventId
      ? s.events.find((candidate) => candidate.id === block.calendarEventId)
      : null;
    return ['PLANNED', 'IN_PROGRESS', 'DONE'].includes(block.status) && event?.isBusy !== false;
  });
  for (const block of state.blocks) {
    const startsAt = new Date(block.startsAt);
    const endsAt = new Date(block.endsAt);
    const actualMinutes = (endsAt.getTime() - startsAt.getTime()) / 60_000;
    if (
      startsAt < start ||
      endsAt > end ||
      endsAt <= startsAt ||
      !Number.isInteger(actualMinutes) ||
      block.durationMinutes !== actualMinutes
    ) {
      conflicts.push(
        `Block “${block.title}” (${block.id}) has an invalid interval ${localRange(startsAt, endsAt, s.timezone)}.`
      );
    }
    if (
      ['PLANNED', 'IN_PROGRESS'].includes(block.status) &&
      block.taskId &&
      !s.tasks.some((task) => task.id === block.taskId)
    ) {
      conflicts.push(
        `Block “${block.title}” (${block.id}) references a task that no longer exists. Remove or replace the block before accepting.`
      );
    }
  }
  for (let index = 0; index < occupied.length; index += 1) {
    const block = occupied[index];
    for (const other of occupied.slice(index + 1)) {
      if (
        overlaps(
          { startsAt: new Date(block.startsAt), endsAt: new Date(block.endsAt) },
          {
            startsAt: new Date(other.startsAt),
            endsAt: new Date(other.endsAt),
          }
        )
      ) {
        conflicts.push(
          `Block “${block.title}” (${block.id}, ${localRange(new Date(block.startsAt), new Date(block.endsAt), s.timezone)}) overlaps block “${other.title}” (${other.id}, ${localRange(new Date(other.startsAt), new Date(other.endsAt), s.timezone)}).`
        );
      }
    }
  }
  for (const block of occupied) {
    for (const event of s.events.filter((candidate) => candidate.isBusy)) {
      if (
        event.id !== block.calendarEventId &&
        overlaps({ startsAt: new Date(block.startsAt), endsAt: new Date(block.endsAt) }, event)
      ) {
        conflicts.push(
          `Block “${block.title}” (${block.id}, ${localRange(new Date(block.startsAt), new Date(block.endsAt), s.timezone)}) overlaps busy calendar event “${event.title}” (${event.id}, ${localRange(event.startsAt, event.endsAt, s.timezone)}).`
        );
      }
    }
  }
  return conflicts;
}

/** Availability is advisory for a manually reviewed draft and never blocks acceptance. */
export function draftAvailabilityAdvisories(s: Snapshot, state: DraftState) {
  return state.blocks.flatMap<{
    code: 'AVAILABILITY' | 'CATEGORY_POLICY';
    blockId: string;
    message: string;
  }>((block) => {
    if (!['PLANNED', 'IN_PROGRESS'].includes(block.status) || block.calendarEventId) {
      return [];
    }
    const slot = s.effectiveAvailability.slots.find(
      (candidate) =>
        new Date(block.startsAt) >= new Date(candidate.startsAt) &&
        new Date(block.endsAt) <= new Date(candidate.endsAt)
    );
    if (!slot) {
      return [
        {
          code: 'AVAILABILITY' as const,
          blockId: block.id,
          message: `“${block.title}” is outside the current availability slots.`,
        },
      ];
    }
    const task = block.taskId ? s.tasks.find((candidate) => candidate.id === block.taskId) : null;
    const isLeisure = !block.taskId && block.category === 'LEISURE' && !block.mealKind;
    const category = task ? (task.category ?? task.theme?.category ?? 'WORK') : 'LEISURE';
    if ((task || isLeisure) && !candidateAllowedInSlot(category, slot.policy)) {
      return [
        {
          code: 'CATEGORY_POLICY' as const,
          blockId: block.id,
          message: `“${block.title}” does not match the current slot's category policy.`,
        },
      ];
    }
    return [];
  });
}

export function applyDocument(
  s: Snapshot,
  state: DraftState,
  document: ProposalDocument,
  origin: 'manual' | 'ai',
  now = new Date(),
  preserveIntent = false
): DraftState {
  if (document.operations.some((op) => ['finish', 'extend', 'skip'].includes(op.type))) {
    throw new Error(
      'Record actual progress separately on the active schedule. Draft edits cannot change task outcomes.'
    );
  }
  const operations = document.operations.map((op) =>
    origin === 'manual' && op.type !== 'add' ? { ...op, explicit: true as const } : op
  );
  const merged = {
    ...document,
    operations,
    freeIntervals: document.freeIntervals ?? state.freeIntervals,
    taskLimits: document.taskLimits ?? state.taskLimits,
  };
  const validated = validateProposal(withDraft(s, state), merged, now, {
    policy: origin === 'manual' || preserveIntent ? 'manual' : 'strict',
  });
  const changed = new Set(validated.changes.flatMap((c) => (c.after ? [c.after.id] : [])));
  const blocks = validated.final.map((b: ProposalBlock) => ({
    ...b,
    id: b.id.startsWith('new:') ? randomUUID() : b.id,
    manualOverride:
      b.manualOverride || ((origin === 'manual' || preserveIntent) && changed.has(b.id)),
    source: origin === 'manual' && b.id.startsWith('new:') ? 'MANUAL' : b.source,
  }));
  return draftStateSchema.parse(
    JSON.parse(
      JSON.stringify({
        blocks,
        freeIntervals: merged.freeIntervals,
        taskLimits: merged.taskLimits,
        generation: document.generation ?? state.generation,
      })
    )
  );
}
