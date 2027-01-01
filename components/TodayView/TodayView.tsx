'use client';

import { useEffect, useMemo, useState } from 'react';
import { usePlanningWorkspaceStore } from '@/store/planningWorkspaceStore';
import { PlannerChat } from '../PlannerChat/PlannerChat';
import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  ColorSwatch,
  Group,
  HoverCard,
  Modal,
  Paper,
  Portal,
  Select,
  SegmentedControl,
  Splitter,
  Stack,
  Text,
  TextInput,
  Title,
  Tooltip,
} from '@mantine/core';
import { DatePickerInput } from '@mantine/dates';
import { AgendaView, DayView, type ScheduleEventData } from '@mantine/schedule';
import { notifications } from '@mantine/notifications';
import { useWorkingDraft } from '@/lib/planner/drafts/hooks';
import { PlannerToolbar } from './PlannerToolbar';
import { draftDayData } from '@/lib/planner/drafts/day-data';
import {
  IconCalendar,
  IconChevronLeft,
  IconChevronRight,
  IconTargetArrow,
} from '@tabler/icons-react';
import {
  useDayDataQuery,
  useDateAvailabilityQuery,
  useEditDateAvailabilityMutation,
  useTasksQuery,
  useThemesQuery,
  useUnskipBlockMutation,
  useUpdateBlockOutcomeMutation,
} from '@/lib/planner/query';
import { usePlannerStore } from '@/lib/planner/store';
import { planningCategories, planningCategoryLabels, type TaskRow } from '@/lib/planner/tasks';
import { useAppShellStore } from '@/store/app_shell_store';
import { Property, PropertyPanel, ReadOnlyValue } from '../DataView/PropertyPanel';
import { TaskView } from '../TasksView/TaskView';
import { TASK_DRAG_TYPE, TaskPickerPane } from './TaskPickerPane';
import classes from './TodayView.module.css';

const swatchColor = (color: string) =>
  color.startsWith('#') || color.includes('(') ? color : `var(--mantine-color-${color}-6)`;
const categoryColors: Record<string, string> = {
  WORK: 'blue',
  LIFE: 'orange',
  LEISURE: 'green',
  REST: 'cyan',
};

type PlannerLayer = 'tasks' | 'availability';
type ScheduleView = 'schedule' | 'agenda';

