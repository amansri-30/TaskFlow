"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import toast from "react-hot-toast";
import {
  Coffee,
  History,
  Pause,
  Play,
  RotateCcw,
  Timer,
  Trash2,
} from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import type { Task } from "@/types";
import {
  BREAK_MINUTE_OPTIONS,
  clearFocusSessions,
  DEFAULT_FOCUS_GOAL_MINUTES,
  durationFor,
  FOCUS_MINUTE_OPTIONS,
  FOCUS_TASK_EVENT,
  focusDayTotals,
  focusGoalStreak,
  formatTimer,
  initialFocusTimer,
  loadFocusGoal,
  loadFocusSessions,
  loadFocusTimer,
  recordFocusSession,
  saveFocusGoal,
  saveFocusTimer,
  type FocusMode,
  type FocusSession,
  type FocusTimerState,
} from "@/lib/focusTimer";

/**
 * A small Pomodoro-style timer that lives with the task list. The absolute end
 * instant is persisted, so navigating away or refreshing does not lose a run.
 * Completion is announced once, even if the browser was closed when it elapsed.
 */
export default function FocusTimer({ tasks }: { tasks: Task[] }) {
  const [state, setState] = useState<FocusTimerState>(initialFocusTimer);
  const [now, setNow] = useState(() => Date.now());
  // Storage is read after mount so the server-rendered markup stays stable.
  // Delay persistence until that load has been applied, or the first commit
  // would briefly overwrite the saved timer with the default state.
  const [hydrated, setHydrated] = useState(false);
  const [sessions, setSessions] = useState<FocusSession[]>([]);
  const [goal, setGoal] = useState(DEFAULT_FOCUS_GOAL_MINUTES);
  // A controlled number field that clamps on every keystroke makes "100"
  // impossible to type: "1" becomes 5, "10" becomes 10, "100" becomes 480.
  // Keep a raw draft and commit only when the value is settled.
  const [goalDraft, setGoalDraft] = useState(String(DEFAULT_FOCUS_GOAL_MINUTES));
  const [logOpen, setLogOpen] = useState(false);
  const finishedRef = useRef(false);
  // The row action arrives as a window event, so the listener needs the latest
  // timer without being rebound on every tick.
  const stateRef = useRef(state);

  useEffect(() => {
    setState(loadFocusTimer());
    setSessions(loadFocusSessions());
    const storedGoal = loadFocusGoal();
    setGoal(storedGoal);
    setGoalDraft(String(storedGoal));
    setNow(Date.now());
    setHydrated(true);
  }, []);

  useEffect(() => {
    stateRef.current = state;
    if (hydrated) saveFocusTimer(state);
  }, [state, hydrated]);

  useEffect(() => {
    if (!hydrated) return;
    const onFocusRequest = (event: Event) => {
      const id = (event as CustomEvent<{ taskId?: string }>).detail?.taskId;
      if (!id) return;
      // Switching tasks mid-run would credit the whole session to the new row.
      // Refuse instead of silently moving the target or dropping the progress.
      if (stateRef.current.running) {
        toast.error("Pause the current focus session before focusing another task");
        return;
      }
      const startedAt = Date.now();
      finishedRef.current = false;
      setNow(startedAt);
      setState((prev) => {
        const base = durationFor("focus", prev.durations);
        return {
          ...prev,
          mode: "focus",
          taskId: id,
          running: true,
          endAt: startedAt + base,
          remainingMs: base,
        };
      });
      toast.success("Focus session started for this task");
    };
    window.addEventListener(FOCUS_TASK_EVENT, onFocusRequest);
    return () => window.removeEventListener(FOCUS_TASK_EVENT, onFocusRequest);
  }, [hydrated]);

  useEffect(() => {
    // A paused timer still needs a clock: the log's "Today" bucket and the
    // trailing-week chart must roll over at local midnight without a save.
    const timer = setInterval(
      () => setNow(Date.now()),
      state.running ? 500 : 60_000
    );
    return () => clearInterval(timer);
  }, [state.running]);

  const duration = durationFor(state.mode, state.durations);
  const remaining =
    state.running && state.endAt !== null
      ? Math.max(0, state.endAt - now)
      : state.remainingMs;

  const announceCompletion = useCallback(() => {
    const focus = state.mode === "focus";
    setState((prev) =>
      prev.running
        ? { ...prev, running: false, endAt: null, remainingMs: 0 }
        : prev
    );
    if (focus) {
      // Record the finished round once, including rounds that elapsed while
      // the dashboard was closed: this runs on the first mount that sees them.
      setSessions(
        recordFocusSession({
          // The run ended at its stored instant, which may be hours or days
          // ago if the tab was closed. Using discovery time would credit a
          // session that ended yesterday to today's goal and streak.
          endedAt: state.endAt ?? Date.now(),
          taskId: state.taskId,
          // Log the length actually configured for this round, not the old
          // fixed 25 minutes; otherwise a 45-minute session under-counted the
          // daily goal and the weekly chart.
          minutes: Math.max(1, Math.round(state.durations.focus / 60_000)),
        })
      );
    }
    const title = focus ? "Focus session complete" : "Break over";
    const task = tasks.find((t) => t.id === state.taskId);
    const body = task
      ? `${task.title} — ${focus ? "take a break" : "back to work"}`
      : focus
        ? "Take a five-minute break"
        : "Ready for another focused round?";
    toast.success(`${title}: ${body}`);
    if (
      typeof window !== "undefined" &&
      "Notification" in window &&
      Notification.permission === "granted"
    ) {
      try {
        new Notification(title, {
          body,
          tag: "taskflow-focus-timer",
        });
      } catch {
        // The toast is enough when the browser constructor is unavailable.
      }
    }
  }, [state.mode, state.taskId, state.endAt, state.durations, tasks]);

  useEffect(() => {
    if (state.running && remaining <= 0 && !finishedRef.current) {
      finishedRef.current = true;
      announceCompletion();
    }
  }, [state.running, remaining, announceCompletion]);

  useEffect(() => {
    if (state.running && remaining > 0) finishedRef.current = false;
  }, [state.running, remaining]);

  const start = () => {
    finishedRef.current = false;
    const startedAt = Date.now();
    // A finished timer starts a fresh round rather than restarting at zero.
    const base = state.remainingMs > 0 ? state.remainingMs : duration;
    setNow(startedAt);
    setState((prev) => ({
      ...prev,
      running: true,
      endAt: startedAt + base,
      remainingMs: base,
    }));
  };

  const pause = () => {
    setState((prev) => {
      if (!prev.running) return prev;
      return {
        ...prev,
        running: false,
        endAt: null,
        remainingMs: Math.max(0, (prev.endAt ?? Date.now()) - Date.now()),
      };
    });
  };

  const reset = () => {
    finishedRef.current = false;
    setState((prev) => ({
      ...prev,
      running: false,
      endAt: null,
      remainingMs: durationFor(prev.mode, prev.durations),
    }));
  };

  const switchMode = (mode: FocusMode) => {
    finishedRef.current = false;
    setState((prev) => ({
      ...prev,
      mode,
      running: false,
      endAt: null,
      remainingMs: durationFor(mode, prev.durations),
    }));
  };

  const changeDuration = (mode: FocusMode, minutes: number) => {
    finishedRef.current = false;
    setState((prev) => {
      const durations = { ...prev.durations, [mode]: minutes * 60_000 };
      // Changing the length of the mode currently on screen restarts it at the
      // new full length. Keeping a countdown derived from the old duration
      // would make the progress bar and the logged minutes disagree.
      if (prev.mode !== mode) return { ...prev, durations };
      return {
        ...prev,
        durations,
        running: false,
        endAt: null,
        remainingMs: durationFor(mode, durations),
      };
    });
  };

  const selectTask = (taskId: string) =>
    setState((prev) => ({ ...prev, taskId: taskId || null }));

  const commitGoal = () => {
    const raw = goalDraft.trim();
    const parsed = raw === "" ? NaN : Number(raw);
    const next = Number.isFinite(parsed)
      ? Math.min(480, Math.max(5, Math.round(parsed)))
      : goal;
    setGoal(next);
    setGoalDraft(String(next));
    saveFocusGoal(next);
  };

  const selectedTask = tasks.find((t) => t.id === state.taskId);
  const taskOptions = useMemo(() => {
    const open = tasks.filter((t) => !t.completed);
    // A task may have been completed while its timer was selected; keep it in
    // the dropdown until the user switches away so the label stays explainable.
    return selectedTask && !open.some((t) => t.id === selectedTask.id)
      ? [selectedTask, ...open]
      : open;
  }, [tasks, selectedTask]);
  const progress = Math.min(100, Math.max(0, ((duration - remaining) / duration) * 100));
  const todayLabel = new Date(now).toDateString();
  const todaySessions = sessions.filter(
    (session) => new Date(session.endedAt).toDateString() === todayLabel
  );
  const todayMinutes = todaySessions.reduce((sum, s) => sum + s.minutes, 0);
  const goalProgress = Math.min(100, Math.round((todayMinutes / goal) * 100));
  const week = useMemo(() => focusDayTotals(sessions, 7, now), [sessions, now]);
  const weekMinutes = week.reduce((sum, day) => sum + day.minutes, 0);
  const weekMax = Math.max(goal, ...week.map((day) => day.minutes), 1);
  const goalStreak = useMemo(
    () => focusGoalStreak(sessions, goal, now),
    [sessions, goal, now]
  );
  const taskSessions = state.taskId
    ? sessions.filter((session) => session.taskId === state.taskId)
    : [];

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          size="sm"
          variant="outline"
          aria-label={`Focus timer, ${formatTimer(remaining)} remaining`}
          title="Focus timer"
        >
          <Timer className="mr-1.5 h-4 w-4" />
          {state.running ? formatTimer(remaining) : "Focus"}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 space-y-3 p-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">Focus timer</h2>
          <span className="text-xs text-muted-foreground">
            {state.mode === "focus"
              ? `${state.durations.focus / 60_000} min session`
              : `${state.durations.break / 60_000} min break`}
          </span>
        </div>

        <select
          value={selectedTask ? selectedTask.id : ""}
          onChange={(e) => selectTask(e.target.value)}
          aria-label="Task for this focus session"
          className="w-full rounded-md border bg-background px-2 py-1.5 text-sm"
        >
          <option value="">No task selected</option>
          {taskOptions.slice(0, 50).map((task) => (
            <option key={task.id} value={task.id}>
              {task.title}
            </option>
          ))}
        </select>

        <div className="flex items-center gap-2 text-xs">
          <label className="flex flex-1 items-center gap-1.5">
            <span className="text-muted-foreground">Focus</span>
            <select
              value={state.durations.focus / 60_000}
              onChange={(e) => changeDuration("focus", Number(e.target.value))}
              aria-label="Focus session length in minutes"
              className="min-w-0 flex-1 rounded-md border bg-background px-1.5 py-1"
            >
              {FOCUS_MINUTE_OPTIONS.map((minutes) => (
                <option key={minutes} value={minutes}>
                  {minutes} min
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-1 items-center gap-1.5">
            <span className="text-muted-foreground">Break</span>
            <select
              value={state.durations.break / 60_000}
              onChange={(e) => changeDuration("break", Number(e.target.value))}
              aria-label="Break length in minutes"
              className="min-w-0 flex-1 rounded-md border bg-background px-1.5 py-1"
            >
              {BREAK_MINUTE_OPTIONS.map((minutes) => (
                <option key={minutes} value={minutes}>
                  {minutes} min
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="flex gap-1 rounded-md bg-muted p-1 text-xs">
          {(["focus", "break"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              onClick={() => switchMode(mode)}
              className={`flex-1 rounded px-2 py-1 capitalize ${
                state.mode === mode ? "bg-background shadow-sm" : "text-muted-foreground"
              }`}
            >
              {mode === "focus" ? "Focus" : "Break"}
            </button>
          ))}
        </div>

        <div className="text-center">
          <p
            className="font-mono text-3xl font-semibold tabular-nums"
            role="timer"
            aria-live="off"
          >
            {formatTimer(remaining)}
          </p>
          <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-emerald-500 transition-[width] duration-500"
              style={{ width: `${progress}%` }}
            />
          </div>
        </div>

        <div className="flex gap-2">
          <Button
            size="sm"
            className="flex-1"
            onClick={state.running ? pause : start}
          >
            {state.running ? (
              <>
                <Pause className="mr-1.5 h-4 w-4" /> Pause
              </>
            ) : (
              <>
                <Play className="mr-1.5 h-4 w-4" /> Start
              </>
            )}
          </Button>
          <Button size="sm" variant="outline" onClick={reset} title="Reset timer">
            <RotateCcw className="h-4 w-4" />
            <span className="sr-only">Reset timer</span>
          </Button>
        </div>
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Coffee className="h-3.5 w-3.5 shrink-0" />
          Keeps running in the background, even after a refresh.
        </p>

        <div className="space-y-2 border-t pt-2">
          <button
            type="button"
            className="flex w-full items-center justify-between text-xs font-medium"
            aria-expanded={logOpen}
            onClick={() => setLogOpen((open) => !open)}
          >
            <span className="flex items-center gap-1.5">
              <History className="h-3.5 w-3.5" /> Focus log
            </span>
            <span className="text-muted-foreground">
              Today: {todaySessions.length} &middot; {todayMinutes}/{goal} min
            </span>
          </button>
          {selectedTask && taskSessions.length > 0 && (
            <p className="truncate text-xs text-muted-foreground">
              {selectedTask.title}: {taskSessions.length} session
              {taskSessions.length === 1 ? "" : "s"} &middot;{" "}
              {taskSessions.reduce((sum, s) => sum + s.minutes, 0)} min
            </p>
          )}
          {logOpen && (
            <div className="space-y-1.5">
              <div>
                <div className="mb-1 flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>Daily focus goal</span>
                  <span>{goalProgress}%</span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-emerald-500 transition-[width] duration-500"
                    style={{ width: `${goalProgress}%` }}
                  />
                </div>
              </div>
              <label className="flex items-center justify-between text-xs">
                <span className="text-muted-foreground">Goal (minutes)</span>
                <input
                  type="number"
                  min={5}
                  max={480}
                  value={goalDraft}
                  onChange={(e) => setGoalDraft(e.target.value)}
                  onBlur={commitGoal}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") e.currentTarget.blur();
                  }}
                  aria-label="Daily focus goal in minutes"
                  className="w-20 rounded-md border bg-background px-2 py-1 text-right"
                />
              </label>
              <div className="border-t pt-2">
                <div className="mb-1 flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>Last 7 days</span>
                  <span>
                    {weekMinutes} min &middot; {goalStreak} day
                    {goalStreak === 1 ? "" : "s"} goal streak
                  </span>
                </div>
                <div
                  className="flex h-12 items-end gap-1"
                  role="img"
                  aria-label={`${weekMinutes} focus minutes in the last 7 days; ${goalStreak}-day goal streak`}
                >
                  {week.map(({ date, minutes }) => (
                    <div
                      key={date.toDateString()}
                      className="flex h-full flex-1 flex-col items-center justify-end gap-1"
                      title={`${date.toLocaleDateString(undefined, {
                        weekday: "short",
                        month: "short",
                        day: "numeric",
                      })}: ${minutes} min`}
                    >
                      <div className="flex h-8 w-full items-end rounded-sm bg-muted">
                        <div
                          className="w-full rounded-sm bg-emerald-500/80"
                          style={{
                            height:
                              minutes > 0
                                ? `${Math.max(4, Math.round((minutes / weekMax) * 100))}%`
                                : "0%",
                          }}
                        />
                      </div>
                      <span className="text-[9px] leading-none text-muted-foreground">
                        {date
                          .toLocaleDateString(undefined, { weekday: "short" })
                          .slice(0, 1)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
              {sessions.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  No finished focus sessions yet.
                </p>
              ) : (
                <ul className="max-h-40 space-y-1 overflow-y-auto text-xs">
                  {sessions
                    .slice(-5)
                    .reverse()
                    .map((session, index) => {
                      const task = tasks.find((t) => t.id === session.taskId);
                      return (
                        <li
                          key={`${session.endedAt}-${index}`}
                          className="flex items-center justify-between gap-2"
                        >
                          <span className="min-w-0 flex-1 truncate">
                            {task?.title || "No task"}
                          </span>
                          <span className="shrink-0 text-muted-foreground">
                            {session.minutes}m &middot;{" "}
                            {new Date(session.endedAt).toLocaleDateString(
                              undefined,
                              { month: "short", day: "numeric" }
                            )}
                          </span>
                        </li>
                      );
                    })}
                </ul>
              )}
              {sessions.length > 0 && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 w-full justify-start px-0 text-xs text-muted-foreground"
                  onClick={() => {
                    clearFocusSessions();
                    setSessions([]);
                  }}
                >
                  <Trash2 className="mr-1.5 h-3.5 w-3.5" /> Clear history
                </Button>
              )}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
