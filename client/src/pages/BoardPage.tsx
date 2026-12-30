// Task board page — renders the board for the selected task view.
// The server (server/routes/todo.ts) evaluates the view's instructions JSON
// per the Task View Filter Specification v1; views that fail validation are
// rendered as a structured validation-error panel instead of a board.

import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Settings } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle, Input } from '@databricks/appkit-ui/react';
import { ViewWizard, type ViewWizardSource } from '../components/ViewWizard';
import { ListManager } from '../components/ListManager';

interface ValidationError {
  path: string;
  message: string;
}

interface ViewSummary {
  view_id: string;
  view_name: string;
  description: string | null;
  instructions: unknown;
  is_global: boolean;
  valid: boolean;
  errors?: ValidationError[];
}

interface RelatedTaskPreview {
  id: string;
  name: string;
  relation_type: string;
  completed: boolean;
}

interface BoardTask {
  id: string;
  name: string;
  notes: string | null;
  due_date: string | null;
  completed_timestamp: string | null;
  status_id: string;
  status_label: string | null;
  priority_id: string;
  priority_label: string | null;
  priority_order: number | null;
  list_id: string;
  list_name: string | null;
  list_color: string | null;
  display_list_name: string | null;
  tags: string[];
  parent_ids: string[];
  from_filter: boolean;
  created_by: string | null;
  created_at: string | null;
  updated_by: string | null;
  updated_at: string | null;
  completed_by: string | null;
  completed_at: string | null;
  vessel_list_names: string[];
  related_task_count: number;
  active_linked_task_count: number;
  related_tasks?: RelatedTaskPreview[];
  open_subtask_count: number;
  open_subtask_names: string[];
  other_user_count: number;
  other_user_names: string[];
  vessel_task_count: number;
}

interface BoardColumn {
  key: string;
  label: string;
  color?: string | null;
}

interface LookupItem {
  id: string;
  label: string;
}

interface ReferenceData {
  lists: LookupItem[];
  statuses: LookupItem[];
  priorities: LookupItem[];
  tags: string[];
}

interface ValidBoard {
  view_name: string;
  description: string | null;
  valid: true;
  layout: 'kanban' | 'list' | 'table';
  group_by: string;
  subtask_mode: string;
  columns: BoardColumn[];
  tasks: BoardTask[];
}

interface InvalidBoard {
  view_name: string;
  description: string | null;
  valid: false;
  errors: ValidationError[];
}

type BoardResponse = ValidBoard | InvalidBoard;

const PRIORITY_CHIP_CLASSES: Record<string, string> = {
  Immediate: 'bg-destructive/15 text-destructive border-destructive/30',
  High: 'bg-warning/15 text-foreground/90 border-warning/40',
  Medium: 'bg-muted text-foreground border-border',
  Low: 'bg-muted text-muted-foreground border-border',
  'Back Burner': 'bg-muted text-muted-foreground border-border',
};

const STATUS_CHIP_CLASSES: Record<string, string> = {
  'Not Started': 'bg-muted text-muted-foreground border-border',
  'In Progress': 'bg-primary/15 text-primary border-primary/30',
  'Waiting on Others': 'bg-warning/15 text-foreground/90 border-warning/40',
  Complete: 'bg-success/15 text-success border-success/30',
  Completed: 'bg-success/15 text-success border-success/30',
  Canceled: 'bg-muted/50 text-muted-foreground/70 border-border/50',
};

const LIST_CHIP_CLASSES: Record<string, string> = {
  silver: 'bg-slate-100/80 text-slate-700 border-slate-300',
  gray: 'bg-gray-100/80 text-gray-700 border-gray-300',
  brown: 'bg-amber-100/80 text-amber-900 border-amber-300',
  orange: 'bg-orange-100/80 text-orange-800 border-orange-300',
  yellow: 'bg-yellow-100/80 text-yellow-800 border-yellow-300',
  green: 'bg-green-100/80 text-green-800 border-green-300',
  blue: 'bg-blue-100/80 text-blue-800 border-blue-300',
  purple: 'bg-purple-100/80 text-purple-800 border-purple-300',
  pink: 'bg-pink-100/80 text-pink-800 border-pink-300',
  red: 'bg-red-100/80 text-red-800 border-red-300',
};

const LIST_COLUMN_CLASSES: Record<string, string> = {
  silver: 'bg-slate-100/15 border-slate-300/40',
  gray: 'bg-gray-100/15 border-gray-300/40',
  brown: 'bg-amber-100/15 border-amber-300/40',
  orange: 'bg-orange-100/15 border-orange-300/40',
  yellow: 'bg-yellow-100/15 border-yellow-300/40',
  green: 'bg-green-100/15 border-green-300/40',
  blue: 'bg-blue-100/15 border-blue-300/40',
  purple: 'bg-purple-100/15 border-purple-300/40',
  pink: 'bg-pink-100/15 border-pink-300/40',
  red: 'bg-red-100/15 border-red-300/40',
};

const STATUS_COLUMN_CLASSES: Record<string, string> = {
  'Not Started': 'bg-muted/25 border-border/80',
  'In Progress': 'bg-blue-100/15 border-blue-300/40',
  'Waiting on Others': 'bg-yellow-100/15 border-yellow-300/40',
  Complete: 'bg-green-100/15 border-green-300/40',
  Completed: 'bg-green-100/15 border-green-300/40',
  Canceled: 'bg-muted/15 border-border/30',
};