function getMinuteFromLocalDateTime(value: string, date: string) {
  const localDate = value.slice(0, 10);
  const [hour, minute] = value.slice(11, 16).split(':').map(Number);
  if (localDate === date) {
    return hour * 60 + minute;
  }
  if (localDate === shiftDate(date, 1) && hour === 0 && minute === 0) {
    return 1440;
  }
  return -1;
}
function shiftDate(value: string, amount: number) {
  const date = new Date(`${value}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

function localMinute(date: string, minute: number) {
  const day = minute === 1440 ? shiftDate(date, 1) : date;
  const value = minute % 1440;
  return `${day}T${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}:00`;
}

function localDateTime(value: Date, timezone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(value)
      .map(({ type, value: part }) => [type, part])
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

function formatTime(value: Date | string, timezone: string) {
  return new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: timezone,
  }).format(new Date(value));
}

function formatSelectedDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return 'Select a date';
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    return 'Select a date';
  }
  return new Intl.DateTimeFormat(undefined, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date);
}

function currentDateInTimezone(timezone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
      .formatToParts(new Date())
      .map(({ type, value }) => [type, value])
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function TodayView() {
  const [workspaceSurface, setWorkspaceSurface] = useState('schedule');
  const selectedDate = usePlannerStore((state) => state.selectedDate);
  const focusedBlockId = usePlanningWorkspaceStore((state) => state.focusedBlockId);
  const focus = usePlanningWorkspaceStore((state) => state.focus);
  const setSelectedDate = usePlannerStore((state) => state.setSelectedDate);
  const setAsideOpened = useAppShellStore((state) => state.set_aside_opened);
  const dayQuery = useDayDataQuery(selectedDate);
  const availabilityQuery = useDateAvailabilityQuery(selectedDate);
  const tasksQuery = useTasksQuery();
  const themesQuery = useThemesQuery();
  const workspace = useWorkingDraft(selectedDate);
  const { draft, createBlock, updateBlockTime, removeBlock } = workspace;
  const acceptDraft = workspace.accept;
  const updateDayAvailability = useEditDateAvailabilityMutation();
  const unskipBlock = useUnskipBlockMutation();
  const outcome = useUpdateBlockOutcomeMutation();

  const [layer, setLayer] = useState<PlannerLayer>('tasks');

  const [scheduleView, setScheduleView] = useState<ScheduleView>('schedule');

  const [colorBy, setColorBy] = useState<'theme' | 'category'>('theme');
  const [draggedTask, setDraggedTask] = useState<TaskRow | null>(null);
  const [draggedBlockId, setDraggedBlockId] = useState<string | null>(null);
  const [availabilityOpen, setAvailabilityOpen] = useState(false);
  const [addTaskOpen, setAddTaskOpen] = useState(false);
  const [addLeisureOpen, setAddLeisureOpen] = useState(false);
  const [leisureStart, setLeisureStart] = useState('09:00');
  const [leisureEnd, setLeisureEnd] = useState('09:30');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [startAt, setStartAt] = useState('09:00');
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const [inspectedTaskId, setInspectedTaskId] = useState<string | null>(null);
  const [selectedAvailabilityWindow, setSelectedAvailabilityWindow] = useState<{
    startMinute: number;
    endMinute: number;
  } | null>(null);
  const [rebuildOpen, setRebuildOpen] = useState(false);
  const [clearPlanOpen, setClearPlanOpen] = useState(false);
  const dayData = draftDayData(dayQuery.data, draft);
  const plan = dayData?.plan;
  const timezone =
    (layer === 'tasks' && draft ? draft.timezone : undefined) ??
    availabilityQuery.data?.snapshot.timezone ??
    dayData?.timezone ??
    'Europe/Amsterdam';
  // Owners not yet migrated to canonical weekly assignments retain their
  // existing weekly hours until they explicitly edit this date.
  const editorWindows =
    availabilityQuery.data?.snapshot.origin === 'UNASSIGNED_WEEKDAY' &&
    !availabilityQuery.data.snapshot.assignmentId
      ? availabilityQuery.data.legacyWindows.map((window) => ({
          id: null,
          startMinute: window.startMinute,
          endMinute: window.endMinute,
          name: null,
        }))
      : (availabilityQuery.data?.snapshot.slots ?? []);
  const blocks = plan?.dailyBlocks ?? [];
  const tasks = tasksQuery.data ?? [];
  const scheduledTaskIds = new Set(
    blocks.flatMap((block) => (block.taskOccurrence?.taskId ? [block.taskOccurrence.taskId] : []))
  );
  const backlog = tasks.filter(
    (task) =>
      !['DONE', 'ARCHIVED', 'PAUSED'].includes(task.status) && !scheduledTaskIds.has(task.id)
  );
  const selectedBlock = blocks.find((block) => block.id === selectedBlockId) ?? null;
  const selectedTask = selectedBlock?.taskOccurrence?.taskId
    ? tasks.find((task) => task.id === selectedBlock.taskOccurrence?.taskId)
    : undefined;
  const hasAvailability = editorWindows.length > 0;
  const busyEvents = (dayData?.events ?? []).filter((event) => event.isBusy);
  const legendItems =
    colorBy === 'category'
      ? planningCategories.map((value) => ({
          label: planningCategoryLabels[value],
          color: categoryColors[value],
        }))
      : [
          ...(themesQuery.data ?? []).map((theme) => ({
            label: theme.name,
            color: theme.color ?? 'gray',
          })),
          { label: 'No theme', color: 'gray' },
        ];

  const hasInspectedTask = tasks.some((task) => task.id === inspectedTaskId);
  useEffect(
    () => setAsideOpened(Boolean(selectedBlock) || hasInspectedTask),
    [selectedBlock, hasInspectedTask, setAsideOpened]
  );

  const scheduleEvents = useMemo<ScheduleEventData[]>(() => {
    const tasksById = new Map(tasks.map((task) => [task.id, task]));
    const themesById = new Map((themesQuery.data ?? []).map((theme) => [theme.id, theme]));
    const availabilityEvents =
      layer !== 'availability'
        ? []
        : editorWindows.flatMap((window) => {
            const startMinute = window.startMinute;
            const endMinute = window.endMinute;
            if (startMinute < 0 || endMinute <= startMinute) {
              return [];
            }
            return [
              {
                id: `availability:${startMinute}:${endMinute}`,
                title: window.name ?? 'Availability',
                start: localMinute(selectedDate, startMinute),
                end: localMinute(selectedDate, endMinute),
                color: 'teal',
                variant: 'light' as const,
                display: 'background' as const,
                payload: { kind: 'availability', startMinute, endMinute },
              },
            ];
          });
    const blockEvents =
      layer !== 'tasks'
        ? []
        : (dayData?.plan?.dailyBlocks ?? []).map((block) => ({
            id: block.id,
            title: `${focusedBlockId === block.id ? 'Selected · ' : ''}${draft?.conflicts.some((message) => message.includes(block.id)) ? 'Conflict · ' : ''}${draft && !dayQuery.data?.plan?.dailyBlocks.some((b) => b.id === block.id && b.startsAt.getTime() === block.startsAt.getTime() && b.endsAt.getTime() === block.endsAt.getTime()) ? 'Changed · ' : ''}${block.title}`,
            start: localDateTime(block.startsAt, timezone),
            end: localDateTime(block.endsAt, timezone),
            color: draft?.conflicts.some((message) => message.includes(block.id))
              ? 'red'
              : block.calendarEventId
                ? block.calendarEvent?.isBusy
                  ? 'red'
                  : 'gray'
                : colorBy === 'category'
                  ? (categoryColors[
                      block.category ??
                        tasksById.get(block.taskOccurrence?.taskId ?? '')?.category ??
                        'WORK'
                    ] ?? 'gray')
                  : (themesById.get(
                      tasksById.get(block.taskOccurrence?.taskId ?? '')?.themeId ?? ''
                    )?.color ?? 'gray'),
            variant: 'light' as const,
            display:
              block.calendarEventId && block.calendarEvent?.isBusy
                ? ('background' as const)
                : undefined,
            payload: block.calendarEventId
              ? { kind: 'calendar', isBusy: Boolean(block.calendarEvent?.isBusy) }
              : { kind: 'block', blockId: block.id, status: block.status },
          }));
    const linkedEventIds = new Set(
      (dayData?.plan?.dailyBlocks ?? []).flatMap((block) =>
        block.calendarEventId ? [block.calendarEventId] : []
      )
    );
    const calendarEvents =
      layer !== 'tasks'
        ? []
        : (dayData?.events ?? [])
            .filter((event) => !linkedEventIds.has(event.id))
            .map((event) => ({
              id: `calendar-${event.id}`,
              title: event.title,
              start: localDateTime(event.startsAt, timezone),
              end: localDateTime(event.endsAt, timezone),
              color: event.isBusy ? 'red' : 'gray',
              variant: 'light' as const,
              display: event.isBusy ? ('background' as const) : ('default' as const),
              payload: { kind: 'calendar', isBusy: event.isBusy },
            }));
    return [...availabilityEvents, ...blockEvents, ...calendarEvents];
  }, [
    focusedBlockId,
    draft,
    dayQuery.data?.plan?.dailyBlocks,
    colorBy,
    availabilityQuery.data,
    dayData?.events,
    dayData?.plan?.dailyBlocks,
    layer,
    selectedDate,
    tasks,
    themesQuery.data,
    timezone,
  ]);

  const error =
    outcome.error ??
    workspace.error ??
    dayQuery.error ??
    availabilityQuery.error ??
    tasksQuery.error ??
    acceptDraft.error ??
    updateDayAvailability.error ??
    createBlock.error ??
    updateBlockTime.error ??
    removeBlock.error ??
    unskipBlock.error;

  const openAddTask = (time?: string) => {
    setSelectedTaskId(null);
    setStartAt(time ?? '09:00');
    setAddTaskOpen(true);
  };

  const changeSelectedDate = (date: string) => {
    setSelectedDate(date);
  };

  const addTaskAt = (taskId: string, startsAt: string) => {
    createBlock.mutate(
      { date: selectedDate, taskId, startsAt },
      {
        onSuccess: () => {
          setAddTaskOpen(false);
          setSelectedTaskId(null);
        },
      }
    );
  };

  const canPlaceTaskAt = (task: TaskRow | null, start: string) => {
    const startMinute = getMinuteFromLocalDateTime(start, selectedDate);
    if (startMinute < 0) {
      return false;
    }
    const endMinute =
      startMinute +
      (task?.estimatedMinutes && task.estimatedMinutes > 0 ? task.estimatedMinutes : 25);
    if (endMinute > 1440) {
      return false;
    }
    return endMinute <= 1440;
  };

  const updateScheduleTime = (eventId: string | number, newStart: string, newEnd: string) => {
    const event = scheduleEvents.find((item) => item.id === eventId);
    if (!event) {
      return;
    }
    if (layer === 'tasks' && event.payload?.kind === 'block') {
      updateBlockTime.mutate({
        date: selectedDate,
        blockId: String(event.payload.blockId),
        startsAt: newStart,
        endsAt: newEnd,
      });
      return;
    }
    if (layer === 'availability' && event.payload?.kind === 'availability') {
      const newStartMinute = getMinuteFromLocalDateTime(newStart, selectedDate);
      const newEndMinute = getMinuteFromLocalDateTime(newEnd, selectedDate);
      if (newStartMinute < 0 || newEndMinute <= newStartMinute) {
        return;
      }
      if (!availabilityQuery.data) {
        return;
      }
      const windows = editorWindows.map((window) => ({
        id: window.id,
        startMinute: window.startMinute,
        endMinute: window.endMinute,
      }));
      const index = windows.findIndex(
        (window) =>
          window.startMinute === event.payload?.startMinute &&
          window.endMinute === event.payload?.endMinute
      );
      if (index < 0) {
        return;
      }
      windows[index] = { ...windows[index], startMinute: newStartMinute, endMinute: newEndMinute };
      updateDayAvailability.mutate({
        date: selectedDate,
        expectedHash: availabilityQuery.data.hash,
        windows,
      });
    }
  };

  const addAvailabilityWindow = () => {
    if (!availabilityQuery.data) {
      return;
    }
    const windows = editorWindows.map((window) => ({
      id: window.id,
      startMinute: window.startMinute,
      endMinute: window.endMinute,
    }));
    for (const duration of [60, 15]) {
      for (let startMinute = 6 * 60; startMinute + duration <= 1440; startMinute += 15) {
        const endMinute = startMinute + duration;
        if (
          !windows.some(
            (window) => startMinute < window.endMinute && endMinute > window.startMinute
          )
        ) {
          updateDayAvailability.mutate({
            date: selectedDate,
            expectedHash: availabilityQuery.data.hash,
            windows: [...windows, { id: null, startMinute, endMinute }].toSorted(
              (a, b) => a.startMinute - b.startMinute
            ),
          });
          return;
        }
      }
    }
  };

  const removeSelectedAvailability = () => {
    if (!selectedAvailabilityWindow || !availabilityQuery.data) {
      return;
    }
    const windows = editorWindows
      .map((window) => ({
        id: window.id,
        startMinute: window.startMinute,
        endMinute: window.endMinute,
      }))
      .filter(
        (window) =>
          window.startMinute !== selectedAvailabilityWindow.startMinute ||
          window.endMinute !== selectedAvailabilityWindow.endMinute
      );
    updateDayAvailability.mutate(
      { date: selectedDate, expectedHash: availabilityQuery.data.hash, windows },
      { onSuccess: () => setSelectedAvailabilityWindow(null) }
    );
  };

  const closeSelectedBlock = () => setSelectedBlockId(null);
  const inspectedTask = tasks.find((task) => task.id === inspectedTaskId);
  const selectedBlockActions = selectedBlock && (
    <Group gap={4} wrap="nowrap">
      <Text size="xs" c="dimmed" style={{ whiteSpace: 'nowrap' }}>
        {formatTime(selectedBlock.startsAt, timezone)}–{formatTime(selectedBlock.endsAt, timezone)}
      </Text>
      <Badge color={selectedBlock.status === 'DONE' ? 'green' : 'teal'} variant="light">
        {selectedBlock.status.toLowerCase().replace('_', ' ')}
      </Badge>
      {!draft &&
        !selectedBlock.calendarEventId &&
        ['PLANNED', 'IN_PROGRESS'].includes(selectedBlock.status) && (
          <>
            <Button
              size="xs"
              variant="subtle"
              loading={outcome.isPending}
              onClick={() =>
                outcome.mutate(
                  { date: selectedDate, blockId: selectedBlock.id, outcome: 'DONE' },
                  { onSuccess: closeSelectedBlock }
                )
              }
            >
              Mark done
            </Button>
            <Button
              size="xs"
              variant="subtle"
              loading={outcome.isPending}
              onClick={() =>
                outcome.mutate(
                  { date: selectedDate, blockId: selectedBlock.id, outcome: 'SKIPPED' },
                  { onSuccess: closeSelectedBlock }
                )
              }
            >
              Skip
            </Button>
          </>
        )}
      {!draft && selectedBlock.status === 'SKIPPED' && (
        <Button
          size="xs"
          variant="subtle"
          onClick={() =>
            unskipBlock.mutate(
              { date: selectedDate, blockId: selectedBlock.id },
              { onSuccess: closeSelectedBlock }
            )
          }
        >
          Unskip
        </Button>
      )}
      {selectedBlock.status === 'PLANNED' && !selectedBlock.calendarEventId && (
        <Button
          size="xs"
          variant="subtle"
          onClick={() =>
            removeBlock.mutate(
              { date: selectedDate, blockId: selectedBlock.id },
              { onSuccess: closeSelectedBlock }
            )
          }
        >
          Remove from draft
        </Button>
      )}
    </Group>
  );
  const selectedBlockInspector = selectedBlock ? (
    selectedTask ? (
      <TaskView
        task={selectedTask}
        themes={themesQuery.data ?? []}
        tagSuggestions={[...new Set(tasks.flatMap((task) => task.tags))].sort()}
        onClose={closeSelectedBlock}
        actions={selectedBlockActions}
      />
    ) : (
      <PropertyPanel
        kind="Plan block"
        id={selectedBlock.id}
        onClose={closeSelectedBlock}
        actions={selectedBlockActions}
      >
        <Title order={3}>{selectedBlock.title}</Title>
        {selectedBlock.mealKind && (
          <Text size="sm" c="dimmed">
            Daily meal · preparation, eating and cleanup. Individual time edits are preserved during
            replanning.
          </Text>
        )}
        {selectedBlock.brief && <Text size="sm">{selectedBlock.brief}</Text>}
        <Property label="Category">
          <ReadOnlyValue>{planningCategoryLabels[selectedBlock.category ?? 'WORK']}</ReadOnlyValue>
        </Property>
      </PropertyPanel>
    )
  ) : inspectedTask ? (
    <TaskView
      task={inspectedTask}
      themes={themesQuery.data ?? []}
      tagSuggestions={[...new Set(tasks.flatMap((task) => task.tags))].sort()}
      onClose={() => setInspectedTaskId(null)}
    />
  ) : null;

  if (dayQuery.isPending || tasksQuery.isPending || workspace.query.isPending) {
    return <div className={classes.loading}>Loading your day...</div>;
  }

  return (
    <Stack gap="md" className={classes.root}>
      <Group justify="space-between" align="center" wrap="wrap" gap="md">
        <div>
          <Text c="teal.4" size="xs" fw={700} tt="uppercase">
            Planning / Today
          </Text>
          <Group gap="xs" align="center">
            <Title order={2}>{formatSelectedDate(selectedDate)}</Title>
            <Badge
              color={
                plan?.status === 'DRAFT'
                  ? 'yellow'
                  : plan?.status === 'ACTIVE'
                    ? 'teal'
                    : plan?.status === 'FINALIZED'
                      ? 'green'
                      : 'gray'
              }
              variant="light"
            >
              {draft
                ? `Working draft · r${draft.version}`
                : plan
                  ? `${plan.status.toLowerCase()} · v${plan.version}`
                  : 'No plan'}
            </Badge>
          </Group>
          <Text c="dimmed" size="sm">
            {blocks.filter((block) => block.status === 'DONE').length} of {blocks.length} planned
            blocks complete
          </Text>
        </div>
        <Group gap="xs" align="center">
          <Tooltip label="Previous day">
            <ActionIcon
              aria-label="Previous day"
              variant="default"
              onClick={() => changeSelectedDate(shiftDate(selectedDate, -1))}
            >
              <IconChevronLeft size={16} />
            </ActionIcon>
          </Tooltip>
          <DatePickerInput
            aria-label="Planning date"
            value={selectedDate}
            onChange={(value) => {
              if (value) {
                changeSelectedDate(value);
              }
            }}
            valueFormat="ddd, MMM D"
            size="sm"
            w={150}
            leftSection={<IconCalendar size={15} />}
            leftSectionPointerEvents="none"
          />
          <Tooltip label="Next day">
            <ActionIcon
              aria-label="Next day"
              variant="default"
              onClick={() => changeSelectedDate(shiftDate(selectedDate, 1))}
            >
              <IconChevronRight size={16} />
            </ActionIcon>
          </Tooltip>
          <Button
            size="xs"
            variant="default"
            onClick={() => changeSelectedDate(currentDateInTimezone(timezone))}
          >
            Today
          </Button>
        </Group>
      </Group>

      {error && (
        <Alert color="red" title="Planner action failed" withCloseButton>
          {error.message}
        </Alert>
      )}

      {!hasAvailability && layer !== 'availability' && (
        <Alert
          color="yellow"
          title="No availability set for this day"
          icon={<IconTargetArrow size={17} />}
          className={classes.availabilityAlert}
        >
          <Group justify="space-between" align="center" wrap="wrap">
            <Text size="sm">
              You can still add tasks manually. Set standard hours to enable automatic draft
              planning.
            </Text>
          </Group>
        </Alert>
      )}

      <Group justify="space-between" align="center" wrap="wrap" gap="sm">
        <Group gap="xs">
          <SegmentedControl
            aria-label="Planner layer"
            value={layer}
            onChange={(value) => setLayer(value as PlannerLayer)}
            data={[
              { label: 'Tasks', value: 'tasks' },
              { label: 'Availability', value: 'availability' },
            ]}
            size="xs"
          />

          <SegmentedControl
            aria-label="Schedule view"
            value={scheduleView}
            onChange={(value) => setScheduleView(value as ScheduleView)}
            data={[
              { label: 'Schedule', value: 'schedule' },
              { label: 'Agenda', value: 'agenda' },
            ]}
            size="xs"
          />
        </Group>
        <Group gap="xs">
          {layer === 'tasks' && (
            <>
              <HoverCard position="bottom-start" withArrow shadow="md" openDelay={150}>
                <HoverCard.Target>
                  <div>
                    <SegmentedControl
                      size="xs"
                      aria-label="Color blocks by"
                      value={colorBy}
                      onChange={(value) => setColorBy(value as 'theme' | 'category')}
                      data={[
                        { label: 'Color by theme', value: 'theme' },
                        { label: 'Color by category', value: 'category' },
                      ]}
                    />
                  </div>
                </HoverCard.Target>
                <HoverCard.Dropdown>
                  <Stack gap={6}>
                    <Text size="xs" fw={700} tt="uppercase" c="dimmed">
                      {colorBy === 'theme' ? 'Themes' : 'Categories'}
                    </Text>
                    {legendItems.map((item) => (
                      <Group key={item.label} gap="xs" wrap="nowrap">
                        <ColorSwatch size={14} color={swatchColor(item.color)} />
                        <Text size="sm">{item.label}</Text>
                      </Group>
                    ))}
                  </Stack>
                </HoverCard.Dropdown>
              </HoverCard>
              <PlannerToolbar
                date={selectedDate}
                hasDraft={Boolean(draft)}
                stale={draft?.stale ?? false}
                canUndo={draft?.canUndo ?? false}
                canRedo={draft?.canRedo ?? false}
                busy={workspace.busy}
                generating={workspace.generate.isPending}
                accepting={acceptDraft.isPending}
                onAddTask={() => openAddTask()}
                onGenerate={() => workspace.generate.mutate({ ...workspace.command(), mode: 'ai' })}
                onRebuild={() => setRebuildOpen(true)}
                onAccept={() => acceptDraft.mutate(workspace.command())}
                onUndo={() => workspace.undo.mutate(workspace.command())}
                onRedo={() => workspace.redo.mutate(workspace.command())}
                onCancel={() =>
                  draft?.modified
                    ? setClearPlanOpen(true)
                    : workspace.cancel.mutate(workspace.command())
                }
              />
              <Button size="xs" variant="default" onClick={() => setAddLeisureOpen(true)}>
                Add leisure
              </Button>
            </>
          )}
          {layer === 'availability' && (
            <>
              <Button
                size="xs"
                variant="default"
                loading={updateDayAvailability.isPending}
                disabled={!hasAvailability && !dayData}
                onClick={addAvailabilityWindow}
              >
                Add availability
              </Button>
              <Button size="xs" variant="default" onClick={() => setAvailabilityOpen(true)}>
                Standard hours
              </Button>
            </>
          )}
        </Group>
      </Group>

      <SegmentedControl
        hiddenFrom="lg"
        aria-label="Planner workspace surface"
        value={workspaceSurface}
        onChange={setWorkspaceSurface}
        data={[
          { value: 'tasks', label: 'Candidate tasks' },
          { value: 'schedule', label: 'Day schedule' },
          { value: 'chat', label: 'Planner chat' },
        ]}
      />
      <Paper radius="sm" className={classes.scheduleSurface}>
        <div className={classes.workspaceLabels}>
          <Text fw={600}>Candidate tasks</Text>
          <Text fw={600}>Day schedule</Text>
          <Text fw={600}>Planner chat</Text>
        </div>
        <Splitter
          orientation="horizontal"
          className={classes.scheduleSplitter}
          classNames={{ handle: classes.workspaceHandle }}
          style={{ minHeight: 420 }}
        >
          <Splitter.Pane
            defaultSize="16%"
            min="10%"
            collapsible
            collapseThreshold="10%"
            className={classes.workspacePane}
            data-active={workspaceSurface === 'tasks' || undefined}
            aria-label="Task list"
          >
            {layer === 'tasks' && (
              <TaskPickerPane
                tasks={backlog}
                themes={themesQuery.data ?? []}
                date={selectedDate}
                removeActive={Boolean(draggedBlockId)}
                onTaskDragStart={setDraggedTask}
                onTaskDragEnd={() => setDraggedTask(null)}
                onOpenTask={(task) => {
                  focus(null, task.id);
                  setSelectedBlockId(null);
                  setInspectedTaskId(task.id);
                }}
                onRemoveDrop={() => {
                  if (draggedBlockId) {
                    removeBlock.mutate({ date: selectedDate, blockId: draggedBlockId });
                  }
                  setDraggedBlockId(null);
                }}
              />
            )}
          </Splitter.Pane>
          <Splitter.Pane
            defaultSize="64%"
            min="35%"
            className={classes.workspacePane}
            data-active={workspaceSurface === 'schedule' || undefined}
            aria-label="Day schedule"
          >
            {layer === 'availability' &&
              availabilityQuery.data?.snapshot.origin === 'UNASSIGNED_WEEKDAY' &&
              !availabilityQuery.data.snapshot.assignmentId &&
              availabilityQuery.data.legacyWindows.length > 0 && (
                <Alert color="yellow" title="Legacy weekly hours" m="xs">
                  These hours have not been saved as Planner availability. Edit this date to save a
                  snapshot for scheduling.
                </Alert>
              )}
            {draft?.conflicts.map((message) => (
              <Alert key={message} color="yellow" title="Draft needs attention" m="xs">
                {message}
                {message.includes('active schedule or relevant planning inputs changed') && (
                  <Stack gap="xs">
                    {draft.guidanceOnlyAvailabilityChange && (
                      <Text size="sm">
                        Availability changed only in slot names or guidance. Refreshing inputs keeps
                        the schedule.
                      </Text>
                    )}
                    {!draft.canRestoreAvailability && (
                      <Text size="sm">
                        This older draft has no saved availability snapshot. You can use current
                        availability, regenerate automatic blocks, or cancel the draft.
                      </Text>
                    )}
                    <Group gap="xs">
                      <Button
                        size="xs"
                        variant="subtle"
                        disabled={workspace.busy}
                        onClick={() =>
                          workspace.refresh.mutate({
                            ...workspace.command(),
                            expectedAvailabilityHash: draft.availabilityHash,
                          })
                        }
                      >
                        Refresh inputs, keep schedule
                      </Button>
                      <Button
                        size="xs"
                        variant="subtle"
                        disabled={workspace.busy || !draft.canRestoreAvailability}
                        onClick={() =>
                          workspace.keepAvailability.mutate({
                            ...workspace.command(),
                            expectedAvailabilityHash: draft.availabilityHash,
                          })
                        }
                      >
                        Keep draft availability
                      </Button>
                      <Button
                        size="xs"
                        variant="subtle"
                        disabled={workspace.busy}
                        onClick={() =>
                          workspace.generate.mutate({
                            ...workspace.command(),
                            mode: 'ai',
                            reconcileAvailability: true,
                            expectedAvailabilityHash: draft.availabilityHash,
                          })
                        }
                      >
                        Regenerate automatic blocks
                      </Button>
                    </Group>
                  </Stack>
                )}
              </Alert>
            ))}
            {draft && draft.advisories.length > 0 && (
              <Alert color="yellow" title="Availability advice" m="xs">
                <Text size="sm">
                  These are advisory. Resolve any other conflicts before accepting.
                </Text>
                {draft.advisories.map((item) => (
                  <Text key={`${item.code}:${item.blockId}`} size="sm">
                    {item.message}
                  </Text>
                ))}
              </Alert>
            )}
            <div className={draft ? classes.dualCalendars : undefined}>
              {draft && (
                <div aria-label="Active schedule, read only">
                  <Text size="sm" fw={600} p="xs">
                    Active · read only
                  </Text>
                  <DayView
                    mode="static"
                    date={selectedDate}
                    events={[
                      ...(dayQuery.data?.plan?.dailyBlocks ?? []).map((b) => ({
                        id: b.id,
                        title: b.title,
                        start: localDateTime(b.startsAt, timezone),
                        end: localDateTime(b.endsAt, timezone),
                        color: 'gray',
                      })),
                      ...(dayQuery.data?.events ?? []).map((e) => ({
                        id: `active-calendar:${e.id}`,
                        title: e.title,
                        start: localDateTime(e.startsAt, timezone),
                        end: localDateTime(e.endsAt, timezone),
                        color: 'red',
                        display: 'background' as const,
                      })),
                    ]}
                    startTime="06:00:00"
                    intervalMinutes={15}
                    slotHeight={48}
                    withHeader={false}
                    startScrollTime={
                      dayData?.availability[0]
                        ? `${formatTime(dayData.availability[0].start, timezone)}:00`
                        : '08:00:00'
                    }
                    withCurrentTimeIndicator
                    withAllDaySlot={false}
                  />
                </div>
              )}
              <div aria-label={draft ? 'Editable draft schedule' : 'Active schedule'}>
                {draft && (
                  <Text size="sm" fw={600} p="xs">
                    Working draft
                  </Text>
                )}
                {scheduleView === 'schedule' ? (
                  <DayView
                    date={selectedDate}
                    onDateChange={setSelectedDate}
                    events={scheduleEvents}
                    classNames={{ dayViewSlot: classes.dayViewSlot }}
                    getTimeSlotProps={({ start, end }) => {
                      const isAvailable = dayData?.availability.some((window) => {
                        const windowStart = localDateTime(window.start, timezone);
                        const windowEnd = localDateTime(window.end, timezone);
                        return start >= windowStart && end <= windowEnd;
                      });
                      return isAvailable ? { 'data-available': true } : undefined;
                    }}
                    startTime="06:00:00"
                    intervalMinutes={15}
                    slotHeight={48}
                    withHeader={false}
                    withInteractiveBackgroundEvents
                    startScrollTime={
                      dayData?.availability[0]
                        ? `${formatTime(dayData.availability[0].start, timezone)}:00`
                        : '08:00:00'
                    }
                    withCurrentTimeIndicator
                    withEventsDragAndDrop
                    withEventResize
                    eventDragInterval={15}
                    eventResizeInterval={15}
                    canDragEvent={(event) =>
                      (layer === 'tasks' &&
                        event.payload?.kind === 'block' &&
                        event.payload?.status === 'PLANNED') ||
                      (layer === 'availability' && event.payload?.kind === 'availability')
                    }
                    canResizeEvent={(event) =>
                      (layer === 'tasks' &&
                        event.payload?.kind === 'block' &&
                        event.payload?.status === 'PLANNED') ||
                      (layer === 'availability' && event.payload?.kind === 'availability')
                    }
                    onTimeSlotClick={({ slotStart }) => {
                      if (layer === 'tasks') {
                        const [, time] = slotStart.split(' ');
                        openAddTask(time?.slice(0, 5));
                      }
                    }}
                    onEventClick={(event) => {
                      if (event.payload?.kind === 'proposal') {
                        focus(event.payload.blockId, event.payload.taskId);
                      } else if (
                        layer === 'availability' &&
                        event.payload?.kind === 'availability'
                      ) {
                        setSelectedAvailabilityWindow({
                          startMinute: event.payload.startMinute,
                          endMinute: event.payload.endMinute,
                        });
                      } else if (layer === 'tasks' && event.payload?.kind === 'block') {
                        setInspectedTaskId(null);
                        focus(String(event.payload.blockId));
                        setSelectedBlockId(String(event.payload.blockId));
                      }
                    }}
                    onEventDragStart={(event) => {
                      if (
                        event.payload?.kind === 'block' &&
                        ['PLANNED', 'SKIPPED'].includes(String(event.payload.status))
                      ) {
                        setDraggedBlockId(String(event.payload.blockId));
                      }
                    }}
                    onEventDragEnd={() => {
                      setDraggedBlockId(null);
                    }}
                    canDropExternalEvent={({ dataTransfer, start }) =>
                      dataTransfer.types.includes(TASK_DRAG_TYPE) &&
                      layer === 'tasks' &&
                      (!draggedTask || canPlaceTaskAt(draggedTask, start))
                    }
                    onExternalEventDrop={(dataTransfer, dropDateTime) => {
                      const taskId = dataTransfer.getData(TASK_DRAG_TYPE);
                      setDraggedTask(null);
                      if (!taskId) {
                        return;
                      }
                      addTaskAt(taskId, dropDateTime);
                    }}
                    onEventPlacementRejected={() =>
                      notifications.show({
                        message: 'Keep the block within the selected calendar day',
                        color: 'yellow',
                      })
                    }
                    onEventDrop={({ eventId, newStart, newEnd }) =>
                      updateScheduleTime(eventId, newStart, newEnd)
                    }
                    onEventResize={({ eventId, newStart, newEnd }) =>
                      updateScheduleTime(eventId, newStart, newEnd)
                    }
                    preventEventOverlap={(stillEvent, movingEvent) => {
                      if (
                        layer === 'tasks' ||
                        stillEvent.payload?.kind === 'proposal' ||
                        movingEvent.payload?.kind === 'proposal'
                      ) {
                        return false;
                      }
                      const stillIsBlock = stillEvent.payload?.kind === 'block';
                      const movingIsBlock = movingEvent.payload?.kind === 'block';
                      return (
                        (stillIsBlock && (movingIsBlock || movingEvent.payload?.isBusy)) ||
                        (movingIsBlock && (stillIsBlock || stillEvent.payload?.isBusy))
                      );
                    }}
                    withAllDaySlot={false}
                  />
                ) : (
                  <AgendaView
                    events={scheduleEvents}
                    rangeStart={selectedDate}
                    rangeEnd={selectedDate}
                    onEventClick={(event) => {
                      if (event.payload?.kind === 'proposal') {
                        focus(event.payload.blockId, event.payload.taskId);
                      } else if (
                        layer === 'availability' &&
                        event.payload?.kind === 'availability'
                      ) {
                        setSelectedAvailabilityWindow({
                          startMinute: event.payload.startMinute,
                          endMinute: event.payload.endMinute,
                        });
                      } else if (layer === 'tasks' && event.payload?.kind === 'block') {
                        setInspectedTaskId(null);
                        focus(String(event.payload.blockId));
                        setSelectedBlockId(String(event.payload.blockId));
                      }
                    }}
                  />
                )}
              </div>
            </div>
          </Splitter.Pane>
          <Splitter.Pane
            defaultSize="20%"
            min="12%"
            collapsible
            collapseThreshold="12%"
            className={classes.workspacePane}
            data-active={workspaceSurface === 'chat' || undefined}
            aria-label="Planner chat"
          >
            <div className={classes.chatPane}>
              <PlannerChat date={selectedDate} />
            </div>
          </Splitter.Pane>
        </Splitter>
      </Paper>

      <Group justify="space-between" c="dimmed" className={classes.footer}>
        <Text size="xs">{timezone}</Text>
        <Text size="xs">
          {busyEvents.length} busy calendar {busyEvents.length === 1 ? 'event' : 'events'}
        </Text>
      </Group>

      <Modal
        opened={availabilityOpen}
        onClose={() => setAvailabilityOpen(false)}
        title="Apply standard availability"
        centered
        size="sm"
      >
        <Stack>
          <Text size="sm" c="dimmed">
            Standard hours set weekdays to 08:00–08:45, 12:00–13:00, and 17:15–00:00, and weekends
            to 10:00–00:00. This applies only to the selected date.
          </Text>
          <Button
            variant="default"
            loading={updateDayAvailability.isPending}
            disabled={!availabilityQuery.data}
            onClick={() => {
              if (!availabilityQuery.data) {
                return;
              }
              const weekday = new Date(`${selectedDate}T00:00:00Z`).getUTCDay();
              const windows =
                weekday === 0 || weekday === 6
                  ? [{ id: null, startMinute: 600, endMinute: 1440 }]
                  : [
                      { id: null, startMinute: 480, endMinute: 525 },
                      { id: null, startMinute: 720, endMinute: 780 },
                      { id: null, startMinute: 1035, endMinute: 1440 },
                    ];
              updateDayAvailability.mutate(
                { date: selectedDate, expectedHash: availabilityQuery.data.hash, windows },
                {
                  onSuccess: () => {
                    setAvailabilityOpen(false);
                  },
                }
              );
            }}
          >
            This day only
          </Button>
        </Stack>
      </Modal>

      <Modal
        opened={addTaskOpen}
        onClose={() => setAddTaskOpen(false)}
        title="Add a task to this day"
        centered
        size="sm"
      >
        <Stack>
          <Select
            label="Task"
            placeholder="Choose an open task"
            searchable
            data={backlog.map((task) => ({ value: task.id, label: task.title }))}
            value={selectedTaskId}
            onChange={setSelectedTaskId}
          />
          <Select
            label="Start time"
            data={Array.from({ length: 68 }, (_, index) => {
              const total = 6 * 60 + index * 15;
              const hour = String(Math.floor(total / 60)).padStart(2, '0');
              const minute = String(total % 60).padStart(2, '0');
              return { value: `${hour}:${minute}`, label: `${hour}:${minute}` };
            })}
            value={startAt}
            onChange={(value) => value && setStartAt(value)}
            searchable
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setAddTaskOpen(false)}>
              Cancel
            </Button>
            <Button
              loading={createBlock.isPending}
              disabled={!selectedTaskId}
              onClick={() =>
                selectedTaskId && addTaskAt(selectedTaskId, `${selectedDate} ${startAt}:00`)
              }
            >
              Add to plan
            </Button>
          </Group>
        </Stack>
      </Modal>

      <Modal
        opened={addLeisureOpen}
        onClose={() => setAddLeisureOpen(false)}
        title="Add leisure"
        centered
        size="sm"
      >
        <Stack>
          <TextInput
            label="Start time"
            type="time"
            value={leisureStart}
            onChange={(event) => setLeisureStart(event.currentTarget.value)}
          />
          <TextInput
            label="End time"
            type="time"
            value={leisureEnd}
            onChange={(event) => setLeisureEnd(event.currentTarget.value)}
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setAddLeisureOpen(false)}>
              Cancel
            </Button>
            <Button
              loading={workspace.createLeisure.isPending}
              disabled={!leisureStart || !leisureEnd || leisureEnd <= leisureStart}
              onClick={() =>
                workspace.createLeisure.mutate(
                  {
                    startsAt: `${selectedDate} ${leisureStart}:00`,
                    endsAt: `${selectedDate} ${leisureEnd}:00`,
                  },
                  { onSuccess: () => setAddLeisureOpen(false) }
                )
              }
            >
              Add to plan
            </Button>
          </Group>
        </Stack>
      </Modal>

      <Modal
        opened={Boolean(selectedAvailabilityWindow)}
        onClose={() => setSelectedAvailabilityWindow(null)}
        title="Availability window"
        centered
        size="sm"
      >
        {selectedAvailabilityWindow && (
          <Stack>
            <Text size="sm" c="dimmed">
              {`${String(Math.floor(selectedAvailabilityWindow.startMinute / 60)).padStart(2, '0')}:${String(selectedAvailabilityWindow.startMinute % 60).padStart(2, '0')}`}
              –
              {selectedAvailabilityWindow.endMinute === 1440
                ? '24:00'
                : `${String(Math.floor(selectedAvailabilityWindow.endMinute / 60)).padStart(2, '0')}:${String(selectedAvailabilityWindow.endMinute % 60).padStart(2, '0')}`}
            </Text>
            <Group justify="flex-end">
              <Button variant="default" onClick={() => setSelectedAvailabilityWindow(null)}>
                Close
              </Button>
              <Button
                color="red"
                loading={updateDayAvailability.isPending}
                onClick={removeSelectedAvailability}
              >
                Remove window
              </Button>
            </Group>
          </Stack>
        )}
      </Modal>

      <Modal
        opened={rebuildOpen}
        onClose={() => setRebuildOpen(false)}
        title="Rebuild future schedule?"
      >
        <Stack>
          <Text size="sm">
            This may reorganize manual future placements in your draft. Started, completed, locked
            and fixed commitments stay protected.
          </Text>
          <Button
            onClick={() =>
              workspace.generate.mutate(
                { ...workspace.command(), mode: 'ai', rebuild: true },
                { onSuccess: () => setRebuildOpen(false) }
              )
            }
            loading={workspace.generate.isPending}
          >
            Rebuild future draft
          </Button>
        </Stack>
      </Modal>

      <Modal
        opened={clearPlanOpen}
        onClose={() => setClearPlanOpen(false)}
        title="Cancel working draft?"
        centered
        size="sm"
      >
        <Stack>
          <Text size="sm" c="dimmed">
            Your draft changes will be discarded. The active schedule stays unchanged.
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setClearPlanOpen(false)}>
              Cancel
            </Button>
            <Button
              color="red"
              loading={workspace.cancel.isPending}
              onClick={() =>
                workspace.cancel.mutate(
                  { ...workspace.command(), confirmed: true },
                  { onSuccess: () => setClearPlanOpen(false) }
                )
              }
            >
              Cancel draft
            </Button>
          </Group>
        </Stack>
      </Modal>

      {selectedBlockInspector && <Portal target="#app-aside">{selectedBlockInspector}</Portal>}
    </Stack>
  );
}
