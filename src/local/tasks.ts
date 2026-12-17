import { randomBytes } from 'node:crypto';
import type { InboxItem, TaskPriority, TaskSeverity } from '../core/item.js';

/**
 * Your own tasks: written by you (CLI, the TUI or ViperTerm), stored in local.db, shown as cards next to
 * Jira and GitLab. They never leave this machine, except as an alert you set up yourself (desktop, Teams).
 */
export interface Task {
  id: string;
  title: string;
  priority: TaskPriority;
  severity?: TaskSeverity;
  description?: string;
  /** A link to open from the card: a ticket, a doc, a dashboard. http(s) only. */
  link?: string;
  /** Why it matters, in a few words. */
  goal?: string;
  /** ISO-8601 time. A date-only due is the end of that day (local time). */
  due?: string;
  dueDateOnly?: boolean;
  createdAt: string;
  updatedAt?: string;
  doneAt?: string;
}

export type TaskInput = Partial<Omit<Task, 'id' | 'createdAt' | 'updatedAt' | 'doneAt' | 'due' | 'dueDateOnly'>> & { due?: string | null };

export const PRIORITIES: TaskPriority[] = ['P1', 'P2', 'P3', 'P4'];
export const SEVERITIES: TaskSeverity[] = ['low', 'medium', 'high', 'critical'];

/**
 * Due text to a time. Accepts 2026-12-19, 2026-12-19 17:00, 2026-12-19T17:00, today, tomorrow,
 * today 17:00, tomorrow 9:30, 17:00 (today), +3d, +2h, +30m, or a full ISO time with an offset. Local time.
 */
export function parseDue(text: string, now: Date): { due: string; dateOnly: boolean } | { error: string } {
  const t = text.trim().toLowerCase();
  const endOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 0, 0);
  const at = (d: Date, hh: string, mm: string) => {
    const h = Number(hh);
    const m = Number(mm);
    if (h > 23 || m > 59) return undefined;
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m, 0, 0);
  };
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  let m: RegExpExecArray | null;
  if (t === 'today') return { due: endOfDay(now).toISOString(), dateOnly: true };
  if (t === 'tomorrow') return { due: endOfDay(tomorrow).toISOString(), dateOnly: true };
  if ((m = /^(today|tomorrow)?\s*(\d{1,2}):(\d{2})$/.exec(t))) {
    const d = at(m[1] === 'tomorrow' ? tomorrow : now, m[2]!, m[3]!);
    return d ? { due: d.toISOString(), dateOnly: false } : { error: `"${text}" is not a time` };
  }
  if ((m = /^\+(\d{1,4})([dhm])$/.exec(t))) {
    const n = Number(m[1]);
    if (m[2] === 'm') return { due: new Date(now.getTime() + n * 60_000).toISOString(), dateOnly: false };
    if (m[2] === 'h') return { due: new Date(now.getTime() + n * 3_600_000).toISOString(), dateOnly: false };
    return { due: endOfDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + n)).toISOString(), dateOnly: true };
  }
  if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t))) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (d.getMonth() !== Number(m[2]) - 1) return { error: `"${text}" is not a date` };
    return { due: endOfDay(d).toISOString(), dateOnly: true };
  }
  if ((m = /^(\d{4})-(\d{2})-(\d{2})[t ](\d{1,2}):(\d{2})$/.exec(t))) {
    const day = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (day.getMonth() !== Number(m[2]) - 1) return { error: `"${text}" is not a date` };
    const d = at(day, m[4]!, m[5]!);
    return d ? { due: d.toISOString(), dateOnly: false } : { error: `"${text}" is not a time` };
  }
  // A full ISO time with a zone (what ViperTerm sends).
  if (/^\d{4}-\d{2}-\d{2}t\d{2}:\d{2}(:\d{2}(\.\d+)?)?(z|[+-]\d{2}:\d{2})$/.test(t) && Number.isFinite(Date.parse(text))) return { due: new Date(text).toISOString(), dateOnly: false };
  return { error: `due "${text}" not understood: use 2026-12-19, 2026-12-19 17:00, today, tomorrow 9:30, 17:00, +3d, +2h or +30m` };
}

