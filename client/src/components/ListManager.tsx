import { useEffect, useState } from 'react';

interface ManagedList {
  mapping_id: string;
  list_id: string;
  list_name: string;
  color: string | null;
  is_active: boolean;
}

const LIST_COLORS = [
  'silver', 'gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red',
];

const inputClass =
  'h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground';
const buttonClass =
  'h-8 rounded-md border border-input bg-background px-3 text-sm text-foreground hover:bg-muted disabled:opacity-50';

export function ListManager({
  onClose,
  onChanged,
}: {
  onClose: () => void;
  onChanged: () => void;
}) {
  const [lists, setLists] = useState<ManagedList[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [newName, setNewName] = useState('');
  const [newColor, setNewColor] = useState('blue');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editColor, setEditColor] = useState('');

  const refreshLists = async () => {
    setError(null);
    try {
      const res = await fetch('/api/lists');
      if (!res.ok) throw new Error(`Failed to load lists: ${res.statusText}`);
      const data = (await res.json()) as { lists: ManagedList[] };
      setLists(data.lists);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load lists');
    }
  };

  useEffect(() => {
    void refreshLists();
  }, []);

  const readError = async (res: Response) => {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    return body?.error ?? `Request failed: ${res.statusText}`;
  };

  const createList = async () => {
    const name = newName.trim();
    if (!name) {
      setError('List name is required.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const res = await fetch('/api/lists', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, color: newColor }),
      });
      if (!res.ok) throw new Error(await readError(res));
      setNewName('');
      await refreshLists();
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create list');
    } finally {
      setSaving(false);
    }
  };

  const startEdit = (list: ManagedList) => {
    setEditingId(list.mapping_id);
    setEditName(list.list_name);
    setEditColor(list.color ?? '');
    setError(null);
  };

  const updateList = async (list: ManagedList, is_active?: boolean) => {
    const payload: Record<string, unknown> = {
      name: editingId === list.mapping_id ? editName.trim() : list.list_name,
      color: editingId === list.mapping_id ? editColor || null : list.color,
      is_active: is_active ?? list.is_active,
    };
    if (!String(payload.name)) {
      setError('List name is required.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/lists/${encodeURIComponent(list.mapping_id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(await readError(res));
      setEditingId(null);
      await refreshLists();
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update list');
    } finally {
      setSaving(false);
    }
  };

  const copyList = async (list: ManagedList) => {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/lists/${encodeURIComponent(list.mapping_id)}/copy`, {
        method: 'POST',
      });
      if (!res.ok) throw new Error(await readError(res));
      await refreshLists();
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to copy list');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Manage lists"
      onClick={onClose}
    >
      <div
        className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-lg border border-border bg-background p-6 shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-lg font-semibold text-foreground">Manage lists</h3>
          <button type="button" className={buttonClass} onClick={onClose}>
            Close
          </button>
        </div>
        {error != null && (
          <div className="mt-3 rounded-md bg-destructive/10 p-3 text-destructive">{error}</div>
        )}

        <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-center">
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="New list name"
            aria-label="New list name"
            className={`${inputClass} flex-1`}
          />
          <select
            value={newColor}
            onChange={(e) => setNewColor(e.target.value)}
            aria-label="New list color"
            className={inputClass}
          >
            {LIST_COLORS.map((color) => (
              <option key={color} value={color}>{color}</option>
            ))}
          </select>
          <button
            type="button"
            onClick={createList}
            disabled={saving}
            className="h-9 rounded-md bg-primary px-4 text-sm text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            Create list
          </button>
        </div>

        {lists == null ? (
          <p className="mt-4 text-sm text-muted-foreground">Loading lists…</p>
        ) : lists.length === 0 ? (
          <p className="mt-4 text-sm text-muted-foreground">No lists are available.</p>
        ) : (
          <ul className="mt-4 space-y-2">
            {lists.map((list) => (
              <li key={list.mapping_id} className="rounded-md border border-border p-3">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <input
                    value={editingId === list.mapping_id ? editName : list.list_name}
                    onChange={(e) => {
                      if (editingId === list.mapping_id) setEditName(e.target.value);
                    }}
                    disabled={editingId !== list.mapping_id}
                    aria-label="List name"
                    className={`${inputClass} flex-1`}
                  />
                  <select
                    value={editingId === list.mapping_id ? editColor : list.color ?? ''}
                    onChange={(e) => {
                      if (editingId === list.mapping_id) setEditColor(e.target.value);
                    }}
                    disabled={editingId !== list.mapping_id}
                    aria-label="List color"
                    className={inputClass}
                  >
                    <option value="">None</option>
                    {LIST_COLORS.map((color) => (
                      <option key={color} value={color}>{color}</option>
                    ))}
                  </select>
                  <span
                    className={`inline-flex min-h-8 items-center rounded-md px-2 text-xs font-medium ${
                      list.is_active ? 'bg-success/10 text-success' : 'bg-muted text-muted-foreground'
                    }`}
                  >
                    {list.is_active ? 'Active' : 'Deactivated'}
                  </span>
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {editingId === list.mapping_id ? (
                    <>
                      <button
                        type="button"
                        onClick={() => updateList(list)}
                        disabled={saving}
                        className={buttonClass}
                      >
                        Save
                      </button>
                      <button type="button" onClick={() => setEditingId(null)} className={buttonClass}>
                        Cancel
                      </button>
                    </>
                  ) : (
                    <>
                      <button type="button" onClick={() => startEdit(list)} className={buttonClass}>
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => copyList(list)}
                        disabled={saving}
                        className={buttonClass}
                      >
                        Copy
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => updateList(list, !list.is_active)}
                    disabled={saving}
                    className={buttonClass}
                  >
                    {list.is_active ? 'Deactivate' : 'Reactivate'}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
