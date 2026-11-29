import type { Subtask, Task } from "@/types";
import { differenceInCalendarDays, startOfDay } from "date-fns";

import { dueDateOf } from "./dueGroups";
import { isRecurrence, type Recurrence } from "./recurrence";
import { normalizeTags } from "./tags";

/**
 * Local, per-browser task templates. A template records the reusable shape of
 * a task (title, list, tags, subtasks, repeat cadence) plus *relative* dates,
 * so "quarterly review" saved from a task due today is due on the day it is
 * used instead of carrying the original task's stale calendar date.
 *
 * No API or model changes: applying a template builds the same payload the
 * create endpoint already accepts.
 */
const STORAGE_KEY = "taskflow:taskTemplates";
const MAX_TEMPLATES = 30;

export type TaskTemplate = {
  id: string;
  name: string;
  title: string;
  description: string;
  notes: string;
  list: string;
  priority: "low" | "medium" | "high";
  tags: string[];
  recurrence: Recurrence;
  monthlyDay: number | null;
  dueOffsetDays: number | null;
  dueHour: number | null;
  dueMinute: number | null;
  /** Minutes BEFORE the resolved due instant, not an offset from now. */
  remindLeadMinutes: number | null;
  repeatUntilOffsetDays: number | null;
  subtaskTexts: string[];
};

const asString = (value: unknown, max: number): string =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

const asIntOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;

const asPriority = (value: unknown): TaskTemplate["priority"] =>
  value === "low" || value === "high" ? value : "medium";

function normalizeTemplate(raw: unknown): TaskTemplate | null {
  if (!raw || typeof raw !== "object") return null;
  const t = raw as Record<string, unknown>;
  const title = asString(t.title, 120);
  if (!title) return null;
  const name = asString(t.name, 60) || title;
  const recurrence = isRecurrence(t.recurrence) ? t.recurrence : "none";
  const rawDueOffset = asIntOrNull(t.dueOffsetDays);
  const dueOffsetDays = rawDueOffset !== null && rawDueOffset >= 0 ? rawDueOffset : null;
  const subtaskTexts = Array.isArray(t.subtaskTexts)
    ? t.subtaskTexts
        .map((s) => asString(s, 200))
        .filter(Boolean)
        .slice(0, 100)
    : [];
  return {
    id: asString(t.id, 80) || makeId(),
    name,
    title,
    description: asString(t.description, 100),
    notes: asString(t.notes, 4000),
    list: asString(t.list, 50) || "default",
    priority: asPriority(t.priority),
    tags: normalizeTags(t.tags),
    recurrence,
    monthlyDay:
      recurrence === "monthly"
        ? Math.min(31, Math.max(1, asIntOrNull(t.monthlyDay) ?? 1))
        : null,
    dueOffsetDays,
    dueHour: asIntOrNull(t.dueHour),
    dueMinute: asIntOrNull(t.dueMinute),
    // Old templates stored an absolute "minutes from now" offset. Reading that
    // as a lead time would put the reminder at an arbitrary distance from the
    // new due date, so it is deliberately dropped; re-saving the template
    // records the correct lead. New templates store `remindLeadMinutes`.
    remindLeadMinutes:
      (asIntOrNull(t.remindLeadMinutes) ?? 0) > 0
        ? Math.min(10080, asIntOrNull(t.remindLeadMinutes)!)
        : null,
    repeatUntilOffsetDays:
      (asIntOrNull(t.repeatUntilOffsetDays) ?? 0) >= 0
        ? asIntOrNull(t.repeatUntilOffsetDays)
        : null,
    subtaskTexts,
  };
}

function makeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `tpl-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function loadTaskTemplates(): TaskTemplate[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(normalizeTemplate)
      .filter((t): t is TaskTemplate => t !== null)
      .slice(0, MAX_TEMPLATES);
  } catch {
    // A corrupt or unavailable localStorage must never break the palette.
    return [];
  }
}

function persist(templates: TaskTemplate[]): TaskTemplate[] {
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(templates));
    } catch {
      // Private mode or a full quota: keep the in-memory result for this session.
    }
  }
  return templates;
}

export function saveTaskTemplate(template: TaskTemplate): TaskTemplate[] {
  const saved = normalizeTemplate(template);
  if (!saved) return loadTaskTemplates();
  const others = loadTaskTemplates().filter((t) => t.id !== saved.id);
  return persist([saved, ...others].slice(0, MAX_TEMPLATES));
}

export function deleteTaskTemplate(id: string): TaskTemplate[] {
  return persist(loadTaskTemplates().filter((t) => t.id !== id));
}

function calendarOffset(value: string | null | undefined, now: Date): number | null {
  if (!value) return null;
  // Date-only values mean a local calendar day everywhere else in the app;
  // raw `new Date("2026-11-28")` shifts a day in the Americas and then the
  // template's hour is read off that wrong instant.
  const date = dueDateOf({ scheduledAt: value });
  if (!date) return null;
  return differenceInCalendarDays(startOfDay(date), startOfDay(now));
}

/** Snapshot a task for reuse. Dates become offsets; completion is dropped. */
export function templateFromTask(task: Task, name: string): TaskTemplate {
  const now = new Date();
  const due = dueDateOf(task);
  // A date-only task has no clock of its own. Use the same 09:00 default as
  // quick capture and inline add instead of midnight, which is already overdue
  // for today and would also drop a lead-time reminder.
  const dueIsDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(task.scheduledAt || "");
  const dueOffsetDays = due
    ? Math.max(0, calendarOffset(task.scheduledAt, now) ?? 0)
    : null;
  const dueHour = due ? (dueIsDateOnly ? 9 : due.getHours()) : null;
  const dueMinute = due ? (dueIsDateOnly ? 0 : due.getMinutes()) : null;

  // The reminder is part of the task's routine, so store its distance from the
  // DUE instant, not its distance from the moment the template was saved. The
  // old absolute offset made a 15-minute-before reminder fire hours after the
  // new due date whenever the template was reused at a different time of day.
  const resolvedDue = atOffset(dueOffsetDays, dueHour, dueMinute, now);
  const remind = task.remindAt ? new Date(task.remindAt) : null;
  const leadMinutes =
    resolvedDue && remind && !isNaN(remind.getTime())
      ? Math.round((resolvedDue.getTime() - remind.getTime()) / 60_000)
      : null;
  const recurrence: Recurrence =
    task.recurrence && isRecurrence(task.recurrence) ? task.recurrence : "none";

  return {
    id: makeId(),
    name: name.trim().slice(0, 60) || task.title.trim().slice(0, 60),
    title: task.title.trim().slice(0, 120),
    description: (task.description || "").slice(0, 100),
    notes: (task.notes || "").slice(0, 4000),
    list: task.list || "default",
    priority: asPriority(task.priority),
    tags: normalizeTags(task.tags),
    recurrence,
    monthlyDay:
      recurrence === "monthly"
        ? Math.min(31, Math.max(1, task.monthlyDay ?? (due ? due.getDate() : 1)))
        : null,
    dueOffsetDays,
    dueHour,
    dueMinute,
    remindLeadMinutes:
      leadMinutes !== null && leadMinutes > 0 && leadMinutes <= 10080
        ? leadMinutes
        : null,
    repeatUntilOffsetDays:
      recurrence !== "none" && task.repeatUntil
        ? calendarOffset(task.repeatUntil, now)
        : null,
    subtaskTexts: (task.subtasks || [])
      .map((s: Subtask) => (s.text || "").trim().slice(0, 200))
      .filter(Boolean)
      .slice(0, 100),
  };
}

function atOffset(
  days: number | null,
  hour: number | null,
  minute: number | null,
  now: Date = new Date()
): Date | null {
  if (days === null) return null;
  const date = startOfDay(now);
  date.setDate(date.getDate() + days);
  date.setHours(hour ?? 9, minute ?? 0, 0, 0);
  return date;
}

/** Build the ordinary create payload, with stored offsets resolved right now. */
export function createPayloadFromTemplate(
  template: TaskTemplate
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    taskTitle: template.title,
    description: template.description,
    notes: template.notes,
    list: template.list || "default",
    priority: template.priority,
    recurrence: template.recurrence,
    tags: template.tags,
    subtasks: template.subtaskTexts.map((text) => ({ text, completed: false })),
  };

  const due = atOffset(template.dueOffsetDays, template.dueHour, template.dueMinute);
  if (due) payload.dueDate = due.toISOString();

  if (template.recurrence === "monthly" && template.monthlyDay) {
    payload.monthlyDay = template.monthlyDay;
  }
  const until = atOffset(template.repeatUntilOffsetDays, 23, 59);
  if (template.recurrence !== "none" && until) {
    payload.repeatUntil = until.toISOString();
  }
  if (due && template.remindLeadMinutes && template.remindLeadMinutes > 0) {
    // Move the reminder with the due date: "15 minutes before" stays 15
    // minutes before no matter what time of day the template is used again.
    const remind = new Date(
      due.getTime() - template.remindLeadMinutes * 60_000
    );
    // A replay whose reminder already elapsed would be rejected by the create
    // endpoint (and would fire immediately if it were accepted), so drop it.
    if (remind.getTime() > Date.now()) payload.remindAt = remind.toISOString();
  }
  return payload;
}

/** Compact one-line preview shown beside a template row in the palette. */
export function templateMeta(template: TaskTemplate): string {
  const parts: string[] = [];
  if (template.list && template.list !== "default") parts.push(`list: ${template.list}`);
  if (template.priority !== "medium") parts.push(`${template.priority} priority`);
  if (template.dueOffsetDays !== null) {
    parts.push(
      template.dueOffsetDays === 0
        ? "due today"
        : template.dueOffsetDays === 1
        ? "due tomorrow"
        : `due in ${template.dueOffsetDays} days`
    );
  }
  if (template.recurrence !== "none") parts.push(template.recurrence);
  if (template.tags.length) parts.push(template.tags.map((t) => `#${t}`).join(" "));
  if (template.subtaskTexts.length) {
    parts.push(`${template.subtaskTexts.length} subtask${template.subtaskTexts.length === 1 ? "" : "s"}`);
  }
  return parts.join("  ·  ");
}
