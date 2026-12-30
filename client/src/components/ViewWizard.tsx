import { useMemo, useState, type ReactNode } from 'react';

export interface ViewWizardSource {
  view_id: string;
  view_name: string;
  description: string | null;
  instructions: unknown;
  is_global: boolean;
}

interface SortEntry {
  field: string;
  direction: 'asc' | 'desc';
  nulls?: 'first' | 'last';
}

interface DateValue {
  type: 'absolute' | 'relative';
  date?: string;
  timestamp?: string;
  anchor?: 'now' | 'today';
  offset?: { amount: number; unit: 'days' | 'weeks' | 'months' };
}

interface FilterLeaf {
  field: FilterField;
  operator: string;
  value?: unknown;
  values?: string[];
}

type FilterField = 'list' | 'status' | 'priority' | 'due_date' | 'completed_timestamp' | 'notes' | 'name' | 'tag' | 'pulled_into_user';

interface FilterBranch {
  type: 'and' | 'or';
  children: FilterNode[];
}

type FilterNode = FilterBranch | FilterLeaf;

function isBranch(node: FilterNode): node is FilterBranch {
  return 'type' in node;
}

// Mask for the absolute-timestamp filter input: a bare YYYY-MM-DD is
// expanded to midnight (00:00:00) in the user's browser timezone so the
// stored value always carries the timezone designator the server requires.
function expandDateOnlyToTimestamp(input: string): string {
  const raw = input.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!m) return input;
  const [, year, month, day] = m;
  const localMidnight = new Date(Number(year), Number(month) - 1, Number(day), 0, 0, 0);
  const offsetMinutes = -localMidnight.getTimezoneOffset();
  if (offsetMinutes === 0) return `${raw}T00:00:00Z`;
  const sign = offsetMinutes > 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${raw}T00:00:00${sign}${hh}:${mm}`;
}

type Path = number[];

interface LookupItem {
  id: string;
  label: string;
}

interface FilterReference {
  lists: LookupItem[];
  statuses: LookupItem[];
  priorities: LookupItem[];
  tags: string[];
}

const FILTER_FIELDS: FilterField[] = ['list', 'status', 'priority', 'due_date', 'completed_timestamp', 'tag', 'pulled_into_user'];
const OPERATORS_BY_FIELD: Record<FilterField, string[]> = {
  list: ['in', 'not_in', 'eq', 'not_eq', 'is_null', 'is_not_null'],
  status: ['in', 'not_in', 'eq', 'not_eq', 'is_null', 'is_not_null'],
  priority: ['in', 'not_in', 'eq', 'not_eq', 'is_null', 'is_not_null'],
  due_date: ['lt', 'gt', 'is_null', 'is_not_null'],
  completed_timestamp: ['lt', 'gt', 'is_null', 'is_not_null'],
  notes: ['eq', 'not_eq'],
  name: ['eq', 'not_eq'],
  tag: ['any', 'all', 'not_any', 'not_all'],
  pulled_into_user: ['exists', 'not_exists'],
};
const OPERATOR_LABELS: Record<string, string> = {
  eq: 'is', not_eq: 'is not', in: 'is any of', not_in: 'is none of', lt: 'is before', gt: 'is after',
  is_null: 'is empty', is_not_null: 'is not empty', any: 'has any tag', all: 'has all tags',
  not_any: 'has none of these tags', not_all: 'is missing at least one tag',
  exists: 'relationship exists', not_exists: 'no relationship exists',
};
const FIELD_LABELS: Record<FilterField, string> = {
  list: 'List', status: 'Status', priority: 'Priority', due_date: 'Due date',
  completed_timestamp: 'Completed at', notes: 'Notes', name: 'Name', tag: 'Tags',
  pulled_into_user: 'Pulled into user',
};

const LAYOUT_OPTIONS = ['list', 'table', 'kanban'] as const;
const GROUP_OPTIONS = ['none', 'list', 'tag', 'priority', 'status'] as const;
const SUBTASK_OPTIONS = ['none', 'direct', 'all'] as const;
const SORT_OPTIONS = ['priority_order', 'due_date', 'name', 'completed_timestamp'] as const;

const inputClass = 'rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground';
const buttonClass = 'h-9 rounded-md px-4 text-sm font-medium disabled:opacity-50';

function defaultInstructions(): Record<string, unknown> {
  return {
    version: 1,
    layout: 'kanban',
    group: { by: 'list' },
    sort: [],
    include: { subtasks: { mode: 'none' } },
  };
}

function updateFilterNode(node: FilterNode, path: Path, updater: (child: FilterNode) => FilterNode): FilterNode {
  if (path.length === 0) return updater(node);
  if (!isBranch(node)) return node;
  const index = path[0];
  return {
    ...node,
    children: node.children.map((child: FilterNode, i: number) => i === index ? updateFilterNode(child, path.slice(1), updater) : child),
  };
}

function normalizeRelativeAnchors(node: FilterNode): FilterNode {
  if (isBranch(node)) {
    return { ...node, children: node.children.map(normalizeRelativeAnchors) };
  }
  if (node.field === 'due_date' || node.field === 'completed_timestamp') {
    const value = node.value as DateValue | undefined;
    if (value?.type === 'relative') {
      return { ...node, value: { ...value, anchor: 'today' } };
    }
  }
  return node;
}

function defaultOperatorForField(field: FilterField): string {
  if (field === 'notes' || field === 'name') return 'eq';
  if (field === 'due_date' || field === 'completed_timestamp') return 'lt';
  if (field === 'tag') return 'any';
  if (field === 'pulled_into_user') return 'exists';
  return 'in';
}

function removeFilterAt(node: FilterNode, path: Path): FilterNode | null {
  if (path.length === 0) return null;
  if (!isBranch(node)) return node;
  const index = path[0];
  const children = node.children
    .map((child: FilterNode, i: number) => i === index ? removeFilterAt(child, path.slice(1)) : child)
    .filter((child): child is FilterNode => child != null);
  return children.length === 0 ? null : { ...node, children };
}

function normalizeLeaf(_previous: FilterLeaf, field: FilterField, operator: string): FilterLeaf {
  if (field === 'tag') return { field, operator, values: [] };
  if (field === 'pulled_into_user') return { field, operator };
  if (operator === 'is_null' || operator === 'is_not_null') return { field, operator };
  if (operator === 'in' || operator === 'not_in') return { field, operator, values: [] };
  if (field === 'due_date') return { field, operator, value: { type: 'absolute', date: new Date().toISOString().slice(0, 10) } };
  if (field === 'completed_timestamp') return { field, operator, value: { type: 'absolute', timestamp: new Date().toISOString() } };
  if (field === 'list' || field === 'status' || field === 'priority') return { field, operator, value: '' };
  return { field, operator, value: '' };
}

function TagMultiSelect({
  value,
  availableTags,
  onChange,
}: {
  value: string[];
  availableTags: string[];
  onChange: (tags: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [newTag, setNewTag] = useState('');
  const tags = [...new Set([...availableTags, ...value])].sort();

  const toggle = (tag: string) => {
    onChange(value.includes(tag) ? value.filter((t) => t !== tag) : [...value, tag]);
  };

  const addNew = () => {
    const tag = newTag.trim();
    if (tag === '') return;
    if (!value.includes(tag)) onChange([...value, tag]);
    setNewTag('');
  };

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-9 w-full flex-wrap items-center gap-1 rounded-md border border-input bg-background px-2 py-1.5 text-left text-sm hover:bg-muted/50"
      >
        {value.length === 0 ? (
          <span className="px-1 text-muted-foreground">Select tags…</span>
        ) : (
          value.map((tag) => (
            <span key={tag} className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs">
              {tag}
              <span
                role="button"
                aria-label={`Remove ${tag}`}
                onClick={(e) => {
                  e.stopPropagation();
                  toggle(tag);
                }}
                className="cursor-pointer px-0.5 text-muted-foreground hover:text-foreground"
              >
                ×
              </span>
            </span>
          ))
        )}
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div className="absolute z-20 mt-1 max-h-60 w-full overflow-y-auto rounded-md border border-border bg-background p-1 shadow-md">
            <div className="mb-1 flex items-center gap-1 border-b border-border p-1">
              <input
                value={newTag}
                onChange={(e) => setNewTag(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addNew();
                  }
                }}
                placeholder="New tag…"
                className="h-7 flex-1 rounded border border-input bg-background px-2 text-xs"
              />
              <button
                type="button"
                onClick={addNew}
                disabled={newTag.trim() === ''}
                className="h-7 shrink-0 rounded-md bg-primary px-2 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                Add
              </button>
            </div>
            {tags.map((tag) => (
              <label
                key={tag}
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted/50"
              >
                <input
                  type="checkbox"
                  checked={value.includes(tag)}
                  onChange={() => toggle(tag)}
                />
                {tag}
              </label>
            ))}
            {tags.length === 0 && (
              <p className="px-2 py-1.5 text-xs text-muted-foreground">
                No tags exist yet — type one above to create the first.
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export function ViewWizard({
  source,
  reference,
  onClose,
  onApply,
  onSaved,
  onDeleted,
}: {
  source: ViewWizardSource | null;
  reference: FilterReference | null;
  onClose: () => void;
  onApply: (response: unknown) => void;
  onSaved: (viewName: string) => void;
  onDeleted: () => void;
}) {
  const original = source?.instructions;
  const originalObject =
    typeof original === 'object' && original !== null && !Array.isArray(original)
      ? original as Record<string, unknown>
      : defaultInstructions();

  const [step, setStep] = useState(1);
  const [viewName, setViewName] = useState(
    source?.is_global ? `${source.view_name} (my copy)` : source?.view_name ?? '',
  );
  const [description, setDescription] = useState(source?.description ?? '');
  const [layout, setLayout] = useState<string>(String(originalObject.layout ?? 'kanban'));
  const [groupBy, setGroupBy] = useState(
    String((originalObject.group as Record<string, unknown> | undefined)?.by ?? 'list'),
  );
  const [subtaskMode, setSubtaskMode] = useState(
    String(((originalObject.include as Record<string, unknown> | undefined)?.subtasks as Record<string, unknown> | undefined)?.mode ?? 'none'),
  );
  const [sort, setSort] = useState<SortEntry[]>(
    Array.isArray(originalObject.sort) ? originalObject.sort as SortEntry[] : [],
  );
  const initialFilter = originalObject.filter;
  const [filterRoot, setFilterRoot] = useState<FilterNode | null>(
    initialFilter !== undefined && initialFilter !== null &&
      typeof initialFilter === 'object' && !Array.isArray(initialFilter) &&
      Object.keys(initialFilter as Record<string, unknown>).length > 0
      ? structuredClone(initialFilter) as FilterNode
      : null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [validationErrors, setValidationErrors] = useState<{ path: string; message: string }[]>([]);

  const instructions = useMemo(() => {
    const filter = filterRoot;
    return {
      version: 1,
      layout,
      group: { by: groupBy },
      sort: sort.map((entry) => {
        const out: Record<string, unknown> = { field: entry.field, direction: entry.direction };
        if (entry.nulls) out.nulls = entry.nulls;
        return out;
      }),
      include: { subtasks: { mode: subtaskMode } },
      ...(filter == null ? {} : { filter: normalizeRelativeAnchors(filter) }),
    };
  }, [layout, groupBy, sort, subtaskMode, filterRoot]);

  const handleResponse = async (response: Response): Promise<{ status: number; body: unknown }> => {
    const text = await response.text();
    let body: unknown = null;
    try {
      body = text === '' ? null : JSON.parse(text);
    } catch {
      body = { error: text };
    }
    return { status: response.status, body };
  };

  const applyWithoutSaving = async () => {
    setBusy(true);
    setError(null);
    setValidationErrors([]);
    try {
      const { status, body } = await handleResponse(
        await fetch('/api/views/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ view_name: viewName || 'Unsaved view', description, instructions }),
        }),
      );
      if (status >= 400) {
        const record = body as Record<string, unknown>;
        if (Array.isArray(record.errors)) setValidationErrors(record.errors as { path: string; message: string }[]);
        setError(String(record.error ?? `Preview failed with HTTP ${status}.`));
        return;
      }
      onApply(body);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    setValidationErrors([]);
    try {
      const canUpdateOwn = source != null && !source.is_global;
      const { status, body } = await handleResponse(
        await fetch(canUpdateOwn ? `/api/views/${source!.view_id}` : '/api/views', {
          method: canUpdateOwn ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ view_name: viewName, description, instructions }),
        }),
      );
      if (status >= 400) {
        const record = body as Record<string, unknown>;
        if (Array.isArray(record.errors)) setValidationErrors(record.errors as { path: string; message: string }[]);
        setError(String(record.error ?? `Save failed with HTTP ${status}.`));
        return;
      }
      onSaved(viewName);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  // Saves the current wizard state as a NEW private view instead of updating
  // the loaded one — the "tweak, then save as another view" flow. When the
  // name field still matches the loaded view's name, it gets the copy suffix
  // (the same "(my copy)" convention the wizard prefills for global views),
  // with any existing copy suffix stripped first so suffixes never stack.
  // An edited name is kept exactly as typed. view_name caps at 70 characters.
  const saveAsCopy = async () => {
    let name = viewName.trim();
    if (source != null && name === source.view_name.trim()) {
      const base = source.view_name.replace(/\s*\((my copy|Copy)\)$/i, '').trimEnd();
      name = `${base.slice(0, 70 - ' (my copy)'.length).trimEnd()} (my copy)`;
    }
    if (name === '') {
      setError('View name is required.');
      return;
    }
    setBusy(true);
    setError(null);
    setValidationErrors([]);
    try {
      const { status, body } = await handleResponse(
        await fetch('/api/views', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ view_name: name, description, instructions }),
        }),
      );
      if (status >= 400) {
        const record = body as Record<string, unknown>;
        if (Array.isArray(record.errors)) setValidationErrors(record.errors as { path: string; message: string }[]);
        setError(String(record.error ?? `Save failed with HTTP ${status}.`));
        return;
      }
      onSaved(name);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  // Deletes the currently-loaded private view after an explicit confirm.
  // Global views (and brand-new unsaved views) never show the Delete button.
  const removeView = async () => {
    if (source == null || source.is_global) return;
    const confirmed = window.confirm(
      `Delete the view “${source.view_name}”? The saved view will be removed for your account.`,
    );
    if (!confirmed) return;
    setBusy(true);
    setError(null);
    setValidationErrors([]);
    try {
      const { status, body } = await handleResponse(
        await fetch(`/api/views/${encodeURIComponent(source.view_id)}`, { method: 'DELETE' }),
      );
      if (status >= 400) {
        const record = body as Record<string, unknown>;
        setError(String(record.error ?? `Delete failed with HTTP ${status}.`));
        return;
      }
      onDeleted();
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const lookupFor = (field: FilterField): LookupItem[] =>
    field === 'list' ? (reference?.lists ?? [])
    : field === 'status' ? (reference?.statuses ?? [])
    : field === 'priority' ? (reference?.priorities ?? [])
    : [];

  const defaultLeaf = (field: FilterField = 'list', operator = 'in'): FilterLeaf =>
    normalizeLeaf({ field, operator }, field, operator);

  const setValue = (path: Path, updater: (node: FilterNode) => FilterNode) =>
    setFilterRoot((root) => root == null ? root : updateFilterNode(root, path, updater));

  const patchLeaf = (path: Path, patch: Partial<FilterLeaf>) =>
    setValue(path, (node): FilterNode => {
      if (isBranch(node)) return node;
      const next: FilterLeaf = { ...node, ...patch };
      // A leaf carries exactly one value envelope (value, values, or neither).
      // Drop the stale envelope so operator changes cannot serialize both.
      if ('value' in patch) delete next.values;
      if ('values' in patch) delete next.value;
      if (!('value' in patch) && !('values' in patch) && ('field' in patch || 'operator' in patch)) {
        delete next.value;
        delete next.values;
      }
      return next;
    });

  const addChild = (path: Path, node: FilterNode) =>
    setValue(path, (branch): FilterNode => isBranch(branch) ? { ...branch, children: [...branch.children, node] } : branch);

  const addRoot = (node: FilterNode) =>
    setFilterRoot((root) => root == null ? node : { type: 'and', children: [root, node] });

  const addRootGroup = (type: 'and' | 'or') =>
    setFilterRoot((root) => root == null
      ? { type, children: [defaultLeaf()] }
      : { type, children: [root, defaultLeaf()] });

  const setBranchType = (path: Path, type: 'and' | 'or') =>
    setValue(path, (node): FilterNode => isBranch(node) ? { ...node, type } : node);

  const removeNode = (path: Path) =>
    setFilterRoot((root) => root == null ? null : removeFilterAt(root, path));

  const renderDateValue = (leaf: FilterLeaf, path: Path) => {
    const value = leaf.value as DateValue;
    const kind = leaf.field === 'completed_timestamp' ? 'timestamp' : 'date';
    return (
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="flex flex-col gap-1">
          Value type
          <select
            className={inputClass}
            value={value?.type ?? 'absolute'}
            onChange={(e) => patchLeaf(path, { value: e.target.value === 'absolute'
              ? (kind === 'timestamp' ? { type: 'absolute', timestamp: new Date().toISOString() } : { type: 'absolute', date: new Date().toISOString().slice(0, 10) })
              : { type: 'relative', anchor: 'today', offset: { amount: 0, unit: 'days' } }, operator: leaf.operator, field: leaf.field })}
          >
            <option value="absolute">Absolute</option><option value="relative">Relative</option>
          </select>
        </label>
        {value?.type === 'relative' ? (
          <div className="grid gap-2 grid-cols-2">
            <label className="flex flex-col gap-1">Offset
              <input
                type="number"
                step={1}
                className={inputClass}
                defaultValue={String(value.offset?.amount ?? 0)}
                onBlur={(e) => {
                  const parsed = e.target.value === '' ? 0 : Number(e.target.value);
                  const amount = Number.isNaN(parsed) ? 0 : parsed;
                  patchLeaf(path, {
                    value: {
                      ...value,
                      anchor: 'today',
                      offset: { amount, unit: value.offset?.unit ?? 'days' },
                    },
                    operator: leaf.operator,
                    field: leaf.field,
                  });
                }}
              />
            </label>
            <label className="flex flex-col gap-1">Unit
              <select
                className={inputClass}
                value={value.offset?.unit ?? 'days'}
                onChange={(e) => patchLeaf(path, {
                  value: {
                    ...value,
                    anchor: 'today',
                    offset: {
                      amount: value.offset?.amount ?? 0,
                      unit: e.target.value as 'days' | 'weeks' | 'months',
                    },
                  },
                  operator: leaf.operator,
                  field: leaf.field,
                })}
              >
                <option value="days">Days</option>
                <option value="weeks">Weeks</option>
                <option value="months">Months</option>
              </select>
            </label>
          </div>
        ) : kind === 'timestamp' ? (
          <label className="flex flex-col gap-1">ISO timestamp (with timezone)
            <input
              className={inputClass}
              value={value.timestamp ?? ''}
              placeholder="2026-12-31 or 2026-12-31T23:59:00Z"
              onChange={(e) => patchLeaf(path, { value: { type: 'absolute', timestamp: e.target.value }, operator: leaf.operator, field: leaf.field })}
              onBlur={(e) => {
                const masked = expandDateOnlyToTimestamp(e.target.value);
                if (masked !== e.target.value) {
                  patchLeaf(path, { value: { type: 'absolute', timestamp: masked }, operator: leaf.operator, field: leaf.field });
                }
              }}
            />
            <span className="text-xs text-muted-foreground">Enter just a date and the time fills in as 00:00:00 in your time zone.</span>
          </label>
        ) : (
          <label className="flex flex-col gap-1">Date
            <input type="date" className={inputClass} value={value.date ?? ''} onChange={(e) => patchLeaf(path, { value: { type: 'absolute', date: e.target.value }, operator: leaf.operator, field: leaf.field })} />
          </label>
        )}
      </div>
    );
  };

  const renderLeaf = (leaf: FilterLeaf, path: Path): ReactNode => {
    const options = lookupFor(leaf.field);
    const scalar = ['eq', 'not_eq', 'lt', 'gt'].includes(leaf.operator);
    const arrayOp = ['in', 'not_in', 'any', 'all', 'not_any', 'not_all'].includes(leaf.operator);
    const optionalArray = leaf.operator === 'exists' || leaf.operator === 'not_exists';
    return (
      <div key={path.join('-')} className="rounded-md border border-border bg-background/60 p-3">
        <div className="flex flex-wrap gap-2">
          <select
            className={inputClass}
            value={leaf.field}
            onChange={(e) => patchLeaf(path, normalizeLeaf(leaf, e.target.value as FilterField, defaultOperatorForField(e.target.value as FilterField)))}
          >
            {FILTER_FIELDS.map((field) => <option key={field} value={field}>{FIELD_LABELS[field]}</option>)}
          </select>
          <select
            className={inputClass}
            value={leaf.operator}
            onChange={(e) => patchLeaf(path, normalizeLeaf(leaf, leaf.field, e.target.value))}
          >
            {OPERATORS_BY_FIELD[leaf.field].map((op) => <option key={op} value={op}>{OPERATOR_LABELS[op] ?? op}</option>)}
          </select>
          <button type="button" className="text-xs text-destructive" onClick={() => removeNode(path)}>Remove</button>
        </div>
        {scalar && leaf.field === 'due_date' || scalar && leaf.field === 'completed_timestamp' ? renderDateValue(leaf, path)
          : scalar && leaf.field === 'notes' || scalar && leaf.field === 'name' ? (
            <input className={`${inputClass} mt-2`} value={String(leaf.value ?? '')} onChange={(e) => patchLeaf(path, { value: e.target.value })} placeholder="Text" />
          ) : scalar && options.length > 0 ? (
            <select className={`${inputClass} mt-2`} value={String(leaf.value ?? '')} onChange={(e) => patchLeaf(path, { value: e.target.value })}>
              <option value="">Select…</option>
              {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
            </select>
          ) : scalar ? (
            <input className={`${inputClass} mt-2`} value={String(leaf.value ?? '')} onChange={(e) => patchLeaf(path, { value: e.target.value })} placeholder="UUID" />
          ) : arrayOp && leaf.field === 'tag' ? (
            <div className="mt-2">
              <label className="text-xs text-muted-foreground">Tags</label>
              <TagMultiSelect
                value={leaf.values ?? []}
                availableTags={reference?.tags ?? []}
                onChange={(values) => patchLeaf(path, { values })}
              />
            </div>
          ) : arrayOp && options.length > 0 ? (
            <select multiple className={`${inputClass} mt-2 min-h-[90px]`} value={leaf.values ?? []} onChange={(e) => patchLeaf(path, { values: Array.from(e.target.selectedOptions).map((o) => o.value) })}>
              {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
            </select>
          ) : arrayOp ? (
            <input className={`${inputClass} mt-2`} value={(leaf.values ?? []).join(', ')} onChange={(e) => patchLeaf(path, { values: e.target.value.split(',').map((v) => v.trim()).filter((v) => v !== '') })} placeholder="Comma-separated UUIDs" />
          ) : optionalArray ? (
            <div className="mt-2">
              <label className="flex items-center gap-2 text-xs">
                <input type="checkbox" checked={'values' in leaf} onChange={(e) => patchLeaf(path, e.target.checked ? { values: [''] } : normalizeLeaf(leaf, leaf.field, leaf.operator))} />
                Restrict to destination task IDs
              </label>
              {'values' in leaf && (
                <input className={inputClass} value={(leaf.values ?? []).join(', ')} onChange={(e) => patchLeaf(path, { values: e.target.value.split(',').map((v) => v.trim()).filter((v) => v !== '') })} placeholder="Comma-separated destination UUIDs" />
              )}
            </div>
          ) : null}
      </div>
    );
  };

  const renderNode = (node: FilterNode, path: Path): ReactNode =>
    !isBranch(node)
      ? renderLeaf(node, path)
      : (
        <div key={path.join('-')} className="rounded-md border border-primary/30 bg-primary/5 p-3">
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <select className={inputClass} value={node.type} onChange={(e) => setBranchType(path, e.target.value as 'and' | 'or')}>
              <option value="and">AND — all conditions</option><option value="or">OR — any condition</option>
            </select>
            <button type="button" className="text-xs text-primary" onClick={() => addChild(path, defaultLeaf())}>+ Condition</button>
            <button type="button" className="text-xs text-primary" onClick={() => addChild(path, { type: 'and', children: [defaultLeaf()] })}>+ AND group</button>
            <button type="button" className="text-xs text-primary" onClick={() => addChild(path, { type: 'or', children: [defaultLeaf()] })}>+ OR group</button>
            <button type="button" className="text-xs text-destructive" onClick={() => removeNode(path)}>Remove group</button>
          </div>
          <div className="flex flex-col gap-2 pl-3">{node.children.map((child: FilterNode, i: number) => renderNode(child, [...path, i]))}</div>
        </div>
      );

  const steps = ['View details', 'Layout & sorting', 'Filters'];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="flex max-h-[90dvh] w-full max-w-3xl flex-col overflow-hidden rounded-lg border border-border bg-card shadow-xl">
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <div>
            <h2 className="text-base font-semibold">View wizard</h2>
            <p className="text-xs text-muted-foreground">
              {source == null
                ? 'Create a view'
                : source.is_global
                  ? `Edit “${source.view_name}” as a private copy`
                  : `Edit “${source.view_name}”`}
            </p>
          </div>
          <button type="button" onClick={onClose} className="text-sm text-muted-foreground hover:text-foreground">Close</button>
        </div>

        <div className="flex gap-2 border-b border-border px-5 py-3">
          {steps.map((label, index) => (
            <button
              key={label}
              type="button"
              onClick={() => setStep(index + 1)}
              className={`rounded-md px-3 py-1.5 text-xs ${step === index + 1 ? 'bg-primary text-primary-foreground' : 'bg-muted text-foreground'}`}
            >
              {index + 1}. {label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 text-sm">
          {step === 1 && (
            <div className="flex flex-col gap-3">
              <label className="flex flex-col gap-1">
                View name
                <input className={inputClass} value={viewName} onChange={(e) => setViewName(e.target.value)} />
              </label>
              <label className="flex flex-col gap-1">
                Description
                <input className={inputClass} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional description" />
              </label>
              {source?.is_global && (
                <p className="text-xs text-muted-foreground">Global views are never changed. Save will create a private copy assigned to you.</p>
              )}
            </div>
          )}

          {step === 2 && (
            <div className="flex flex-col gap-4">
              <div className="grid gap-3 sm:grid-cols-3">
                <label className="flex flex-col gap-1">
                  Layout
                  <select className={inputClass} value={layout} onChange={(e) => setLayout(e.target.value)}>
                    {LAYOUT_OPTIONS.map((option) => <option key={option} value={option}>{option}</option>)}
                  </select>
                </label>
                <label className="flex flex-col gap-1">
                  Group by
                  <select className={inputClass} value={groupBy} onChange={(e) => setGroupBy(e.target.value)}>
                    {GROUP_OPTIONS.map((option) => <option key={option} value={option}>{option}</option>)}
                  </select>
                </label>
                <label className="flex flex-col gap-1">
                  Subtasks
                  <select className={inputClass} value={subtaskMode} onChange={(e) => setSubtaskMode(e.target.value)}>
                    {SUBTASK_OPTIONS.map((option) => <option key={option} value={option}>{option}</option>)}
                  </select>
                </label>
              </div>
              <div>
                <div className="mb-2 flex items-center justify-between">
                  <span className="font-medium">Sort order</span>
                  <button type="button" className="text-xs text-primary" onClick={() => setSort([...sort, { field: 'priority_order', direction: 'desc' }])}>Add sort</button>
                </div>
                {sort.length === 0 && <p className="text-xs text-muted-foreground">No explicit sort fields.</p>}
                {sort.map((entry, index) => (
                  <div key={index} className="mb-2 flex flex-wrap items-center gap-2">
                    <select
                      className={inputClass}
                      value={entry.field}
                      onChange={(e) => setSort(sort.map((s, i) => i === index ? { ...s, field: e.target.value } : s))}
                    >
                      {SORT_OPTIONS.map((option) => <option key={option} value={option}>{option}</option>)}
                    </select>
                    <select
                      className={inputClass}
                      value={entry.direction}
                      onChange={(e) => setSort(sort.map((s, i) => i === index ? { ...s, direction: e.target.value as 'asc' | 'desc' } : s))}
                    >
                      <option value="asc">asc</option><option value="desc">desc</option>
                    </select>
                    <select
                      className={inputClass}
                      value={entry.nulls ?? ''}
                      onChange={(e) => setSort(sort.map((s, i) => i === index ? { ...s, nulls: e.target.value === '' ? undefined : e.target.value as 'first' | 'last' } : s))}
                    >
                      <option value="">Default nulls</option><option value="first">Nulls first</option><option value="last">Nulls last</option>
                    </select>
                    <button type="button" onClick={() => setSort(sort.filter((_, i) => i !== index))} className="text-xs text-destructive">Remove</button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap gap-2">
                <button type="button" className="text-xs text-primary" onClick={() => addRoot(defaultLeaf())}>+ Condition</button>
                <button type="button" className="text-xs text-primary" onClick={() => addRootGroup('and')}>+ AND group</button>
                <button type="button" className="text-xs text-primary" onClick={() => addRootGroup('or')}>+ OR group</button>
                {filterRoot == null && <p className="text-xs text-muted-foreground">No filter — all tasks are included.</p>}
              </div>
              {filterRoot != null && renderNode(filterRoot, [])}
              <details>
                <summary className="cursor-pointer text-xs text-muted-foreground">Preview generated instructions</summary>
                <pre className="max-h-52 overflow-auto rounded-md bg-muted p-3 text-xs">{JSON.stringify(instructions, null, 2)}</pre>
              </details>
            </div>
          )}

          {error != null && <p className="mt-3 rounded-md bg-destructive/10 p-2 text-destructive">{error}</p>}
          {validationErrors.length > 0 && (
            <ul className="mt-2 space-y-1">
              {validationErrors.map((e, index) => (
                <li key={index} className="text-xs text-destructive"><code>{e.path}</code> — {e.message}</li>
              ))}
            </ul>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-5 py-4">
          <div className="flex gap-2">
            <button type="button" className={`${buttonClass} border border-border text-foreground hover:bg-muted`} disabled={step === 1} onClick={() => setStep(step - 1)}>Back</button>
            <button type="button" className={`${buttonClass} border border-border text-foreground hover:bg-muted`} disabled={step === 3} onClick={() => setStep(step + 1)}>Next</button>
            {source != null && !source.is_global && (
              <button
                type="button"
                className={`${buttonClass} border border-destructive/40 text-destructive hover:bg-destructive/10`}
                disabled={busy}
                onClick={removeView}
              >
                Delete
              </button>
            )}
          </div>
          <div className="flex gap-2">
            <button type="button" className={`${buttonClass} border border-border text-foreground hover:bg-muted`} disabled={busy} onClick={applyWithoutSaving}>Apply without saving</button>
            {source != null && (
              <button type="button" className={`${buttonClass} border border-border text-foreground hover:bg-muted`} disabled={busy} onClick={saveAsCopy}>Save as copy</button>
            )}
            <button type="button" className={`${buttonClass} bg-primary text-primary-foreground hover:bg-primary/90`} disabled={busy || viewName.trim() === ''} onClick={save}>Save</button>
          </div>
        </div>
      </div>
    </div>
  );
}
