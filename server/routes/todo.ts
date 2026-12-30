// Task board data-access routes for the super-todo app.
//
// Implements the "Task View Filter Specification — version 1"
// (/Workspace/Users/ben@concordbusinessservicesllc.com/Task View Filter
// Specification.md):
//
//  * task_view_configs.instructions documents are validated STRICTLY —
//    unknown versions, unsupported fields/operators, and malformed value
//    envelopes are rejected with a structured JSON-path error rather than
//    ignored. A view that fails validation renders a validation-error panel,
//    never a silently-wrong board.
//  * The filter tree compiles recursively into fully parameterized SQL
//    predicates — every recursive call is parenthesized so AND/OR precedence
//    is preserved — and every UUID / tag / text / date / timestamp is bound
//    as a parameter, never interpolated into SQL text.
//  * Relational leaves (tag, pulled_into_user) compile to correlated
//    EXISTS / NOT EXISTS predicates. task_tags / task_relationships are never
//    joined into the base task relation, so many-to-many relations cannot
//    duplicate tasks.
//  * Relative date/timestamp anchors resolve ONCE per evaluation, in the
//    explicitly configured timezone below (spec §4.3). For date fields
//    (due_date), the anchor's local calendar date in that timezone is used.
//  * Subtask inclusion runs AFTER filtering; added descendants are not
//    required to satisfy the filter (spec §7). Grouping and sorting are
//    presentation steps applied to the final task set (spec §6).
//
// Physical schema notes (resolved & documented per spec §2):
//  * The spec's logical `task_tags` maps to user_task_tags (tag varchar),
//    keyed to user_tasks.id — tags attach to a user's assignment of a task.
//    A task passes a tag test through the VIEWER's own user_tasks row.
//  * Logical field `pulled_into_user` maps to task_relationships rows with
//    relation_type = 'pulled_into_user': source_task_id is the task being
//    tested, and target_task_id is the destination (through which the
//    destination user/task is identified); optional `values` restrict
//    destinations. The spec leaves this projection to the implementation —
//    this is the documented resolution.
//  * Subtask direction: a `subtask_of` row identifies the CHILD through
//    source_task_id and its PARENT through target_task_id.
//  * `priority_order` maps to task_priority.sort, not the priority label.
//  * `created_at` is intentionally NOT in the allowlist (spec §2) — the
//    tasks table has no creation timestamp in the logical model.
//
// Board population: tasks come from user_tasks rows for the signed-in user
// (users.email matched against x-forwarded-email).
//
// Auth & token handling: the Databricks Apps platform authenticates every
// request (OAuth) before it reaches this server — the current user is
// surfaced via the x-forwarded-email header. Lakebase credentials are
// minted and refreshed automatically by the AppKit lakebase() plugin.

import type { Application, Request, Response } from 'express';

interface AppKitWithLakebase {
  lakebase: {
    query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  };
  server: {
    extend(fn: (app: Application) => void): void;
  };
}

// ---------------------------------------------------------------------------
// Configured local timezone for relative anchors (spec §4.3: "the configured
// timezone must be explicit"). Override with the VIEW_TIMEZONE env var.
const VIEW_TIMEZONE = process.env.VIEW_TIMEZONE ?? 'America/Chicago';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const RELATIONSHIP_TYPES = ['subtask_of', 'parent_of', 'related_to', 'blocks', 'blocked_by'];
const RELATIONSHIP_REVERSALS: Record<string, string> = {
  subtask_of: 'parent_of',
  parent_of: 'subtask_of',
  related_to: 'related_to',
  blocks: 'blocked_by',
  blocked_by: 'blocks',
};

// --- Validation -------------------------------------------------------------

export interface ValidationError {
  path: string;
  message: string;
}

const LAYOUTS = ['list', 'table', 'kanban'];
const GROUP_BYS = ['none', 'list', 'tag', 'priority', 'status'];
const SUBTASK_MODES = ['none', 'direct', 'all'];
const SORT_FIELDS = ['priority_order', 'due_date', 'name', 'completed_timestamp'];

// Allowed field/operator combinations (spec §3.4).
const OPERATORS_BY_FIELD: Record<string, readonly string[]> = {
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
const VALUE_OPERATORS = ['eq', 'not_eq', 'lt', 'gt'];
const VALUES_OPERATORS = ['in', 'not_in', 'any', 'all', 'not_any', 'not_all'];

export interface NormalizedView {
  layout: 'list' | 'table' | 'kanban';
  groupBy: string;
  sort: { field: string; direction: 'asc' | 'desc'; nulls?: 'first' | 'last' }[];
  subtaskMode: 'none' | 'direct' | 'all';
  filter: unknown;
}

export function validateInstructions(doc: unknown): { errors: ValidationError[]; view: NormalizedView | null } {
  const errors: ValidationError[] = [];
  const err = (path: string, message: string) => errors.push({ path, message });

  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    return { errors: [{ path: '$', message: 'instructions must be a JSON object' }], view: null };
  }
  const d = doc as Record<string, unknown>;

  if (d.version !== 1) {
    err('version', `unsupported version ${JSON.stringify(d.version) ?? 'null'} — expected 1`);
  }

  const layout = d.layout;
  if (typeof layout !== 'string' || !LAYOUTS.includes(layout)) {
    err('layout', `layout must be one of ${LAYOUTS.join(', ')}`);
  }

  const group = d.group;
  let groupBy = 'none';
  if (typeof group !== 'object' || group === null || Array.isArray(group)) {
    err('group', 'group must be an object like { "by": "list" }');
  } else {
    const by = (group as Record<string, unknown>).by;
    if (typeof by !== 'string' || !GROUP_BYS.includes(by)) {
      err('group.by', `group.by must be one of ${GROUP_BYS.join(', ')}`);
    } else {
      groupBy = by;
    }
  }

  const sort: NormalizedView['sort'] = [];
  if (d.sort !== undefined) {
    if (!Array.isArray(d.sort)) {
      err('sort', 'sort must be an array');
    } else {
      d.sort.forEach((entry, i) => {
        const p = `sort[${i}]`;
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
          err(p, 'sort entry must be an object');
          return;
        }
        const e = entry as Record<string, unknown>;
        if (typeof e.field !== 'string' || !SORT_FIELDS.includes(e.field)) {
          err(`${p}.field`, `sort field must be one of ${SORT_FIELDS.join(', ')}`);
        }
        if (e.direction !== 'asc' && e.direction !== 'desc') {
          err(`${p}.direction`, 'sort direction must be asc or desc');
        }
        if (e.nulls !== undefined && e.nulls !== 'first' && e.nulls !== 'last') {
          err(`${p}.nulls`, 'sort nulls must be first or last');
        }
        if (
          typeof e.field === 'string' &&
          SORT_FIELDS.includes(e.field) &&
          (e.direction === 'asc' || e.direction === 'desc')
        ) {
          sort.push({
            field: e.field,
            direction: e.direction,
            nulls: e.nulls === 'first' || e.nulls === 'last' ? e.nulls : undefined,
          });
        }
      });
    }
  }

  let subtaskMode: NormalizedView['subtaskMode'] = 'none';
  const include = d.include;
  if (include !== undefined) {
    if (typeof include !== 'object' || include === null || Array.isArray(include)) {
      err('include', 'include must be an object');
    } else {
      const st = (include as Record<string, unknown>).subtasks;
      if (st !== undefined) {
        if (typeof st !== 'object' || st === null || Array.isArray(st)) {
          err('include.subtasks', 'include.subtasks must be an object like { "mode": "none" }');
        } else {
          const mode = (st as Record<string, unknown>).mode;
          if (mode === undefined) {
            // omitted — default none
          } else if (mode === 'none' || mode === 'direct' || mode === 'all') {
            subtaskMode = mode;
          } else {
            err('include.subtasks.mode', `subtask mode must be one of ${SUBTASK_MODES.join(', ')}`);
          }
        }
      }
    }
  }

  let filter: unknown = undefined;
  if (d.filter !== undefined) {
    const f = d.filter;
    if (typeof f !== 'object' || f === null || Array.isArray(f)) {
      err('filter', 'filter must be an object (a branch or a leaf)');
    } else if (Object.keys(f).length > 0) {
      validateNode(f, 'filter', err);
      filter = f;
    }
  }

  if (errors.length > 0) return { errors, view: null };
  return {
    errors: [],
    view: {
      layout: layout as NormalizedView['layout'],
      groupBy,
      sort,
      subtaskMode,
      filter,
    },
  };
}

function validateNode(node: unknown, path: string, err: (p: string, m: string) => void): void {
  if (typeof node !== 'object' || node === null || Array.isArray(node)) {
    err(path, 'filter node must be an object');
    return;
  }
  const n = node as Record<string, unknown>;

  if (n.type !== undefined) {
    if (n.type !== 'and' && n.type !== 'or') {
      err(`${path}.type`, 'filter branch type must be "and" or "or"');
      return;
    }
    if (!Array.isArray(n.children) || n.children.length === 0) {
      err(`${path}.children`, 'branch children must be a non-empty array');
      return;
    }
    n.children.forEach((child, i) => validateNode(child, `${path}.children[${i}]`, err));
    return;
  }

  // Leaf node.
  const field = n.field;
  if (typeof field !== 'string' || !(field in OPERATORS_BY_FIELD)) {
    err(`${path}.field`, `unsupported field ${JSON.stringify(field)}`);
    return;
  }
  const allowed = OPERATORS_BY_FIELD[field];
  const op = n.operator;
  if (typeof op !== 'string' || !allowed.includes(op)) {
    err(
      `${path}.operator`,
      `operator must be one of ${allowed.join(', ')} for field "${field}"`,
    );
    return;
  }

  const hasValue = 'value' in n;
  const hasValues = 'values' in n;

  if (VALUE_OPERATORS.includes(op)) {
    if (!hasValue) err(`${path}.value`, `operator "${op}" requires value`);
    if (hasValues) err(`${path}.values`, `operator "${op}" must not supply values`);
  } else if (VALUES_OPERATORS.includes(op)) {
    if (!hasValues) err(`${path}.values`, `operator "${op}" requires values`);
    if (hasValue) err(`${path}.value`, `operator "${op}" must not supply value`);
  } else if (op === 'is_null' || op === 'is_not_null') {
    if (hasValue) err(`${path}.value`, `operator "${op}" takes no value`);
    if (hasValues) err(`${path}.values`, `operator "${op}" takes no values`);
  } else {
    // exists / not_exists: `values` is optional and restricts destinations.
    if (hasValue) err(`${path}.value`, `operator "${op}" takes no value (optional values only)`);
  }

  if (hasValue && !validScalarValue(field, n.value)) {
    err(`${path}.value`, scalarValueMessage(field));
  }

  if (hasValues) {
    if (!Array.isArray(n.values) || n.values.length === 0) {
      err(`${path}.values`, 'values must be a non-empty array');
    } else {
      n.values.forEach((v, i) => {
        if (field === 'pulled_into_user') {
          if (typeof v !== 'string' || !UUID_RE.test(v)) {
            err(`${path}.values[${i}]`, 'pulled_into_user destination must be a UUID string');
          }
        } else if (!validScalarValue(field, v)) {
          err(`${path}.values[${i}]`, scalarValueMessage(field));
        }
      });
    }
  }
}

function validScalarValue(field: string, value: unknown): boolean {
  switch (field) {
    case 'list':
    case 'status':
    case 'priority':
      return typeof value === 'string' && UUID_RE.test(value);
    case 'notes':
    case 'name':
    case 'tag':
      return typeof value === 'string';
    case 'due_date':
      return isDateValue(value);
    case 'completed_timestamp':
      return isTimestampValue(value);
    default:
      return false;
  }
}

function scalarValueMessage(field: string): string {
  switch (field) {
    case 'list':
    case 'status':
    case 'priority':
      return 'value must be a UUID string';
    case 'notes':
    case 'name':
      return 'value must be a text string';
    case 'tag':
      return 'value must be a tag name string';
    case 'due_date':
      return 'value must be {type:"absolute",date:"YYYY-MM-DD"} or {type:"relative",anchor,offset}';
    case 'completed_timestamp':
      return 'value must be {type:"absolute",timestamp:"ISO-8601 with timezone"} or {type:"relative",anchor,offset}';
    default:
      return 'invalid value';
  }
}

