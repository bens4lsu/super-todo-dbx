// Validation tests for the Task View Filter Specification v1 evaluator
// (spec §10.8: nested AND/OR precedence, strict JSON, null date/completion
// fields, tag operators, relationship existence, relative dates, subtask
// modes). Only pure functions are tested here — SQL evaluation is exercised
// end-to-end against the live database by the app.

import { describe, expect, it } from 'vitest';
import { validateInstructions } from './todo';

const UUID_A = '03ff3447-e799-4950-9da0-d8a46be24ccc'; // Complete
const UUID_B = '71a3f7b6-5769-4b5a-b470-ff975bf9c649'; // Canceled

describe('validateInstructions', () => {
  it('accepts a valid kanban document (spec §8.1 shape)', () => {
    const { errors, view } = validateInstructions({
      version: 1,
      layout: 'kanban',
      group: { by: 'list' },
      sort: [
        { field: 'priority_order', direction: 'asc', nulls: 'last' },
        { field: 'due_date', direction: 'asc', nulls: 'first' },
        { field: 'name', direction: 'asc' },
      ],
      include: { subtasks: { mode: 'all' } },
      filter: {
        type: 'and',
        children: [
          {
            type: 'or',
            children: [
              { field: 'status', operator: 'in', values: [UUID_A, UUID_B] },
              { field: 'status', operator: 'is_null' },
            ],
          },
          {
            type: 'or',
            children: [
              { field: 'completed_timestamp', operator: 'is_null' },
              {
                field: 'completed_timestamp',
                operator: 'gt',
                value: { type: 'relative', anchor: 'now', offset: { amount: -31, unit: 'days' } },
              },
            ],
          },
          { field: 'tag', operator: 'not_any', values: ['urgent'] },
          { field: 'pulled_into_user', operator: 'not_exists' },
        ],
      },
    });
    expect(errors).toEqual([]);
    expect(view).not.toBeNull();
    expect(view?.layout).toBe('kanban');
    expect(view?.groupBy).toBe('list');
    expect(view?.subtaskMode).toBe('all');
    expect(view?.sort).toHaveLength(3);
  });

  it('accepts an empty filter object as "no filter"', () => {
    const { errors, view } = validateInstructions({ version: 1, layout: 'table', group: { by: 'none' }, filter: {} });
    expect(errors).toEqual([]);
    expect(view?.filter).toBeUndefined();
  });

  it('rejects unknown versions', () => {
    const { errors } = validateInstructions({ version: 2, layout: 'list', group: { by: 'none' } });
    expect(errors.some((e) => e.path === 'version')).toBe(true);
  });

  it('rejects unknown layouts and group.by values', () => {
    const { errors } = validateInstructions({ version: 1, layout: 'gantt', group: { by: 'user' } });
    expect(errors.some((e) => e.path === 'layout')).toBe(true);
    expect(errors.some((e) => e.path === 'group.by')).toBe(true);
  });

  it('rejects the created_at field (not in the allowlist, spec §2)', () => {
    const { errors } = validateInstructions({
      version: 1,
      layout: 'list',
      group: { by: 'none' },
      filter: { field: 'created_at', operator: 'gt', value: { type: 'absolute', timestamp: '2026-12-01T00:00:00Z' } },
    });
    expect(errors.some((e) => e.path === 'filter.field')).toBe(true);
  });

  it('rejects `in` on pulled_into_user (only exists/not_exists allowed)', () => {
    const { errors } = validateInstructions({
      version: 1,
      layout: 'list',
      group: { by: 'none' },
      filter: { field: 'pulled_into_user', operator: 'in', values: [UUID_A] },
    });
    expect(errors.some((e) => e.path === 'filter.operator')).toBe(true);
  });

  it('rejects placeholder/non-UUID values in UUID fields (the stored Default-row bug)', () => {
    const { errors } = validateInstructions({
      version: 1,
      layout: 'kanban',
      group: { by: 'list' },
      filter: { field: 'list', operator: 'in', values: ['<task-list-uuid>'] },
    });
    expect(errors.some((e) => e.path === 'filter.values[0]')).toBe(true);
  });

  it('rejects value and values supplied together', () => {
    const { errors } = validateInstructions({
      version: 1,
      layout: 'list',
      group: { by: 'none' },
      filter: { field: 'name', operator: 'eq', value: 'x', values: ['x'] },
    });
    expect(errors.some((e) => e.path === 'filter.values')).toBe(true);
  });

  it('rejects values on is_null', () => {
    const { errors } = validateInstructions({
      version: 1,
      layout: 'list',
      group: { by: 'none' },
      filter: { field: 'due_date', operator: 'is_null', values: [UUID_A] },
    });
    expect(errors.some((e) => e.path === 'filter.values')).toBe(true);
  });

  it('rejects empty values arrays', () => {
    const { errors } = validateInstructions({
      version: 1,
      layout: 'list',
      group: { by: 'none' },
      filter: { field: 'tag', operator: 'any', values: [] },
    });
    expect(errors.some((e) => e.path === 'filter.values')).toBe(true);
  });

  it('rejects relative values missing anchor or with a bad unit', () => {
    const noAnchor = validateInstructions({
      version: 1,
      layout: 'list',
      group: { by: 'none' },
      filter: {
        field: 'completed_timestamp',
        operator: 'gt',
        value: { type: 'relative', offset: { amount: -31, unit: 'days' } },
      },
    });
    expect(noAnchor.errors.some((e) => e.path === 'filter.value')).toBe(true);

    const badUnit = validateInstructions({
      version: 1,
      layout: 'list',
      group: { by: 'none' },
      filter: {
        field: 'completed_timestamp',
        operator: 'gt',
        value: { type: 'relative', anchor: 'now', offset: { amount: -1, unit: 'fortnights' } },
      },
    });
    expect(badUnit.errors.some((e) => e.path === 'filter.value')).toBe(true);
  });

  it('rejects absolute timestamps without a timezone designator', () => {
    const { errors } = validateInstructions({
      version: 1,
      layout: 'list',
      group: { by: 'none' },
      filter: {
        field: 'completed_timestamp',
        operator: 'gt',
        value: { type: 'absolute', timestamp: '2026-12-01T00:00:00' },
      },
    });
    expect(errors.some((e) => e.path === 'filter.value')).toBe(true);
  });

  it('rejects branches with empty children', () => {
    const { errors } = validateInstructions({
      version: 1,
      layout: 'list',
      group: { by: 'none' },
      filter: { type: 'and', children: [] },
    });
    expect(errors.some((e) => e.path === 'filter.children')).toBe(true);
  });

  it('validates nested AND/OR trees and reports deep JSON paths', () => {
    const { errors } = validateInstructions({
      version: 1,
      layout: 'list',
      group: { by: 'none' },
      filter: {
        type: 'and',
        children: [
          { type: 'or', children: [{ field: 'status', operator: 'eq', value: 'not-a-uuid' }] },
        ],
      },
    });
    expect(errors.some((e) => e.path === 'filter.children[0].children[0].value')).toBe(true);
  });

  it('rejects invalid subtask modes and unknown sort fields', () => {
    const { errors } = validateInstructions({
      version: 1,
      layout: 'list',
      group: { by: 'none' },
      include: { subtasks: { mode: 'some' } },
      sort: [{ field: 'created_at', direction: 'asc' }],
    });
    expect(errors.some((e) => e.path === 'include.subtasks.mode')).toBe(true);
    expect(errors.some((e) => e.path === 'sort[0].field')).toBe(true);
  });
});
