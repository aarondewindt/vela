'use client';
import { trpc } from '@/lib/trpc/client';

type Callbacks = { onSuccess?: () => void };
export function useWorkingDraft(date: string) {
  const utils = trpc.useUtils();
  const query = trpc.plannerDraft.read.useQuery({ date }, { refetchInterval: 10000, retry: false });
  const draft = query.data?.draft;
  const invalidate = () =>
    Promise.all([
      utils.plannerDraft.read.invalidate(),
      utils.planner.getDayData.invalidate(),
      utils.planner.getPlan.invalidate(),
      utils.planner.listTasks.invalidate(),
    ]);
  const options = {
    onSuccess: invalidate,
    onError: () => {
      void query.refetch();
    },
  };
  const edit = trpc.plannerDraft.edit.useMutation(options);
  const apply = trpc.plannerDraft.applyChanges.useMutation(options);
  const generate = trpc.plannerDraft.generate.useMutation(options);
  const accept = trpc.plannerDraft.accept.useMutation(options);
  const cancel = trpc.plannerDraft.cancel.useMutation(options);
  const undo = trpc.plannerDraft.undo.useMutation(options);
  const redo = trpc.plannerDraft.redo.useMutation(options);
  const refresh = trpc.plannerDraft.refresh.useMutation(options);
  const keepAvailability = trpc.plannerDraft.keepAvailability.useMutation(options);
  const command = () => ({
    date,
    requestId: crypto.randomUUID(),
    draftId: draft?.id ?? null,
    expectedVersion: draft?.version ?? 0,
  });
  const createBlock = {
    ...edit,
    mutate: (input: { date: string; taskId: string; startsAt: string }, callbacks?: Callbacks) =>
      edit.mutate({ ...command(), ...input, action: 'add' }, callbacks),
  };
  const createLeisure = {
    ...edit,
    mutate: (input: { startsAt: string; endsAt: string }, callbacks?: Callbacks) =>
      edit.mutate({ ...command(), ...input, action: 'addLeisure' }, callbacks),
  };
  const updateBlockTime = {
    ...edit,
    mutate: (
      input: { date: string; blockId: string; startsAt: string; endsAt: string },
      callbacks?: Callbacks
    ) => {
      edit.mutate({ ...command(), ...input, action: 'time' }, callbacks);
    },
  };
  const removeBlock = {
    ...edit,
    mutate: (input: { date: string; blockId: string }, callbacks?: Callbacks) =>
      edit.mutate({ ...command(), ...input, action: 'remove' }, callbacks),
  };
  return {
    query,
    draft,
    command,
    generate,
    accept,
    cancel,
    undo,
    redo,
    refresh,
    keepAvailability,
    apply,
    createBlock,
    createLeisure,
    updateBlockTime,
    removeBlock,
    busy: [edit, apply, generate, accept, cancel, undo, redo, refresh, keepAvailability].some(
      (m) => m.isPending
    ),
    error:
      query.error ??
      edit.error ??
      apply.error ??
      generate.error ??
      accept.error ??
      cancel.error ??
      undo.error ??
      redo.error ??
      refresh.error ??
      keepAvailability.error,
  };
}