function isDateValue(v: unknown): boolean {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  if (o.type === 'absolute') {
    return (
      typeof o.date === 'string' && DATE_RE.test(o.date) && !Number.isNaN(Date.parse(`${o.date}T00:00:00Z`))
    );
  }
  return isRelativeValue(o);
}

function isTimestampValue(v: unknown): boolean {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  if (o.type === 'absolute') {
    if (typeof o.timestamp !== 'string') return false;
    if (Number.isNaN(Date.parse(o.timestamp))) return false;
    // Must carry a timezone designator when it represents an instant.
    return /(?:Z|[+-]\d{2}:?\d{2})$/.test(o.timestamp);
  }
  return isRelativeValue(o);
}

function isRelativeValue(o: Record<string, unknown>): boolean {
  if (o.type !== 'relative') return false;
  if (o.anchor !== 'now' && o.anchor !== 'today') return false;
  const off = o.offset;
  if (typeof off !== 'object' || off === null || Array.isArray(off)) return false;
  const of = off as Record<string, unknown>;
  if (!Number.isInteger(of.amount)) return false;
  return of.unit === 'days' || of.unit === 'weeks' || of.unit === 'months';
}

// ---------------------------------------------------------------------------
// Relative value resolution (spec §4) — resolved ONCE per evaluation.
// ---------------------------------------------------------------------------

function tzParts(tz: string, at: Date): Record<string, string> {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(at);
  const out: Record<string, string> = {};
  for (const p of parts) out[p.type] = p.value;
  return out;
}

function localYmdTime(tz: string, at: Date): { ymd: string; time: string } {
  const p = tzParts(tz, at);
  const hour = p.hour === '24' ? '00' : p.hour;
  return { ymd: `${p.year}-${p.month}-${p.day}`, time: `${hour}:${p.minute}:${p.second}` };
}

// Finds the UTC instant whose wall-clock time in `tz` is (ymd, time).
function instantInTz(tz: string, ymd: string, time: string): Date {
  let guess = new Date(`${ymd}T${time}Z`);
  for (let i = 0; i < 2; i++) {
    const p = tzParts(tz, guess);
    const hour = p.hour === '24' ? '00' : p.hour;
    const asLocal = Date.parse(`${p.year}-${p.month}-${p.day}T${hour}:${p.minute}:${p.second}Z`);
    const offset = asLocal - guess.getTime();
    guess = new Date(guess.getTime() - offset);
  }
  return guess;
}

// Calendar-aware month arithmetic (day clamped to the target month length).
function addMonthsClamped(ymd: string, months: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const total = y * 12 + (m - 1) + months;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const lastDay = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  const nd = Math.min(d, lastDay);
  return `${String(ny).padStart(4, '0')}-${String(nm).padStart(2, '0')}-${String(nd).padStart(2, '0')}`;
}

// Resolves a validated date/timestamp value into a concrete local date
// string + ISO instant, anchored once at `now` (spec §4.3). For date fields,
// the anchor's local calendar date in VIEW_TIMEZONE is used.
function resolveValue(
  value: unknown,
  kind: 'date' | 'timestamp',
  now: Date,
): { date: string; instant: string } {
  const o = value as Record<string, unknown>;
  if (o.type === 'absolute') {
    if (kind === 'date') {
      return { date: o.date as string, instant: `${o.date as string}T00:00:00Z` };
    }
    return {
      date: localYmdTime(VIEW_TIMEZONE, new Date(o.timestamp as string)).ymd,
      instant: o.timestamp as string,
    };
  }

  const anchor = o.anchor as 'now' | 'today';
  const off = o.offset as { amount: number; unit: string };
  const local = localYmdTime(VIEW_TIMEZONE, now);
  let instant: Date;

  if (off.unit === 'months') {
    const ymd = addMonthsClamped(local.ymd, off.amount);
    const time = anchor === 'today' ? '00:00:00' : local.time;
    instant = instantInTz(VIEW_TIMEZONE, ymd, time);
  } else {
    const ms = off.amount * (off.unit === 'weeks' ? 7 : 1) * 86_400_000;
    instant =
      anchor === 'today'
        ? new Date(instantInTz(VIEW_TIMEZONE, local.ymd, '00:00:00').getTime() + ms)
        : new Date(now.getTime() + ms);
  }

  return { date: localYmdTime(VIEW_TIMEZONE, instant).ymd, instant: instant.toISOString() };
}

// ---------------------------------------------------------------------------
// Filter compilation (spec §§3, 5) — parameterized predicates only.
// ---------------------------------------------------------------------------

class CompileCtx {
  params: unknown[] = [];
  constructor(readonly viewerId: string, readonly now: Date) {}

  bind(v: unknown): string {
    this.params.push(v);
    return `$${this.params.length}`;
  }
  bindUuid(v: string): string {
    return `${this.bind(v)}::uuid`;
  }
  bindUuidArr(v: string[]): string {
    return `${this.bind(v)}::uuid[]`;
  }
  bindTextArr(v: string[]): string {
    return `${this.bind(v)}::text[]`;
  }
}

const COLUMN_BY_FIELD: Record<string, string> = {
  list: 't.list_id',
  status: 't.status',
  priority: 't.priority',
  due_date: 't.due_date',
  completed_timestamp: 't.completed_timestamp',
  notes: 't.notes',
  name: 't.name',
};

// Correlated EXISTS for tags — correlated to the viewer's own user_tasks row
// for the task (tags live on user_task_tags keyed to user_tasks.id).
function tagPredicate(ctx: CompileCtx, tagComparison: string): string {
  return `EXISTS (SELECT 1
                 FROM user_tasks utg
                 JOIN user_task_tags utt ON utt.user_task_id = utg.id
                WHERE utg.user_id = ${ctx.bindUuid(ctx.viewerId)}
                  AND utg.task_id = t.id
                  AND utt.tag ${tagComparison})`;
}

// Correlated EXISTS for pulled_into_user relationships (destination =
// target_task_id; optional values restrict destinations).
function pulledPredicate(ctx: CompileCtx, destinations: string[] | null): string {
  let sql = `EXISTS (SELECT 1
                     FROM task_relationships tr
                    WHERE tr.relation_type = 'pulled_into_user'
                      AND tr.source_task_id = t.id`;
  if (destinations) sql += ` AND tr.target_task_id::text = ANY(${ctx.bindTextArr(destinations)})`;
  return `${sql})`;
}

function compileNode(node: unknown, ctx: CompileCtx): string {
  const n = node as Record<string, unknown>;

  if (n.type === 'and' || n.type === 'or') {
    const joiner = n.type === 'and' ? ' AND ' : ' OR ';
    const parts = (n.children as unknown[]).map((c) => compileNode(c, ctx));
    return `(${parts.join(joiner)})`;
  }

  const field = n.field as string;
  const op = n.operator as string;
  const column = COLUMN_BY_FIELD[field];
  const uuidField = field === 'list' || field === 'status' || field === 'priority';

  switch (op) {
    case 'eq':
      return uuidField ? `${column} = ${ctx.bindUuid(n.value as string)}` : `${column} = ${ctx.bind(n.value)}`;
    case 'not_eq':
      return uuidField
        ? `${column} <> ${ctx.bindUuid(n.value as string)}`
        : `${column} <> ${ctx.bind(n.value)}`;
    case 'in':
      return `${column} = ANY(${ctx.bindUuidArr(n.values as string[])})`;
    case 'not_in':
      return `(NOT (${column} = ANY(${ctx.bindUuidArr(n.values as string[])})))`;
    case 'lt':
    case 'gt': {
      const kind = field === 'due_date' ? 'date' : 'timestamp';
      const resolved = resolveValue(n.value, kind, ctx.now);
      const cmp = op === 'lt' ? '<' : '>';
      return kind === 'date'
        ? `${column} ${cmp} ${ctx.bind(resolved.date)}::date`
        : `${column} ${cmp} ${ctx.bind(resolved.instant)}::timestamptz`;
    }
    case 'is_null':
      return `${column} IS NULL`;
    case 'is_not_null':
      return `${column} IS NOT NULL`;
    case 'any':
      return tagPredicate(ctx, `= ANY(${ctx.bindTextArr(n.values as string[])})`);
    case 'not_any':
      return `NOT ${tagPredicate(ctx, `= ANY(${ctx.bindTextArr(n.values as string[])})`)}`;
    case 'all':
      return `(${(n.values as string[])
        .map((tag) => tagPredicate(ctx, `= ${ctx.bind(tag)}`))
        .join(' AND ')})`;
    case 'not_all':
      return `(${(n.values as string[])
        .map((tag) => `NOT ${tagPredicate(ctx, `= ${ctx.bind(tag)}`)}`)
        .join(' OR ')})`;
    case 'exists':
      return pulledPredicate(ctx, (n.values as string[] | undefined) ?? null);
    case 'not_exists':
      return `NOT ${pulledPredicate(ctx, (n.values as string[] | undefined) ?? null)}`;
    default:
      throw new Error(`unsupported operator "${op}" — validation should have caught this`);
  }
}

// ---------------------------------------------------------------------------
// Board SQL assembly
// ---------------------------------------------------------------------------

const SORT_EXPR: Record<string, string> = {
  priority_order: 'p.sort',
  due_date: 't.due_date',
  name: 't.name',
  completed_timestamp: 't.completed_timestamp',
};