function Chip({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span
      className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-xs font-medium whitespace-nowrap ${className ?? 'bg-muted text-muted-foreground border-border'}`}
    >
      {children}
    </span>
  );
}

// Ticket-shaped tag chip: flat left edge, rounded right edge, violet tint.
function TagChip({ children }: { children: ReactNode }) {
  return (
    <span
      className="inline-flex items-center rounded-l-none rounded-r-full border border-violet-300 bg-muted px-1.5 py-0.5 text-xs font-medium text-violet-700 whitespace-nowrap"
    >
      {children}
    </span>
  );
}

// Truncates a text snippet for card display (spec: notes truncated ~50 chars).
function truncate(text: string, max = 50): string {
  return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

function normalizeListColor(color: string | null | undefined): string {
  return (color ?? '').trim().toLowerCase();
}

function listChipClass(color: string | null | undefined): string {
  return LIST_CHIP_CLASSES[normalizeListColor(color)] ?? 'bg-muted text-muted-foreground border-border';
}

function listColumnClass(color: string | null | undefined): string {
  return LIST_COLUMN_CLASSES[normalizeListColor(color)] ?? 'bg-muted border-border';
}

function statusColumnClass(label: string): string {
  return STATUS_COLUMN_CLASSES[label] ?? 'bg-card border-border';
}

function TaskCard({
  task,
  wide,
  groupBy,
  onOpen,
  onOpenRelated,
}: {
  task: BoardTask;
  wide?: boolean;
  groupBy: string;
  onOpen: (task: BoardTask) => void;
  onOpenRelated: (id: string) => void;
}) {
  const overdue =
    task.due_date != null && task.completed_timestamp == null && task.due_date < new Date().toISOString().slice(0, 10);

  // When the view groups by a field shown on the card, the column already
  // carries that information — hide the duplicate chip inside the box.
  const showPriority = groupBy !== 'priority';
  const showStatus = groupBy !== 'status';
  const showTags = groupBy !== 'tag';
  const showList = groupBy !== 'list';

  return (
    <div
      className={`rounded-lg bg-card p-3 shadow-sm cursor-pointer transition-colors hover:bg-muted/40 ${wide ? 'w-full' : ''}`}
      style={{ border: '1px solid gray', marginBottom: '8px' }}
      data-task-id={task.id}
      role="button"
      tabIndex={0}
      aria-label={`Edit ${task.name}`}
      onClick={() => onOpen(task)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen(task);
        }
      }}
    >
      <div className="flex items-start gap-2">
        <span className="flex-1 text-sm font-medium text-foreground break-words">{task.name}</span>
        {task.other_user_count > 0 && (
          <span
            className="text-base leading-none"
            aria-label="Shared with another user"
            title={`Shared with ${task.other_user_count} other user(s)`}
          >
            👤
          </span>
        )}
        {task.vessel_list_names.length > 0 && (
          <span
            className="text-base leading-none"
            aria-label="Also on a vessel task list"
            title={`Also on the ${task.vessel_list_names.join(', ')} list`}
          >
            ⛵
          </span>
        )}
      </div>
      {task.notes != null && task.notes !== '' && (
        <p className="mt-1 text-xs text-muted-foreground/70 break-words">{truncate(task.notes)}</p>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {showList && (task.display_list_name ?? task.list_name) != null && (
          <Chip className={listChipClass(task.list_color)}>{task.display_list_name ?? task.list_name}</Chip>
        )}
        {showPriority && task.priority_label != null && (
          <Chip className={PRIORITY_CHIP_CLASSES[task.priority_label]}>{task.priority_label}</Chip>
        )}
        {showStatus && task.status_label != null && (
          <Chip className={STATUS_CHIP_CLASSES[task.status_label]}>{task.status_label}</Chip>
        )}
        {task.due_date != null && (
          <Chip className={overdue ? 'bg-destructive/15 text-destructive border-destructive/30' : undefined}>
            Due {task.due_date}
          </Chip>
        )}
        {task.completed_timestamp != null && (
          <Chip className="bg-success/15 text-success border-success/30">Done</Chip>
        )}
        {showTags && task.tags.map((tag) => (
          <TagChip key={tag}>{tag}</TagChip>
        ))}
        {!task.from_filter && <Chip className="border-dashed">↳ subtask</Chip>}
      </div>
      {(task.related_tasks ?? []).length > 0 && (
        <div className="mt-2 flex flex-col gap-1">
          {(task.related_tasks ?? []).map((related) => (
            <button
              key={related.id}
              type="button"
              className={`w-fit max-w-full text-left text-xs break-words hover:underline ${
                related.completed ? 'text-muted-foreground line-through' : 'text-primary/90'
              }`}
              title={`Open related task: ${related.name}`}
              aria-label={`Open related task ${related.name}`}
              onClick={(e) => {
                e.stopPropagation();
                onOpenRelated(related.id);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  e.stopPropagation();
                  onOpenRelated(related.id);
                }
              }}
            >
              {`${relationshipLabel(related.relation_type)}: ${truncate(related.name, 30)}`}
            </button>
          ))}
        </div>
      )}
      {formatCreatedDate(task.created_at) != null && (
        <p className="mt-2 text-xs text-muted-foreground/70">{formatCreatedDate(task.created_at)}</p>
      )}
    </div>
  );
}

interface GroupedColumn extends BoardColumn {
  tasks: BoardTask[];
}

// Groups the evaluated task set into columns for presentation. Grouping and
// sorting are presentation operations — the server already applied the view's
// sort order, so tasks keep their relative order inside each column. Columns
// with no tasks are hidden (per user preference, 2026-12-17).
function groupColumns(board: ValidBoard): GroupedColumn[] {
  const withTasks = (col: BoardColumn, tasks: BoardTask[]): GroupedColumn => ({ ...col, tasks });
  let cols: GroupedColumn[];
  switch (board.group_by) {
    case 'list':
      cols = board.columns.map((c) => withTasks(c, board.tasks.filter((t) => t.list_id === c.key)));
      break;
    case 'status':
      cols = board.columns.map((c) => withTasks(c, board.tasks.filter((t) => t.status_id === c.key)));
      break;
    case 'priority':
      cols = board.columns.map((c) => withTasks(c, board.tasks.filter((t) => t.priority_id === c.key)));
      break;
    case 'tag': {
      cols = board.columns.map((c) => withTasks(c, board.tasks.filter((t) => t.tags.includes(c.key))));
      const untagged = board.tasks.filter((t) => t.tags.length === 0);
      if (untagged.length > 0) {
        cols.push(withTasks({ key: '__untagged__', label: 'No tags' }, untagged));
      }
      break;
    }
    default:
      cols = [withTasks(board.columns[0] ?? { key: 'all', label: 'All tasks' }, board.tasks)];
  }
  return cols.filter((col) => col.tasks.length > 0);
}

function ColumnCard({
  column,
  groupBy,
  onOpen,
  onOpenRelated,
}: {
  column: GroupedColumn;
  groupBy: string;
  onOpen: (task: BoardTask) => void;
  onOpenRelated: (id: string) => void;
}) {
  const columnClass =
    groupBy === 'list'
      ? listColumnClass(column.color)
      : groupBy === 'status'
        ? statusColumnClass(column.label)
        : 'bg-card border-border';
  return (
    <Card className={`w-72 shrink-0 flex flex-col gap-0 overflow-hidden py-0 h-auto items-start ${columnClass}`}>
      <CardHeader className="px-4 py-3 bg-transparent border-0">
        <CardTitle className="text-sm font-semibold whitespace-nowrap">
          {column.label}
          <span className="ml-2 text-muted-foreground font-normal">{column.tasks.length}</span>
        </CardTitle>
      </CardHeader>
      <CardContent className="px-3 pt-3 pb-4 overflow-y-auto flex flex-col gap-0 h-auto basis-auto">
        {column.tasks.length === 0 ? (
          <p className="text-xs text-muted-foreground italic px-1 py-2">No tasks</p>
        ) : (
          column.tasks.map((task) => (
            <TaskCard key={task.id} task={task} groupBy={groupBy} onOpen={onOpen} onOpenRelated={onOpenRelated} />
          ))
        )}
      </CardContent>
    </Card>
  );
}

function KanbanBoard({
  board,
  onOpen,
  onOpenRelated,
}: {
  board: ValidBoard;
  onOpen: (task: BoardTask) => void;
  onOpenRelated: (id: string) => void;
}) {
  const columns = useMemo(() => groupColumns(board), [board]);
  if (columns.length === 0) {
    return <p className="text-sm text-muted-foreground italic">No tasks match this view.</p>;
  }
  return (
    <div className="flex gap-4 items-start overflow-x-auto max-h-full pb-2">
      {columns.map((column) => (
        <ColumnCard
          key={column.key}
          column={column}
          groupBy={board.group_by}
          onOpen={onOpen}
          onOpenRelated={onOpenRelated}
        />
      ))}
    </div>
  );
}

function isTaskComplete(task: BoardTask): boolean {
  return (
    task.completed_timestamp != null || task.status_label === 'Complete' || task.status_label === 'Completed'
  );
}

function ListTaskRow({
  task,
  groupBy,
  onOpen,
  onComplete,
}: {
  task: BoardTask;
  groupBy: string;
  onOpen: (task: BoardTask) => void;
  onComplete: (task: BoardTask) => Promise<void>;
}) {
  const done = isTaskComplete(task);
  const overdue =
    task.due_date != null && task.completed_timestamp == null && task.due_date < new Date().toISOString().slice(0, 10);

  // Same grouping-awareness as the kanban card: when the view groups by a
  // field, the section header already carries that value — hide its chip.
  const showList = groupBy !== 'list';
  const showPriority = groupBy !== 'priority';
  const showStatus = groupBy !== 'status';
  const showTags = groupBy !== 'tag';

  // Kanban-style chips rendered inline with the task text.
  const chips: ReactNode[] = [];
  if (showList && (task.display_list_name ?? task.list_name) != null) {
    chips.push(
      <Chip key="list" className={listChipClass(task.list_color)}>
        {task.display_list_name ?? task.list_name}
      </Chip>,
    );
  }
  if (showPriority && task.priority_label != null) {
    chips.push(<Chip key="priority" className={PRIORITY_CHIP_CLASSES[task.priority_label]}>{task.priority_label}</Chip>);
  }
  if (showStatus && task.status_label != null) {
    chips.push(<Chip key="status" className={STATUS_CHIP_CLASSES[task.status_label]}>{task.status_label}</Chip>);
  }
  if (task.due_date != null) {
    chips.push(
      <Chip key="due" className={overdue ? 'bg-destructive/15 text-destructive border-destructive/30' : undefined}>
        Due {task.due_date}
      </Chip>,
    );
  }
  if (task.completed_timestamp != null) {
    chips.push(<Chip key="done" className="bg-success/15 text-success border-success/30">Done</Chip>);
  }
  if (showTags) {
    task.tags.forEach((tag) => chips.push(<TagChip key={`tag-${tag}`}>{tag}</TagChip>));
  }
  if (!task.from_filter) {
    chips.push(<Chip key="subtask" className="border-dashed">↳ subtask</Chip>);
  }
  return (
    <div className="flex items-center gap-3 rounded-lg border border-border bg-card px-3 py-2 hover:bg-muted/40">
      <input
        type="checkbox"
        checked={done}
        disabled={done}
        aria-label={`Complete ${task.name}`}
        onChange={() => {
          if (!done) void onComplete(task);
        }}
      />
      <button
        type="button"
        className="flex-1 min-w-0 text-left text-sm font-medium text-foreground"
        onClick={() => onOpen(task)}
      >
        <span className={`hover:underline ${done ? 'text-muted-foreground line-through' : ''}`}>{task.name}</span>
        {chips.length > 0 && (
          <span className="ml-2 inline-flex flex-wrap items-center gap-1.5 align-middle">{chips}</span>
        )}
      </button>
      {task.vessel_list_names.length > 0 && (
        <span
          className="text-base leading-none"
          aria-label="Also on a vessel task list"
          title={`Also on the ${task.vessel_list_names.join(', ')} list`}
        >
          ⛵
        </span>
      )}
    </div>
  );
}

function ListBoard({
  board,
  onOpen,
  onComplete,
}: {
  board: ValidBoard;
  onOpen: (task: BoardTask) => void;
  onComplete: (task: BoardTask) => Promise<void>;
}) {
  const columns = useMemo(() => groupColumns(board), [board]);
  const empty = board.tasks.length === 0;
  if (empty) {
    return <p className="text-sm text-muted-foreground italic">No tasks match this view.</p>;
  }
  // The server applies the view's sort; groups (when configured) remain
  // labeled section headers without changing that sort inside each section.
  const renderTasks = (tasks: BoardTask[]) =>
    tasks.map((task) => (
      <ListTaskRow key={task.id} task={task} groupBy={board.group_by} onOpen={onOpen} onComplete={onComplete} />
    ));
  if (board.group_by === 'none') {
    return <div className="flex flex-col gap-2 max-w-2xl">{renderTasks(board.tasks)}</div>;
  }
  return (
    <div className="flex flex-col gap-6 max-w-2xl">
      {columns.map((column) => (
        <section key={column.key}>
          <h3 className="text-sm font-semibold text-foreground mb-2">
            {column.label}
            <span className="ml-2 text-muted-foreground font-normal">{column.tasks.length}</span>
          </h3>
          <div className="flex flex-col gap-2">{renderTasks(column.tasks)}</div>
        </section>
      ))}
    </div>
  );
}

const TABLE_TASK_COLUMNS = [
  { key: 'name', label: 'Name' },
  { key: 'list', label: 'List' },
  { key: 'status', label: 'Status' },
  { key: 'priority', label: 'Priority' },
  { key: 'tag', label: 'Tags' },
  { key: 'due_date', label: 'Due date' },
  { key: 'created', label: 'Created' },
];

const TABLE_TRAILING_COLUMNS = [
  { key: 'related', label: 'Related' },
  { key: 'shared', label: 'Shared' },
];

// Sort values mirror the visible cells: priority sorts by its numeric order,
// Related by linked-task count, and Shared by user/vessel share count.
function tableSortValue(task: BoardTask, key: string): string | number | null {
  switch (key) {
    case 'name':
      return task.name;
    case 'list':
      return task.display_list_name ?? task.list_name ?? null;
    case 'status':
      return task.status_label ?? null;
    case 'priority':
      return task.priority_order ?? null;
    case 'tag':
      return task.tags.length > 0 ? task.tags.join(', ') : null;
    case 'due_date':
      return task.due_date ?? null;
    case 'created':
      return task.created_at;
    case 'related':
      return task.related_task_count;
    case 'shared':
      return task.other_user_count + task.vessel_task_count;
    default:
      return null;
  }
}

// Search text mirrors the visible cells, so filtering never matches hidden
// fields such as internal ids or notes.
function tableSearchText(task: BoardTask, key: string): string {
  switch (key) {
    case 'name':
      return task.name;
    case 'list':
      return task.display_list_name ?? task.list_name ?? '';
    case 'status':
      return task.status_label ?? '';
    case 'priority':
      return task.priority_label ?? '';
    case 'tag':
      return task.tags.join(', ');
    case 'due_date':
      return task.due_date ?? '';
    case 'created':
      return formatCreatedDate(task.created_at) ?? '';
    case 'related':
      return String(task.related_task_count);
    case 'shared':
      return String(task.other_user_count + task.vessel_task_count);
    default:
      return '';
  }
}

function TableBoard({
  board,
  onOpen,
  onComplete,
}: {
  board: ValidBoard;
  onOpen: (task: BoardTask) => void;
  onComplete: (task: BoardTask) => Promise<void>;
}) {
  const [filter, setFilter] = useState('');
  const [sortColumn, setSortColumn] = useState<string | null>(null);
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('asc');

  // Grouped fields are already labeled by their section headers, so omit
  // them from the row to avoid repeating the same value in both places.
  const taskColumns = useMemo(
    () => TABLE_TASK_COLUMNS.filter((column) => column.key !== board.group_by),
    [board.group_by],
  );
  const headerColumns = useMemo(
    () => [...taskColumns, ...TABLE_TRAILING_COLUMNS],
    [taskColumns],
  );

  const query = filter.trim().toLowerCase();
  const visibleTasks = useMemo(() => {
    if (query === '') return board.tasks;
    return board.tasks.filter((task) =>
      headerColumns.some((column) => tableSearchText(task, column.key).toLowerCase().includes(query)),
    );
  }, [board.tasks, headerColumns, query]);

  const toggleSort = (key: string) => {
    if (sortColumn === key) {
      setSortDirection((direction) => (direction === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortColumn(key);
      setSortDirection('asc');
    }
  };

  // Rows keep the server's view sort until a header is tapped; after that,
  // nulls sink to the bottom in both directions and numbers compare numerically.
  const sortedTasks = useMemo(() => {
    if (sortColumn == null) return visibleTasks;
    const dir = sortDirection === 'asc' ? 1 : -1;
    return [...visibleTasks].sort((a, b) => {
      const av = tableSortValue(a, sortColumn);
      const bv = tableSortValue(b, sortColumn);
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
      return String(av).localeCompare(String(bv)) * dir;
    });
  }, [visibleTasks, sortColumn, sortDirection]);

  // Grouped rows: keep the server's group order, but let the user's current
  // sort and filter apply inside each group. Group headers are rendered as
  // full-width section rows so the grouping is visible in the table view.
  const groupedTasks = useMemo(() => {
    if (board.group_by === 'none') return [];
    return groupColumns(board).map((group) => ({
      ...group,
      tasks: sortedTasks.filter((task) => group.tasks.some((groupTask) => groupTask.id === task.id)),
    }));
  }, [board, sortedTasks]);

  const taskCell = (task: BoardTask, key: string) => {
    switch (key) {
      case 'name':
        return (
          <td className="px-3 py-2 font-medium break-words">
            {task.name}
            {!task.from_filter && <span className="ml-2 text-xs text-muted-foreground">↳ subtask</span>}
          </td>
        );
      case 'list':
        return <td className="px-3 py-2 text-muted-foreground">{task.display_list_name ?? task.list_name ?? '—'}</td>;
      case 'status':
        return <td className="px-3 py-2">{task.status_label ?? '—'}</td>;
      case 'priority':
        return <td className="px-3 py-2">{task.priority_label ?? '—'}</td>;
      case 'tag':
        return (
          <td className="px-3 py-2 text-muted-foreground">
            {task.tags.length > 0 ? task.tags.join(', ') : '—'}
          </td>
        );
      case 'created':
        return (
          <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">
            {formatCreatedDate(task.created_at) ?? '—'}
          </td>
        );
      default:
        return <td className="px-3 py-2">{task.due_date ?? '—'}</td>;
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-sm text-muted-foreground">
          {sortedTasks.length} of {board.tasks.length} tasks
        </span>
        <Input
          placeholder="Filter tasks…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          aria-label="Filter tasks"
          className="max-w-xs"
        />
      </div>
      <div className="max-h-[70dvh] overflow-auto rounded-lg border border-border">
        <table className="w-full text-sm">
          <thead>
            <tr className="bg-muted">
              <th className="sticky top-0 z-10 border-b border-border bg-muted px-3 py-2 text-left font-semibold">
                <span className="sr-only">Complete task</span>
              </th>
              {headerColumns.map((column) => (
                <th
                  key={column.key}
                  className="sticky top-0 z-10 border-b border-border bg-muted px-3 py-2 text-left font-semibold"
                  aria-sort={
                    sortColumn === column.key
                      ? sortDirection === 'asc'
                        ? 'ascending'
                        : 'descending'
                      : undefined
                  }
                >
                  <button
                    type="button"
                    onClick={() => toggleSort(column.key)}
                    className="inline-flex items-center gap-1 hover:text-foreground"
                  >
                    {column.label}
                    {sortColumn === column.key && (
                      <span aria-hidden="true">{sortDirection === 'asc' ? '↑' : '↓'}</span>
                    )}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {board.tasks.length === 0 ? (
              <tr>
                <td colSpan={headerColumns.length + 1} className="px-3 py-4 text-muted-foreground italic">
                  No tasks match this view.
                </td>
              </tr>
            ) : sortedTasks.length === 0 ? (
              <tr>
                <td colSpan={headerColumns.length + 1} className="px-3 py-4 text-muted-foreground italic">
                  No tasks match the filter.
                </td>
              </tr>
            ) : board.group_by === 'none' ? (
              sortedTasks.map((task) => {
                const done = isTaskComplete(task);
                const shared = task.other_user_count > 0 || task.vessel_task_count > 0;
                return (
                  <tr
                    key={task.id}
                    onClick={() => onOpen(task)}
                    className="cursor-pointer border-b border-border last:border-b-0 hover:bg-muted/50"
                  >
                    <td className="px-3 py-2" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        checked={done}
                        disabled={done}
                        aria-label={`Complete ${task.name}`}
                        onChange={() => {
                          if (!done) void onComplete(task);
                        }}
                      />
                    </td>
                    {taskColumns.map((column) => taskCell(task, column.key))}
                    <td className="px-3 py-2 whitespace-nowrap">
                      <span
                        title={task.active_linked_task_count > 0 ? 'Active linked tasks' : 'All linked tasks are Complete or Canceled'}
                        aria-label={`${task.related_task_count} related task(s)`}
                      >
                        {task.active_linked_task_count > 0
                          ? '🔗'
                          : task.related_task_count > 0
                          ? '⛓️'
                          : '—'}
                      </span>
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <span title="Task also appears in another user's or a vessel's list" aria-label="Shared with another user or vessel">
                        {shared ? (
                          <span className="inline-flex items-center gap-1">
                            {task.other_user_count > 0 && (
                              <span title={`${task.other_user_count} other user(s)`}>👤 {task.other_user_count}</span>
                            )}
                            {task.vessel_task_count > 0 && (
                              <span title={`${task.vessel_task_count} vessel list(s)`}>⛵ {task.vessel_task_count}</span>
                            )}
                          </span>
                        ) : (
                          '—'
                        )}
                      </span>
                    </td>
                  </tr>
                );
              })
            ) : (
              groupedTasks.map((group) => (
                <Fragment key={group.key}>
                  <tr className="bg-muted/40">
                    <td
                      colSpan={headerColumns.length + 1}
                      className="border-b border-border px-3 py-2 font-semibold text-foreground"
                    >
                      {group.label}
                      <span className="ml-2 text-sm font-normal text-muted-foreground">
                        {group.tasks.length} {group.tasks.length === 1 ? 'task' : 'tasks'}
                      </span>
                    </td>
                  </tr>
                  {group.tasks.map((task) => {
                    const done = isTaskComplete(task);
                    const shared = task.other_user_count > 0 || task.vessel_task_count > 0;
                    return (
                      <tr
                        key={task.id}
                        onClick={() => onOpen(task)}
                        className="cursor-pointer border-b border-border last:border-b-0 hover:bg-muted/50"
                      >
                        <td className="px-3 py-2" onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            checked={done}
                            disabled={done}
                            aria-label={`Complete ${task.name}`}
                            onChange={() => {
                              if (!done) void onComplete(task);
                            }}
                          />
                        </td>
                        {taskColumns.map((column) => taskCell(task, column.key))}
                        <td className="px-3 py-2 whitespace-nowrap">
                          <span
                            title={task.active_linked_task_count > 0 ? 'Active linked tasks' : 'All linked tasks are Complete or Canceled'}
                            aria-label={`${task.related_task_count} related task(s)`}
                          >
                            {task.active_linked_task_count > 0
                              ? '🔗'
                              : task.related_task_count > 0
                              ? '⛓️'
                              : '—'}
                          </span>
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          <span title="Task also appears in another user's or a vessel's list" aria-label="Shared with another user or vessel">
                            {shared ? (
                              <span className="inline-flex items-center gap-1">
                                {task.other_user_count > 0 && (
                                  <span title={`${task.other_user_count} other user(s)`}>👤 {task.other_user_count}</span>
                                )}
                                {task.vessel_task_count > 0 && (
                                  <span title={`${task.vessel_task_count} vessel list(s)`}>⛵ {task.vessel_task_count}</span>
                                )}
                              </span>
                            ) : (
                              '—'
                            )}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </Fragment>
              ))
            )}
          </tbody>
      </table>
      </div>
    </div>
  );
}

function cellText(value: string | null): string {
  return value == null ? '—' : value;
}

// Postgres text timestamps: timestamptz values carry an offset; plain
// timestamps don't (treated as UTC). Rendered as a fixed UTC string.
function formatDbTimestamp(value: string | null): string {
  if (value == null) return '—';
  const match = value.match(
    /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:Z|([+-]\d{2})(?::?(\d{2}))?)?$/,
  );
  if (match == null) return value;
  const [, datePart, timePart, fraction, offsetHours, offsetMinutes] = match;
  const millis = fraction == null ? '' : `.${fraction.slice(0, 3).padEnd(3, '0')}`;
  const offset =
    offsetHours == null ? 'Z' : `${offsetHours}:${offsetMinutes ?? '00'}`;
  const date = new Date(`${datePart}T${timePart}${millis}${offset}`);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, '0');
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
  ].join('-') + ' ' + [
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
  ].join(':');
}

// Card/table display date: "30 November, 2024" from a DB timestamp (same
// fixed-UTC interpretation as formatDbTimestamp).
function formatCreatedDate(value: string | null): string | null {
  if (value == null) return null;
  const match = value.match(
    /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:Z|([+-]\d{2})(?::?(\d{2}))?)?$/,
  );
  if (match == null) return null;
  const [, datePart, timePart, fraction, offsetHours, offsetMinutes] = match;
  const millis = fraction == null ? '' : `.${fraction.slice(0, 3).padEnd(3, '0')}`;
  const offset =
    offsetHours == null ? 'Z' : `${offsetHours}:${offsetMinutes ?? '00'}`;
  const date = new Date(`${datePart}T${timePart}${millis}${offset}`);
  if (Number.isNaN(date.getTime())) return null;
  const months = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];
  return `${date.getUTCDate()} ${months[date.getUTCMonth()]}, ${date.getUTCFullYear()}`;
}

function readonlyField(label: string, value: string) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <span className="break-all rounded-md border border-border bg-muted/50 px-2 py-1.5 font-mono text-xs text-muted-foreground">
        {value}
      </span>
    </div>
  );
}

interface LinkableTask {
  id: string;
  name: string;
  modified_at: string | null;
}

interface RelatedTask {
  id: string;
  name: string;
  status_id: string;
  status_label: string | null;
  relation_type: string;
  relationship: string;
  completed: boolean;
}

const RELATIONSHIP_OPTIONS = [
  { value: 'subtask_of', label: 'Subtask of' },
  { value: 'parent_of', label: 'Parent of' },
  { value: 'related_to', label: 'Related to' },
  { value: 'blocks', label: 'Blocks' },
  { value: 'blocked_by', label: 'Blocked by' },
];

function relationshipLabel(relationType: string): string {
  switch (relationType) {
    case 'subtask_of': return 'Subtask of';
    case 'parent_of': return 'Parent of';
    case 'related_to': return 'Related to';
    case 'blocks': return 'Blocks';
    case 'blocked_by': return 'Blocked by';
    case 'cloned_from': return 'Cloned from';
    case 'cloned_to': return 'Cloned to';
    default: return 'Related';
  }
}

interface TaskForm {
  name: string;
  listId: string;
  statusId: string;
  priorityId: string;
  dueDate: string;
  tags: string[];
  notes: string;
}

function NewTaskDialog({
  reference,
  onClose,
  onCreated,
}: {
  reference: ReferenceData;
  onClose: () => void;
  onCreated: () => void;
}) {
  const notStarted = reference.statuses.find((s) => s.label === 'Not Started')?.id ?? '';
  const mediumPriority = reference.priorities.find((p) => p.label === 'Medium')?.id ?? '';
  const [form, setForm] = useState<TaskForm>({
    name: '',
    listId: '',
    statusId: notStarted,
    priorityId: mediumPriority,
    dueDate: '',
    tags: [],
    notes: '',
  });
  const [availableTags, setAvailableTags] = useState<string[]>(() =>
    [...new Set(reference.tags)].sort(),
  );
  const [newTag, setNewTag] = useState('');
  const [tagsOpen, setTagsOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [pendingRelationships, setPendingRelationships] = useState<{
    otherTaskId: string;
    otherTaskName: string;
    relationshipType: string;
  }[]>([]);
  const [saving, setSaving] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);

  const toggleTag = (tag: string) => {
    setForm((current) => ({
      ...current,
      tags: current.tags.includes(tag)
        ? current.tags.filter((t) => t !== tag)
        : [...current.tags, tag],
    }));
  };

  const addNewTag = () => {
    const tag = newTag.trim();
    if (tag === '') return;
    if (!availableTags.includes(tag)) setAvailableTags((tags) => [...tags, tag].sort());
    setForm((current) => (current.tags.includes(tag) ? current : { ...current, tags: [...current.tags, tag] }));
    setNewTag('');
  };

  const addRelationship = (otherTaskId: string, otherTaskName: string, relationshipType: string) => {
    setPendingRelationships((current) => {
      if (current.some((rel) => rel.otherTaskId === otherTaskId)) return current;
      return [...current, { otherTaskId, otherTaskName, relationshipType }];
    });
  };

  const removeRelationship = (otherTaskId: string) => {
    setPendingRelationships((current) => current.filter((rel) => rel.otherTaskId !== otherTaskId));
  };

  const createTask = async () => {
    if (!form.name.trim()) {
      setDialogError('Name is required.');
      return;
    }
    if (form.listId === '') {
      setDialogError('List is required.');
      return;
    }
    setSaving(true);
    setDialogError(null);
    try {
      const res = await fetch('/api/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: form.name.trim(),
          listId: form.listId,
          statusId: form.statusId,
          priorityId: form.priorityId,
          dueDate: form.dueDate,
          tags: form.tags,
          notes: form.notes,
          relationships: pendingRelationships.map(({ otherTaskId, relationshipType }) => ({
            otherTaskId,
            relationshipType,
          })),
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Failed to create task: ${res.statusText}`);
      }
      onCreated();
    } catch (err) {
      setDialogError(err instanceof Error ? err.message : 'Failed to create task');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="New task"
      onClick={() => {
        if (!saving) onClose();
      }}
    >
      <div
        className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-lg border border-border bg-background p-6 shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-lg font-semibold text-foreground">New Task</h3>
          <button
            type="button"
            onClick={() => setLinkOpen(true)}
            disabled={saving}
            className="h-9 rounded-md border border-input bg-background px-3 text-sm font-medium hover:bg-muted/50 disabled:opacity-50"
          >
            Link other tasks
          </button>
        </div>
        {dialogError && (
          <div className="mt-3 rounded-md bg-destructive/10 p-3 text-destructive">{dialogError}</div>
        )}
        <div className="mt-4">
          <Input
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            placeholder="Name"
            disabled={saving}
            aria-label="Name"
          />
        </div>
        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-foreground">List</span>
            <select
              value={form.listId}
              onChange={(e) => setForm({ ...form, listId: e.target.value })}
              aria-label="List"
              disabled={saving}
              className="h-9 rounded-md border border-input bg-background px-3 text-sm"
            >
              <option value="" disabled>Select a list…</option>
              {reference.lists.map((list) => (
                <option key={list.id} value={list.id}>
                  {list.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-foreground">Status</span>
            <select
              value={form.statusId}
              onChange={(e) => setForm({ ...form, statusId: e.target.value })}
              aria-label="Status"
              disabled={saving}
              className="h-9 rounded-md border border-input bg-background px-3 text-sm"
            >
              {reference.statuses.map((status) => (
                <option key={status.id} value={status.id}>
                  {status.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-foreground">Priority</span>
            <select
              value={form.priorityId}
              onChange={(e) => setForm({ ...form, priorityId: e.target.value })}
              aria-label="Priority"
              disabled={saving}
              className="h-9 rounded-md border border-input bg-background px-3 text-sm"
            >
              {reference.priorities.map((priority) => (
                <option key={priority.id} value={priority.id}>
                  {priority.label}
                </option>
              ))}
            </select>
          </label>
          {/* Native date input + Clear, same as the edit dialog — the field
              starts empty instead of defaulting to today's date. */}
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-foreground">Due date</span>
            <div className="flex items-center gap-2">
              <input
                type="date"
                value={form.dueDate}
                onChange={(e) => setForm({ ...form, dueDate: e.target.value })}
                disabled={saving}
                aria-label="Due date"
                className="h-9 min-w-0 flex-1 rounded-md border border-input bg-background px-3 text-sm"
              />
              {form.dueDate !== '' && (
                <button
                  type="button"
                  onClick={() => setForm({ ...form, dueDate: '' })}
                  disabled={saving}
                  className="h-9 shrink-0 rounded-md border border-input bg-background px-3 text-sm text-muted-foreground hover:bg-muted/50 hover:text-foreground disabled:opacity-50"
                >
                  Clear
                </button>
              )}
            </div>
          </div>

          {/* Tags multi-select copied from the edit dialog. */}
          <div className="flex flex-col gap-1.5 sm:col-span-2">
            <span className="text-sm font-medium text-foreground">Tags</span>
            <div className="relative">
              <button
                type="button"
                onClick={() => setTagsOpen((open) => !open)}
                disabled={saving}
                className="flex min-h-9 w-full flex-wrap items-center gap-1 rounded-md border border-input bg-background px-2 py-1.5 text-left text-sm hover:bg-muted/50 disabled:opacity-50"
              >
                {form.tags.length === 0 ? (
                  <span className="px-1 text-muted-foreground">Select tags…</span>
                ) : (
                  form.tags.map((tag) => (
                    <span key={tag} className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs">
                      {tag}
                      <span
                        role="button"
                        aria-label={`Remove ${tag}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleTag(tag);
                        }}
                        className="cursor-pointer px-0.5 text-muted-foreground hover:text-foreground"
                      >
                        ×
                      </span>
                    </span>
                  ))
                )}
              </button>
              {tagsOpen && (
                <>
                  <div className="fixed inset-0 z-10" onClick={() => setTagsOpen(false)} />
                  <div className="absolute z-20 mt-1 max-h-60 w-full overflow-y-auto rounded-md border border-border bg-background p-1 shadow-md">
                    <div className="mb-1 flex items-center gap-1 border-b border-border p-1">
                      <Input
                        value={newTag}
                        onChange={(e) => setNewTag(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            addNewTag();
                          }
                        }}
                        placeholder="New tag…"
                        disabled={saving}
                        className="h-7 text-xs"
                      />
                      <button
                        type="button"
                        onClick={addNewTag}
                        disabled={saving || newTag.trim() === ''}
                        className="h-7 shrink-0 rounded-md bg-primary px-2 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                      >
                        Add
                      </button>
                    </div>
                    {availableTags.map((tag) => (
                      <label
                        key={tag}
                        className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted/50"
                      >
                        <input
                          type="checkbox"
                          checked={form.tags.includes(tag)}
                          onChange={() => toggleTag(tag)}
                        />
                        {tag}
                      </label>
                    ))}
                    {availableTags.length === 0 && (
                      <p className="px-2 py-1.5 text-xs text-muted-foreground">
                        No tags exist yet — type one above to create the first.
                      </p>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Pending relationships copied from the edit dialog's link flow. */}
          <div className="flex flex-col gap-1.5 sm:col-span-2">
            <span className="text-sm font-medium text-foreground">Relationships</span>
            <div className="flex flex-wrap items-center gap-1.5">
              {pendingRelationships.length === 0 ? (
                <span className="text-sm text-muted-foreground">No relationships yet.</span>
              ) : (
                pendingRelationships.map((rel) => (
                  <span
                    key={rel.otherTaskId}
                    className="inline-flex items-center gap-1 rounded-md border border-input bg-muted px-1.5 py-0.5 text-xs"
                  >
                    {relationshipLabel(rel.relationshipType)}: {rel.otherTaskName}
                    <span
                      role="button"
                      aria-label={`Remove ${rel.otherTaskName}`}
                      onClick={() => removeRelationship(rel.otherTaskId)}
                      className="cursor-pointer px-0.5 text-muted-foreground hover:text-foreground"
                    >
                      ×
                    </span>
                  </span>
                ))
              )}
            </div>
          </div>

          <label className="flex flex-col gap-1.5 sm:col-span-2">
            <span className="text-sm font-medium text-foreground">Notes</span>
            <textarea
              value={form.notes}
              onChange={(e) => setForm({ ...form, notes: e.target.value })}
              placeholder="Notes"
              disabled={saving}
              rows={4}
              className="rounded-md border border-input bg-background px-3 py-2 text-sm"
            />
          </label>
        </div>
        <div className="mt-6 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="h-9 rounded-md border border-input bg-background px-4 text-sm font-medium hover:bg-muted/50 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={createTask}
            disabled={saving}
            className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {saving ? 'Creating…' : 'Create'}
          </button>
        </div>
      </div>
      {linkOpen && (
        <NewTaskLinkDialog
          onClose={() => setLinkOpen(false)}
          onAdd={(otherTaskId, otherTaskName, relationshipType) => {
            addRelationship(otherTaskId, otherTaskName, relationshipType);
            setLinkOpen(false);
          }}
        />
      )}
    </div>
  );
}

function NewTaskLinkDialog({
  onClose,
  onAdd,
}: {
  onClose: () => void;
  onAdd: (otherTaskId: string, otherTaskName: string, relationshipType: string) => void;
}) {
  const [tasks, setTasks] = useState<LinkableTask[] | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [relationshipType, setRelationshipType] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    fetch('/api/tasks/linkable')
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<{ tasks: LinkableTask[] }>;
      })
      .then((data) => {
        if (active) setTasks(data.tasks);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Could not load tasks');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const addRelationship = () => {
    if (selectedTaskId == null || relationshipType === '') return;
    const selected = tasks?.find((task) => task.id === selectedTaskId);
    if (selected == null) return;
    onAdd(selected.id, selected.name, relationshipType);
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Link other tasks"
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
    >
      <div
        className="max-h-[80vh] w-full max-w-lg overflow-y-auto rounded-lg border border-border bg-background p-6 shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-lg font-semibold text-foreground">Link other tasks</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          Choose a task for the new to-do, then choose the relationship direction.
        </p>
        {error != null && (
          <div className="mt-3 rounded-md bg-destructive/10 p-3 text-destructive">{error}</div>
        )}
        {loading ? (
          <p className="mt-4 text-sm text-muted-foreground">Loading tasks…</p>
        ) : tasks == null ? null : tasks.length === 0 ? (
          <p className="mt-4 text-sm text-muted-foreground">No other tasks are available to link.</p>
        ) : (
          <div className="mt-4 max-h-72 overflow-y-auto rounded-md border border-border">
            {tasks.map((candidate) => (
              <label
                key={candidate.id}
                className="flex cursor-pointer items-start gap-3 px-3 py-2 hover:bg-muted/50"
              >
                <input
                  type="radio"
                  name="new-task-link"
                  checked={selectedTaskId === candidate.id}
                  onChange={() => setSelectedTaskId(candidate.id)}
                />
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-sm font-medium text-foreground">{candidate.name}</span>
                  <span className="block text-xs text-muted-foreground">
                    Modified {formatDbTimestamp(candidate.modified_at)}
                  </span>
                </span>
              </label>
            ))}
          </div>
        )}
        <label className="mt-4 flex flex-col gap-1.5">
          <span className="text-sm font-medium text-foreground">Relationship type</span>
          <select
            value={relationshipType}
            onChange={(e) => setRelationshipType(e.target.value)}
            aria-label="Relationship type"
            disabled={selectedTaskId == null}
            className="h-9 rounded-md border border-input bg-background px-3 text-sm disabled:opacity-50"
          >
            <option value="">Select relationship…</option>
            {RELATIONSHIP_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="h-9 rounded-md border border-input bg-background px-4 text-sm font-medium hover:bg-muted/50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={addRelationship}
            disabled={selectedTaskId == null || relationshipType === ''}
            className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            Add
          </button>
        </div>
      </div>
    </div>
  );
}

// Edit dialog for a single task, modeled on the mainsail maintenance-entry
// dialog: editable fields up top, read-only audit footer at the bottom.
function TaskEditDialog({
  task,
  reference,
  onClose,
  onSaved,
  onDeleted,
  onNavigate,
  onBoardRefresh,
}: {
  task: BoardTask;
  reference: ReferenceData;
  onClose: () => void;
  onSaved: () => void;
  onDeleted: () => void;
  onNavigate: (task: BoardTask) => void;
  onBoardRefresh: () => void;
}) {
  const [form, setForm] = useState<TaskForm>({
    name: task.name,
    listId: task.list_id,
    statusId: task.status_id,
    priorityId: task.priority_id,
    dueDate: task.due_date ?? '',
    tags: [...task.tags],
    notes: task.notes ?? '',
  });
  const [availableTags, setAvailableTags] = useState<string[]>(() =>
    [...new Set([...reference.tags, ...task.tags])].sort(),
  );
  const [newTag, setNewTag] = useState('');
  const [tagsOpen, setTagsOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const [cloning, setCloning] = useState(false);
  const [relatedTasks, setRelatedTasks] = useState<RelatedTask[] | null>(null);
  const [relatedError, setRelatedError] = useState<string | null>(null);
  const [relationshipRevision, setRelationshipRevision] = useState(0);
  // Only active user_task_lists mappings are selectable. If a task currently
  // points at a deactivated list, the viewer must choose an active list.
  const listOptions = reference.lists;
  const sameTagSet =
    form.tags.length === task.tags.length && form.tags.every((tag) => task.tags.includes(tag));
  const hasChanges =
    form.name.trim() !== task.name.trim() ||
    form.listId !== task.list_id ||
    form.statusId !== task.status_id ||
    form.priorityId !== task.priority_id ||
    form.dueDate !== (task.due_date ?? '') ||
    form.notes !== (task.notes ?? '') ||
    !sameTagSet;

  const toggleTag = (tag: string) => {
    setForm((current) => ({
      ...current,
      tags: current.tags.includes(tag)
        ? current.tags.filter((t) => t !== tag)
        : [...current.tags, tag],
    }));
  };

  const addNewTag = () => {
    const tag = newTag.trim();
    if (tag === '') return;
    if (!availableTags.includes(tag)) setAvailableTags((tags) => [...tags, tag].sort());
    setForm((current) => (current.tags.includes(tag) ? current : { ...current, tags: [...current.tags, tag] }));
    setNewTag('');
  };

  const deleteTask = async () => {
    const confirmed = window.confirm(
      'Remove this task? Your assignment will be removed. If no other user or vessel uses the task, the task and its child records will be deleted.',
    );
    if (!confirmed) return;
    setSaving(true);
    setDialogError(null);
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(task.id)}`, { method: 'DELETE' });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Failed to delete task: ${res.statusText}`);
      }
      onDeleted();
    } catch (err) {
      setDialogError(err instanceof Error ? err.message : 'Failed to delete task');
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    let active = true;
    fetch(`/api/tasks/${encodeURIComponent(task.id)}/relationships`)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<{ tasks: RelatedTask[] }>;
      })
      .then((data) => {
        if (active) {
          setRelatedTasks(data.tasks);
          setRelatedError(null);
        }
      })
      .catch((err) => {
        if (active) setRelatedError(err instanceof Error ? err.message : 'Could not load related tasks');
      });
    return () => {
      active = false;
    };
  }, [task.id, relationshipRevision]);

  const openRelatedTask = async (related: RelatedTask) => {
    if (saving) return;
    const openLinkedTask = async () => {
      const res = await fetch(`/api/tasks/${encodeURIComponent(related.id)}/detail`);
      if (!res.ok) throw new Error(`Failed to open linked task: ${res.statusText}`);
      const linkedTask = (await res.json()) as BoardTask;
      onNavigate(linkedTask);
    };
    if (hasChanges) await saveTask(openLinkedTask);
    else await openLinkedTask();
  };

  // Clone creates a fresh task from the original (same name, list, priority,
  // due date, and tags; notes stay empty; status Not Started), links the two
  // with cloned_from/cloned_to, then swaps this dialog over to the clone.
  const cloneTask = async () => {
    if (saving || cloning) return;
    setCloning(true);
    setDialogError(null);
    try {
      const runClone = async () => {
        const res = await fetch(`/api/tasks/${encodeURIComponent(task.id)}/clone`, { method: 'POST' });
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          throw new Error(body?.error ?? `Failed to clone task: ${res.statusText}`);
        }
        const data = (await res.json()) as { id: string };
        const detailRes = await fetch(`/api/tasks/${encodeURIComponent(data.id)}/detail`);
        if (!detailRes.ok) {
          throw new Error(`The clone was created, but it could not be opened: ${detailRes.statusText}`);
        }
        const clone = (await detailRes.json()) as BoardTask;
        onBoardRefresh();
        onNavigate(clone);
      };
      // Save any pending edits first so the clone matches what the viewer
      // sees in the dialog (same behavior as opening a related task).
      if (hasChanges) await saveTask(runClone);
      else await runClone();
    } catch (err) {
      setDialogError(err instanceof Error ? err.message : 'Failed to clone task');
    } finally {
      setCloning(false);
    }
  };

  const saveTask = async (afterSaved?: () => Promise<void>) => {
    if (!hasChanges && afterSaved == null) {
      onClose();
      return;
    }
    const closingStatus = reference.statuses.find((s) => s.id === form.statusId)?.label;
    if (
      (closingStatus === 'Complete' || closingStatus === 'Completed' || closingStatus === 'Canceled')
      && task.open_subtask_count > 0
      && !window.confirm(
        `This task has ${task.open_subtask_count} open subtask(s): ${task.open_subtask_names.join(', ')}. Set it to ${closingStatus} anyway?`,
      )
    ) {
      return;
    }
    if (!form.name.trim()) {
      setDialogError('Name is required.');
      return;
    }
    setSaving(true);
    setDialogError(null);
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(task.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: form.name.trim(),
          listId: form.listId,
          statusId: form.statusId,
          priorityId: form.priorityId,
          dueDate: form.dueDate,
          tags: form.tags,
          notes: form.notes,
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Failed to save task: ${res.statusText}`);
      }
      if (afterSaved) await afterSaved();
      else onSaved();
    } catch (err) {
      setDialogError(err instanceof Error ? err.message : 'Failed to save task');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Edit task"
      onClick={() => {
        if (!saving) void saveTask();
      }}
    >
      <div
        className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-lg border border-border bg-background p-6 shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-lg font-semibold text-foreground">Edit Task</h3>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void cloneTask()}
              disabled={saving || cloning}
              className="h-9 rounded-md border border-input bg-background px-3 text-sm font-medium hover:bg-muted/50 disabled:opacity-50"
            >
              {cloning ? 'Cloning…' : 'Clone'}
            </button>
            <button
              type="button"
              onClick={() => setLinkOpen(true)}
              disabled={saving || cloning}
              className="h-9 rounded-md border border-input bg-background px-3 text-sm font-medium hover:bg-muted/50 disabled:opacity-50"
            >
              Link other tasks
            </button>
          </div>
        </div>

        {dialogError && (
          <div className="mt-3 rounded-md bg-destructive/10 p-3 text-destructive">{dialogError}</div>
        )}

        {/* Name leads the dialog unlabeled, like a document title. */}
        <div className="mt-4">
          <Input
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            placeholder="Name"
            disabled={saving}
            aria-label="Name"
          />
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-foreground">List</span>
            <select
              value={form.listId}
              onChange={(e) => setForm({ ...form, listId: e.target.value })}
              aria-label="List"
              disabled={saving}
              className="h-9 rounded-md border border-input bg-background px-3 text-sm"
            >
              {listOptions.map((list) => (
                <option key={list.id} value={list.id}>
                  {list.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-foreground">Status</span>
            <select
              value={form.statusId}
              onChange={(e) => setForm({ ...form, statusId: e.target.value })}
              aria-label="Status"
              disabled={saving}
              className="h-9 rounded-md border border-input bg-background px-3 text-sm"
            >
              {reference.statuses.map((status) => (
                <option key={status.id} value={status.id}>
                  {status.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-foreground">Priority</span>
            <select
              value={form.priorityId}
              onChange={(e) => setForm({ ...form, priorityId: e.target.value })}
              aria-label="Priority"
              disabled={saving}
              className="h-9 rounded-md border border-input bg-background px-3 text-sm"
            >
              {reference.priorities.map((priority) => (
                <option key={priority.id} value={priority.id}>
                  {priority.label}
                </option>
              ))}
            </select>
          </label>
          {/* Native date input: AppKit's Input renders an empty date value as
              today's date and offers no way to clear it. The native control
              stays empty when the task has no due date, and the Clear button
              removes a set date (the server stores an empty due date as NULL). */}
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-foreground">Due date</span>
            <div className="flex items-center gap-2">
              <input
                type="date"
                value={form.dueDate}
                onChange={(e) => setForm({ ...form, dueDate: e.target.value })}
                disabled={saving}
                aria-label="Due date"
                className="h-9 min-w-0 flex-1 rounded-md border border-input bg-background px-3 text-sm"
              />
              {form.dueDate !== '' && (
                <button
                  type="button"
                  onClick={() => setForm({ ...form, dueDate: '' })}
                  disabled={saving}
                  className="h-9 shrink-0 rounded-md border border-input bg-background px-3 text-sm text-muted-foreground hover:bg-muted/50 hover:text-foreground disabled:opacity-50"
                >
                  Clear
                </button>
              )}
            </div>
          </div>

          {/* Tags multi-select: selected values show as tiny chips inside
              the dropdown control itself (mainsail maintenance-dialog
              pattern). There is no tag lookup table, so a free-text row at
              the top of the dropdown creates new tag values. */}
          <div className="flex flex-col gap-1.5 sm:col-span-2">
            <span className="text-sm font-medium text-foreground">Tags</span>
            <div className="relative">
              <button
                type="button"
                onClick={() => setTagsOpen((open) => !open)}
                disabled={saving}
                className="flex min-h-9 w-full flex-wrap items-center gap-1 rounded-md border border-input bg-background px-2 py-1.5 text-left text-sm hover:bg-muted/50 disabled:opacity-50"
              >
                {form.tags.length === 0 ? (
                  <span className="px-1 text-muted-foreground">Select tags…</span>
                ) : (
                  form.tags.map((tag) => (
                    <span key={tag} className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs">
                      {tag}
                      <span
                        role="button"
                        aria-label={`Remove ${tag}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleTag(tag);
                        }}
                        className="cursor-pointer px-0.5 text-muted-foreground hover:text-foreground"
                      >
                        ×
                      </span>
                    </span>
                  ))
                )}
              </button>
              {tagsOpen && (
                <>
                  <div className="fixed inset-0 z-10" onClick={() => setTagsOpen(false)} />
                  <div className="absolute z-20 mt-1 max-h-60 w-full overflow-y-auto rounded-md border border-border bg-background p-1 shadow-md">
                    <div className="mb-1 flex items-center gap-1 border-b border-border p-1">
                      <Input
                        value={newTag}
                        onChange={(e) => setNewTag(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            addNewTag();
                          }
                        }}
                        placeholder="New tag…"
                        disabled={saving}
                        className="h-7 text-xs"
                      />
                      <button
                        type="button"
                        onClick={addNewTag}
                        disabled={saving || newTag.trim() === ''}
                        className="h-7 shrink-0 rounded-md bg-primary px-2 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                      >
                        Add
                      </button>
                    </div>
                    {availableTags.map((tag) => (
                      <label
                        key={tag}
                        className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted/50"
                      >
                        <input
                          type="checkbox"
                          checked={form.tags.includes(tag)}
                          onChange={() => toggleTag(tag)}
                        />
                        {tag}
                      </label>
                    ))}
                    {availableTags.length === 0 && (
                      <p className="px-2 py-1.5 text-xs text-muted-foreground">
                        No tags exist yet — type one above to create the first.
                      </p>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>

          {task.other_user_count > 0 && task.list_name != null && (
            <p className="mt-3 flex items-center gap-1.5 text-sm text-muted-foreground">
              <span aria-hidden="true">👤</span>
              Also on the {task.other_user_names.join(" and ")}'s personal list
            </p>
          )}
          {task.vessel_list_names.length > 0 && (
            <p className="mt-3 flex items-center gap-1.5 text-sm text-muted-foreground">
              <span aria-hidden="true">⛵</span>
              Also on the {task.vessel_list_names.join(', ')} list
            </p>
          )}

          {(relatedError != null || (relatedTasks != null && relatedTasks.length > 0)) && (
            <div className="sm:col-span-2">
              <h4 className="text-sm font-medium text-foreground">Related tasks</h4>
              {relatedError != null ? (
                <p className="mt-1 text-sm text-destructive">{relatedError}</p>
              ) : relatedTasks == null ? (
                <p className="mt-1 text-sm text-muted-foreground">Loading related tasks…</p>
              ) : (
                <div className="mt-1 flex flex-col gap-1">
                  {relatedTasks.map((related) => (
                    <button
                      key={related.id}
                      type="button"
                      onClick={() => void openRelatedTask(related)}
                      disabled={saving}
                      className="w-fit text-left text-sm text-primary hover:underline disabled:opacity-50"
                      title={`Open ${related.name}`}
                    >
                      <span className={related.completed ? 'line-through' : undefined}>
                        {related.relationship}:
                        <span className="ml-2">{related.name}</span>
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <label className="flex flex-col gap-1.5 sm:col-span-2">
            <span className="text-sm font-medium text-foreground">Notes</span>
            <textarea
              value={form.notes}
              onChange={(e) => setForm({ ...form, notes: e.target.value })}
              placeholder="Notes"
              disabled={saving}
              rows={8}
              className="rounded-md border border-input bg-background px-3 py-2 text-sm"
            />
          </label>
        </div>

        {/* Read-only fields: record id on its own row, then each audit event
            grouped with its actor and timestamp side by side. */}
        <div className="mt-6 rounded-md border border-border bg-muted/30 p-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="sm:col-span-2">{readonlyField('ID', task.id)}</div>
            {readonlyField('Created By', cellText(task.created_by))}
            {readonlyField('Created', formatDbTimestamp(task.created_at))}
            {readonlyField('Updated By', cellText(task.updated_by))}
            {readonlyField('Updated', formatDbTimestamp(task.updated_at))}
            {readonlyField('Completed By', cellText(task.completed_by))}
            {readonlyField('Completed Datetime', formatDbTimestamp(task.completed_at))}
          </div>
        </div>

        <div className="mt-6 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={deleteTask}
            disabled={saving}
            className="h-9 rounded-md border border-destructive/40 bg-destructive/10 px-4 text-sm font-medium text-destructive hover:bg-destructive/20 disabled:opacity-50"
          >
            Delete
          </button>
          <span className="flex-1" />
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="h-9 rounded-md border border-input bg-background px-4 text-sm font-medium hover:bg-muted/50 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void saveTask()}
            disabled={saving}
            className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
      {linkOpen && (
        <LinkTaskDialog
          currentTaskId={task.id}
          currentTaskName={task.name}
          onClose={() => setLinkOpen(false)}
          onLinked={() => {
             setRelationshipRevision((revision) => revision + 1);
             onBoardRefresh();
           }}
        />
      )}
    </div>
  );
}

function LinkTaskDialog({
  currentTaskId,
  currentTaskName,
  onClose,
  onLinked,
}: {
  currentTaskId: string;
  currentTaskName: string;
  onClose: () => void;
  onLinked: () => void;
}) {
  const [tasks, setTasks] = useState<LinkableTask[] | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [relationshipType, setRelationshipType] = useState('');
  const [loading, setLoading] = useState(false);
  const [linking, setLinking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    fetch(`/api/tasks/${encodeURIComponent(currentTaskId)}/linkable`)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<{ tasks: LinkableTask[] }>;
      })
      .then((data) => {
        if (active) setTasks(data.tasks);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Could not load tasks');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [currentTaskId]);

  const linkTasks = async () => {
    if (selectedTaskId == null || relationshipType === '') return;
    setLinking(true);
    setError(null);
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(currentTaskId)}/relationships`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ otherTaskId: selectedTaskId, relationshipType }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Failed to link tasks: ${res.statusText}`);
      }
      onLinked();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to link tasks');
    } finally {
      setLinking(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Link other tasks"
      onClick={() => {
        if (!linking) onClose();
      }}
    >
      <div
        className="max-h-[80vh] w-full max-w-lg overflow-y-auto rounded-lg border border-border bg-background p-6 shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-lg font-semibold text-foreground">Link other tasks</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          Choose a task for “{currentTaskName}”, then choose the relationship direction.
        </p>
        {error != null && (
          <div className="mt-3 rounded-md bg-destructive/10 p-3 text-destructive">{error}</div>
        )}
        {loading ? (
          <p className="mt-4 text-sm text-muted-foreground">Loading tasks…</p>
        ) : tasks == null ? null : tasks.length === 0 ? (
          <p className="mt-4 text-sm text-muted-foreground">No other tasks are available to link.</p>
        ) : (
          <div className="mt-4 max-h-72 overflow-y-auto rounded-md border border-border">
            {tasks.map((candidate) => (
              <label
                key={candidate.id}
                className="flex cursor-pointer items-start gap-3 px-3 py-2 hover:bg-muted/50"
              >
                <input
                  type="radio"
                  name="link-task"
                  checked={selectedTaskId === candidate.id}
                  onChange={() => setSelectedTaskId(candidate.id)}
                />
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-sm font-medium text-foreground">{candidate.name}</span>
                  <span className="block text-xs text-muted-foreground">
                    Modified {formatDbTimestamp(candidate.modified_at)}
                  </span>
                </span>
              </label>
            ))}
          </div>
        )}
        <label className="mt-4 flex flex-col gap-1.5">
          <span className="text-sm font-medium text-foreground">Relationship type</span>
          <select
            value={relationshipType}
            onChange={(e) => setRelationshipType(e.target.value)}
            aria-label="Relationship type"
            disabled={selectedTaskId == null || linking}
            className="h-9 rounded-md border border-input bg-background px-3 text-sm disabled:opacity-50"
          >
            <option value="">Select relationship…</option>
            {RELATIONSHIP_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={linking}
            className="h-9 rounded-md border border-input bg-background px-4 text-sm font-medium hover:bg-muted/50 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={linkTasks}
            disabled={selectedTaskId == null || relationshipType === '' || linking}
            className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {linking ? 'Linking…' : 'Link'}
          </button>
        </div>
      </div>
    </div>
  );
}

function ValidationErrorsPanel({ invalid }: { invalid: InvalidBoard }) {
  return (
    <Card className="max-w-2xl">
      <CardHeader>
        <CardTitle className="text-destructive">View “{invalid.view_name}” failed validation</CardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-sm text-muted-foreground mb-3">
          The stored instructions JSON does not satisfy the Task View Filter Specification v1. Fix the
          <code className="mx-1 px-1 py-0.5 rounded bg-muted">task_view_configs.instructions</code>
          document for this view and reload.
        </p>
        <ul className="space-y-2">
          {invalid.errors.map((e, i) => (
            <li key={i} className="text-sm">
              <code className="px-1.5 py-0.5 rounded bg-muted font-medium break-all">{e.path}</code>
              <span className="mx-2 text-muted-foreground">—</span>
              {e.message}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

export function BoardPage() {
  const [views, setViews] = useState<ViewSummary[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [board, setBoard] = useState<ValidBoard | null>(null);
  const [invalid, setInvalid] = useState<InvalidBoard | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [whoami, setWhoami] = useState<{ authorized: boolean; reason?: string } | null>(null);
  const [reference, setReference] = useState<ReferenceData | null>(null);
  const [editingTask, setEditingTask] = useState<BoardTask | null>(null);
  const [creatingTask, setCreatingTask] = useState(false);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardSource, setWizardSource] = useState<ViewWizardSource | null>(null);
  const [unsavedPreview, setUnsavedPreview] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [listManagerOpen, setListManagerOpen] = useState(false);
  // Bumped when a view is saved so the board refetches even if the selected
  // view name did not change — the board effect only re-runs on `selected`.
  const [boardReloadKey, setBoardReloadKey] = useState(0);

  useEffect(() => {
    fetch('/api/whoami')
      .then((res) => res.json() as Promise<{ authorized: boolean; reason?: string }>)
      .then(setWhoami)
      .catch(() => setWhoami(null));

    fetch('/api/views')
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<{ views: ViewSummary[] }>;
      })
      .then((data) => {
        setViews(data.views);
        if (data.views.length > 0) {
          setSelected(data.views.some((v) => v.view_name === 'Default') ? 'Default' : data.views[0].view_name);
        }
      })
      .catch((err) => setLoadError(`Could not load views: ${err instanceof Error ? err.message : String(err)}`));

    fetch('/api/reference')
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<ReferenceData>;
      })
      .then(setReference)
      .catch(() => setReference(null));
  }, []);

  const loadBoard = useCallback(() => {
    if (selected == null) return;
    setBoard(null);
    setInvalid(null);
    setLoadError(null);
    fetch(`/api/views/${encodeURIComponent(selected)}/board`)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<BoardResponse>;
      })
      .then((data) => {
        if (data.valid) setBoard(data);
        else setInvalid(data);
      })
      .catch((err) => setLoadError(`Could not load board: ${err instanceof Error ? err.message : String(err)}`));
  }, [selected]);

  useEffect(() => {
    loadBoard();
  }, [loadBoard, boardReloadKey]);

  // Re-fetches lookup data (lists, statuses, priorities, tag vocabulary).
  // The mount effect loads it once, but creating/saving/deleting a task can
  // introduce or orphan tag values, so those flows refresh it too —
  // otherwise a tag created with one task is missing from the next dialog.
  const loadReference = useCallback(() => {
    fetch('/api/reference')
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<ReferenceData>;
      })
      .then(setReference)
      .catch(() => setReference(null));
  }, []);

  const openTaskById = useCallback(async (id: string) => {
    setActionError(null);
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(id)}/detail`);
      if (!res.ok) throw new Error(`Failed to open task: ${res.statusText}`);
      const task = (await res.json()) as BoardTask;
      setEditingTask(task);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to open task');
    }
  }, []);

  const completeTask = useCallback(async (task: BoardTask) => {
    setActionError(null);
    if (task.open_subtask_count > 0) {
      const confirmed = window.confirm(
        `This task has ${task.open_subtask_count} open subtask(s): ${task.open_subtask_names.join(', ')}. Complete it anyway?`,
      );
      if (!confirmed) return;
    }
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(task.id)}/complete`, { method: 'POST' });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Failed to complete task: ${res.statusText}`);
      }
      loadBoard();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to complete task');
    }
  }, [loadBoard]);

  const selectedView = views?.find((v) => v.view_name === selected) ?? null;
  const description =
    unsavedPreview != null
      ? board?.description ?? invalid?.description ?? null
      : board?.description ?? invalid?.description ?? selectedView?.description ?? null;

  const refreshViews = useCallback(async (selectName?: string) => {
    const res = await fetch('/api/views');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { views: ViewSummary[] };
    setViews(data.views);
    if (selectName != null) setSelected(selectName);
  }, []);

  return (
    <div className="flex flex-col gap-4 h-full max-h-full">
      {whoami != null && !whoami.authorized && (
        <div className="text-destructive bg-destructive/10 border border-destructive/30 p-3 rounded-md text-sm">
          {whoami.reason ?? 'Your account is not authorized to use this app.'}
        </div>
      )}

      {loadError != null && (
        <div className="text-destructive bg-destructive/10 border border-destructive/30 p-3 rounded-md text-sm">
          {loadError}
        </div>
      )}

      {actionError != null && (
        <div className="text-destructive bg-destructive/10 border border-destructive/30 p-3 rounded-md text-sm">
          {actionError}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3 shrink-0">
        <h2 className="text-base font-semibold text-foreground">Task Board</h2>
        <button
          type="button"
          onClick={() => setCreatingTask(true)}
          disabled={reference == null || reference.lists.length === 0}
          className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          New
        </button>
        <select
          className="rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground"
          value={selected ?? ''}
          onChange={(e) => {
            setUnsavedPreview(null);
            setSelected(e.target.value);
          }}
          disabled={views == null || views.length === 0}
          aria-label="Task view"
        >
          {(views ?? []).map((v) => (
            <option key={v.view_name} value={v.view_name}>
              {v.view_name}
              {v.valid ? '' : ' (invalid)'}
            </option>
          ))}
        </select>
        {views != null && views.length === 0 && (
          <span className="text-sm text-muted-foreground">No task views are available to your account.</span>
        )}
        {unsavedPreview != null && (
          <span className="rounded-md bg-amber-100/40 border border-amber-300/60 px-2 py-1 text-xs text-amber-700">
            Unsaved preview: {unsavedPreview}
          </span>
        )}
        <div className="relative ml-auto mr-2">
          <button
            type="button"
            onClick={() => setSettingsOpen((open) => !open)}
            aria-expanded={settingsOpen}
            aria-haspopup="menu"
            aria-label="Settings"
            title="Settings"
            className="flex h-9 w-9 items-center justify-center rounded-md border border-border text-foreground hover:bg-muted"
          >
            <Settings className="h-4 w-4" aria-hidden="true" />
          </button>
          {settingsOpen && (
            <div
              role="menu"
              className="absolute right-0 top-10 z-20 min-w-48 rounded-md border border-border bg-background shadow-lg"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setSettingsOpen(false);
                  setUnsavedPreview(null);
                  setWizardSource(null);
                  setWizardOpen(true);
                }}
                className="block w-full px-3 py-2 text-left text-sm text-foreground hover:bg-muted"
              >
                New view
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setSettingsOpen(false);
                  if (selectedView != null) {
                    setUnsavedPreview(null);
                    setWizardSource(selectedView);
                    setWizardOpen(true);
                  }
                }}
                disabled={selectedView == null}
                className="block w-full px-3 py-2 text-left text-sm text-foreground hover:bg-muted disabled:opacity-50"
              >
                Edit view
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setSettingsOpen(false);
                  setListManagerOpen(true);
                }}
                className="block w-full px-3 py-2 text-left text-sm text-foreground hover:bg-muted"
              >
                Manage lists
              </button>
            </div>
          )}
        </div>
      </div>

      {description != null && <p className="text-sm text-muted-foreground shrink-0">{description}</p>}

      {views == null && loadError == null && <p className="text-sm text-muted-foreground">Loading views…</p>}
      {selected != null && board == null && invalid == null && loadError == null && (
        <p className="text-sm text-muted-foreground">Loading board…</p>
      )}

      {invalid != null && <ValidationErrorsPanel invalid={invalid} />}

      {board != null && (
        <div className="flex-1 min-h-0">
          {board.layout === 'kanban' ? (
            <KanbanBoard board={board} onOpen={setEditingTask} onOpenRelated={openTaskById} />
          ) : board.layout === 'table' ? (
            <TableBoard board={board} onOpen={setEditingTask} onComplete={completeTask} />
          ) : (
            <ListBoard board={board} onOpen={setEditingTask} onComplete={completeTask} />
          )}
        </div>
      )}

      {listManagerOpen && (
        <ListManager
          onClose={() => setListManagerOpen(false)}
          onChanged={() => {
            loadReference();
            loadBoard();
          }}
        />
      )}

      {creatingTask && reference != null && (
        <NewTaskDialog
          reference={reference}
          onClose={() => setCreatingTask(false)}
          onCreated={() => {
            setCreatingTask(false);
            loadReference();
            loadBoard();
          }}
        />
      )}

      {wizardOpen && (
        <ViewWizard
          source={wizardSource}
          reference={reference}
          onClose={() => setWizardOpen(false)}
          onApply={(response) => {
            const data = response as BoardResponse;
            setUnsavedPreview(data.view_name);
            if (data.valid) {
              setBoard(data);
              setInvalid(null);
            } else {
              setInvalid(data);
              setBoard(null);
            }
          }}
          onSaved={(viewName) => {
            setUnsavedPreview(null);
            void refreshViews(viewName)
              .then(() => {
                if (viewName === selected) setBoardReloadKey((key) => key + 1);
              })
              .catch((err) =>
                setLoadError(`Could not reload views: ${err instanceof Error ? err.message : String(err)}`),
              );
          }}
          onDeleted={() => {
            setUnsavedPreview(null);
            const fallback = (views ?? []).find((v) => v.view_id !== wizardSource?.view_id) ?? null;
            void refreshViews(fallback != null ? fallback.view_name : undefined)
              .then(() => {
                if (fallback != null) {
                  setBoardReloadKey((key) => key + 1);
                } else {
                  setSelected(null);
                  setBoard(null);
                  setInvalid(null);
                }
              })
              .catch((err) =>
                setLoadError(`Could not reload views: ${err instanceof Error ? err.message : String(err)}`),
              );
          }}
        />
      )}

      {editingTask != null && reference != null && (
        <TaskEditDialog
          key={editingTask.id}
          task={editingTask}
          reference={reference}
          onClose={() => setEditingTask(null)}
          onSaved={() => {
            setEditingTask(null);
            loadReference();
            loadBoard();
          }}
          onNavigate={setEditingTask}
          onDeleted={() => {
            setEditingTask(null);
            loadReference();
            loadBoard();
          }}
          onBoardRefresh={loadBoard}
        />
      )}
    </div>
  );
}
