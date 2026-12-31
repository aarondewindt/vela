import { classifyCandidate } from './scheduling';

describe('candidate classification', () => {
  it('classifies by due proximity, importance, and size', () => {
    const base = { priority: 3, size: 3, daysUntilDue: null, leadTimeDays: 4 };
    expect(classifyCandidate({ ...base, daysUntilDue: -1 })).toBe('OVERDUE');
    expect(classifyCandidate({ ...base, daysUntilDue: 4 })).toBe('DUE_SOON');
    expect(classifyCandidate({ ...base, daysUntilDue: 5 })).toBe('FILLER');
    expect(classifyCandidate({ ...base, priority: 1 })).toBe('IMPORTANT');
    expect(classifyCandidate({ ...base, size: 5 })).toBe('IMPORTANT');
    expect(classifyCandidate({ ...base, size: 0 })).toBe('FILLER');
  });
});