export function buildBoardSql(view: NormalizedView, viewerId: string): { sql: string; params: unknown[] } {
  const ctx = new CompileCtx(viewerId, new Date());
  ctx.params.push(viewerId); // $1 — the viewer

  const filterSql = view.filter !== undefined ? ` AND ${compileNode(view.filter, ctx)}` : '';

  // Population scope: tasks assigned to the viewer through user_tasks.
  const population = 'EXISTS (SELECT 1 FROM user_tasks ut WHERE ut.user_id = $1::uuid AND ut.task_id = t.id)';

  // Subtask inclusion runs AFTER filtering (spec §7). A subtask_of row's
  // child is source_task_id and its parent is target_task_id. `all` walks
  // descendants recursively (UNION dedups duplicate descendant paths).
  const hasRel = view.subtaskMode === 'direct' || view.subtaskMode === 'all';
  const relCte = hasRel
    ? `,
rel AS (
  SELECT r.source_task_id AS child_id, r.target_task_id AS parent_id
    FROM task_relationships r
   WHERE r.relation_type = 'subtask_of'
     AND r.target_task_id IN (SELECT id FROM filtered)${
        view.subtaskMode === 'all'
          ? `
  UNION
  SELECT r.source_task_id, r.target_task_id
    FROM task_relationships r
    JOIN rel ON r.target_task_id = rel.child_id
   WHERE r.relation_type = 'subtask_of'`
          : ''
      }
)`
    : '';

  const finalIds = hasRel
    ? `SELECT id FROM filtered
 UNION
 SELECT r.child_id FROM rel r
  WHERE NOT EXISTS (SELECT 1 FROM filtered f WHERE f.id = r.child_id)`
    : 'SELECT id FROM filtered';

  const parentIds = hasRel
    ? `COALESCE((SELECT array_agg(DISTINCT r2.parent_id::text) FROM rel r2 WHERE r2.child_id = t.id), '{}')`
    : `'{}'`;

  // Appending tasks.id as the final tie-breaker keeps results deterministic.
  const orderBy = [
    ...view.sort.map(
      (s) =>
        `${SORT_EXPR[s.field]} ${s.direction.toUpperCase()}${s.nulls ? ` NULLS ${s.nulls.toUpperCase()}` : ''}`,
    ),
    't.id ASC',
  ].join(', ');

  const sql = `WITH RECURSIVE
filtered AS (
  SELECT t.id
    FROM tasks t
   WHERE ${population}${filterSql}
)${relCte},
final_ids AS (
  ${finalIds}
)
SELECT t.id::text AS id,
       t.name AS name,
       t.notes AS notes,
       t.due_date::text AS due_date,
       t.completed_timestamp::text AS completed_timestamp,
       t.status::text AS status_id,
       s.status AS status_label,
       t.priority::text AS priority_id,
       p.priority AS priority_label,
       p.sort AS priority_order,
       t.list_id::text AS list_id,
       l.list_name AS list_name,
       l.color AS list_color,
        CASE
          WHEN EXISTS (SELECT 1 FROM user_task_lists utl
                        WHERE utl.user_id = $1::uuid AND utl.task_list_id = l.id)
          THEN l.list_name
          ELSE l.list_name || ' (' ||
               COALESCE(
                 (SELECT v.name
                    FROM vessel_task_lists vtl
                    JOIN vessels v ON v.id = vtl.vessel_id
                   WHERE vtl.task_list_id = l.id
                   ORDER BY v.name LIMIT 1),
                 (SELECT u.name
                    FROM user_task_lists utl
                    JOIN users u ON u.id = utl.user_id
                   WHERE utl.task_list_id = l.id
                   ORDER BY u.name LIMIT 1),
                 'unknown'
               ) || ' list)'
        END AS display_list_name,
       COALESCE((SELECT array_agg(DISTINCT v.name ORDER BY v.name)
                    FROM vessel_tasks vt
                     JOIN vessels v ON v.id = vt.vessel_id
                    WHERE vt.task_id = t.id), '{}') AS vessel_list_names,
       COALESCE((SELECT COUNT(DISTINCT CASE
                                        WHEN tr.source_task_id = t.id THEN tr.target_task_id
                                        ELSE tr.source_task_id
                                      END)
                    FROM task_relationships tr
                   WHERE tr.source_task_id = t.id OR tr.target_task_id = t.id), 0) AS related_task_count,
        COALESCE((SELECT COUNT(DISTINCT CASE
                                         WHEN tr.source_task_id = t.id THEN tr.target_task_id
                                         ELSE tr.source_task_id
                                       END)
                     FROM task_relationships tr
                     JOIN tasks o ON o.id = CASE WHEN tr.source_task_id = t.id THEN tr.target_task_id ELSE tr.source_task_id END
                    WHERE (tr.source_task_id = t.id OR tr.target_task_id = t.id)
                      AND COALESCE(o.status::text, '') NOT IN
                          (SELECT s.id::text FROM task_statuses s WHERE s.status IN ('Complete', 'Completed', 'Canceled'))), 0) AS active_linked_task_count,
        COALESCE((SELECT json_agg(json_build_object(
                                        'id', o.id::text,
                                        'name', o.name,
                                        'relation_type', tr.relation_type,
                                        'completed', COALESCE(s.status IN ('Complete', 'Completed', 'Canceled'), false)
                                      ) ORDER BY o.name)
                     FROM task_relationships tr
                     JOIN tasks o ON o.id = tr.target_task_id
                     LEFT JOIN task_statuses s ON s.id = o.status
                    WHERE tr.source_task_id = t.id), '[]'::json) AS related_tasks,
       COALESCE((SELECT COUNT(DISTINCT c.id)
                     FROM tasks c
                     JOIN task_relationships tr ON
                          (tr.source_task_id = c.id AND tr.target_task_id = t.id AND tr.relation_type = 'subtask_of')
                           OR (tr.source_task_id = t.id AND tr.target_task_id = c.id AND tr.relation_type = 'parent_of')
                     LEFT JOIN task_statuses cs ON cs.id = c.status
                    WHERE COALESCE(cs.status, '') NOT IN ('Complete', 'Completed', 'Canceled')), 0) AS open_subtask_count,
        COALESCE((SELECT array_agg(DISTINCT c.name ORDER BY c.name)
                     FROM tasks c
                     JOIN task_relationships tr ON
                          (tr.source_task_id = c.id AND tr.target_task_id = t.id AND tr.relation_type = 'subtask_of')
                           OR (tr.source_task_id = t.id AND tr.target_task_id = c.id AND tr.relation_type = 'parent_of')
                     LEFT JOIN task_statuses cs ON cs.id = c.status
                    WHERE COALESCE(cs.status, '') NOT IN ('Complete', 'Completed', 'Canceled')), '{}') AS open_subtask_names,
        COALESCE((SELECT COUNT(DISTINCT ut.user_id)
                    FROM user_tasks ut
                   WHERE ut.task_id = t.id AND ut.user_id <> $1::uuid), 0) AS other_user_count,
        COALESCE((SELECT array_agg(DISTINCT u.name ORDER BY u.name)
                     FROM user_tasks ut
                     JOIN users u ON u.id = ut.user_id
                    WHERE ut.task_id = t.id AND ut.user_id <> $1::uuid), '{}') AS other_user_names,
       COALESCE((SELECT COUNT(DISTINCT vt.vessel_id)
                    FROM vessel_tasks vt
                   WHERE vt.task_id = t.id), 0) AS vessel_task_count,
         t.create_by::text AS created_by_id,
         cb.name AS created_by_name,
         t.create_timestamp::text AS created_at,
         t.update_by::text AS updated_by_id,
         ub.name AS updated_by_name,
         t.change_timestamp::text AS updated_at,
         t.closed_by::text AS completed_by_id,
         cby.name AS completed_by_name,
         t.completed_timestamp::text AS completed_at,
        COALESCE((SELECT array_agg(utt.tag ORDER BY utt.tag)
                   FROM user_tasks utg
                   JOIN user_task_tags utt ON utt.user_task_id = utg.id
                  WHERE utg.user_id = $1::uuid AND utg.task_id = t.id), '{}') AS tags,
       ${parentIds} AS parent_ids,
       EXISTS (SELECT 1 FROM filtered f WHERE f.id = t.id) AS from_filter
  FROM final_ids fi
  JOIN tasks t ON t.id = fi.id
  LEFT JOIN task_statuses s ON s.id = t.status
  LEFT JOIN task_priority p ON p.id = t.priority
  LEFT JOIN task_lists l ON l.id = t.list_id
  LEFT JOIN users cb ON cb.id = t.create_by
   LEFT JOIN users ub ON ub.id = t.update_by
    LEFT JOIN users cby ON cby.id = t.closed_by
  ORDER BY ${orderBy}`;

  return { sql, params: ctx.params };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

function errorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (/permission denied for schema public/i.test(message)) {
    return (
      'The app service principal cannot read the public schema yet. ' +
      'A Lakebase project owner must grant it access to the branch (Branch Overview → access settings).'
    );
  }
  if (/permission denied for table/i.test(message)) {
    return (
      'The app service principal lacks the required privilege on that table. ' +
      'A Lakebase project owner must grant it the needed table privilege (for example, DELETE on user_task_views and task_view_configs).'
    );
  }
  return message;
}

interface ViewerResolution {
  status: 'ok';
  userId: string;
  email: string;
}

type ViewerDenied = { status: 'no-identity' | 'not-registered' };

async function resolveViewer(
  appkit: AppKitWithLakebase,
  req: Request,
): Promise<ViewerResolution | ViewerDenied> {
  const email = req.header('x-forwarded-email');
  if (!email) return { status: 'no-identity' };

  const result = await appkit.lakebase.query('SELECT id::text AS user_id FROM users WHERE email = $1 LIMIT 1', [
    email,
  ]);
  if (result.rows.length === 0) return { status: 'not-registered' };

  return { status: 'ok', userId: String(result.rows[0].user_id), email };
}

const DENIED_MESSAGES: Record<string, string> = {
  'no-identity': 'No authenticated user identity was provided.',
  'not-registered': 'Your account is not registered in the users table — contact the administrator.',
};

interface ViewRow {
  view_id: string;
  view_name: string;
  description: string | null;
  instructions: string;
  is_global: boolean;
}

interface BoardColumnDto {
  key: string;
  label: string;
  color?: string | null;
}

interface RelatedTaskPreview {
  id: string;
  name: string;
  relation_type: string;
  completed: boolean;
}

function normalizeRelatedTasks(value: unknown): RelatedTaskPreview[] {
  const toPreview = (item: unknown): RelatedTaskPreview => {
    const rel = item as { id?: unknown; name?: unknown; relation_type?: unknown; completed?: unknown };
    return {
      id: String(rel.id ?? ''),
      name: String(rel.name ?? ''),
      relation_type: String(rel.relation_type ?? ''),
      completed: Boolean(rel.completed),
    };
  };
  if (Array.isArray(value)) return value.map(toPreview);
  if (typeof value === 'string' && value !== '') {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed.map(toPreview);
    } catch {
      // fall through to empty
    }
  }
  return [];
}

async function referenceColumns(
  appkit: AppKitWithLakebase,
  groupBy: string,
  viewerId: string,
): Promise<BoardColumnDto[]> {
  if (groupBy === 'list') {
    const r = await appkit.lakebase.query(
      `SELECT l.id::text AS key,
              CASE
                WHEN EXISTS (SELECT 1 FROM user_task_lists utl
                              WHERE utl.user_id = $1::uuid AND utl.task_list_id = l.id)
                THEN l.list_name
                ELSE l.list_name || ' (' ||
                     COALESCE(
                       (SELECT v.name
                          FROM vessel_task_lists vtl
                          JOIN vessels v ON v.id = vtl.vessel_id
                         WHERE vtl.task_list_id = l.id
                         ORDER BY v.name LIMIT 1),
                       (SELECT u.name
                          FROM user_task_lists utl
                          JOIN users u ON u.id = utl.user_id
                         WHERE utl.task_list_id = l.id
                         ORDER BY u.name LIMIT 1),
                       'unknown'
                     ) || ' list)'
              END AS label,
              l.color AS color
         FROM task_lists l
        ORDER BY l.list_name`,
      [viewerId],
    );
    return r.rows.map((row) => ({
      key: String(row.key),
      label: String(row.label),
      color: row.color == null ? null : String(row.color),
    }));
  }
  if (groupBy === 'status') {
    const r = await appkit.lakebase.query(
      'SELECT id::text AS key, status AS label FROM task_statuses ORDER BY order_num NULLS LAST, status',
    );
    return r.rows.map((row) => ({ key: String(row.key), label: String(row.label) }));
  }
  if (groupBy === 'priority') {
    const r = await appkit.lakebase.query('SELECT id::text AS key, priority AS label FROM task_priority ORDER BY sort');
    return r.rows.map((row) => ({ key: String(row.key), label: String(row.label) }));
  }
  return [];
}

async function evaluateViewInstructions(
  appkit: AppKitWithLakebase,
  viewerId: string,
  viewName: string,
  description: string | null,
  parsed: unknown,
): Promise<Record<string, unknown>> {
  let errors: ValidationError[];
  let view: NormalizedView | null;
  try {
    ({ errors, view } = validateInstructions(parsed));
  } catch {
    return { view_name: viewName, description, valid: false, errors: [{ path: '$', message: 'instructions is not a valid filter document' }] };
  }
  if (errors.length > 0 || view == null) {
    return { view_name: viewName, description, valid: false, errors };
  }

  // Evaluate: filter the user_tasks-scoped population, include
  // subtasks, then group/sort for presentation (spec §§6–7).
  const { sql, params } = buildBoardSql(view, viewerId);
  const taskResult = await appkit.lakebase.query(sql, params);
  const tasks = taskResult.rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    notes: r.notes == null ? null : String(r.notes),
    due_date: r.due_date == null ? null : String(r.due_date),
    completed_timestamp: r.completed_timestamp == null ? null : String(r.completed_timestamp),
    status_id: String(r.status_id),
    status_label: r.status_label == null ? null : String(r.status_label),
    priority_id: String(r.priority_id),
    priority_label: r.priority_label == null ? null : String(r.priority_label),
    priority_order: r.priority_order == null ? null : Number(r.priority_order),
    list_id: String(r.list_id),
    list_name: r.list_name == null ? null : String(r.list_name),
    list_color: r.list_color == null ? null : String(r.list_color),
    display_list_name: r.display_list_name == null ? null : String(r.display_list_name),
    created_by:
      r.created_by_name == null
        ? r.created_by_id == null
          ? null
          : String(r.created_by_id)
        : String(r.created_by_name),
    created_at: r.created_at == null ? null : String(r.created_at),
    updated_by:
      r.updated_by_name == null
        ? r.updated_by_id == null
          ? null
          : String(r.updated_by_id)
        : String(r.updated_by_name),
    updated_at: r.updated_at == null ? null : String(r.updated_at),
    completed_by:
      r.completed_by_name == null
        ? r.completed_by_id == null
          ? null
          : String(r.completed_by_id)
        : String(r.completed_by_name),
    completed_at: r.completed_at == null ? null : String(r.completed_at),
    vessel_list_names: Array.isArray(r.vessel_list_names) ? r.vessel_list_names.map(String) : [],
    related_task_count: Number(r.related_task_count ?? 0),
    active_linked_task_count: Number(r.active_linked_task_count ?? 0),
    related_tasks: normalizeRelatedTasks(r.related_tasks),
    open_subtask_count: Number(r.open_subtask_count ?? 0),
    open_subtask_names: Array.isArray(r.open_subtask_names) ? r.open_subtask_names.map(String) : [],
    other_user_count: Number(r.other_user_count ?? 0),
    other_user_names: Array.isArray(r.other_user_names) ? r.other_user_names.map(String) : [],
    vessel_task_count: Number(r.vessel_task_count ?? 0),
    tags: Array.isArray(r.tags) ? r.tags.map(String) : [],
    parent_ids: Array.isArray(r.parent_ids) ? r.parent_ids.map(String) : [],
    from_filter: Boolean(r.from_filter),
  }));

  let columns: BoardColumnDto[];
  if (view.groupBy === 'tag') {
    const seen = new Set<string>();
    for (const task of tasks) for (const tag of task.tags) seen.add(tag);
    columns = [...seen].sort().map((tag) => ({ key: tag, label: tag }));
  } else if (view.groupBy === 'none') {
    columns = [{ key: 'all', label: 'All tasks' }];
  } else {
    columns = await referenceColumns(appkit, view.groupBy, viewerId);
  }

  return {
    view_name: viewName,
    description,
    valid: true,
    layout: view.layout,
    group_by: view.groupBy,
    subtask_mode: view.subtaskMode,
    columns,
    tasks,
  };
}

