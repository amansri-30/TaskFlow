/**
 * Local-only state for the dashboard focus timer. Nothing here touches the
 * server: a focus session is a personal working aid, not task data, and it must
 * keep ticking across a refresh rather than resetting when React remounts.
 */

export type FocusMode = "focus" | "break";
/** Session lengths in milliseconds, chosen by the user and kept on refresh. */
export type FocusDurations = { focus: number; break: number };
export type FocusTimerState = {
  mode: FocusMode;
  taskId: string | null;
  running: boolean;
  /** Absolute instant the current run ends. Ignored while paused. */
  endAt: number | null;
  /** Time left when paused, or 0 once a run has finished. */
  remainingMs: number;
  durations: FocusDurations;
};

export const FOCUS_DURATION_MS = 25 * 60_000;
export const BREAK_DURATION_MS = 5 * 60_000;
export const DEFAULT_FOCUS_DURATIONS: FocusDurations = {
  focus: FOCUS_DURATION_MS,
  break: BREAK_DURATION_MS,
};
export const FOCUS_MINUTE_OPTIONS = [10, 15, 25, 45, 60, 90] as const;
export const BREAK_MINUTE_OPTIONS = [5, 10, 15, 20] as const;

const STORAGE_KEY = "taskflow:focus-timer";

/**
 * The timer and the task rows are siblings: a row cannot reach the popover's
 * React state without lifting all of it into a context. These two window events
 * are the small bridge — one asks the timer to focus a task, the other tells
 * the rows about a finished session so their logged minutes stay live.
 */
export const FOCUS_TASK_EVENT = "taskflow:focus-task";
export const FOCUS_SESSIONS_EVENT = "taskflow:focus-sessions";

export function requestFocusTask(taskId: string): void {
  if (typeof window === "undefined" || !taskId) return;
  window.dispatchEvent(
    new CustomEvent(FOCUS_TASK_EVENT, { detail: { taskId } })
  );
}

export function durationFor(
  mode: FocusMode,
  durations: FocusDurations = DEFAULT_FOCUS_DURATIONS
): number {
  return mode === "focus" ? durations.focus : durations.break;
}

/** Reject corrupt or out-of-range stored lengths without losing the timer. */
export function normalizeFocusDurations(raw: unknown): FocusDurations {
  const source = raw && typeof raw === "object" ? (raw as Partial<FocusDurations>) : {};
  const clampMinutes = (
    value: unknown,
    fallback: number,
    min: number,
    max: number
  ) =>
    typeof value === "number" && Number.isFinite(value)
      ? Math.min(
          max * 60_000,
          Math.max(min * 60_000, Math.round(value))
        )
      : fallback;
  return {
    focus: clampMinutes(source.focus, FOCUS_DURATION_MS, 5, 120),
    break: clampMinutes(source.break, BREAK_DURATION_MS, 1, 60),
  };
}

export function initialFocusTimer(): FocusTimerState {
  return {
    mode: "focus",
    taskId: null,
    running: false,
    endAt: null,
    remainingMs: FOCUS_DURATION_MS,
    durations: { ...DEFAULT_FOCUS_DURATIONS },
  };
}

function clamp(value: unknown, max: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(0, value))
    : max;
}

export function loadFocusTimer(): FocusTimerState {
  if (typeof window === "undefined") return initialFocusTimer();
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return initialFocusTimer();
    const parsed = JSON.parse(raw) as Partial<FocusTimerState> | null;
    if (!parsed || typeof parsed !== "object") return initialFocusTimer();
    const mode: FocusMode = parsed.mode === "break" ? "break" : "focus";
    const durations = normalizeFocusDurations(
      (parsed as Partial<FocusTimerState>).durations
    );
    const duration = durationFor(mode, durations);
    return {
      mode,
      taskId: typeof parsed.taskId === "string" ? parsed.taskId : null,
      // A timer whose stored end instant already elapsed is still "running"
      // until the component sees it and announces completion once.
      running: parsed.running === true,
      endAt:
        typeof parsed.endAt === "number" && Number.isFinite(parsed.endAt)
          ? parsed.endAt
          : null,
      remainingMs: clamp(parsed.remainingMs, duration),
      durations,
    };
  } catch {
    // A corrupt or unavailable store must not break the dashboard.
    return initialFocusTimer();
  }
}

export function saveFocusTimer(state: FocusTimerState): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Private-mode storage failures only cost refresh survival.
  }
}

