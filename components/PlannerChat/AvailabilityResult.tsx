'use client';
import { Alert, Button, Group, Stack, Text } from '@mantine/core';
import { z } from 'zod';
import { trpc } from '@/lib/trpc/client';

const slotSchema = z.object({
  startMinute: z.number(),
  endMinute: z.number(),
  name: z.string().nullable(),
  guidance: z.string().nullable(),
  policy: z.object({ mode: z.string(), categories: z.array(z.string()) }),
});
const previewSchema = z.object({
  date: z.string(),
  timezone: z.string(),
  action: z.string(),
  before: z.object({ slots: z.array(slotSchema) }),
  after: z.object({
    origin: z.string(),
    templateName: z.string().nullable(),
    slots: z.array(slotSchema),
  }),
});
const time = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
function Slots({ slots }: { slots: z.infer<typeof slotSchema>[] }) {
  if (!slots.length) {
    return <Text size="sm">No available slots</Text>;
  }
  return slots.map((slot, index) => (
    <Text size="sm" key={index}>
      {time(slot.startMinute)}–{time(slot.endMinute)}
      {slot.name ? ` · ${slot.name}` : ''}
      {slot.guidance ? ` · ${slot.guidance}` : ''} · {slot.policy.mode}
      {slot.policy.categories.length ? ` (${slot.policy.categories.join(', ')})` : ''}
    </Text>
  ));
}
export function AvailabilityResult({ conversationId, id }: { conversationId: string; id: string }) {
  const utils = trpc.useUtils();
  const reference = { conversationId, id };
  const query = trpc.plannerChat.getAvailabilityPreview.useQuery(reference, {
    refetchInterval: 5000,
  });
  const resolve = trpc.plannerChat.resolveAvailabilityPreview.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.plannerChat.getAvailabilityPreview.invalidate(reference),
        utils.planner.getDateAvailability.invalidate(),
        utils.planner.getDayData.invalidate(),
        utils.plannerDraft.read.invalidate(),
      ]);
    },
  });
  const error = query.error ?? resolve.error;
  const row = query.data;
  const preview = previewSchema.safeParse(row?.preview);
  return (
    <Stack gap="xs">
      {error && (
        <Alert color="red" role="alert">
          {error.message}
        </Alert>
      )}
      {query.isLoading && <Text role="status">Loading availability preview…</Text>}
      {row && !preview.success && (
        <Alert color="red">This availability preview could not be displayed.</Alert>
      )}
      {row && preview.success && (
        <>
          <Text fw={600}>
            Availability for {preview.data.date} ({preview.data.timezone})
          </Text>
          <Text size="sm" fw={600}>
            Current
          </Text>
          <Slots slots={preview.data.before.slots} />
          <Text size="sm" fw={600}>
            Proposed{preview.data.after.templateName ? ` · ${preview.data.after.templateName}` : ''}
          </Text>
          <Slots slots={preview.data.after.slots} />
          {preview.data.action === 'reset' && (
            <Text size="sm">Reset to the weekly assignment.</Text>
          )}
          <Text size="xs" c="dimmed">
            {row.status}
          </Text>
          {row.status === 'PENDING' && (
            <Group>
              <Button
                size="xs"
                loading={resolve.isPending}
                onClick={() => resolve.mutate({ ...reference, action: 'apply' })}
              >
                Apply availability
              </Button>
              <Button
                size="xs"
                variant="default"
                disabled={resolve.isPending}
                onClick={() => resolve.mutate({ ...reference, action: 'discard' })}
              >
                Discard preview
              </Button>
            </Group>
          )}
        </>
      )}
    </Stack>
  );
}