export function setupTodoRoutes(appkit: AppKitWithLakebase): void {
  appkit.server.extend((app) => {
    // Resolves the signed-in user against the users table.
    app.get('/api/whoami', async (req: Request, res: Response) => {
      try {
        const email = req.header('x-forwarded-email');
        if (!email) {
          res.json({ authorized: false, reason: DENIED_MESSAGES['no-identity'] });
          return;
        }
        const result = await appkit.lakebase.query(
          'SELECT id::text AS user_id, name FROM users WHERE email = $1 LIMIT 1',
          [email],
        );
        if (result.rows.length === 0) {
          res.json({ authorized: false, reason: DENIED_MESSAGES['not-registered'] });
          return;
        }
        res.json({
          authorized: true,
          email,
          user_id: String(result.rows[0].user_id),
          name: String(result.rows[0].name),
        });
      } catch (err) {
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // View configs available to the user (global or assigned via
    // user_task_views), each with its validation status. Instructions are
    // exposed so the in-app wizard can edit an available view.
    app.get('/api/views', async (req: Request, res: Response) => {
      try {
        const viewer = await resolveViewer(appkit, req);
        if (viewer.status !== 'ok') {
          res.status(403).json({ error: DENIED_MESSAGES[viewer.status] });
          return;
        }
        const result = await appkit.lakebase.query(
          `SELECT vc.id::text AS view_id,
                  vc.view_name,
                  vc.description,
                  vc.instructions::text AS instructions,
                  vc.is_global
             FROM task_view_configs vc
            WHERE vc.is_global
               OR EXISTS (SELECT 1 FROM user_task_views utv
                             WHERE utv.task_view_config_id = vc.id
                               AND utv.user_id = $1::uuid)
            ORDER BY vc.is_global DESC, vc.view_name`,
          [viewer.userId],
        );
        const views = result.rows.map((row) => {
          const viewRow = row as unknown as ViewRow;
          let parsed: unknown;
          try {
            parsed = JSON.parse(viewRow.instructions);
          } catch {
            parsed = null;
          }
          const { errors } =
            parsed === null
              ? { errors: [{ path: '$', message: 'instructions is not valid strict JSON' }] }
              : validateInstructions(parsed);
          return {
            view_id: viewRow.view_id,
            view_name: viewRow.view_name,
            description: viewRow.description,
            instructions: parsed,
            is_global: Boolean(viewRow.is_global),
            is_owner: !viewRow.is_global,
            valid: errors.length === 0,
            errors,
          };
        });
        res.json({ views });
      } catch (err) {
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Evaluates the named view for the signed-in user. Invalid views return
    // a structured validation-error payload instead of a board.
    app.get('/api/views/:viewName/board', async (req: Request, res: Response) => {
      try {
        const viewer = await resolveViewer(appkit, req);
        if (viewer.status !== 'ok') {
          res.status(403).json({ error: DENIED_MESSAGES[viewer.status] });
          return;
        }
        const name = req.params.viewName;
        const result = await appkit.lakebase.query(
          `SELECT vc.view_name, vc.description, vc.instructions::text AS instructions
             FROM task_view_configs vc
            WHERE vc.view_name = $2
              AND (vc.is_global
                   OR EXISTS (SELECT 1 FROM user_task_views utv
                                WHERE utv.task_view_config_id = vc.id
                                  AND utv.user_id = $1::uuid))`,
          [viewer.userId, name],
        );
        if (result.rows.length === 0) {
          res.status(404).json({ error: `View "${name}" was not found or is not available to your account.` });
          return;
        }
        const viewRow = result.rows[0] as unknown as ViewRow;

        let parsed: unknown;
        try {
          parsed = JSON.parse(viewRow.instructions);
        } catch {
          res.json({
            view_name: viewRow.view_name,
            description: viewRow.description,
            valid: false,
            errors: [{ path: '$', message: 'instructions is not valid strict JSON' }],
          });
          return;
        }

        res.json(await evaluateViewInstructions(appkit, viewer.userId, viewRow.view_name, viewRow.description, parsed));
      } catch (err) {
        console.error('[todo] failed to evaluate view:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Evaluate arbitrary instructions without persisting anything. Used by
    // the wizard's Apply without saving action.
    app.post('/api/views/preview', async (req: Request, res: Response) => {
      try {
        const viewer = await resolveViewer(appkit, req);
        if (viewer.status !== 'ok') {
          res.status(403).json({ error: DENIED_MESSAGES[viewer.status] });
          return;
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        const viewName = typeof body.view_name === 'string' && body.view_name.trim() !== '' ? body.view_name.trim() : 'Unsaved view';
        const description = typeof body.description === 'string' && body.description.trim() !== '' ? body.description.trim() : null;
        let parsed: unknown = body.instructions;
        if (typeof parsed === 'string') {
          try {
            parsed = JSON.parse(parsed);
          } catch {
            res.json({ view_name: viewName, description, valid: false, errors: [{ path: '$', message: 'instructions is not valid JSON' }] });
            return;
          }
        }
        res.json(await evaluateViewInstructions(appkit, viewer.userId, viewName, description, parsed));
      } catch (err) {
        console.error('[todo] failed to preview view:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Save a private view for the current user. task_view_configs stores the
    // instructions and user_task_views grants access to only that user.
    app.post('/api/views', async (req: Request, res: Response) => {
      try {
        const viewer = await resolveViewer(appkit, req);
        if (viewer.status !== 'ok') {
          res.status(403).json({ error: DENIED_MESSAGES[viewer.status] });
          return;
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        const viewName = typeof body.view_name === 'string' ? body.view_name.trim() : '';
        const description = typeof body.description === 'string' && body.description.trim() !== '' ? body.description.trim() : null;
        const instructions = body.instructions;
        if (viewName === '') {
          res.status(400).json({ error: 'View name is required.' });
          return;
        }
        if (typeof instructions !== 'object' || instructions === null || Array.isArray(instructions)) {
          res.status(400).json({ error: 'instructions must be a JSON object.' });
          return;
        }
        const { errors } = validateInstructions(instructions);
        if (errors.length > 0) {
          res.status(400).json({ errors, error: 'The view instructions failed validation.' });
          return;
        }
        const duplicate = await appkit.lakebase.query('SELECT 1 FROM task_view_configs WHERE view_name = $1', [viewName]);
        if (duplicate.rows.length > 0) {
          res.status(409).json({ error: 'A view with this name already exists. Choose another name.' });
          return;
        }
        const created = await appkit.lakebase.query(
          `INSERT INTO task_view_configs (view_name, description, instructions, is_global)
           VALUES ($1, $2, $3::jsonb, false) RETURNING id::text AS view_id`,
          [viewName, description, JSON.stringify(instructions)],
        );
        const viewId = String(created.rows[0].view_id);
        await appkit.lakebase.query(
          'INSERT INTO user_task_views (id, task_view_config_id, user_id) VALUES (gen_random_uuid(), $1::uuid, $2::uuid)',
          [viewId, viewer.userId],
        );
        res.status(201).json({ view_id: viewId, view_name: viewName, saved: true });
      } catch (err) {
        console.error('[todo] failed to save view:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Update one of the current user's private views. Global views are copies,
    // not editable in place.
    app.put('/api/views/:viewId', async (req: Request, res: Response) => {
      try {
        const viewer = await resolveViewer(appkit, req);
        if (viewer.status !== 'ok') {
          res.status(403).json({ error: DENIED_MESSAGES[viewer.status] });
          return;
        }
        const viewId = String(req.params.viewId ?? '');
        if (!UUID_RE.test(viewId)) {
          res.status(400).json({ error: 'A valid view id is required.' });
          return;
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        const viewName = typeof body.view_name === 'string' ? body.view_name.trim() : '';
        const description = typeof body.description === 'string' && body.description.trim() !== '' ? body.description.trim() : null;
        const instructions = body.instructions;
        if (viewName === '') {
          res.status(400).json({ error: 'View name is required.' });
          return;
        }
        if (typeof instructions !== 'object' || instructions === null || Array.isArray(instructions)) {
          res.status(400).json({ error: 'instructions must be a JSON object.' });
          return;
        }
        const ownership = await appkit.lakebase.query(
          `SELECT vc.is_global
             FROM task_view_configs vc
            WHERE vc.id::text = $1
              AND EXISTS (SELECT 1 FROM user_task_views utv
                            WHERE utv.task_view_config_id = vc.id
                              AND utv.user_id = $2::uuid)`,
          [viewId, viewer.userId],
        );
        if (ownership.rows.length === 0) {
          res.status(404).json({ error: 'View not found or not owned by your account.' });
          return;
        }
        if (Boolean(ownership.rows[0].is_global)) {
          res.status(403).json({ error: 'Global views cannot be edited in place. Save a private copy instead.' });
          return;
        }
        const { errors } = validateInstructions(instructions);
        if (errors.length > 0) {
          res.status(400).json({ errors, error: 'The view instructions failed validation.' });
          return;
        }
        const duplicate = await appkit.lakebase.query('SELECT 1 FROM task_view_configs WHERE view_name = $1 AND id::text <> $2', [viewName, viewId]);
        if (duplicate.rows.length > 0) {
          res.status(409).json({ error: 'A view with this name already exists. Choose another name.' });
          return;
        }
        await appkit.lakebase.query(
          'UPDATE task_view_configs SET view_name = $1, description = $2, instructions = $3::jsonb WHERE id::text = $4',
          [viewName, description, JSON.stringify(instructions), viewId],
        );
        res.json({ view_id: viewId, view_name: viewName, saved: true });
      } catch (err) {
        console.error('[todo] failed to update view:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Delete one of the current user's private views: removes the
    // user_task_views assignment rows, then the task_view_configs row.
    // Global views are shared definitions and are never deletable here.
    app.delete('/api/views/:viewId', async (req: Request, res: Response) => {
      try {
        const viewer = await resolveViewer(appkit, req);
        if (viewer.status !== 'ok') {
          res.status(403).json({ error: DENIED_MESSAGES[viewer.status] });
          return;
        }
        const viewId = String(req.params.viewId ?? '');
        if (!UUID_RE.test(viewId)) {
          res.status(400).json({ error: 'A valid view id is required.' });
          return;
        }
        const ownership = await appkit.lakebase.query(
          `SELECT vc.is_global
             FROM task_view_configs vc
            WHERE vc.id::text = $1
              AND EXISTS (SELECT 1 FROM user_task_views utv
                            WHERE utv.task_view_config_id = vc.id
                              AND utv.user_id = $2::uuid)`,
          [viewId, viewer.userId],
        );
        if (ownership.rows.length === 0) {
          res.status(404).json({ error: 'View not found or not owned by your account.' });
          return;
        }
        if (Boolean(ownership.rows[0].is_global)) {
          res.status(403).json({ error: 'Global views cannot be deleted.' });
          return;
        }
        await appkit.lakebase.query('DELETE FROM user_task_views WHERE task_view_config_id = $1::uuid', [viewId]);
        await appkit.lakebase.query('DELETE FROM task_view_configs WHERE id::text = $1', [viewId]);
        res.json({ view_id: viewId, deleted: true });
      } catch (err) {
        console.error('[todo] failed to delete view:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Reference data for the task edit dialog: lists, statuses, priorities,
    // and the viewer's own tag vocabulary.
    app.get('/api/reference', async (req: Request, res: Response) => {
      try {
        const viewer = await resolveViewer(appkit, req);
        if (viewer.status !== 'ok') {
          res.status(403).json({ error: DENIED_MESSAGES[viewer.status] });
          return;
        }
        const [lists, statuses, priorities, tagRows] = await Promise.all([
          appkit.lakebase.query(
          `SELECT l.id::text AS id, l.list_name AS label
             FROM task_lists l
             JOIN user_task_lists utl ON utl.task_list_id = l.id
            WHERE utl.user_id = $1::uuid AND utl.is_active
            ORDER BY l.list_name`,
            [viewer.userId],
          ),
          appkit.lakebase.query('SELECT id::text AS id, status AS label FROM task_statuses ORDER BY status'),
          appkit.lakebase.query('SELECT id::text AS id, priority AS label FROM task_priority ORDER BY sort'),
          appkit.lakebase.query(
            `SELECT DISTINCT utt.tag
               FROM user_task_tags utt
               JOIN user_tasks ut ON ut.id = utt.user_task_id
              WHERE ut.user_id = $1::uuid
              ORDER BY utt.tag`,
            [viewer.userId],
          ),
        ]);
        const items = (rows: Record<string, unknown>[]) =>
          rows.map((r) => ({ id: String(r.id), label: String(r.label) }));
        res.json({
          lists: items(lists.rows),
          statuses: items(statuses.rows),
          priorities: items(priorities.rows),
          tags: tagRows.rows.map((r) => String(r.tag)),
        });
      } catch (err) {
        console.error('[todo] failed to load reference data:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Personal list mappings: task_lists rows are shared definitions, while
    // user_task_lists rows carry the viewer's active/inactive subscription.
    app.get('/api/lists', async (req: Request, res: Response) => {
      try {
        const viewer = await resolveViewer(appkit, req);
        if (viewer.status !== 'ok') {
          res.status(403).json({ error: DENIED_MESSAGES[viewer.status] });
          return;
        }
        const result = await appkit.lakebase.query(
          `SELECT utl.id::text AS mapping_id,
                  utl.task_list_id::text AS list_id,
                  l.list_name,
                  l.color,
                  utl.is_active
             FROM user_task_lists utl
             JOIN task_lists l ON l.id = utl.task_list_id
            WHERE utl.user_id = $1::uuid
            ORDER BY l.list_name, utl.id`,
            [viewer.userId],
        );
        res.json({
          lists: result.rows.map((r) => ({
            mapping_id: String(r.mapping_id),
            list_id: String(r.list_id),
            list_name: String(r.list_name),
            color: r.color == null ? null : String(r.color),
            is_active: Boolean(r.is_active),
          })),
        });
      } catch (err) {
        console.error('[todo] failed to load lists:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    app.post('/api/lists', async (req: Request, res: Response) => {
      try {
        const viewer = await resolveViewer(appkit, req);
        if (viewer.status !== 'ok') {
          res.status(403).json({ error: DENIED_MESSAGES[viewer.status] });
          return;
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const color = typeof body.color === 'string' && body.color.trim() !== '' ? body.color.trim() : null;
        if (!name || name.length > 100) {
          res.status(400).json({ error: 'List name is required and must be at most 100 characters.' });
          return;
        }
        const created = await appkit.lakebase.query(
          'INSERT INTO task_lists (list_name, color) VALUES ($1, $2) RETURNING id::text AS list_id',
          [name, color],
        );
        const listId = String(created.rows[0].list_id);
        await appkit.lakebase.query(
          'INSERT INTO user_task_lists (user_id, task_list_id, is_active) VALUES ($1::uuid, $2::uuid, true)',
          [viewer.userId, listId],
        );
        res.status(201).json({ list_id: listId, created: true });
      } catch (err) {
        console.error('[todo] failed to create list:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    app.put('/api/lists/:mappingId', async (req: Request, res: Response) => {
      try {
        const viewer = await resolveViewer(appkit, req);
        if (viewer.status !== 'ok') {
          res.status(403).json({ error: DENIED_MESSAGES[viewer.status] });
          return;
        }
        const mappingId = String(req.params.mappingId ?? '');
        if (!UUID_RE.test(mappingId)) {
          res.status(400).json({ error: 'A valid list mapping id is required.' });
          return;
        }
        const current = await appkit.lakebase.query(
          `SELECT utl.id::text AS mapping_id,
                  utl.task_list_id::text AS list_id,
                  utl.is_active,
                  l.list_name,
                  l.color
             FROM user_task_lists utl
             JOIN task_lists l ON l.id = utl.task_list_id
            WHERE utl.user_id = $1::uuid AND utl.id = $2::uuid`,
            [viewer.userId, mappingId],
        );
        if (current.rows.length === 0) {
          res.status(404).json({ error: 'List not found for your user.' });
          return;
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        const currentRow = current.rows[0];
        const name = typeof body.name === 'string' ? body.name.trim() : String(currentRow.list_name);
        const color = body.color == null || body.color === '' ? null : String(body.color).trim();
        const active = body.is_active == null ? Boolean(currentRow.is_active) : Boolean(body.is_active);
        if (!name || name.length > 100) {
          res.status(400).json({ error: 'List name is required and must be at most 100 characters.' });
          return;
        }
        const definitionChanged = name !== currentRow.list_name || color !== (currentRow.color ?? null);
        let targetListId = String(currentRow.list_id);
        if (definitionChanged) {
          // Never change a shared task list definition in place. Give this
          // viewer a copy, then repoint only their mapping at the copy.
          const shared = await appkit.lakebase.query(
            `SELECT
              (SELECT COUNT(*) FROM user_task_lists other
                WHERE other.task_list_id = $1::uuid AND other.id::text <> $2) +
              (SELECT COUNT(*) FROM vessel_task_lists vtl
                WHERE vtl.task_list_id = $1::uuid) AS other_references`,
            [targetListId, mappingId],
          );
          if (Number(shared.rows[0].other_references) > 0) {
            const copy = await appkit.lakebase.query(
              'INSERT INTO task_lists (list_name, color) VALUES ($1, $2) RETURNING id::text AS list_id',
              [name, color],
            );
            targetListId = String(copy.rows[0].list_id);
            // Move only this viewer's tasks to the copy so other users and
            // their task lists remain untouched.
            await appkit.lakebase.query(
              `UPDATE tasks SET list_id = $1::uuid
                WHERE id IN (SELECT ut.task_id FROM user_tasks ut WHERE ut.user_id = $2::uuid)
                  AND list_id = $3::uuid`,
              [targetListId, viewer.userId, String(currentRow.list_id)],
            );
          } else {
            await appkit.lakebase.query(
              'UPDATE task_lists SET list_name = $1, color = $2 WHERE id::text = $3',
              [name, color, targetListId],
            );
          }
        }
        await appkit.lakebase.query(
          'UPDATE user_task_lists SET task_list_id = $1::uuid, is_active = $2 WHERE id = $3::uuid',
            [targetListId, active, mappingId],
        );
        res.json({ mapping_id: mappingId, updated: true });
      } catch (err) {
        console.error('[todo] failed to update list:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Copy one of the viewer's lists: a new task_lists row named
    // "<original> (Copy)" (never stacked), a fresh active user_task_lists
    // mapping, and copies of the viewer's tasks in that list. Copied tasks
    // keep their name, notes, priority, due date, and the viewer's tags, but
    // start at "Not Started" with no completion stamps. Relationships
    // between tasks inside the list (subtasks, links) carry over to their
    // copies; links to tasks outside the list stay with the originals.
    app.post('/api/lists/:mappingId/copy', async (req: Request, res: Response) => {
      try {
        const viewer = await resolveViewer(appkit, req);
        if (viewer.status !== 'ok') {
          res.status(403).json({ error: DENIED_MESSAGES[viewer.status] });
          return;
        }
        const mappingId = String(req.params.mappingId ?? '');
        if (!UUID_RE.test(mappingId)) {
          res.status(400).json({ error: 'A valid list mapping id is required.' });
          return;
        }
        const source = await appkit.lakebase.query(
          `SELECT utl.id::text AS mapping_id,
                  utl.task_list_id::text AS list_id,
                  utl.is_active,
                  l.list_name,
                  l.color
             FROM user_task_lists utl
             JOIN task_lists l ON l.id = utl.task_list_id
            WHERE utl.user_id = $1::uuid AND utl.id = $2::uuid`,
          [viewer.userId, mappingId],
        );
        if (source.rows.length === 0) {
          res.status(404).json({ error: 'List not found for your user.' });
          return;
        }
        const sourceRow = source.rows[0];
        // Suffix the copy's name so it is not confused with the original;
        // copying a copy replaces the existing suffix instead of stacking
        // one. The 100-character limit from create/update applies too.
        const baseName = String(sourceRow.list_name).replace(/\s*\(Copy\)$/i, '').trimEnd();
        let copyName = `${baseName} (Copy)`;
        if (copyName.length > 100) {
          copyName = `${baseName.slice(0, 100 - ' (Copy)'.length).trimEnd()} (Copy)`;
        }
        const statusResult = await appkit.lakebase.query(
          `SELECT id::text AS id FROM task_statuses WHERE status = 'Not Started' LIMIT 1`,
        );
        if (statusResult.rows.length === 0) {
          res.status(500).json({ error: 'A "Not Started" status is not configured.' });
          return;
        }
        const notStartedId = String(statusResult.rows[0].id);
        const copy = await appkit.lakebase.query(
          'INSERT INTO task_lists (list_name, color) VALUES ($1, $2) RETURNING id::text AS list_id',
          [copyName, sourceRow.color == null ? null : String(sourceRow.color)],
        );
        const newListId = String(copy.rows[0].list_id);
        await appkit.lakebase.query(
          'INSERT INTO user_task_lists (user_id, task_list_id, is_active) VALUES ($1::uuid, $2::uuid, true)',
          [viewer.userId, newListId],
        );
        const tasks = await appkit.lakebase.query(
          `SELECT t.id::text AS id,
                  t.name,
                  t.notes,
                  t.due_date::text AS due_date,
                  t.priority::text AS priority_id,
                  COALESCE((SELECT array_agg(utt.tag ORDER BY utt.tag)
                              FROM user_tasks utg
                              JOIN user_task_tags utt ON utt.user_task_id = utg.id
                             WHERE utg.user_id = $1::uuid AND utg.task_id = t.id), '{}') AS tags
             FROM tasks t
            WHERE t.list_id = $2::uuid
              AND EXISTS (SELECT 1 FROM user_tasks ut
                             WHERE ut.user_id = $1::uuid AND ut.task_id = t.id)
            ORDER BY t.create_timestamp, t.name, t.id`,
          [viewer.userId, String(sourceRow.list_id)],
        );
        const oldIds: string[] = [];
        const newIds: string[] = [];
        for (const row of tasks.rows) {
          const created = await appkit.lakebase.query(
            `INSERT INTO tasks
               (name, notes, list_id, due_date, status, priority, create_by, create_timestamp,
                update_by, change_timestamp, completed_timestamp, closed_by)
             VALUES ($1, $2, $3::uuid, $4::date, $5::uuid, $6::uuid, $7::uuid, now(),
                     $7::uuid, now(), NULL, NULL)
             RETURNING id::text AS id`,
            [
              String(row.name),
              row.notes == null ? null : String(row.notes),
              newListId,
              row.due_date == null ? null : String(row.due_date),
              notStartedId,
              row.priority_id == null ? null : String(row.priority_id),
              viewer.userId,
            ],
          );
          const newTaskId = String(created.rows[0].id);
          const assignment = await appkit.lakebase.query(
            'INSERT INTO user_tasks (id, user_id, task_id) VALUES (gen_random_uuid(), $1::uuid, $2::uuid) RETURNING id::text AS id',
            [viewer.userId, newTaskId],
          );
          const tags = Array.isArray(row.tags) ? row.tags.map(String) : [];
          if (tags.length > 0) {
            await appkit.lakebase.query(
              `INSERT INTO user_task_tags (id, user_task_id, tag)
               SELECT gen_random_uuid(), $1::uuid, unnest($2::text[])`,
              [String(assignment.rows[0].id), tags],
            );
          }
          oldIds.push(String(row.id));
          newIds.push(newTaskId);
        }
        if (oldIds.length > 0) {
          await appkit.lakebase.query(
            `INSERT INTO task_relationships (id, source_task_id, target_task_id, relation_type)
             SELECT gen_random_uuid(), m1.new_id::uuid, m2.new_id::uuid, tr.relation_type
               FROM task_relationships tr
               JOIN (SELECT * FROM unnest($1::text[], $2::uuid[]) AS t(old_id, new_id)) m1
                 ON m1.old_id = tr.source_task_id::text
               JOIN (SELECT * FROM unnest($1::text[], $2::uuid[]) AS t(old_id, new_id)) m2
                 ON m2.old_id = tr.target_task_id::text`,
            [oldIds, newIds],
          );
        }
        res.status(201).json({
          mapping_id: mappingId,
          list_id: newListId,
          list_name: copyName,
          copied_tasks: newIds.length,
          copied: true,
        });
      } catch (err) {
        console.error('[todo] failed to copy list:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Remove the viewer's assignment. Preserve the underlying task if any
    // other user or any vessel still references it; otherwise delete tasks,
    // which cascades to user_tasks and task_relationships children.
    app.delete('/api/tasks/:id', async (req: Request, res: Response) => {
      try {
        const viewer = await resolveViewer(appkit, req);
        if (viewer.status !== 'ok') {
          res.status(403).json({ error: DENIED_MESSAGES[viewer.status] });
          return;
        }
        const id = String(req.params.id ?? '');
        if (!UUID_RE.test(id)) {
          res.status(400).json({ error: 'A valid task id is required.' });
          return;
        }
        const deleted = await appkit.lakebase.query(
          `DELETE FROM user_tasks
            WHERE user_id = $1::uuid AND task_id::text = $2
            RETURNING id::text AS id`,
          [viewer.userId, id],
        );
        if (deleted.rows.length === 0) {
          res.status(404).json({ error: 'Task not found or not assigned to your user.' });
          return;
        }
        const references = await appkit.lakebase.query(
          `SELECT (SELECT COUNT(*) FROM user_tasks ut WHERE ut.task_id::text = $1) AS user_count,
                  (SELECT COUNT(*) FROM vessel_tasks vt WHERE vt.task_id::text = $1) AS vessel_count`,
          [id],
        );
        const hasOtherReference =
          Number(references.rows[0].user_count) > 0 || Number(references.rows[0].vessel_count) > 0;
        if (!hasOtherReference) {
          await appkit.lakebase.query('DELETE FROM tasks WHERE id::text = $1', [id]);
        }
        res.json({ id, assignment_deleted: true, task_deleted: !hasOtherReference });
      } catch (err) {
        console.error('[todo] failed to delete task:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Create a task and assign it to the viewer. The selected list must
    // already be in the viewer's user_task_lists, matching the edit dialog.
    app.post('/api/tasks', async (req: Request, res: Response) => {
      try {
        const viewer = await resolveViewer(appkit, req);
        if (viewer.status !== 'ok') {
          res.status(403).json({ error: DENIED_MESSAGES[viewer.status] });
          return;
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        const str = (key: string) => {
          const value = body[key];
          return typeof value === 'string' ? value.trim() : '';
        };
        const name = str('name');
        const listId = str('listId');
        const statusId = str('statusId');
        const priorityId = str('priorityId');
        const dueDate = str('dueDate');
        const notes = str('notes');
        if (!name) {
          res.status(400).json({ error: 'Name is required.' });
          return;
        }
        if (!UUID_RE.test(listId) || !UUID_RE.test(statusId) || !UUID_RE.test(priorityId)) {
          res.status(400).json({ error: 'List, status, and priority are required.' });
          return;
        }
        if (dueDate !== '' && !DATE_RE.test(dueDate)) {
          res.status(400).json({ error: 'Due date must be a calendar date (YYYY-MM-DD).' });
          return;
        }
        const [listCheck, statusCheck, priorityCheck] = await Promise.all([
          appkit.lakebase.query(
            `SELECT 1 FROM user_task_lists utl
              WHERE utl.user_id = $1::uuid
                AND utl.task_list_id::text = $2
                AND utl.is_active`,
            [viewer.userId, listId],
          ),
          appkit.lakebase.query('SELECT status FROM task_statuses WHERE id::text = $1', [statusId]),
          appkit.lakebase.query('SELECT 1 FROM task_priority WHERE id::text = $1', [priorityId]),
        ]);
        if (listCheck.rows.length === 0) {
          res.status(400).json({ error: 'The selected list is not available to your user.' });
          return;
        }
        if (statusCheck.rows.length === 0) {
          res.status(400).json({ error: 'Unknown status.' });
          return;
        }
        if (priorityCheck.rows.length === 0) {
          res.status(400).json({ error: 'Unknown priority.' });
          return;
        }
        const statusLabel = String(statusCheck.rows[0].status);
        const completing = statusLabel === 'Complete' || statusLabel === 'Completed' || statusLabel === 'Canceled';
        // Relationships staged in the new-task dialog. The client dedupes by
        // otherTaskId, but the server dedupes again so a hand-written request
        // cannot insert the same pair twice. Everything is validated and
        // checked for visibility BEFORE the task is created, so a bad entry
        // fails the whole request without leaving an orphaned task behind.
        const uniqueRelationships: { otherTaskId: string; relationshipType: string }[] = [];
        if (Array.isArray(body.relationships) && (body.relationships as unknown[]).length > 0) {
          const rawRelationships = (body.relationships as Record<string, unknown>[])
            .map((rel) => ({
              otherTaskId: typeof rel.otherTaskId === 'string' ? rel.otherTaskId : '',
              relationshipType: typeof rel.relationshipType === 'string' ? rel.relationshipType : '',
            }))
            .filter((rel) => rel.otherTaskId !== '' && rel.relationshipType !== '');
          for (const rel of [...new Map(rawRelationships.map((r) => [r.otherTaskId, r])).values()]) {
            if (!UUID_RE.test(rel.otherTaskId) || !RELATIONSHIP_TYPES.includes(rel.relationshipType)) {
              res.status(400).json({ error: 'Each relationship needs a valid task and relationship type.' });
              return;
            }
            uniqueRelationships.push(rel);
          }
          if (uniqueRelationships.length > 0) {
            const otherTaskIds = uniqueRelationships.map((rel) => rel.otherTaskId);
            const visibleCheck = await appkit.lakebase.query(
              `WITH visible_tasks AS (
                   SELECT task_id FROM user_tasks WHERE user_id = $1::uuid
                   UNION
                   SELECT vt.task_id
                     FROM vessel_tasks vt
                     JOIN user_vessels uv ON uv.vessel_id = vt.vessel_id
                    WHERE uv.user_id = $1::uuid
                 )
               SELECT t.id::text AS id
                 FROM tasks t
                 JOIN visible_tasks vt ON vt.task_id = t.id
                WHERE t.id::text = ANY($2::text[])`,
              [viewer.userId, otherTaskIds],
            );
            const visibleIds = new Set(visibleCheck.rows.map((r) => String(r.id)));
            if (uniqueRelationships.some((rel) => !visibleIds.has(rel.otherTaskId))) {
              res.status(404).json({ error: 'One or more linked tasks are not available to your user.' });
              return;
            }
          }
        }
        const created = await appkit.lakebase.query(
          `INSERT INTO tasks
             (name, notes, list_id, due_date, status, priority, create_by, create_timestamp,
              update_by, change_timestamp, completed_timestamp, closed_by)
           VALUES ($1, $2, $3::uuid, $4::date, $5::uuid, $6::uuid, $7::uuid, now(),
                  $7::uuid, now(), ${completing ? 'now()' : 'NULL'}, ${completing ? '$7::uuid' : 'NULL'})
           RETURNING id::text AS id`,
          [name, notes === '' ? null : notes, listId, dueDate === '' ? null : dueDate, statusId, priorityId, viewer.userId],
        );
        const id = String(created.rows[0].id);
        const assignment = await appkit.lakebase.query(
          'INSERT INTO user_tasks (id, user_id, task_id) VALUES (gen_random_uuid(), $1::uuid, $2::uuid) RETURNING id::text AS id',
          [viewer.userId, id],
        );
        if (Array.isArray(body.tags) && (body.tags as unknown[]).length > 0) {
          const tags = [
            ...new Set(
              (body.tags as unknown[]).map((t) => (typeof t === 'string' ? t.trim() : '')).filter((t) => t !== ''),
            ),
          ];
          if (tags.length > 0) {
            await appkit.lakebase.query(
              `INSERT INTO user_task_tags (id, user_task_id, tag)
               SELECT gen_random_uuid(), $1::uuid, unnest($2::text[])`,
              [String(assignment.rows[0].id), tags],
            );
          }
        }
        // Insert both directions of each staged relationship now that the
        // new task id exists. Validation and visibility checks already ran
        // above, before the task was created.
        for (const rel of uniqueRelationships) {
          await appkit.lakebase.query(
            `INSERT INTO task_relationships
               (id, source_task_id, target_task_id, relation_type)
             SELECT * FROM (VALUES
               (gen_random_uuid(), $1::uuid, $2::uuid, $3::task_relation_type),
               (gen_random_uuid(), $2::uuid, $1::uuid, $4::task_relation_type)
             ) AS rows(id, source_task_id, target_task_id, relation_type)`,
            [id, rel.otherTaskId, rel.relationshipType, RELATIONSHIP_REVERSALS[rel.relationshipType]],
          );
        }
        res.status(201).json({ id, created: true });
      } catch (err) {
        console.error('[todo] failed to create task:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Edit a task. The task must be assigned to the viewer through
    // user_tasks (the same population scope as the board) — a viewer can
    // only edit tasks assigned to them. Every edit stamps update_by with
    // the viewer's user id and change_timestamp = now(). Moving a task into
    // a Complete/Canceled status stamps completed_timestamp/closed_by the
    // first time (they are never cleared on the way back out, to preserve
    // the completion history that views filter on). Tags attach to the
    // viewer's own user_tasks junction row (user_task_tags keyed by
    // user_tasks.id); the viewer's tag set is fully replaced on every edit.
    // All values are bound as parameters — only fixed column names are
    // interpolated, and reference ids are checked against their lookup
    // tables before the update runs.
    app.put('/api/tasks/:id', async (req: Request, res: Response) => {
      try {
        const viewer = await resolveViewer(appkit, req);
        if (viewer.status !== 'ok') {
          res.status(403).json({ error: DENIED_MESSAGES[viewer.status] });
          return;
        }
        const id = String(req.params.id ?? '');
        if (!UUID_RE.test(id)) {
          res.status(400).json({ error: 'A valid task id is required.' });
          return;
        }

        const assignment = await appkit.lakebase.query(
          `SELECT ut.id::text AS user_task_id,
                  t.status::text AS prior_status_id,
                  t.completed_timestamp
             FROM user_tasks ut
             JOIN tasks t ON t.id = ut.task_id
            WHERE ut.user_id = $1::uuid AND ut.task_id = $2::uuid`,
          [viewer.userId, id],
        );
        if (assignment.rows.length === 0) {
          res.status(404).json({ error: 'Task not found or not assigned to your user.' });
          return;
        }
        const userTaskId = String(assignment.rows[0].user_task_id);
        const priorStatusId = String(assignment.rows[0].prior_status_id);

        const body = (req.body ?? {}) as Record<string, unknown>;
        const str = (key: string) => {
          const value = body[key];
          return typeof value === 'string' ? value.trim() : '';
        };
        const name = str('name');
        const listId = str('listId');
        const statusId = str('statusId');
        const priorityId = str('priorityId');
        const dueDate = str('dueDate');
        const notes = str('notes');
        if (!name) {
          res.status(400).json({ error: 'Name is required.' });
          return;
        }
        if (!UUID_RE.test(listId)) {
          res.status(400).json({ error: 'A list is required.' });
          return;
        }
        if (!UUID_RE.test(statusId)) {
          res.status(400).json({ error: 'A status is required.' });
          return;
        }
        if (!UUID_RE.test(priorityId)) {
          res.status(400).json({ error: 'A priority is required.' });
          return;
        }
        if (dueDate !== '' && !DATE_RE.test(dueDate)) {
          res.status(400).json({ error: 'Due date must be a calendar date (YYYY-MM-DD).' });
          return;
        }
        if (!Array.isArray(body.tags)) {
          res.status(400).json({ error: 'tags must be an array.' });
          return;
        }
        const tags = [
          ...new Set(
            (body.tags as unknown[])
              .map((t) => (typeof t === 'string' ? t.trim() : ''))
              .filter((t) => t !== ''),
          ),
        ];
        if (tags.some((t) => t.length > 100)) {
          res.status(400).json({ error: 'Tag values must be at most 100 characters.' });
          return;
        }

        // Validate reference ids against their lookup tables and learn the
        // new status label for the completion stamp.
        const statusCheck = await appkit.lakebase.query(
          'SELECT status FROM task_statuses WHERE id::text = $1',
          [statusId],
        );
        if (statusCheck.rows.length === 0) {
          res.status(400).json({ error: 'Unknown status.' });
          return;
        }
        const listCheck = await appkit.lakebase.query(
          `SELECT 1
             FROM user_task_lists utl
             JOIN task_lists l ON l.id = utl.task_list_id
            WHERE utl.user_id = $1::uuid
              AND utl.task_list_id::text = $2
              AND utl.is_active`,
            [viewer.userId, listId],
        );
        if (listCheck.rows.length === 0) {
          res.status(400).json({ error: 'Unknown list.' });
          return;
        }
        const priorityCheck = await appkit.lakebase.query(
          'SELECT 1 FROM task_priority WHERE id::text = $1',
          [priorityId],
        );
        if (priorityCheck.rows.length === 0) {
          res.status(400).json({ error: 'Unknown priority.' });
          return;
        }
        const statusLabel = String(statusCheck.rows[0].status);
        const completing =
          statusId !== priorStatusId && (statusLabel === 'Complete' || statusLabel === 'Completed' || statusLabel === 'Canceled');

        const setPairs: { col: string; val?: unknown; sql?: string; cast?: string }[] = [
          { col: 'name', val: name },
          { col: 'list_id', val: listId, cast: 'uuid' },
          { col: 'status', val: statusId, cast: 'uuid' },
          { col: 'priority', val: priorityId, cast: 'uuid' },
          { col: 'due_date', val: dueDate === '' ? null : dueDate, cast: 'date' },
          { col: 'notes', val: notes === '' ? null : notes },
          { col: 'update_by', val: viewer.userId, cast: 'uuid' },
          { col: 'change_timestamp', sql: 'now()' },
        ];
        if (completing) {
          setPairs.push({ col: 'completed_timestamp', sql: 'now()' });
          setPairs.push({ col: 'closed_by', val: viewer.userId, cast: 'uuid' });
        }
        let param = 0;
        const setClause = setPairs
          .map(
            (p) => `${p.col} = ${p.sql != null ? p.sql : `$${++param}${p.cast ? `::${p.cast}` : ''}`}`,
          )
          .join(', ');
        const params = setPairs.filter((p) => p.sql == null).map((p) => p.val);
        params.push(id);
        await appkit.lakebase.query(
          `UPDATE public.tasks SET ${setClause} WHERE id::text = $${param + 1}`,
          params,
        );

        // Replace the viewer's tag set on their user_tasks junction row.
        await appkit.lakebase.query('DELETE FROM public.user_task_tags WHERE user_task_id::text = $1', [
          userTaskId,
        ]);
        if (tags.length > 0) {
          await appkit.lakebase.query(
            `INSERT INTO public.user_task_tags (id, user_task_id, tag)
             SELECT gen_random_uuid(), $1::uuid, unnest($2::text[])`,
            [userTaskId, tags],
          );
        }
        res.json({ id, updated: true });
      } catch (err) {
        console.error('[todo] failed to update task:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Task candidates for the new-task dialog: every task the viewer can see,
    // ordered most recently modified first. There is no current task yet to
    // exclude, so this variant has no id parameter.
    app.get('/api/tasks/linkable', async (req: Request, res: Response) => {
      try {
        const viewer = await resolveViewer(appkit, req);
        if (viewer.status !== 'ok') {
          res.status(403).json({ error: DENIED_MESSAGES[viewer.status] });
          return;
        }
        const result = await appkit.lakebase.query(
          `SELECT t.id::text AS id,
                  t.name,
                  t.change_timestamp::text AS modified_at
             FROM tasks t
            WHERE EXISTS (SELECT 1 FROM user_tasks ut
                            WHERE ut.user_id = $1::uuid AND ut.task_id = t.id)
               OR EXISTS (SELECT 1 FROM vessel_tasks vt
                            JOIN user_vessels uv ON uv.vessel_id = vt.vessel_id
                           WHERE uv.user_id = $1::uuid AND vt.task_id = t.id)
            ORDER BY t.change_timestamp DESC, t.name ASC, t.id`,
          [viewer.userId],
        );
        res.json({
          tasks: result.rows.map((r) => ({
            id: String(r.id),
            name: String(r.name),
            modified_at: r.modified_at == null ? null : String(r.modified_at),
          })),
        });
      } catch (err) {
        console.error('[todo] failed to load linkable tasks:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Task candidates for linking: tasks assigned to the viewer or tasks on
    // any vessel associated with the viewer through user_vessels. Excludes the
    // task being edited and orders the picker by most recently modified first.
    app.get('/api/tasks/:id/linkable', async (req: Request, res: Response) => {
      try {
        const viewer = await resolveViewer(appkit, req);
        if (viewer.status !== 'ok') {
          res.status(403).json({ error: DENIED_MESSAGES[viewer.status] });
          return;
        }
        const id = String(req.params.id ?? '');
        if (!UUID_RE.test(id)) {
          res.status(400).json({ error: 'A valid task id is required.' });
          return;
        }
        const result = await appkit.lakebase.query(
          `SELECT t.id::text AS id,
                  t.name,
                  t.change_timestamp::text AS modified_at
             FROM tasks t
            WHERE t.id::text <> $1
              AND (EXISTS (SELECT 1 FROM user_tasks ut
                            WHERE ut.user_id = $2::uuid AND ut.task_id = t.id)
                   OR EXISTS (SELECT 1 FROM vessel_tasks vt
                               JOIN user_vessels uv ON uv.vessel_id = vt.vessel_id
                              WHERE uv.user_id = $2::uuid AND vt.task_id = t.id))
            ORDER BY t.change_timestamp DESC, t.name ASC, t.id`,
          [id, viewer.userId],
        );
        res.json({
          tasks: result.rows.map((r) => ({
            id: String(r.id),
            name: String(r.name),
            modified_at: r.modified_at == null ? null : String(r.modified_at),
          })),
        });
      } catch (err) {
        console.error('[todo] failed to load linkable tasks:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Related tasks as seen from the current task. Relationship pairs are
    // inserted in both directions; the source row describes the direction.
    app.get('/api/tasks/:id/relationships', async (req: Request, res: Response) => {
      try {
        const id = String(req.params.id ?? '');
        if (!UUID_RE.test(id)) {
          res.status(400).json({ error: 'A valid task id is required.' });
          return;
        }
        const result = await appkit.lakebase.query(
          `SELECT o.id::text AS id,
                  o.name,
                  o.status::text AS status_id,
                  s.status AS status_label,
                  tr.relation_type::text AS relation_type,
                  CASE tr.relation_type
                    WHEN 'subtask_of' THEN 'Subtask of'
                    WHEN 'parent_of' THEN 'Parent of'
                    WHEN 'related_to' THEN 'Related to'
                    WHEN 'blocks' THEN 'Blocks'
                    WHEN 'blocked_by' THEN 'Blocked by'
                    WHEN 'cloned_from' THEN 'Cloned from'
                    WHEN 'cloned_to' THEN 'Cloned to'
                  END AS relationship
             FROM task_relationships tr
             JOIN tasks o ON o.id = tr.target_task_id
             LEFT JOIN task_statuses s ON s.id = o.status
            WHERE tr.source_task_id::text = $1
            ORDER BY o.name, o.id`,
          [id],
        );
        res.json({ tasks: result.rows.map((r) => ({
          id: String(r.id),
          name: String(r.name),
          status_id: String(r.status_id),
          status_label: r.status_label == null ? null : String(r.status_label),
          relation_type: String(r.relation_type),
          relationship: String(r.relationship),
          completed: r.status_label === 'Complete' || r.status_label === 'Completed' || r.status_label === 'Canceled',
        })) });
      } catch (err) {
        console.error('[todo] failed to load related tasks:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Full detail needed to open another task's edit dialog in place.
    app.get('/api/tasks/:id/detail', async (req: Request, res: Response) => {
      try {
        const viewer = await resolveViewer(appkit, req);
        if (viewer.status !== 'ok') {
          res.status(403).json({ error: DENIED_MESSAGES[viewer.status] });
          return;
        }
        const id = String(req.params.id ?? '');
        if (!UUID_RE.test(id)) {
          res.status(400).json({ error: 'A valid task id is required.' });
          return;
        }
        const result = await appkit.lakebase.query(
          `SELECT t.id::text AS id,
                  t.name,
                  t.notes,
                  t.due_date::text AS due_date,
                  t.completed_timestamp::text AS completed_timestamp,
                  t.status::text AS status_id,
                  s.status AS status_label,
                  t.priority::text AS priority_id,
                  p.priority AS priority_label,
                  p.sort AS priority_order,
                  t.list_id::text AS list_id,
                  l.list_name,
                  l.color AS list_color,
                  CASE
                    WHEN EXISTS (SELECT 1 FROM user_task_lists utl
                                  WHERE utl.user_id = $1::uuid AND utl.task_list_id = l.id)
                    THEN l.list_name
                    ELSE l.list_name || ' (' ||
                         COALESCE((SELECT v.name FROM vessel_task_lists vtl
                                  JOIN vessels v ON v.id = vtl.vessel_id
                                  WHERE vtl.task_list_id = l.id ORDER BY v.name LIMIT 1),
                                  (SELECT u.name FROM user_task_lists utl
                                  JOIN users u ON u.id = utl.user_id
                                  WHERE utl.task_list_id = l.id ORDER BY u.name LIMIT 1), 'unknown') || ' list)'
                  END AS display_list_name,
                  t.create_by::text AS created_by_id,
                  cb.name AS created_by_name,
                  t.create_timestamp::text AS created_at,
                  t.update_by::text AS updated_by_id,
                  ub.name AS updated_by_name,
                  t.change_timestamp::text AS updated_at,
                  t.closed_by::text AS completed_by_id,
                  cby.name AS completed_by_name,
                  COALESCE((SELECT COUNT(DISTINCT c.id)
                             FROM tasks c
                             JOIN task_relationships tr ON
                                  (tr.source_task_id = c.id AND tr.target_task_id = t.id AND tr.relation_type = 'subtask_of')
                           OR (tr.source_task_id = t.id AND tr.target_task_id = c.id AND tr.relation_type = 'parent_of')
                             LEFT JOIN task_statuses cs ON cs.id = c.status
                            WHERE COALESCE(cs.status, '') NOT IN ('Complete', 'Completed', 'Canceled')), 0) AS open_subtask_count,
                  COALESCE((SELECT array_agg(DISTINCT c.name ORDER BY c.name)
                             FROM tasks c
                             JOIN task_relationships tr ON
                                  (tr.source_task_id = c.id AND tr.target_task_id = t.id AND tr.relation_type = 'subtask_of')
                           OR (tr.source_task_id = t.id AND tr.target_task_id = c.id AND tr.relation_type = 'parent_of')
                             LEFT JOIN task_statuses cs ON cs.id = c.status
                            WHERE COALESCE(cs.status, '') NOT IN ('Complete', 'Completed', 'Canceled')), '{}') AS open_subtask_names,
                  COALESCE((SELECT array_agg(DISTINCT v.name ORDER BY v.name)
                             FROM vessel_tasks vt JOIN vessels v ON v.id = vt.vessel_id
                            WHERE vt.task_id = t.id), '{}') AS vessel_list_names,
                  COALESCE((SELECT array_agg(utt.tag ORDER BY utt.tag)
                             FROM user_tasks utg JOIN user_task_tags utt ON utt.user_task_id = utg.id
                            WHERE utg.user_id = $1::uuid AND utg.task_id = t.id), '{}') AS tags
             FROM tasks t
             LEFT JOIN task_statuses s ON s.id = t.status
             LEFT JOIN task_priority p ON p.id = t.priority
             LEFT JOIN task_lists l ON l.id = t.list_id
             LEFT JOIN users cb ON cb.id = t.create_by
             LEFT JOIN users ub ON ub.id = t.update_by
             LEFT JOIN users cby ON cby.id = t.closed_by
            WHERE t.id::text = $2
              AND EXISTS (SELECT 1 FROM user_tasks ut WHERE ut.user_id = $1::uuid AND ut.task_id::text = $2)`,
          [viewer.userId, id],
        );
        if (result.rows.length === 0) {
          res.status(404).json({ error: 'Task not found or not assigned to your user.' });
          return;
        }
        const r = result.rows[0];
        res.json({
          id: String(r.id),
          name: String(r.name),
          notes: r.notes == null ? null : String(r.notes),
          due_date: r.due_date == null ? null : String(r.due_date),
          completed_timestamp: r.completed_timestamp == null ? null : String(r.completed_timestamp),
          status_id: String(r.status_id),
          status_label: r.status_label == null ? null : String(r.status_label),
          priority_id: String(r.priority_id),
          priority_label: r.priority_label == null ? null : String(r.priority_label),
          priority_order: r.priority_order == null ? null : Number(r.priority_order),
          list_id: String(r.list_id),
          list_name: r.list_name == null ? null : String(r.list_name),
          list_color: r.list_color == null ? null : String(r.list_color),
          display_list_name: r.display_list_name == null ? null : String(r.display_list_name),
          created_by: r.created_by_name ?? r.created_by_id,
          created_at: r.created_at == null ? null : String(r.created_at),
          updated_by: r.updated_by_name ?? r.updated_by_id,
          updated_at: r.updated_at == null ? null : String(r.updated_at),
          completed_by: r.completed_by_name ?? r.completed_by_id,
          completed_at: r.completed_at == null ? null : String(r.completed_at),
          vessel_list_names: Array.isArray(r.vessel_list_names) ? r.vessel_list_names.map(String) : [],
          related_task_count: 0,
          active_linked_task_count: 0,
          open_subtask_count: Number(r.open_subtask_count ?? 0),
          open_subtask_names: Array.isArray(r.open_subtask_names) ? r.open_subtask_names.map(String) : [],
          other_user_count: 0,
          other_user_names: [],
          vessel_task_count: 0,
          tags: Array.isArray(r.tags) ? r.tags.map(String) : [],
          parent_ids: [],
          from_filter: false,
        });
      } catch (err) {
        console.error('[todo] failed to load task detail:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Clone a task: same list, priority, due date, and the viewer's
    // tags, but the name gets a " (Clone)" suffix (never stacked) so the
    // two tasks are not confused. Notes stay empty and the status defaults
    // to "Not Started".
    // The original and the clone are linked with cloned_to / cloned_from
    // relationship rows in both directions.
    app.post('/api/tasks/:id/clone', async (req: Request, res: Response) => {
      try {
        const viewer = await resolveViewer(appkit, req);
        if (viewer.status !== 'ok') {
          res.status(403).json({ error: DENIED_MESSAGES[viewer.status] });
          return;
        }
        const id = String(req.params.id ?? '');
        if (!UUID_RE.test(id)) {
          res.status(400).json({ error: 'A valid task id is required.' });
          return;
        }
        // The source must be visible to the viewer (their own tasks or tasks
        // on their vessels), matching the scope of the linkable-task list.
        const source = await appkit.lakebase.query(
          `SELECT t.name,
                  t.list_id::text AS list_id,
                  t.priority::text AS priority_id,
                  t.due_date::text AS due_date,
                  COALESCE((SELECT array_agg(utt.tag ORDER BY utt.tag)
                              FROM user_tasks utg
                              JOIN user_task_tags utt ON utt.user_task_id = utg.id
                             WHERE utg.user_id = $1::uuid AND utg.task_id = t.id), '{}') AS tags
             FROM tasks t
            WHERE t.id::text = $2
              AND (EXISTS (SELECT 1 FROM user_tasks ut
                             WHERE ut.user_id = $1::uuid AND ut.task_id = t.id)
                   OR EXISTS (SELECT 1 FROM vessel_tasks vt
                                JOIN user_vessels uv ON uv.vessel_id = vt.vessel_id
                               WHERE uv.user_id = $1::uuid AND vt.task_id = t.id))`,
          [viewer.userId, id],
        );
        if (source.rows.length === 0) {
          res.status(404).json({ error: 'This task is not available to your user.' });
          return;
        }
        const sourceRow = source.rows[0];
        const statusResult = await appkit.lakebase.query(
          `SELECT id::text AS id FROM task_statuses WHERE status = 'Not Started' LIMIT 1`,
        );
        if (statusResult.rows.length === 0) {
          res.status(500).json({ error: 'A "Not Started" status is not configured.' });
          return;
        }
        const tags = Array.isArray(sourceRow.tags) ? sourceRow.tags.map(String) : [];
        // Suffix the clone's name so it is not confused with the original;
        // cloning a clone replaces the existing suffix instead of stacking one.
        const cloneName = `${String(sourceRow.name).replace(/\s*\(Clone\)$/i, '').trimEnd()} (Clone)`;
        const created = await appkit.lakebase.query(
          `INSERT INTO tasks
             (name, notes, list_id, due_date, status, priority, create_by, create_timestamp,
              update_by, change_timestamp, completed_timestamp, closed_by)
           VALUES ($1, NULL, $2::uuid, $3::date, $4::uuid, $5::uuid, $6::uuid, now(),
                   $6::uuid, now(), NULL, NULL)
           RETURNING id::text AS id`,
          [
            cloneName,
            sourceRow.list_id == null ? null : String(sourceRow.list_id),
            sourceRow.due_date == null ? null : String(sourceRow.due_date),
            String(statusResult.rows[0].id),
            sourceRow.priority_id == null ? null : String(sourceRow.priority_id),
            viewer.userId,
          ],
        );
        const newId = String(created.rows[0].id);
        const assignment = await appkit.lakebase.query(
          'INSERT INTO user_tasks (id, user_id, task_id) VALUES (gen_random_uuid(), $1::uuid, $2::uuid) RETURNING id::text AS id',
          [viewer.userId, newId],
        );
        if (tags.length > 0) {
          await appkit.lakebase.query(
            `INSERT INTO user_task_tags (id, user_task_id, tag)
             SELECT gen_random_uuid(), $1::uuid, unnest($2::text[])`,
            [String(assignment.rows[0].id), tags],
          );
        }
        await appkit.lakebase.query(
          `INSERT INTO task_relationships
             (id, source_task_id, target_task_id, relation_type)
           SELECT * FROM (VALUES
             (gen_random_uuid(), $1::uuid, $2::uuid, 'cloned_to'::task_relation_type),
             (gen_random_uuid(), $2::uuid, $1::uuid, 'cloned_from'::task_relation_type)
           ) AS rows(id, source_task_id, target_task_id, relation_type)`,
          [id, newId],
        );
        res.status(201).json({ id: newId, cloned: true });
      } catch (err) {
        console.error('[todo] failed to clone task:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Add one selected forward relationship plus its reversed counterpart.
    // Selection means source = current task and target = selected task.
    app.post('/api/tasks/:id/relationships', async (req: Request, res: Response) => {
      try {
        const viewer = await resolveViewer(appkit, req);
        if (viewer.status !== 'ok') {
          res.status(403).json({ error: DENIED_MESSAGES[viewer.status] });
          return;
        }
        const id = String(req.params.id ?? '');
        const body = (req.body ?? {}) as Record<string, unknown>;
        const otherTaskId = String(body.otherTaskId ?? '');
        const relationType = String(body.relationshipType ?? body.relationType ?? '');
        if (!UUID_RE.test(id) || !UUID_RE.test(otherTaskId)) {
          res.status(400).json({ error: 'Both tasks must have valid ids.' });
          return;
        }
        if (id === otherTaskId) {
          res.status(400).json({ error: 'A task cannot link to itself.' });
          return;
        }
        const reversals: Record<string, string> = {
          subtask_of: 'parent_of',
          parent_of: 'subtask_of',
          related_to: 'related_to',
          blocks: 'blocked_by',
          blocked_by: 'blocks',
        };
        const reverseType = reversals[relationType];
        if (reverseType === undefined) {
          res.status(400).json({ error: 'Relationship type must be subtask_of, parent_of, related_to, blocks, or blocked_by.' });
          return;
        }
        const taskCheck = await appkit.lakebase.query(
          `WITH visible_tasks AS (
               SELECT task_id FROM user_tasks WHERE user_id = $1::uuid
               UNION
               SELECT vt.task_id
                 FROM vessel_tasks vt
                 JOIN user_vessels uv ON uv.vessel_id = vt.vessel_id
                WHERE uv.user_id = $1::uuid
             )
           SELECT t.id::text AS id
             FROM tasks t
             JOIN visible_tasks vt ON vt.task_id = t.id
            WHERE t.id::text IN ($2::text, $3::text)`,
          [viewer.userId, id, otherTaskId],
        );
        if (taskCheck.rows.length !== 2) {
          res.status(404).json({ error: 'One or both tasks are not available to your user.' });
          return;
        }
        const duplicateCheck = await appkit.lakebase.query(
          `SELECT 1 FROM task_relationships tr
            WHERE tr.source_task_id::text IN ($1::text, $2::text)
              AND tr.target_task_id::text IN ($1::text, $2::text)
              AND tr.source_task_id <> tr.target_task_id
            LIMIT 1`,
          [id, otherTaskId],
        );
        if (duplicateCheck.rows.length > 0) {
          res.status(409).json({ error: 'These tasks already have a relationship.' });
          return;
        }
        await appkit.lakebase.query(
          `INSERT INTO task_relationships
             (id, source_task_id, target_task_id, relation_type)
           SELECT * FROM (VALUES
             (gen_random_uuid(), $1::uuid, $2::uuid, $3::task_relation_type),
              (gen_random_uuid(), $2::uuid, $1::uuid, $4::task_relation_type)
            ) AS rows(id, source_task_id, target_task_id, relation_type)`,
          [id, otherTaskId, relationType, reverseType],
        );
        // Relationship edits are task edits for audit purposes, but do not
        // alter any of the task's editable form values.
        await appkit.lakebase.query(
          `UPDATE tasks
              SET update_by = $1::uuid, change_timestamp = now()
            WHERE id::text = $2`,
          [viewer.userId, id],
        );
        res.json({ id, otherTaskId, linked: true });
      } catch (err) {
        console.error('[todo] failed to link tasks:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // One-tap completion from the list view. This intentionally stamps only
    // the completion/audit columns and leaves the rest of the task untouched.
    app.post('/api/tasks/:id/complete', async (req: Request, res: Response) => {
      try {
        const viewer = await resolveViewer(appkit, req);
        if (viewer.status !== 'ok') {
          res.status(403).json({ error: DENIED_MESSAGES[viewer.status] });
          return;
        }
        const id = String(req.params.id ?? '');
        if (!UUID_RE.test(id)) {
          res.status(400).json({ error: 'A valid task id is required.' });
          return;
        }
        const statusResult = await appkit.lakebase.query(
          'SELECT id::text AS id FROM task_statuses WHERE status IN (\'Complete\', \'Completed\') ORDER BY id LIMIT 1',
        );
        if (statusResult.rows.length === 0) {
          res.status(500).json({ error: 'A Complete status is not configured.' });
          return;
        }
        const completeStatusId = String(statusResult.rows[0].id);
        const result = await appkit.lakebase.query(
          `UPDATE tasks
              SET status = $2::uuid,
                  completed_timestamp = now(),
                  closed_by = $3::uuid,
                  update_by = $3::uuid,
                  change_timestamp = now()
            WHERE id::text = $1
              AND EXISTS (SELECT 1 FROM user_tasks ut WHERE ut.user_id = $3::uuid AND ut.task_id = tasks.id)
            RETURNING id::text AS id`,
          [id, completeStatusId, viewer.userId],
        );
        if (result.rows.length === 0) {
          res.status(404).json({ error: 'Task not found or not assigned to your user.' });
          return;
        }
        res.json({ id, completed: true });
      } catch (err) {
        console.error('[todo] failed to complete task:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });
  });
}