export function formatTimer(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

/** A finished focus round. Break rounds are deliberately not logged. */
export type FocusSession = {
  endedAt: number;
  taskId: string | null;
  minutes: number;
};

const SESSIONS_KEY = "taskflow:focus-sessions";
const MAX_SESSIONS = 500;
const SESSION_RETENTION_MS = 90 * 24 * 60 * 60_000;

export function loadFocusSessions(): FocusSession[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(SESSIONS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is FocusSession => {
        if (!item || typeof item !== "object") return false;
        const entry = item as Partial<FocusSession>;
        return (
          typeof entry.endedAt === "number" &&
          Number.isFinite(entry.endedAt) &&
          typeof entry.minutes === "number" &&
          Number.isFinite(entry.minutes) &&
          entry.minutes > 0
        );
      })
      .map((item) => ({
        endedAt: item.endedAt,
        taskId: typeof item.taskId === "string" ? item.taskId : null,
        minutes: Math.round(item.minutes),
      }))
      // Expired entries were only pruned when a new session arrived, so an
      // unused log kept displaying sessions older than the retention window.
      .filter((item) => item.endedAt >= Date.now() - SESSION_RETENTION_MS)
      .slice(-MAX_SESSIONS);
  } catch {
    return [];
  }
}

function persistSessions(sessions: FocusSession[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SESSIONS_KEY, JSON.stringify(sessions));
  } catch {
    // A full or unavailable store only costs the local history.
  }
}

export function recordFocusSession(session: FocusSession): FocusSession[] {
  const cutoff = Date.now() - SESSION_RETENTION_MS;
  const sessions = loadFocusSessions()
    .filter((item) => item.endedAt >= cutoff)
    .concat(session)
    .slice(-MAX_SESSIONS);
  persistSessions(sessions);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(FOCUS_SESSIONS_EVENT));
  }
  return sessions;
}

export function clearFocusSessions(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(SESSIONS_KEY);
  } catch {
    // Nothing else to do; the in-memory state is cleared by the caller.
  }
  window.dispatchEvent(new Event(FOCUS_SESSIONS_EVENT));
}

/** Logged focus minutes for one task, used by the task rows. */
export function focusMinutesForTask(
  sessions: FocusSession[],
  taskId: string | undefined
): number {
  if (!taskId) return 0;
  return sessions.reduce(
    (sum, session) => sum + (session.taskId === taskId ? session.minutes : 0),
    0
  );
}

/** Personal daily target, kept beside the session log it measures. */
export const DEFAULT_FOCUS_GOAL_MINUTES = 100;
const GOAL_KEY = "taskflow:focus-goal";

export function loadFocusGoal(): number {
  if (typeof window === "undefined") return DEFAULT_FOCUS_GOAL_MINUTES;
  try {
    const raw = window.localStorage.getItem(GOAL_KEY);
    if (raw === null) return DEFAULT_FOCUS_GOAL_MINUTES;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 5 && value <= 480
      ? Math.round(value)
      : DEFAULT_FOCUS_GOAL_MINUTES;
  } catch {
    return DEFAULT_FOCUS_GOAL_MINUTES;
  }
}

export function saveFocusGoal(minutes: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(GOAL_KEY, String(minutes));
  } catch {
    // The goal simply falls back to the default after a refresh.
  }
}

/** Local calendar day keys keep the log aligned with the user's clock. */
export function focusMinutesByDay(sessions: FocusSession[]): Map<string, number> {
  const totals = new Map<string, number>();
  for (const session of sessions) {
    const date = new Date(session.endedAt);
    if (isNaN(date.getTime())) continue;
    const key = date.toDateString();
    totals.set(key, (totals.get(key) || 0) + session.minutes);
  }
  return totals;
}

/** Oldest first, one entry per local day in the trailing window. */
export function focusDayTotals(
  sessions: FocusSession[],
  days: number,
  from: number = Date.now()
): { date: Date; minutes: number }[] {
  const totals = focusMinutesByDay(sessions);
  const end = new Date(from);
  end.setHours(0, 0, 0, 0);
  const result: { date: Date; minutes: number }[] = [];
  for (let offset = days - 1; offset >= 0; offset--) {
    const date = new Date(end);
    date.setDate(date.getDate() - offset);
    result.push({ date, minutes: totals.get(date.toDateString()) || 0 });
  }
  return result;
}

/** Consecutive days reaching the goal, counting today only once it is met. */
export function focusGoalStreak(
  sessions: FocusSession[],
  goal: number,
  from: number = Date.now()
): number {
  if (goal <= 0) return 0;
  const totals = focusMinutesByDay(sessions);
  const cursor = new Date(from);
  cursor.setHours(0, 0, 0, 0);
  const met = (date: Date) => (totals.get(date.toDateString()) || 0) >= goal;
  // Today is still in progress, so a streak formed through yesterday counts.
  if (!met(cursor)) cursor.setDate(cursor.getDate() - 1);
  let streak = 0;
  while (met(cursor)) {
    streak++;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}
