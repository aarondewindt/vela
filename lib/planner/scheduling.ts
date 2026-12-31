export type CandidateTier = 'OVERDUE' | 'DUE_SOON' | 'IMPORTANT' | 'FILLER';
export type PlanningCategory = 'WORK' | 'LIFE' | 'LEISURE' | 'REST';

export type PlanningCandidate = {
  id: string;
  title: string;
  priority: number;
  size: number;
  tier: CandidateTier;
  daysUntilDue: number | null;
  dueAt: Date | null;
  durationMinutes: number;
  category: PlanningCategory;
};

export type TimeInterval = {
  start: Date;
  end: Date;
};

export type GeneratorOptions = {
  workSessionMinutes: number;
  shortBreakMinutes: number;
  leisureMinutes: number;
  shortLeisureBlockMinutes: number;
  maxLeisureBlockMinutes: number;
  fillExistingPlan: boolean;
};

export const DEFAULT_GENERATOR_OPTIONS: GeneratorOptions = {
  workSessionMinutes: 90,
  shortBreakMinutes: 15,
  leisureMinutes: 60,
  shortLeisureBlockMinutes: 30,
  maxLeisureBlockMinutes: 90,
  fillExistingPlan: true,
};

const tierOrder: CandidateTier[] = ['OVERDUE', 'DUE_SOON', 'IMPORTANT', 'FILLER'];

// Size 1 is the smallest, 5 the longest, 0 unknown.
const LEAD_TIME_BY_SIZE: Record<number, number> = { 0: 3, 1: 1, 2: 2, 3: 4, 4: 7, 5: 14 };

export function defaultLeadTimeDays(size: number, priority: number) {
  return (LEAD_TIME_BY_SIZE[size] ?? 4) + (priority === 1 ? 2 : 0);
}

export function classifyCandidate({
  priority,
  size,
  daysUntilDue,
  leadTimeDays,
}: {
  priority: number;
  size: number;
  daysUntilDue: number | null;
  leadTimeDays: number;
}): CandidateTier {
  if (daysUntilDue !== null && daysUntilDue < 0) {
    return 'OVERDUE';
  }
  if (daysUntilDue !== null && daysUntilDue <= leadTimeDays) {
    return 'DUE_SOON';
  }
  if (priority <= 2 || (size >= 4 && size <= 5)) {
    return 'IMPORTANT';
  }
  return 'FILLER';
}

export function compareCandidates(a: PlanningCandidate, b: PlanningCandidate) {
  return (
    tierOrder.indexOf(a.tier) - tierOrder.indexOf(b.tier) ||
    (a.daysUntilDue ?? Number.POSITIVE_INFINITY) - (b.daysUntilDue ?? Number.POSITIVE_INFINITY) ||
    a.priority - b.priority ||
    b.size - a.size ||
    a.id.localeCompare(b.id)
  );
}

type PrioritizableTask = {
  id: string;
  title: string;
  priority: number;
  size: number;
  dueDate: Date | null;
  leadTimeDays: number | null;
};

// Orders tasks the way the draft generator would pick them; `today` is a UTC-midnight date.
export function sortTasksByPlanningPriority<T extends PrioritizableTask>(
  tasks: T[],
  today: Date
): T[] {
  const ranked = tasks.map((task) => {
    const daysUntilDue = task.dueDate
      ? Math.floor((task.dueDate.getTime() - today.getTime()) / 86_400_000)
      : null;
    const candidate: PlanningCandidate = {
      id: task.id,
      title: task.title,
      priority: task.priority,
      size: task.size,
      tier: classifyCandidate({
        priority: task.priority,
        size: task.size,
        daysUntilDue,
        leadTimeDays: task.leadTimeDays ?? defaultLeadTimeDays(task.size, task.priority),
      }),
      daysUntilDue,
      dueAt: task.dueDate,
      durationMinutes: 0,
      category: 'WORK',
    };
    return { task, candidate };
  });
  return ranked
    .toSorted((a, b) => compareCandidates(a.candidate, b.candidate))
    .map(({ task }) => task);
}
