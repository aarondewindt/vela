import { limitedTaskMinutes } from '../proposals/task-limits';
import { placeMeals } from './meals';
import type { Snapshot } from '../proposals/snapshot';
import type { ProposalDocument, ProposalOperation } from '../proposals/schema';
import { availability, existingBlocks, validateProposal } from '../proposals/validate';
import { wallInstant } from '../proposals/time';
import type { Candidate } from './candidates';
import { earliestGeneratedStart, MIN_PARTIAL_TASK_MINUTES } from './policy';
import { candidateAllowedInSlot } from './slot-intent';

type Interval = { start: number; end: number };
const MINUTE = 60000;
const iso = (time: number) => new Date(time).toISOString();

function subtract(windows: Interval[], obstacles: Interval[]) {
  return obstacles
    .reduce(
      (free, obstacle) =>
        free.flatMap((w) =>
          obstacle.end <= w.start || obstacle.start >= w.end
            ? [w]
            : [
                { start: w.start, end: Math.min(w.end, obstacle.start) },
                { start: Math.max(w.start, obstacle.end), end: w.end },
              ].filter((i) => i.end > i.start)
        ),
      windows
    )
    .map((w) => ({
      start: Math.ceil(w.start / MINUTE) * MINUTE,
      end: Math.floor(w.end / MINUTE) * MINUTE,
    }))
    .filter((w) => w.end > w.start);
}