/** Checks and cleans one task's fields. `base` is the task being edited (fields not given stay). */
export function validateTask(input: TaskInput, now: Date, base?: Task): { task: Task } | { error: string } {
  const str = (v: unknown, name: string, max: number): string | undefined | { error: string } => {
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'string') return { error: `${name} must be text` };
    const s = v.trim();
    if (s.length > max) return { error: `${name} is longer than ${max} characters` };
    return s || undefined;
  };
  const title = str(input.title, 'title', 200);
  const description = str(input.description, 'description', 4000);
  const goal = str(input.goal, 'goal', 300);
  const link = str(input.link, 'link', 2000);
  for (const v of [title, description, goal, link]) if (v && typeof v === 'object') return v;
  const t: Task = base ? { ...base } : { id: newId(), title: '', priority: 'P3', createdAt: now.toISOString() };
  if (input.title !== undefined) t.title = (title as string | undefined) ?? '';
  if (!t.title) return { error: 'a task needs a title' };
  if (input.priority !== undefined) {
    const p = String(input.priority).toUpperCase() as TaskPriority;
    if (!PRIORITIES.includes(p)) return { error: `priority must be one of ${PRIORITIES.join(', ')}` };
    t.priority = p;
  }
  if (input.severity !== undefined) {
    if (input.severity === null || (input.severity as string) === '') delete t.severity;
    else {
      const s = String(input.severity).toLowerCase() as TaskSeverity;
      if (!SEVERITIES.includes(s)) return { error: `severity must be one of ${SEVERITIES.join(', ')}` };
      t.severity = s;
    }
  }
  if (input.link !== undefined) {
    if (link && !/^https?:\/\/[^\s]+$/i.test(link as string)) return { error: 'link must start with http:// or https://' };
    if (link) t.link = link as string;
    else delete t.link;
  }
  if (input.description !== undefined) setOrDelete(t, 'description', description as string | undefined);
  if (input.goal !== undefined) setOrDelete(t, 'goal', goal as string | undefined);
  if (input.due !== undefined) {
    if (input.due === null || input.due.trim() === '') {
      delete t.due;
      delete t.dueDateOnly;
    } else {
      const d = parseDue(input.due, now);
      if ('error' in d) return d;
      t.due = d.due;
      if (d.dateOnly) t.dueDateOnly = true;
      else delete t.dueDateOnly;
    }
  }
  if (base) t.updatedAt = now.toISOString();
  return { task: t };
}

function setOrDelete<K extends 'description' | 'goal'>(t: Task, key: K, v: string | undefined) {
  if (v) t[key] = v;
  else delete t[key];
}

const newId = () => randomBytes(4).toString('hex');

export interface KvStore {
  get<T>(key: string): T | undefined;
  put(key: string, value: unknown): void;
}

const KEY = 'tasks';

/** Done tasks are kept 14 days (for the timeline and standup), then dropped. */
export class TaskList {
  constructor(private store: KvStore) {}

  all(): Task[] {
    return this.store.get<Task[]>(KEY) ?? [];
  }
  open(): Task[] {
    return this.all().filter((t) => !t.doneAt);
  }
  find(id: string): Task | undefined {
    const all = this.all();
    return all.find((t) => t.id === id) ?? all.find((t) => t.id.startsWith(id) && id.length >= 3);
  }
  private save(list: Task[], now: Date) {
    const cutoff = now.getTime() - 14 * 86_400_000;
    this.store.put(KEY, list.filter((t) => !t.doneAt || Date.parse(t.doneAt) > cutoff));
  }
  add(input: TaskInput, now: Date): { task: Task } | { error: string } {
    const r = validateTask(input, now);
    if ('task' in r) this.save([...this.all(), r.task], now);
    return r;
  }
  update(id: string, input: TaskInput, now: Date): { task: Task } | { error: string } {
    const base = this.find(id);
    if (!base) return { error: `no task ${id}` };
    const r = validateTask(input, now, base);
    if ('task' in r) this.save(this.all().map((t) => (t.id === base.id ? r.task : t)), now);
    return r;
  }
  done(id: string, now: Date, undo = false): Task | undefined {
    const base = this.find(id);
    if (!base) return undefined;
    const next: Task = { ...base, updatedAt: now.toISOString() };
    if (undo) delete next.doneAt;
    else next.doneAt = now.toISOString();
    this.save(this.all().map((t) => (t.id === base.id ? next : t)), now);
    return next;
  }
  remove(id: string, now: Date): Task | undefined {
    const base = this.find(id);
    if (base) this.save(this.all().filter((t) => t.id !== base.id), now);
    return base;
  }
}

/** Open tasks as inbox items. The card id is `task:<id>`, so ViperTerm can offer Done and Edit. */
export function taskItems(tasks: Task[]): InboxItem[] {
  return tasks
    .filter((t) => !t.doneAt)
    .map((t) => ({
      id: `tasks:task:${t.id}`,
      source: 'tasks',
      kind: 'task' as const,
      title: t.title,
      url: t.link,
      createdAt: t.createdAt,
      mine: true,
      ref: `task ${t.id}`,
      priority: t.priority,
      labels: ['task'],
      keys: [`task:${t.id}`],
      task: { priority: t.priority, severity: t.severity, description: t.description, goal: t.goal, due: t.due, ...(t.dueDateOnly ? { dueDateOnly: true } : {}) },
    }));
}

/** One line per task, for `dev-inbox task list`. */
export function formatTask(t: Task, now: Date): string {
  const due = t.due ? (t.dueDateOnly ? new Date(t.due).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }) : new Date(t.due).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })) : '';
  const late = t.due && !t.doneAt && Date.parse(t.due) < now.getTime() ? ' (overdue)' : '';
  return `${t.doneAt ? '✓' : '○'} ${t.id}  ${t.priority}${t.severity ? `/${t.severity}` : ''}  ${t.title}${due ? `  · due ${due}${late}` : ''}${t.goal ? `  · goal: ${t.goal}` : ''}${t.link ? `  · ${t.link}` : ''}`;
}
