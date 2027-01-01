import { fireEvent, screen } from '@testing-library/react';
import { render } from '@/test-utils';
import { AvailabilityResult } from './AvailabilityResult';
const mutate = jest.fn();
const invalidate = jest.fn();
let row: any;
jest.mock('@/lib/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      plannerChat: { getAvailabilityPreview: { invalidate } },
      planner: { getDateAvailability: { invalidate }, getDayData: { invalidate } },
      plannerDraft: { read: { invalidate } },
    }),
    plannerChat: {
      getAvailabilityPreview: { useQuery: () => ({ data: row }) },
      resolveAvailabilityPreview: { useMutation: () => ({ mutate, isPending: false }) },
    },
  },
}));
const id = '00000000-0000-4000-8000-000000000001';
beforeEach(() => {
  jest.clearAllMocks();
  row = {
    status: 'PENDING',
    preview: {
      date: '2030-01-07',
      timezone: 'UTC',
      action: 'edit',
      before: {
        slots: [
          {
            startMinute: 540,
            endMinute: 720,
            name: 'Work',
            guidance: null,
            policy: { mode: 'ALL', categories: [] },
          },
        ],
      },
      after: {
        origin: 'DATE_OVERRIDE',
        templateName: null,
        slots: [
          {
            startMinute: 600,
            endMinute: 720,
            name: 'Work',
            guidance: 'Focus',
            policy: { mode: 'ALL', categories: [] },
          },
        ],
      },
    },
  };
});
it('shows application-owned before and after values and requires an explicit action', () => {
  render(<AvailabilityResult conversationId={id} id={id} />);
  expect(screen.getByText(/09:00–12:00/)).toBeInTheDocument();
  expect(screen.getByText(/10:00–12:00/)).toBeInTheDocument();
  expect(mutate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Apply availability' }));
  expect(mutate).toHaveBeenCalledWith({ conversationId: id, id, action: 'apply' });
});
it('does not expose application after the preview has been applied', () => {
  row.status = 'APPLIED';
  render(<AvailabilityResult conversationId={id} id={id} />);
  expect(screen.queryByRole('button', { name: 'Apply availability' })).not.toBeInTheDocument();
});