/** Application-owned placement. Model output never supplies timestamps or constraint exceptions. */
export function scheduleDay(
  s: Snapshot,
  ordered: {
    candidate: Candidate;
    reason: string;
    plannedMinutes?: number | null;
    slotId?: string;
    slotTargetMinutes?: number;
  }[],
  workBudget: number | null,
  now = new Date()
) {
  const cutoff = Math.max(
    wallInstant(s.date, 0, s.timezone).getTime(),
    earliestGeneratedStart(now)
  );
  const windows = availability(s)
    .map((w) => ({
      slotId: w.id,
      policy: w.policy,
      start: Math.max(w.startsAt.getTime(), cutoff),
      end: w.endsAt.getTime(),
    }))
    .filter((w) => w.end > w.start);
  const occupied = existingBlocks(s).filter(
    (b) =>
      ['PLANNED', 'IN_PROGRESS', 'DONE'].includes(b.status) &&
      (!b.calendarEventId || s.events.find((e) => e.id === b.calendarEventId)?.isBusy !== false)
  );
  const obstacles = [...occupied, ...s.events.filter((e) => e.isBusy)].map((b) => ({
    start: b.startsAt.getTime(),
    end: b.endsAt.getTime(),
  }));
  const document: ProposalDocument = {
    schemaVersion: 1,
    operations: [],
    ...(s.planningTaskLimits?.length ? { taskLimits: s.planningTaskLimits } : {}),
  };
  const meals = placeMeals(s, document, now);
  const warnings: string[] = meals.filter((m) => m.status === 'unmet').map((m) => m.reason);
  obstacles.push(
    ...document.operations.flatMap((op) =>
      op.type === 'add'
        ? [
            {
              start: new Date(op.block.startsAt).getTime(),
              end: new Date(op.block.endsAt).getTime(),
            },
          ]
        : []
    )
  );
  const scheduled = new Map<string, number>();
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone: s.timezone,
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  let workUsed = 0;
  const slotUsed = new Map<string, number>();
  const accepts = (operations: ProposalOperation[]) => {
    try {
      validateProposal(
        s,
        { ...document, operations: [...document.operations, ...operations] },
        now
      );
      return true;
    } catch {
      return false;
    } // Pure constraint rejection; try a different placement.
  };
  const fillLeisureTarget = () => {
    const existingLeisure = occupied
      .filter((block) => block.category === 'LEISURE' && !block.mealKind && !block.calendarEventId)
      .reduce((total, block) => total + block.durationMinutes, 0);
    const taskLeisure = document.operations.reduce((total, op) => {
      if (op.type !== 'add' || op.block.kind !== 'TASK') {
        return total;
      }
      const taskId = op.block.taskId;
      const task = s.tasks.find((item) => item.id === taskId);
      if ((task?.category ?? task?.theme?.category ?? 'WORK') !== 'LEISURE') {
        return total;
      }
      return (
        total +
        (new Date(op.block.endsAt).getTime() - new Date(op.block.startsAt).getTime()) / MINUTE
      );
    }, 0);
    let leisureRemaining = Math.max(0, s.settings.leisureMinutes - existingLeisure - taskLeisure);
    for (const window of windows.filter((w) => candidateAllowedInSlot('LEISURE', w.policy))) {
      const proposed = document.operations.flatMap((op) =>
        op.type === 'add'
          ? [
              {
                start: new Date(op.block.startsAt).getTime(),
                end: new Date(op.block.endsAt).getTime(),
              },
            ]
          : []
      );
      for (const gap of subtract([window], [...obstacles, ...proposed])) {
        let start = gap.start;
        while (leisureRemaining > 0 && start < gap.end && document.operations.length < 98) {
          let duration = Math.min(
            leisureRemaining,
            s.settings.maxLeisureBlockMinutes,
            (gap.end - start) / MINUTE
          );
          let placed = false;
          while (duration > 0) {
            const op: ProposalOperation = {
              type: 'add',
              explanation: 'Meet the daily leisure target.',
              block: {
                kind: 'LEISURE',
                startsAt: iso(start),
                endsAt: iso(start + duration * MINUTE),
              },
            };
            if (accepts([op])) {
              document.operations.push(op);
              leisureRemaining -= duration;
              start += duration * MINUTE;
              placed = true;
              break;
            }
            duration--;
          }
          if (!placed) {
            start += MINUTE;
            continue;
          }
          start += s.settings.shortBreakMinutes * MINUTE;
        }
      }
    }
    if (leisureRemaining > 0) {
      warnings.push(
        `Leisure target shortfall: ${leisureRemaining} minutes could not fit in eligible availability.`
      );
    }
  };
  let leisureFilled = false;
  const leisureFirst = [...ordered].sort(
    (a, b) =>
      Number(b.candidate.category === 'LEISURE') - Number(a.candidate.category === 'LEISURE')
  );
  for (const { candidate, plannedMinutes, slotId, slotTargetMinutes } of leisureFirst) {
    if (!leisureFilled && candidate.category !== 'LEISURE') {
      fillLeisureTarget();
      leisureFilled = true;
    }
    const limit = s.planningTaskLimits?.find((item) => item.taskId === candidate.taskId);
    const proposed = document.operations.flatMap((op) =>
      op.type === 'add' && op.block.kind === 'TASK'
        ? [
            {
              taskId: op.block.taskId,
              status: 'PLANNED',
              startsAt: new Date(op.block.startsAt),
              endsAt: new Date(op.block.endsAt),
            },
          ]
        : []
    );
    const alreadyScheduled = scheduled.get(candidate.key) ?? 0;
    const slotRemaining = slotId
      ? Math.max(0, (slotTargetMinutes ?? 1440) - (slotUsed.get(slotId) ?? 0))
      : 1440;
    const preferred = Math.min(
      Math.max(0, candidate.remaining - alreadyScheduled),
      plannedMinutes ?? candidate.remaining,
      slotRemaining
    );
    const target = limit
      ? Math.min(
          preferred,
          Math.max(
            0,
            limit.maxMinutes - limitedTaskMinutes([...existingBlocks(s), ...proposed], limit)
          )
        )
      : preferred;
    let remaining = target;
    let earliest =
      Math.ceil(
        (s.tasks.find((t) => t.id === candidate.taskId)?.earliestStartAt?.getTime() ?? cutoff) /
          MINUTE
      ) * MINUTE;
    const isLeisure = candidate.category === 'LEISURE';
    while (remaining > 0 && document.operations.length < 98) {
      const taskObstacles = [
        ...obstacles,
        ...document.operations.flatMap((op) =>
          op.type === 'add'
            ? [
                {
                  start: new Date(op.block.startsAt).getTime(),
                  end: new Date(op.block.endsAt).getTime(),
                },
              ]
            : []
        ),
      ];
      const choices = subtract(
        windows
          .filter((window) => !slotId || window.slotId === slotId)
          .map((w) => ({ ...w, start: Math.max(w.start, earliest) }))
          .filter((w) => w.end > w.start),
        taskObstacles
      );
      const allowance = isLeisure
        ? remaining
        : Math.min(remaining, (workBudget ?? 1440) - workUsed);
      if (allowance <= 0) {
        break;
      }
      let placed = false;
      // Try every intact placement before splitting into smaller gaps.
      for (const { window, partial } of [false, true].flatMap((partial) =>
        choices.map((window) => ({ window, partial }))
      )) {
        const maxSession = isLeisure
          ? s.settings.maxLeisureBlockMinutes
          : s.settings.workSessionMinutes;
        const add = (start: number, duration: number): ProposalOperation => ({
          type: 'add',
          explanation: `Allocate ${duration} minutes on ${format.format(new Date(start))}–${format.format(new Date(start + duration * MINUTE))} (${s.timezone}), within availability and scheduling constraints.`,
          block: {
            kind: 'TASK',
            taskId: candidate.taskId,
            occurrenceId: candidate.occurrenceId,
            startsAt: iso(start),
            endsAt: iso(start + duration * MINUTE),
          },
        });
        let operations: ProposalOperation[] | null = null;
        // Prefer finishing intact, or an early break before starting, over avoidable splitting.
        if (!partial && remaining <= allowance && remaining <= maxSession + (isLeisure ? 0 : 30)) {
          for (const delay of [0, s.settings.shortBreakMinutes]) {
            const start = window.start + delay * MINUTE;
            if (start + remaining * MINUTE > window.end) {
              continue;
            }
            const trial: ProposalOperation[] = delay
              ? [
                  {
                    type: 'add',
                    explanation: 'Take a break before starting the next task.',
                    block: { kind: 'REST', startsAt: iso(window.start), endsAt: iso(start) },
                  },
                  add(start, remaining),
                ]
              : [add(start, remaining)];
            if (accepts(trial)) {
              operations = trial;
              break;
            }
          }
        }
        if (partial && !operations) {
          // Find the largest valid segment at this boundary. The shared validator also
          // protects downstream existing work and includes completed/active session time.
          const maximum = Math.min(
            allowance,
            maxSession,
            Math.floor((window.end - window.start) / MINUTE)
          );
          for (let duration = maximum; duration >= MIN_PARTIAL_TASK_MINUTES; duration--) {
            if (remaining - duration > 0 && remaining - duration < MIN_PARTIAL_TASK_MINUTES) {
              continue;
            }
            const trial = [add(window.start, duration)];
            if (accepts(trial)) {
              operations = trial;
              break;
            }
          }
        }
        if (partial && !operations) {
          // A busy meeting is not rest. Search forward by a qualifying free break.
          const start = window.start + s.settings.shortBreakMinutes * MINUTE;
          const maximum = Math.min(
            allowance,
            maxSession,
            Math.floor((window.end - start) / MINUTE)
          );
          for (let duration = maximum; duration >= MIN_PARTIAL_TASK_MINUTES; duration--) {
            if (remaining - duration > 0 && remaining - duration < MIN_PARTIAL_TASK_MINUTES) {
              continue;
            }
            const trial: ProposalOperation[] = [
              {
                type: 'add',
                explanation: 'Rest between work sessions.',
                block: { kind: 'REST', startsAt: iso(window.start), endsAt: iso(start) },
              },
              add(start, duration),
            ];
            if (accepts(trial)) {
              operations = trial;
              break;
            }
          }
        }
        if (operations) {
          document.operations.push(...operations);
          const task = operations.at(-1)!;
          if (task.type !== 'add') {
            throw new Error('Invalid generated placement.');
          }
          const duration =
            (new Date(task.block.endsAt).getTime() - new Date(task.block.startsAt).getTime()) /
            MINUTE;
          remaining -= duration;
          if (!isLeisure) {
            workUsed += duration;
          }
          if (slotId) {
            slotUsed.set(slotId, (slotUsed.get(slotId) ?? 0) + duration);
          }
          earliest = new Date(task.block.endsAt).getTime();
          placed = true;
          break;
        }
      }
      if (!placed) {
        break;
      }
    }
    scheduled.set(candidate.key, alreadyScheduled + target - remaining);
  }
  if (!leisureFilled) {
    fillLeisureTarget();
  }
  if (document.operations.length) {
    validateProposal(s, document, now);
  }
  return {
    document,
    meals,
    scheduled,
    warnings,
    availableWindows: windows.map((window) => ({
      startsAt: iso(window.start),
      endsAt: iso(window.end),
    })),
  };
}
