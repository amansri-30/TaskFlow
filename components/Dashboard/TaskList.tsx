"use client";
import React, { useState, useEffect, useCallback, useRef } from "react";
import { useRouter } from "next/navigation";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "../ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Button } from "../ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

import axios from "axios";
import toast from "react-hot-toast";
import { Task, Subtask } from "@/types";
import {
  Trash2,
  CheckCircle2,
  Circle,
  ListChecks,
  CalendarDays,
  Flag,
  CheckCheck,
  ArrowUpDown,
  Download,
  Upload,
Undo2,
  History,
  TrendingUp,
  Repeat,
  Copy,
  Pin,
  Timer,
  TimerReset,
  StickyNote,
  Bell,
  BellRing,
  Clock,
  CalendarClock,
  Hash,
  Plus,
  Minus,
  X,
  Eye,
  EyeOff,
  Keyboard,
  BookmarkPlus,
} from "lucide-react";
import { isSameDay, startOfDay, startOfWeek, isBefore, addDays, isAfter, formatDistanceToNow } from "date-fns";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { isRecurrence, RECURRENCE_OPTIONS, type Recurrence } from "@/lib/recurrence";
import { tasksToCsv } from "@/lib/csv";
import { tasksToIcs } from "@/lib/ics";
import { tasksToMarkdown } from "@/lib/markdown";
import { notifyTasksChanged } from "@/lib/taskEvents";
import { csvToTaskSeeds } from "@/lib/csvImport";
import { icsToTaskSeeds } from "@/lib/icsImport";
import { parseQuickAdd } from "@/lib/quickParse";
import { SEARCH_FLAGS, matchesFlag } from "@/lib/search";
import {
  reminderLabel,
  isReminderDue,
  REMINDER_PRESETS,
  resolveReminderAt,
  type ReminderPresetId,
} from "@/lib/reminders";
import { normalizeTags } from "@/lib/tags";
import {
  createPayloadFromTemplate,
  saveTaskTemplate,
  templateFromTask,
  type TaskTemplate,
} from "@/lib/taskTemplates";
import {
  dueDateOf,
  groupTasksByDue,
  groupLabel,
  hasDueDate,
  isDueWithinDays,
  SMART_FILTER_LABELS,
  type DueGroup,
} from "@/lib/dueGroups";
import {
  DEFER_PRESETS,
  resolveDeferPreset,
  deferLabel,
} from "@/lib/dueDates";

import { AddTaskButton } from "./AddTask/AddTaskButton";
import { EditTaskDialogContent } from "./AddTask/EditTaskDialog";
import ActivityHeatmap from "./ActivityHeatmap";
import CommandPalette from "./CommandPalette";
import FocusTimer from "./FocusTimer";
import {
  FOCUS_SESSIONS_EVENT,
  focusMinutesForTask,
  loadFocusSessions,
  requestFocusTask,
  type FocusSession,
} from "@/lib/focusTimer";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { TaskStats } from "./Dashboard";
import { useAppDispatch } from "@/hooks";
import { userActions } from "@/redux/user/userSlice";

import { useCustomLists } from "@/lib/customLists";
import { listNames } from "@/lib/Data";

import PencilEdit02Icon from "@/public/svg/icons/PencilEdit02Icon";

const emptyTasks: Task[] = [];

const FILTERS = [
  { value: "all", label: "All" },
  { value: "pinned", label: "Pinned" },
  { value: "today", label: "Today" },
  { value: "scheduled", label: "Scheduled" },
  { value: "overdue", label: "Overdue" },
  { value: "done", label: "Completed" },
];

type SortMode = "smart" | "priority" | "due" | "newest" | "title";
const SORT_OPTIONS: { value: SortMode; label: string }[] = [
  { value: "smart", label: "Smart (priority + due)" },
  { value: "priority", label: "Priority" },
  { value: "due", label: "Due date" },
  { value: "newest", label: "Newest first" },
  { value: "title", label: "Title A–Z" },
];

// Relative reschedule choices for a batch: "push everything out a few days" is
// the common real-world edit (a slipped deadline, a holiday week) and has no
// equivalent among the absolute presets, which all collapse the selection onto
// one shared date.
const BATCH_SHIFT_DAYS = [1, 3, 7];

/**
 * The exact field set a reschedule owns. Every defer path reconciles and rolls
 * back with this and nothing else, so a concurrent update on the same row (a
 * pin, a subtask tick, a tag edit) is never clobbered by another tab's stale
 * snapshot. It is also the reason `scheduledAt` is normalised here: the server
 * may return null for "no due date" while the row stores undefined.
 */
const dateFields = (t: Task) => ({
  scheduledAt: t.scheduledAt ?? undefined,
  monthlyDay: t.monthlyDay,
  remindAt: t.remindAt ?? null,
  remindedAt: t.remindedAt ?? null,
});

/** The field set the reminder controls own — a sibling of `dateFields`. */
const reminderFields = (t: Task) => ({
  remindAt: t.remindAt ?? null,
  remindedAt: t.remindedAt ?? null,
});

/**
 * Make a replayed reminder patch safe to send.
 *
 * Undo entries record the reminder that existed *before* a bulk action, but
 * replay can happen minutes later. The server refuses to arm an instant that
 * has already passed (the 30s scan would fire it immediately), so a stale
 * recorded reminder is replayed as "cleared" instead of failing the whole
 * request. Every other field passes through untouched.
 */
const futureSafeReminderPatch = (patch: Record<string, unknown>) => {
  const raw = patch.remindAt;
  if (typeof raw !== "string") return patch;
  const when = new Date(raw);
  if (!isNaN(when.getTime()) && when.getTime() > Date.now()) return patch;
  return { ...patch, remindAt: null };
};

/**
 * Compact one-line label for the quick-capture preview, e.g.
 * "Sat, Nov 1 · 9:00 AM". It shows the exact instant that will be stored
 * rather than the words that were typed, so `at 6pm` and the default 9:00
 * start are distinguishable before the task is created.
 */
function previewDueLabel(date: Date): string {
  const day = date.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  const time = date.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
  return `${day} · ${time}`;
}

/** Local wall-clock value for `<input type="datetime-local">`. */
function toLocalDateTimeInput(raw?: string | null): string {
  if (!raw) return "";
  const date = new Date(raw);
  if (isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate()
  )}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const GROUP_PREF_KEY = "taskflow:groupByDue";
const HIDE_COMPLETED_PREF_KEY = "taskflow:hideCompleted";

/**
 * "Hide completed" is a background preference, not a lock: opening the
 * Completed view or typing `is:done` is an explicit request to see finished
 * work, so it wins. Kept as a helper (rather than reading the parsed search
 * query) so the selection-pruning effect can use it without depending on a
 * value computed later in the render.
 */
function wantsCompleted(filter: string, search: string): boolean {
  return filter === "done" || /(?:^|\s)is:done(?:\s|$)/i.test(search);
}

/**
 * An undoable action, newest last. `edit` entries store a per-row PATCH body
 * rather than a task snapshot, so replaying one touches exactly the fields it
 * changed and cannot clobber an unrelated concurrent edit.
 */
type UndoEntry =
  | { kind: "delete"; label: string; at: number; ids: string[] }
  // Rows created by the importer, removed permanently when undone. Distinct
  // from `delete`, whose replay *restores* trashed rows: an import undo has to
  // go the other way, otherwise it would try to restore tasks that were never
  // trashed.
  | { kind: "import"; label: string; at: number; ids: string[] }
  | {
      kind: "edit";
      label: string;
      at: number;
      prev: { id: string; patch: Record<string, unknown> }[];
      /**
       * How the replay is sent. Almost every field the batch toolbar writes is
       * accepted by PATCH, but `recurrence` is a PUT-only field (the server's
       * PATCH arm has no branch for it, so replaying one as a PATCH answered
       * "Invalid completion status" and every such undo failed). Persisted
       * entries from older versions omit this and default to PATCH.
       */
      verb?: "patch" | "put";
    };

/** How many batch actions stay recoverable. */
const UNDO_HISTORY_LIMIT = 20;

/**
 * `Omit` over a union collapses to the keys the members share, which would hide
 * `prev` and `ids` at every call site. Distributing over the union keeps each
 * variant's own fields.
 */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;
type NewUndoEntry = DistributiveOmit<UndoEntry, "at">;

const plural = (n: number, word: string) => `${n} ${word}${n > 1 ? "s" : ""}`;

/**
 * Drop rows that no longer exist from every undo entry. A permanently deleted
 * task (or a recurrence successor removed by reopening its parent) cannot be
 * patched again, and keeping it at the top of the LIFO stack wedges Ctrl+Z.
 */
function dropUndoRows(entries: UndoEntry[], gone: Set<string>): UndoEntry[] {
  return entries
    .map((entry) => {
      if (entry.kind === "edit") {
        const kept = entry.prev.filter((p) => !gone.has(p.id));
        if (kept.length === entry.prev.length) return entry;
        return kept.length ? { ...entry, prev: kept } : null;
      }
      const kept = entry.ids.filter((id) => !gone.has(id));
      if (kept.length === entry.ids.length) return entry;
      return kept.length
        ? {
            ...entry,
            ids: kept,
            label:
              entry.kind === "import"
                ? `Undo import (${plural(kept.length, "task")})`
                : `Undo delete (${plural(kept.length, "task")})`,
          }
        : null;
    })
    .filter((entry): entry is UndoEntry => entry !== null);
}

/**
 * Radix portals mark every open overlay with `data-state="open"`. Select
 * listboxes are overlays too: omitting `listbox` let j/k, `a`, `?` and undo
 * fire while the user was keyboard-navigating a dropdown.
 */
function hasOpenOverlay(): boolean {
  return !!document.querySelector(
    '[role="dialog"][data-state="open"], [role="menu"][data-state="open"], [role="listbox"][data-state="open"]'
  );
}

export default function TaskList({
  filter,
  onFilterChange,
  onStatsChange,
  search,
  onSearchChange,
}: {
  filter: string;
  onFilterChange: (filter: string) => void;
  onStatsChange: (stats: TaskStats) => void;
  search: string;
  onSearchChange: (value: string) => void;
}) {
  const router = useRouter();
  const dispatch = useAppDispatch();
  const [tasks, setTasks] = useState<Task[]>(emptyTasks);
  const [trashed, setTrashed] = useState<Task[]>(emptyTasks);
  const [quickTitle, setQuickTitle] = useState("");
  const quickInputRef = useRef<HTMLInputElement | null>(null);
  const [quickAdding, setQuickAdding] = useState(false);
  const [loading, setLoading] = useState<boolean>(true);
  // Only the first fetch may swap the page for the skeleton. Every later one
  // (quick add, palette create, import, retry) refetches after an optimistic
  // update has already put the row on screen; raising the full-page loading
  // flag there replaced the whole list with placeholders for each round-trip,
  // so a capture looked like it had thrown away the view it was typed in.
  const initialLoadDone = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [edit, setEdit] = useState<boolean>(false);
  const [refreshKey, setRefreshKey] = useState<number>(0);
  const [confirmClear, setConfirmClear] = useState<boolean>(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [sort, setSort] = useState<SortMode>("smart");
  const [groupByDue, setGroupByDue] = useState<boolean>(false);
  // View preference, persisted like grouping: long "All" lists drown the open
  // work in closed rows. Default off so existing behaviour is unchanged until
  // the user asks for it.
  const [hideCompleted, setHideCompleted] = useState<boolean>(false);
  const [importing, setImporting] = useState<boolean>(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Local focus history is deliberately not task data, but a row is a much
  // better place to see "how long have I worked on this" than a popover menu.
  // Re-read it whenever a session finishes or the log is cleared in the timer.
  const [focusSessions, setFocusSessions] = useState<FocusSession[]>([]);
  /**
   * Bounded undo history for the batch toolbar, newest last.
   *
   * The four batch controls that commit on first click (priority, list,
   * reschedule, delete) had wildly different recoverability: delete had a
   * confirm dialog *and* an undo, while a mis-click on Reschedule over 40 tasks
   * cost 40 manual reschedules. One undoable slot fixed the worst case but not
   * the realistic one — bulk cleanup is several actions in a row, and a single
   * slot meant the second action silently threw away the first one's only way
   * back. So the history is a LIFO stack: Cmd/Ctrl+Z or the button pops the
   * newest entry, and the history menu can replay any one of them.
   */
  /**
 * The stack survives a refresh, in `sessionStorage` rather than
 * `localStorage`: an undo history is a short-lived safety net for the action you
 * just took, not a permanent record. Reloading is exactly the moment a bulk
 * mistake turns expensive — the button you mis-clicked is still sitting right
 * there under your finger — but a history that reappeared tomorrow morning would
 * be noise. `sessionStorage` outlives a refresh and dies with the tab.
 */
const UNDO_STORAGE_KEY = "taskflow:undo-stack";

/**
 * Read a persisted stack, defensively.
 *
 * This is untrusted input: it is hand-editable and survives across app versions
 * that may change the entry shape, so a malformed value has to degrade to "no
 * history" rather than throw during render and blank the dashboard. Entries are
 * filtered on the fields the replay actually reads and capped again, so neither
 * a corrupt store nor a hand-inserted 10,000-entry array can blow up the menu.
 */
function loadUndoStack(): UndoEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.sessionStorage.getItem(UNDO_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((e): e is UndoEntry => {
        if (!e || typeof e !== "object" || typeof e.at !== "number") {
          return false;
        }
        // Validate the payload too: a truncated or hand-edited entry whose
        // kind/at look fine but that is missing `ids`/`prev` would otherwise
        // crash the pruning pass below on the very next fetch.
        if (e.kind === "delete" || e.kind === "import") {
          return (
            Array.isArray(e.ids) &&
            e.ids.every((id: unknown) => typeof id === "string")
          );
        }
        if (e.kind === "edit") {
          return (
            Array.isArray(e.prev) &&
            e.prev.every(
              (p: any) =>
                p &&
                typeof p === "object" &&
                typeof p.id === "string" &&
                p.patch &&
                typeof p.patch === "object"
            ) &&
            (e.verb === undefined || e.verb === "patch" || e.verb === "put")
          );
        }
        return false;
      })
      .slice(-UNDO_HISTORY_LIMIT);
  } catch {
    return [];
  }
}

const [undoStack, setUndoStack] = useState<UndoEntry[]>(loadUndoStack);
  const [undoBusy, setUndoBusy] = useState(false);
  const [undoMenuOpen, setUndoMenuOpen] = useState(false);
  /**
   * Record an action. Callers must pass only the rows the server accepted, so a
   * partially failed batch contributes just its fulfilled subset.
   */
  const pushUndo = (entry: NewUndoEntry) =>
    setUndoStack((prev) =>
      [...prev, { ...entry, at: Date.now() } as UndoEntry].slice(
        -UNDO_HISTORY_LIMIT
      )
    );
  // Mirror the stack into the tab's storage. Failures are deliberately ignored:
  // a full quota or a browser with storage disabled costs the refresh-survival
  // and nothing else, since `undoStack` is still the live source of truth.
  useEffect(() => {
    try {
      window.sessionStorage.setItem(
        UNDO_STORAGE_KEY,
        JSON.stringify(undoStack)
      );
    } catch {
      // ignore - undo still works for this session
    }
  }, [undoStack]);

  useEffect(() => {
    const reload = () => setFocusSessions(loadFocusSessions());
    reload();
    window.addEventListener(FOCUS_SESSIONS_EVENT, reload);
    return () => window.removeEventListener(FOCUS_SESSIONS_EVENT, reload);
  }, []);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const selectionAnchorRef = useRef<string | null>(null);
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const [batchActionNonce, setBatchActionNonce] = useState(0);
  // An idle tab gets no task mutation to trigger the stats effect, so Today /
  // Overdue / Next 7 badges kept yesterday's numbers until the next edit.
  // Wake the render once at local midnight; every date bucket below derives
  // from `new Date()` and then recomputes against the new day.
  const [dayTick, setDayTick] = useState(0);
  useEffect(() => {
    let timer: number | undefined;
    const scheduleNextDay = () => {
      const now = new Date();
      const nextMidnight = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate() + 1
      );
      timer = window.setTimeout(
        () => {
          setDayTick((tick) => tick + 1);
          scheduleNextDay();
        },
        Math.max(1000, nextMidnight.getTime() - now.getTime())
      );
    };
    scheduleNextDay();
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, []);
  // Bulk-tag picker. The draft is held locally so Enter can commit it without
  // the popover stealing the keystroke, and reset on close so a half-typed tag
  // never reappears on the next open.
  const [tagPickerOpen, setTagPickerOpen] = useState(false);
  const [tagDraft, setTagDraft] = useState("");
  // Bulk reminder picker holds its custom instant locally so the datetime input
  // survives re-renders and a half-picked value never applies on its own.
  const [reminderPickerOpen, setReminderPickerOpen] = useState(false);
  const [batchReminderDraft, setBatchReminderDraft] = useState("");
  // Bulk reschedule picker. Presets cover the common "push it a week" moves, but
  // a batch with a mixed set of due dates sometimes needs one specific day and
  // time — the same custom instant the single-row dialog offers. The draft is
  // local so a half-picked value never applies on its own and is cleared on
  // close.
  const [batchDeferOpen, setBatchDeferOpen] = useState(false);
  const [batchDeferDraft, setBatchDeferDraft] = useState("");
  const [paletteOpen, setPaletteOpen] = useState(false);
  const pendingRef = useRef<Set<string>>(new Set());
  const [pendingOps, setPendingOps] = useState<Set<string>>(new Set());
  const beginOp = (id: string) => {
    // Synchronous (ref-based) guard: two rapid clicks on the same checkbox
    // must never fire two PATCHes before the first reply lands.
    if (pendingRef.current.has(id)) return false;
    pendingRef.current.add(id);
    setPendingOps(new Set(pendingRef.current));
    return true;
  };
  const endOp = (id: string) => {
    pendingRef.current.delete(id);
    setPendingOps(new Set(pendingRef.current));
  };
  const customLists = useCustomLists();

  const resetSelection = () => {
    selectionAnchorRef.current = null;
    setSelectedIds(new Set());
  };

  // Remove specific ids from the batch selection without disturbing the rest.
  // Used by trash actions: a restored or permanently deleted bin row must not
  // keep counting in the toolbar that triggered it.
  const dropFromSelection = (...ids: string[]) =>
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const gone = new Set(ids);
      if (!Array.from(prev).some((id) => gone.has(id))) return prev;
      return new Set(Array.from(prev).filter((id) => !gone.has(id)));
    });

  const toggleEdit = () => {
    if (edit) resetSelection();
    setEdit((prev) => !prev);
  };

  const handleSelect = (id: string, extend = false) => {
    // `visibleOrderIds` is the order rows are actually painted in, including
    // grouped and Trash views. Using the raw `tasks` array would select a
    // visually unrelated range after sorting or grouping.
    const anchor = selectionAnchorRef.current;
    if (extend && anchor && anchor !== id) {
      const order = visibleOrderIds;
      const a = order.indexOf(anchor);
      const b = order.indexOf(id);
      if (a >= 0 && b >= 0) {
        const [start, end] = a < b ? [a, b] : [b, a];
        const range = order.slice(start, end + 1);
        setSelectedIds((prev) => {
          const next = new Set(prev);
          // Shift-clicking an already checked row clears the whole range;
          // otherwise the range is added, leaving outside selections intact.
          const select = !prev.has(id);
          for (const rowId of range) {
            if (select) next.add(rowId);
            else next.delete(rowId);
          }
          return next;
        });
        return;
      }
    }
    // A plain click re-anchors the next Shift-click on this row.
    selectionAnchorRef.current = id;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectedTasks = tasks.filter((t) => selectedIds.has(t.id));
  const selectedTrashed = trashed.filter((t) => selectedIds.has(t.id));
  const selectedIncomplete = selectedTasks.filter((t) => !t.completed);
  const selectedCompleted = selectedTasks.filter((t) => t.completed);

  // Roll back only the fields this handler owns. Restoring the whole pre-batch
  // task also reverts edits the server accepted while the batch was in flight --
  // a subtask tick, a pin, a defer landing on the same row -- so a row that
  // merely failed to complete would silently lose them and disagree with the
  // server until the next refetch. This is the field scoping the single-row
  // handlers already use; a full snapshot stays correct only for a failed
  // delete, where the removed row itself is what needs restoring.
  function rollbackFields(
    previous: Map<string, Task>,
    failedIds: Set<string>,
    fields: (keyof Task)[]
  ) {
    setTasks((prev) =>
      prev.map((t) => {
        if (!failedIds.has(t.id)) return t;
        const before = previous.get(t.id);
        if (!before) return t;
        const restored: Task = { ...t };
        for (const field of fields) {
          // Assigned one key at a time through Object.assign rather than by
          // indexing `restored` directly, which TypeScript refuses for a union
          // of keys. This is a plain value copy, not a cast.
          Object.assign(restored, { [field]: before[field] });
        }
        return restored;
      })
    );
  }

  const handleBatchComplete = async () => {
    if (selectedIncomplete.length === 0) return;
    const previous = new Map(tasks.map((t) => [t.id, t]));
    const target = selectedIncomplete;
    const hadRecurring = target.some(
      (t) => t.recurrence && t.recurrence !== "none"
    );
    const ids = new Set(target.map((t) => t.id));
    setTasks((prev) =>
      prev.map((t) =>
        ids.has(t.id)
          ? {
              ...t,
              completed: true,
              completedAt: t.completed ? t.completedAt : new Date().toISOString(),
            }
          : t
      )
    );
    const results = await Promise.allSettled(
      target.map((t) => axios.patch(`/api/task/${t.id}`, { completed: true }))
    );
    const failed = target.filter((_, i) => results[i].status === "rejected");
    const succeededCount = target.length - failed.length;
    if (failed.length > 0) {
      // Only roll back the tasks that actually failed; keep the ones that
      // succeeded on the server so the UI never shows stale state.
      const failedIds = new Set(failed.map((t) => t.id));
      rollbackFields(previous, failedIds, ["completed", "completedAt"]);
      toast.error(`Failed to complete ${failed.length} of ${target.length} tasks`);
    } else {
      toast.success(`Completed ${target.length} task${target.length > 1 ? "s" : ""}`);
    }
    // Always re-fetch after recurring tasks are involved — even on partial
    // failure the server may have created next occurrences we haven't seen.
    if (hadRecurring && succeededCount > 0) {
      await refreshSilently();
      toast.success("Next occurrences scheduled for repeating tasks");
    }
    // Batch-complete is undoable, so the reverse move needs an entry too —
    // otherwise undoing a reopen was itself impossible. Rows the server
    // rejected are excluded so a replay only touches work that changed.
    if (succeededCount > 0) {
      pushUndo({
        kind: "edit",
        label: `Undo complete (${plural(succeededCount, "task")})`,
        prev: target
          .filter((_, i) => results[i].status === "fulfilled")
          .map((t) => ({
            id: t.id,
            // `completedAt` is deliberately absent: the handler derives it from
            // `completed`, so sending the old timestamp would be ignored.
            // Reopening also removes any occurrence this spawned.
            patch: { completed: false },
          })),
      });
    }
  };

  const handleBatchReopen = async () => {
    if (selectedCompleted.length === 0) return;
    const previous = new Map(tasks.map((t) => [t.id, t]));
    const target = selectedCompleted;
    const ids = new Set(target.map((t) => t.id));
    setTasks((prev) =>
      prev.map((t) =>
        ids.has(t.id) ? { ...t, completed: false, completedAt: null } : t
      )
    );
    const results = await Promise.allSettled(
      target.map((t) => axios.patch(`/api/task/${t.id}`, { completed: false }))
    );
    const failed = target.filter((_, i) => results[i].status === "rejected");
    // Reopening a repeating task deletes the occurrence it spawned, and the
    // server reports those ids. The batch path used to check only the promise
    // status, so the deleted occurrences stayed rendered as phantom rows that
    // 404'd on any action.
    const removedIds = new Set<string>();
    results.forEach((r) => {
      if (r.status === "fulfilled") {
        const ids = r.value?.data?.removedNextTaskIds as string[] | undefined;
        if (Array.isArray(ids)) ids.forEach((id) => removedIds.add(id));
      }
    });
    if (removedIds.size > 0) {
      setTasks((prev) => prev.filter((t) => !removedIds.has(t.id)));
      // Prune the selection as well. The removed occurrences can well be part of
      // it -- select a daily chain together with its spawned occurrence, reopen
      // the parent, and the server deletes the child -- leaving the toolbar
      // counting tasks that no longer exist, so a batch Delete would open a
      // confirm dialog previewing more rows than it would actually trash.
      setSelectedIds((prev) =>
        new Set(Array.from(prev).filter((id) => !removedIds.has(id)))
      );
      // Same prune as the single-row reopen: a batch action on the successor
      // leaves an undo entry that can no longer be replayed once it is gone.
      forgetUndoFor(Array.from(removedIds));
    }
    const reopened = target.filter((_, i) => results[i].status === "fulfilled");
    if (failed.length > 0) {
      const failedIds = new Set(failed.map((t) => t.id));
      rollbackFields(previous, failedIds, ["completed", "completedAt"]);
      toast.error(`Failed to reopen ${failed.length} of ${target.length} tasks`);
    } else {
      toast.success(`Reopened ${target.length} task${target.length > 1 ? "s" : ""}`);
    }
    // Recorded on partial failure too. Bailing out before this left the rows the
    // server did accept with no way back, while the Undo button still labelled
    // the previous unrelated action, so pressing it undid the wrong operation.
    if (reopened.length > 0) {
      pushUndo({
        kind: "edit",
        label: `Undo reopen (${plural(reopened.length, "task")})`,
        prev: reopened.map((t) => ({
          id: t.id,
          patch: { completed: true },
        })),
      });
    }
  };

  const handleBatchSetPriority = async (
    priority: NonNullable<Task["priority"]>
  ) => {
    if (selectedTasks.length === 0) return;
    const previous = new Map(tasks.map((t) => [t.id, t]));
    const target = selectedTasks;
    const ids = new Set(target.map((t) => t.id));
    setTasks((prev) =>
      prev.map((t) => (ids.has(t.id) ? { ...t, priority } : t))
    );
    const results = await Promise.allSettled(
      target.map((t) => axios.patch(`/api/task/${t.id}`, { priority }))
    );
    const failed = target.filter((_, i) => results[i].status === "rejected");
    const fulfilled = target.filter((_, i) => results[i].status === "fulfilled");
    if (failed.length > 0) {
      const failedIds = new Set(failed.map((t) => t.id));
      rollbackFields(previous, failedIds, ["priority"]);
      toast.error(`Failed to update priority for ${failed.length} of ${target.length} tasks`);
    } else {
      toast.success(`Priority set to ${priority} for ${target.length} task${target.length > 1 ? "s" : ""}`);
    }
    // Recorded even when the batch partly failed: those rows are persisted, and
    // returning here left them with no way back while the Undo button kept
    // pointing at the previous, unrelated action.
    if (fulfilled.length > 0) {
      // Only the rows the server actually accepted are undoable.
      pushUndo({
        kind: "edit",
        label: `Undo priority change (${plural(fulfilled.length, "task")})`,
        prev: fulfilled.map((t) => ({
          id: t.id,
          // The type marks priority optional while the schema defaults it, so an
          // absent value has to fall back to the schema default: falling back to
          // the just-written value would make the undo a silent no-op.
          patch: { priority: previous.get(t.id)?.priority ?? "medium" },
        })),
      });
    }
  };

  const handleBatchPin = async () => {
    if (selectedTasks.length === 0) return;
    const previous = new Map(tasks.map((t) => [t.id, t]));
    const target = selectedTasks;
    const ids = new Set(target.map((t) => t.id));
    // Group toggle with a predictable rule: unpin only when the whole
    // selection is already pinned, otherwise pin everything. A mixed selection
    // therefore fills in the missing pins instead of unpinning the rows that
    // were already pinned -- the more common intent when pinning a batch.
    const pinned = !target.every((t) => t.pinned);
    setTasks((prev) =>
      prev.map((t) => (ids.has(t.id) ? { ...t, pinned } : t))
    );
    const results = await Promise.allSettled(
      target.map((t) => axios.patch(`/api/task/${t.id}`, { pinned }))
    );
    const failed = target.filter((_, i) => results[i].status === "rejected");
    const fulfilled = target.filter((_, i) => results[i].status === "fulfilled");
    if (failed.length > 0) {
      const failedIds = new Set(failed.map((t) => t.id));
      rollbackFields(previous, failedIds, ["pinned"]);
      toast.error(`Failed to ${pinned ? "pin" : "unpin"} ${failed.length} of ${target.length} tasks`);
    } else {
      toast.success(`${pinned ? "Pinned" : "Unpinned"} ${plural(target.length, "task")}`);
    }
    // Partial failures still persisted the successful rows, so each of those
    // needs its own way back through the shared undo history.
    if (fulfilled.length > 0) {
      pushUndo({
        kind: "edit",
        label: `Undo ${pinned ? "pin" : "unpin"} (${plural(fulfilled.length, "task")})`,
        prev: fulfilled.map((t) => ({
          id: t.id,
          // Restore this row's own previous value: a mixed selection turns
          // some rows on and leaves others on, so a single shared value would
          // flip the wrong half.
          patch: { pinned: previous.get(t.id)?.pinned === true },
        })),
      });
    }
  };

  const handleBatchSetList = async (list: string) => {
    if (selectedTasks.length === 0) return;
    const previous = new Map(tasks.map((t) => [t.id, t]));
    const target = selectedTasks;
    const ids = new Set(target.map((t) => t.id));
    setTasks((prev) =>
      prev.map((t) => (ids.has(t.id) ? { ...t, list } : t))
    );
    const results = await Promise.allSettled(
      target.map((t) => axios.patch(`/api/task/${t.id}`, { list }))
    );
    const failed = target.filter((_, i) => results[i].status === "rejected");
    const fulfilled = target.filter((_, i) => results[i].status === "fulfilled");
    if (failed.length > 0) {
      const failedIds = new Set(failed.map((t) => t.id));
      rollbackFields(previous, failedIds, ["list"]);
      toast.error(`Failed to move ${failed.length} of ${target.length} tasks`);
    } else {
      toast.success(`Moved ${target.length} task${target.length > 1 ? "s" : ""} to "${list}"`);
    }
    // Same reasoning as batch priority: a partial failure still persisted these
    // rows, so it still needs a way back.
    if (fulfilled.length > 0) {
      pushUndo({
        kind: "edit",
        label: `Undo move (${plural(fulfilled.length, "task")})`,
        prev: fulfilled.map((t) => ({
          id: t.id,
          // Same schema-default reasoning as priority: `list` is required in the
          // type but defaults in the model.
          patch: { list: previous.get(t.id)?.list ?? "default" },
        })),
      });
    }
  };

  const handleBatchSetRecurrence = async (recurrence: Recurrence) => {
    if (selectedTasks.length === 0) return;
    const previous = new Map(tasks.map((t) => [t.id, t]));
    const target = selectedTasks;
    const ids = new Set(target.map((t) => t.id));
    setTasks((prev) =>
      prev.map((t) =>
        ids.has(t.id)
          ? {
              ...t,
              recurrence,
              // The server strips `repeatUntil` when recurrence becomes none;
              // mirror that locally so re-opening the edit dialog cannot
              // resurrect a stale end date on a task that no longer repeats.
              repeatUntil: recurrence === "none" ? null : t.repeatUntil,
            }
          : t
      )
    );
    // Recurrence is not a PATCH field, so each row goes out as a PUT. The
    // monthly anchor is re-derived from the task's own due date on the server
    // when we pass monthlyDay; passing it explicitly keeps the client's
    // local-calendar day rather than the server's UTC view.
    const results = await Promise.allSettled(
      target.map((t) =>
        axios.put(`/api/task/${t.id}`, {
          recurrence,
          monthlyDay:
            recurrence === "monthly" && t.scheduledAt
              ? dueDateOf(t)?.getDate()
              : undefined,
        })
      )
    );
    const failed = target.filter((_, i) => results[i].status === "rejected");
    const fulfilled = target.filter((_, i) => results[i].status === "fulfilled");
    if (failed.length > 0) {
      const failedIds = new Set(failed.map((t) => t.id));
      rollbackFields(previous, failedIds, [
        "recurrence",
        "monthlyDay",
        "repeatUntil",
      ]);
      toast.error(
        `Failed to set repeat for ${failed.length} of ${target.length} tasks`
      );
    } else {
      toast.success(
        `Repeat set to ${recurrence === "none" ? "none" : recurrence} for ${target.length} task${target.length > 1 ? "s" : ""}`
      );
    }
    if (fulfilled.length > 0) {
      pushUndo({
        kind: "edit",
        label: `Undo repeat change (${plural(fulfilled.length, "task")})`,
        // Recurrence lives on the PUT contract; PATCH has no branch for it, so
        // replaying this entry as a PATCH was rejected and the undo failed every
        // time. `repeatUntil` travels with it because switching a series to
        // "none" clears the end date server-side.
        verb: "put",
        prev: fulfilled.map((t) => ({
          id: t.id,
          patch: {
            recurrence: previous.get(t.id)?.recurrence ?? "none",
            monthlyDay: previous.get(t.id)?.monthlyDay ?? null,
            repeatUntil: previous.get(t.id)?.repeatUntil ?? null,
          },
        })),
      });
    }
  };

  // Tags were the one batchable field the toolbar had no control for, even though
  // they are how every smart view is filtered: bulk-setting priority or list left
  // no way to label 40 selected tasks "#urgent" without opening 40 dialogs.
  //
  // Add and remove rather than "set", because a tag set is additive in practice:
  // the intent is "these are urgent too", not "replace every tag on these rows".
  // Both go out as one field-scoped PATCH of the resulting array, which is what
  // makes them undoable by the same mechanism as every other batch action.
  const handleBatchTag = async (rawTag: string, mode: "add" | "remove") => {
    if (selectedTasks.length === 0) return;
    // Canonicalize through the same helper the server uses, so the membership
    // test below compares against the form that would actually be stored.
    // Without this, a tag typed as "Work Later" reads as absent from a task
    // tagged "work-later" and gets appended as a second, duplicate entry.
    const tag = normalizeTags([rawTag])[0];
    if (!tag) {
      toast.error("That tag has no usable characters");
      return;
    }
    const previous = new Map(tasks.map((t) => [t.id, t]));
    const target = selectedTasks;
    // Tasks whose tag set would not actually change, and tasks that cannot take
    // the change at all. Skipping them matters twice over: a no-op PATCH would add
    // a row to the undo history that replays into nothing, and a task already at
    // the 5-tag cap has the new tag silently dropped server-side, leaving the
    // optimistic row showing six tags until the next refetch corrected it.
    const atCap = new Set<string>();
    const changed: { id: string; next: string[] }[] = [];
    for (const t of target) {
      const current = normalizeTags(t.tags);
      const has = current.includes(tag);
      if (mode === "add") {
        if (has) continue;
        if (current.length >= 5) {
          atCap.add(t.id);
          continue;
        }
        changed.push({ id: t.id, next: [...current, tag] });
      } else {
        if (!has) continue;
        changed.push({ id: t.id, next: current.filter((x) => x !== tag) });
      }
    }
    if (changed.length === 0) {
      toast.error(
        atCap.size > 0
          ? `Every selected task already has 5 tags`
          : `No selected task ${mode === "add" ? "is missing" : "has"} #${tag}`
      );
      return;
    }
    const byId = new Map(changed.map((c) => [c.id, c.next]));
    setTasks((prev) =>
      prev.map((t) => {
        const next = byId.get(t.id);
        return next ? { ...t, tags: next } : t;
      })
    );
    const results = await Promise.allSettled(
      changed.map((c) => axios.patch(`/api/task/${c.id}`, { tags: c.next }))
    );
    const failed = changed.filter((_, i) => results[i].status === "rejected");
    const succeeded = changed.filter((_, i) => results[i].status === "fulfilled");
    if (failed.length > 0) {
      const failedIds = new Set(failed.map((c) => c.id));
      rollbackFields(previous, failedIds, ["tags"]);
      toast.error(`Failed to tag ${failed.length} of ${changed.length} task${changed.length > 1 ? "s" : ""}`);
    }
    if (succeeded.length > 0) {
      pushUndo({
        kind: "edit",
        label: `${mode === "add" ? "Undo tag" : "Undo untag"} (${plural(succeeded.length, "task")})`,
        prev: succeeded.map((c) => ({
          id: c.id,
          // `tags` replaces the whole set, so the pre-batch value is exactly what
          // restores it, and stays correct however the rows change in between.
          patch: { tags: previous.get(c.id)?.tags ?? [] },
        })),
      });
      toast.success(
        mode === "add"
          ? `Tagged ${plural(succeeded.length, "task")} #${tag}`
          : `Removed #${tag} from ${plural(succeeded.length, "task")}`
      );
    }
    // Rows skipped for the 5-tag cap are reported rather than silently ignored.
    if (atCap.size > 0) {
      toast.error(`${plural(atCap.size, "task")} skipped — already at the 5-tag limit`);
    }
  };

  const handleBatchDelete = async () => {
    const target = selectedTasks;
    if (target.length === 0) return;
    const ids = new Set(target.map((t) => t.id));
    setTasks((prev) => prev.filter((t) => !ids.has(t.id)));
    setConfirmBatchDelete(false);
    resetSelection();
    const results = await Promise.allSettled(
      target.map((t) => axios.delete(`/api/task/${t.id}`))
    );
    const failed = target.filter((_, i) => results[i].status === "rejected");
    const succeeded = target.filter((_, i) => results[i].status === "fulfilled");
    if (failed.length > 0) {
      setTasks((prev) => [
        ...prev,
        ...failed.filter((t) => !prev.some((x) => x.id === t.id)),
      ]);
      toast.error(`Failed to move ${failed.length} task${failed.length > 1 ? "s" : ""} to trash`);
    } else {
      toast.success(`Moved ${target.length} task${target.length > 1 ? "s" : ""} to trash`);
    }
    // Track every task that was actually trashed server-side — including a
    // partial success — so nothing vanishes from both the active list and
    // the Trash view.
    if (succeeded.length > 0) {
      setTrashed((prev) => [
        ...succeeded.map((t) => ({
          ...t,
          trashed: true,
          trashedAt: new Date().toISOString(),
        })),
        ...prev,
      ]);
      pushUndo({
        kind: "delete",
        label: `Undo delete (${plural(succeeded.length, "task")})`,
        ids: succeeded.map((t) => t.id),
      });
    }
  };

  const handleSelectAllShown = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allShownSelected) {
        filtered.forEach((t) => next.delete(t.id));
      } else {
        filtered.forEach((t) => next.add(t.id));
      }
      return next;
    });
  };

  /** Select or clear every task in one date group, leaving other groups alone. */
  const handleToggleGroup = (group: DueGroup) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const allSelected = group.tasks.every((t) => next.has(t.id));
      group.tasks.forEach((t) =>
        allSelected ? next.delete(t.id) : next.add(t.id)
      );
      return next;
    });
  };

  const fetchTasks = useCallback(async () => {
    if (initialLoadDone.current) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const response = await axios.get("/api/getalltasks");
      initialLoadDone.current = true;
      setTasks(response.data.tasks || []);
      setTrashed(response.data.trashed || []);
      // Prune restored entries whose rows are gone for good. A persisted stack
      // can outlive the tasks it refers to: a task deleted on another tab, or a
      // history left behind by a different account in the same tab. Replaying
      // those would fire doomed requests and report a shortfall the user cannot
      // act on. Trashed rows are still live rows -- they are what a `delete`
      // entry restores -- so they count as present.
      const live = new Set<string>([
        ...((response.data.tasks || []) as Task[]).map((t) => t.id),
        ...((response.data.trashed || []) as Task[]).map((t) => t.id),
      ]);
      setUndoStack((prev) =>
        prev
          .map((entry) => {
            if (entry.kind === "delete" || entry.kind === "import") {
              const ids = entry.ids.filter((id) => live.has(id));
              if (ids.length === entry.ids.length) return entry;
              return ids.length
                ? {
                    ...entry,
                    ids,
                    label:
                      entry.kind === "import"
                        ? `Undo import (${plural(ids.length, "task")})`
                        : `Undo delete (${plural(ids.length, "task")})`,
                  }
                : null;
            }
            const prev_ = entry.prev.filter((p) => live.has(p.id));
            if (prev_.length === entry.prev.length) return entry;
            return prev_.length ? { ...entry, prev: prev_ } : null;
          })
          .filter((entry): entry is UndoEntry => entry !== null)
      );
    } catch (err: any) {
      if (axios.isAxiosError(err) && err.response?.status === 401) {
        dispatch(userActions.resetUser());
        try {
          await axios.post("/api/auth/logout");
        } catch {
          // ignore - cookie may already be gone
        }
        toast.error("Your session has expired. Please log in again.");
        // `?expired=1` tells the middleware to let this navigation through even
        // if the browser still holds a stale `token` cookie (the server never
        // saw it or rejected it). Without it the login page would bounce
        // straight back to /dashboard, whose fetch 401s again -- a loop the
        // user cannot escape without clearing cookies by hand.
        router.replace("/login?expired=1");
        return;
      }
      // A background refresh that fails should not blank a list the user is
      // already working in: the previous rows are still the last known truth,
      // and the toast reports the failure. Only the initial load, which has
      // nothing to preserve, falls through to the error screen.
      if (!initialLoadDone.current) {
        setError("Failed fetching tasks. Try refreshing the page.");
        setTasks(emptyTasks);
      }
      toast.error("Failed fetching tasks. Try refreshing the page.");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [dispatch, router]);

  useEffect(() => {
    fetchTasks();
  }, [fetchTasks, refreshKey]);

  // Batch selection is scoped to what's visible: when the active filter or
  // search changes, drop the selection so batch actions can never silently
  // target tasks hidden by the new view.
  useEffect(() => {
    setSelectedIds(new Set());
  }, [filter, search]);

  // Refs so the keydown listener below is registered exactly once: re-binding
  // on every render would churn the listener and could drop a keystroke that
  // lands mid-update.
  const undoStackRef = useRef<UndoEntry[]>([]);
  const handleUndoRef = useRef<(() => void) | null>(null);
  const tasksRef = useRef<Task[]>(tasks);
  // Filled in once `handleToggleComplete` is declared below. The keydown
  // listener is registered with an empty dependency list so a keystroke can't
  // be dropped mid-render, so it reads current callbacks through refs.
  const toggleCompleteRef = useRef<(task: Task, value: boolean) => void>(
    () => {}
  );
  const togglePinRef = useRef<(task: Task) => void>(() => {});
  undoStackRef.current = undoStack;
  tasksRef.current = tasks;

  // Global shortcuts: quick capture (`a`), search palette (Cmd/Ctrl+K) and
  // undo (Cmd/Ctrl+Z).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      // Plain `a` jumps to quick capture, the way a todo app's "add" key works.
      // Guarded like undo so it never steals a character from a field or a
      // Radix overlay; Trash has no capture box, so the ref is simply absent.
      if (
        e.key.toLowerCase() === "a" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        const target = e.target as HTMLElement | null;
        const isTextField =
          !!target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable);
        if (isTextField || hasOpenOverlay() || !quickInputRef.current) return;
        e.preventDefault();
        quickInputRef.current.focus();
        quickInputRef.current.scrollIntoView({ block: "nearest" });
        return;
      }
      // j/k walk the visible rows like a mail client. Focus lands on the row
      // itself (not its first control), so the next keypress moves again and a
      // screen reader still announces the whole row. The same field/overlay
      // guard as `a` keeps typing in search, notes and dialogs untouched.
      const navKey = e.key.toLowerCase();
      if (
        (navKey === "j" || navKey === "k") &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        const target = e.target as HTMLElement | null;
        const isTextField =
          !!target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable);
        if (isTextField || hasOpenOverlay()) return;
        const rows = Array.from(
          document.querySelectorAll<HTMLElement>("[data-task-row]")
        );
        if (rows.length === 0) return;
        e.preventDefault();
        const active = document.activeElement as HTMLElement | null;
        const currentRow = active?.closest?.("[data-task-row]") as HTMLElement | null;
        const current = currentRow ? rows.indexOf(currentRow) : -1;
        const next =
          navKey === "j"
            ? Math.min(rows.length - 1, current + 1)
            : current === -1
            ? rows.length - 1
            : Math.max(0, current - 1);
        rows[next].focus();
        rows[next].scrollIntoView({ block: "nearest" });
        return;
      }
      // Enter on a focused (not merely hovered) task opens its edit dialog.
      // Restricted to the row itself so Enter on the checkbox, a menu item or
      // any other control inside it keeps doing that control's own job.
      if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const target = e.target as HTMLElement | null;
        const currentRow = target?.closest?.("[data-task-row]") as HTMLElement | null;
        if (
          !currentRow ||
          currentRow.dataset.taskRowKind !== "task" ||
          target !== currentRow
        ) {
          return;
        }
        const editButton = currentRow.querySelector<HTMLButtonElement>(
          'button[aria-label^="Edit "]'
        );
        if (!editButton) return;
        e.preventDefault();
        editButton.click();
        return;
      }
      // Space toggles the focused row's completion, the keyboard equivalent of
      // clicking its checkbox. Held keys are ignored so one press cannot fire a
      // burst of PATCHes, and the same row-only guard keeps Space working on
      // buttons, checkboxes and dialogs instead of being swallowed here.
      if (
        e.key === " " &&
        !e.repeat &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        const target = e.target as HTMLElement | null;
        const currentRow = target?.closest?.("[data-task-row]") as HTMLElement | null;
        if (
          !currentRow ||
          currentRow.dataset.taskRowKind !== "task" ||
          target !== currentRow
        ) {
          return;
        }
        const task = tasksRef.current.find(
          (t) => t.id === currentRow.dataset.taskRow
        );
        if (!task) return;
        e.preventDefault();
        toggleCompleteRef.current(task, !task.completed);
        return;
      }
      // P pins/unpins the focused row, completing the small set of actions a
      // user can already reach from the keyboard after J/K navigation. The
      // text-field and overlay guards keep it from stealing the letter while
      // the user is typing a search or a task title.
      if (
        e.key.toLowerCase() === "p" &&
        !e.repeat &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        const target = e.target as HTMLElement | null;
        const isTextField =
          !!target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable);
        if (isTextField || hasOpenOverlay()) return;
        const currentRow = target?.closest?.("[data-task-row]") as HTMLElement | null;
        if (
          !currentRow ||
          currentRow.dataset.taskRowKind !== "task" ||
          target !== currentRow
        ) {
          return;
        }
        const task = tasksRef.current.find(
          (t) => t.id === currentRow.dataset.taskRow
        );
        if (!task) return;
        e.preventDefault();
        togglePinRef.current(task);
        return;
      }
      // `?` opens the shortcut sheet. Shift is part of the key itself, so this
      // cannot fire from ordinary typing in a field (guarded below anyway).
      if (e.key === "?" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const target = e.target as HTMLElement | null;
        const isTextField =
          !!target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable);
        if (isTextField || hasOpenOverlay()) return;
        e.preventDefault();
        setShortcutsOpen(true);
        return;
      }
      // Shift+Z is redo everywhere else; there is no redo stack here, so
      // treating it as another undo would silently discard a second action.
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        e.key.toLowerCase() === "z"
      ) {
        // Never steal the browser's own text undo, and never fire from inside
        // an overlay: the search box, the subtask field and the palette input
        // all rely on Cmd+Z, and a Radix dialog/dropdown owns the keyboard
        // while it is open.
        const target = e.target as HTMLElement | null;
        const isTextField =
          !!target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable);
        if (isTextField || hasOpenOverlay()) return;
        if (!undoStackRef.current.length) return;
        e.preventDefault();
        handleUndoRef.current?.();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const [remindersSupported, setRemindersSupported] = useState(false);
  // Tracked so the in-app fallback can tell "permission not granted yet" from
  // "notifications will actually arrive". `Notification.permission` is not
  // reactive, so a grant via the button below has to be copied into state or
  // the fallback banner would keep claiming browser alerts are off.
  const [notificationPermission, setNotificationPermission] = useState<
    NotificationPermission | "unsupported"
  >("default");
  // Permission can say "granted" while `new Notification(...)` still throws
  // (some iOS/WebView implementations only notify through a service worker).
  // Remember those ids so the in-app banner can deliver the reminder instead
  // of losing it after the server acknowledgement has already been stamped.
  const [failedNotificationIds, setFailedNotificationIds] = useState<
    Set<string>
  >(new Set());
  const clearFailedNotification = (id: string) =>
    setFailedNotificationIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });

  useEffect(() => {
    const supported =
      typeof window !== "undefined" && "Notification" in window;
    setRemindersSupported(supported);
    setNotificationPermission(
      supported ? Notification.permission : "unsupported"
    );
  }, []);

  // Reminders are delivered by the browser, so a fired reminder is stamped
  // server-side. The stamp is what makes delivery exactly-once: a scan finds
  // due reminders, notifies, then PATCHes `reminderFired`, and any later poll
  // (including one in a second tab) sees the stamp and stays quiet.
  // Ids whose reminder PATCH is currently in flight. The scan effect re-runs on
  // every `tasks` change, so without this two overlapping passes could both see
  // the same task as due and fire two notifications for it.
  const remindersInFlight = useRef<Set<string>>(new Set());

  const notifyDueReminders = useCallback(async () => {
    if (typeof window === "undefined" || !("Notification" in window)) return;
    if (Notification.permission !== "granted") return;

    const due = tasks.filter(
      (t) => !t.completed && isReminderDue(t.remindAt, t.remindedAt)
    );
    for (const task of due) {
      if (remindersInFlight.current.has(task.id)) continue;
      remindersInFlight.current.add(task.id);
      try {
      // Stamp first: if the user closes the tab mid-request the reminder is
      // treated as delivered rather than re-firing on the next visit. The
      // remindAt that was scanned travels with the request so the server can
      // refuse to stamp a reminder that moved while this loop was awaiting an
      // earlier task — otherwise a reschedule in that window was silently
      // muted by the in-flight acknowledgement.
      let acknowledged = false;
      let serverTask: Task | null = null;
      try {
        const response = await axios.patch(`/api/task/${task.id}`, {
          reminderFired: true,
          scannedRemindAt: task.remindAt,
        });
        acknowledged = response.data?.acknowledged === true;
        serverTask = (response.data?.task as Task | undefined) ?? null;
      } catch {
        continue;
      }
      if (!acknowledged) {
        // The reminder was rescheduled mid-scan: adopt the server's copy so
        // the next poll sees the new time instead of the stale one.
        if (serverTask) {
          setTasks((prev) =>
            prev.map((t) =>
              t.id === task.id
                ? {
                    ...t,
                    remindAt: serverTask!.remindAt ?? null,
                    remindedAt: serverTask!.remindedAt ?? null,
                    scheduledAt: serverTask!.scheduledAt ?? t.scheduledAt,
                  }
                : t
            )
          );
        }
        continue;
      }
      setTasks((prev) =>
        prev.map((t) =>
          t.id === task.id
            ? {
                ...t,
                remindedAt:
                  serverTask?.remindedAt ?? new Date().toISOString(),
              }
            : t
        )
      );
      try {
        const notification = new Notification(task.title, {
          body: task.notes || task.description || "Task reminder",
          tag: `taskflow-reminder-${task.id}`,
        });
        notification.onclick = () => {
          window.focus();
          notification.close();
        };
      } catch {
        // The acknowledgement is already committed, so a later scan will not
        // retry. Surface the reminder in the in-app banner instead of letting
        // it disappear with the failed system notification.
        setFailedNotificationIds((prev) => new Set(prev).add(task.id));
      }
      } finally {
        remindersInFlight.current.delete(task.id);
      }
    }
  }, [tasks]);

  useEffect(() => {
    notifyDueReminders();
    const interval = setInterval(notifyDueReminders, 30000);
    // A laptop lid closing past a reminder would otherwise silently skip it
    // until the next poll, so re-scan as soon as the tab is shown again.
    const onVisible = () => {
      if (document.visibilityState === "visible") notifyDueReminders();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [notifyDueReminders]);

  // A failed notification is only worth showing while its task is still active.
  // Completing or deleting it elsewhere prunes the fallback rather than leaving
  // a stale banner that can never be dismissed.
  useEffect(() => {
    setFailedNotificationIds((prev) => {
      if (prev.size === 0) return prev;
      const live = new Set(
        tasks.filter((t) => !t.completed).map((t) => t.id)
      );
      const next = new Set(Array.from(prev).filter((id) => live.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [tasks]);

  const requestReminderPermission = async () => {
    if (typeof window === "undefined" || !("Notification" in window)) {
      setNotificationPermission("unsupported");
      toast.error("This browser cannot show notifications");
      return;
    }
    if (Notification.permission === "granted") {
      setNotificationPermission("granted");
      toast.success("Reminders are already enabled");
      return;
    }
    const result = await Notification.requestPermission();
    setNotificationPermission(result);
    if (result === "granted") {
      toast.success("Reminders enabled");
      notifyDueReminders();
    } else {
      // A denial is permanent for the origin in every current browser, so there
      // is no point asking again -- say what still works instead.
      toast.error(
        "Browser notifications are blocked. Due reminders will appear in TaskFlow instead."
      );
    }
  };

  const handleSetReminder = async (task: Task, remindAt: string | null) => {
    if (!beginOp(task.id)) return;
    const previousTask = tasks.find((t) => t.id === task.id) ?? task;
    setTasks((prev) =>
      prev.map((t) =>
        t.id === task.id
          ? { ...t, remindAt, remindedAt: null }
          : t
      )
    );
    try {
      await axios.put(`/api/task/${task.id}`, { remindAt });
      clearFailedNotification(task.id);
      toast.success(
        remindAt
          ? `Reminder set for ${reminderLabel(remindAt)}`
          : "Reminder cleared"
      );
    } catch {
      // Field-scoped rollback, like every other handler here: a whole-task
      // snapshot would revert a pin or a subtask tick the server already
      // accepted, and would reinstate a stale remindedAt that re-fires an
      // acknowledged notification.
      setTasks((prev) =>
        prev.map((t) =>
          t.id === task.id
            ? { ...t, ...reminderFields(previousTask) }
            : t
        )
      );
      toast.error("Could not update reminder");
    } finally {
      endOp(task.id);
    }
  };

  const handleDismissReminder = async (task: Task) => {
    try {
      await axios.put(`/api/task/${task.id}`, { remindAt: null });
      setTasks((prev) =>
        prev.map((t) => (t.id === task.id ? { ...t, remindAt: null } : t))
      );
      clearFailedNotification(task.id);
      toast.success("Reminder dismissed");
    } catch {
      toast.error("Could not dismiss reminder");
    }
  };

  // Snooze re-arms the reminder at a new instant. It is a normal reminder edit
  // (PUT), not a new endpoint: the server already validates that the time is in
  // the future and clears the acknowledgement stamp, which is exactly what is
  // needed to make a dismissed reminder ring again.
  const handleSnoozeReminder = async (task: Task, until: Date) => {
    if (!beginOp(task.id)) {
      toast.error("Wait for the current update to finish");
      return;
    }
    const previousTask = tasks.find((t) => t.id === task.id) ?? task;
    const iso = until.toISOString();
    setTasks((prev) =>
      prev.map((t) =>
        t.id === task.id ? { ...t, remindAt: iso, remindedAt: null } : t
      )
    );
    try {
      await axios.put(`/api/task/${task.id}`, { remindAt: iso });
      clearFailedNotification(task.id);
      toast.success(`Reminder snoozed (${reminderLabel(iso)})`);
    } catch {
      // Field-scoped rollback, like the other reminder handlers.
      setTasks((prev) =>
        prev.map((t) =>
          t.id === task.id ? { ...t, ...reminderFields(previousTask) } : t
        )
      );
      toast.error("Could not snooze reminder");
    } finally {
      endOp(task.id);
    }
  };

  const refresh = useCallback(() => setRefreshKey((k) => k + 1), []);

  // Quick capture: one line, Enter to save. The new task is placed into the view
  // it was typed in -- a due date under Today, the matching list when a list
  // filter is active -- because a task captured from "Today" that lands with no
  // date is not in Today when the refresh lands, which reads as the capture
  // having silently failed.
  // Shared by the capture box and the command palette's "create" row: parse the
  // text into fields, POST, and refresh. Returns false only when there is no
  // usable title left (whitespace input).
  const submitTaskFromText = async (raw: string): Promise<boolean> => {
    const parsed = parseQuickAdd(raw);
    const title = parsed.title.trim();
    if (!title) return false;
    const tags = normalizeTags(parsed.tags);
    const payload: Record<string, unknown> = { taskTitle: title };
    if (parsed.dueDate) {
      payload.dueDate = parsed.dueDate.toISOString();
    } else if (filter === "today") {
      payload.dueDate = new Date().toISOString();
    }
    // An explicit `list:<name>` in the captured text wins over the list filter
    // the user happens to be looking at: "buy milk list:groceries" typed while
    // browsing Work means the task belongs to Groceries, not Work.
    if (parsed.list) {
      payload.list = parsed.list;
    } else if (filter.startsWith("list:")) {
      payload.list = filter.slice("list:".length);
    }
    // Same defaulting rule for the other view-scoped filters. Capturing while
    // the sidebar shows `tag:home` used to create an untagged task, which then
    // vanished from the very list it was typed in; the active tag is treated
    // as a default, not a constraint, so an explicit `#tag` still wins and a
    // multi-tag capture keeps all of its tags.
    if (tags.length > 0) {
      payload.tags = tags;
    } else if (filter.startsWith("tag:")) {
      payload.tags = [filter.slice("tag:".length)];
    }
    if (parsed.priority) {
      payload.priority = parsed.priority;
    } else if (filter.startsWith("priority:")) {
      const viewPriority = filter.slice("priority:".length);
      // Guard the slice: a malformed filter must not send an enum the server
      // rejects with a 400 and a confusing toast.
      if (
        viewPriority === "low" ||
        viewPriority === "medium" ||
        viewPriority === "high"
      ) {
        payload.priority = viewPriority;
      }
    }
    if (parsed.recurrence) {
      payload.recurrence = parsed.recurrence;
      // Anchor the monthly repeat to the due date the user named, matching the
      // edit dialog, so "rent every month" on the 31st keeps the 31st.
      if (parsed.recurrence === "monthly" && parsed.dueDate) {
        payload.monthlyDay = parsed.dueDate.getDate();
      }
      // Bounded series, e.g. "water plants every week until friday".
      if (parsed.repeatUntil) {
        payload.repeatUntil = parsed.repeatUntil.toISOString();
      }
    }
    await axios.post("/api/newtask", payload);
    return true;
  };

  const handleQuickAdd = async () => {
    const raw = quickTitle.trim();
    if (!raw || quickAdding) return;
    setQuickAdding(true);
    try {
      // The capture box doubles as a tiny natural-language field: `#tags`,
      // `list:<name>`, `!priority`, `today`/`tomorrow`/`weekend`/a weekday,
      // `next week`/`next month`/`in 3 days`, and a time such as `6pm` or
      // `at 6pm` are lifted out, and whatever remains becomes the title.
      const created = await submitTaskFromText(raw);
      if (created) {
        setQuickTitle("");
        toast.success("Task added");
        refresh();
      }
    } catch (err: any) {
      const message =
        err?.response?.data?.message || err?.message || "Failed to add task";
      toast.error(message);
    } finally {
      setQuickAdding(false);
    }
  };

  // The palette's "create" row: the query is parsed the same way the capture box
  // does, so "Pay rent tomorrow #home !high" lands as a fully-formed task.
  const handlePaletteCreate = async (raw: string) => {
    try {
      const created = await submitTaskFromText(raw);
      if (created) {
        toast.success("Task added");
        refresh();
      }
    } catch (err: any) {
      const message =
        err?.response?.data?.message || err?.message || "Failed to add task";
      toast.error(message);
    }
  };

  // Saved templates go through the ordinary create endpoint; only the payload
  // is pre-filled, so every validation rule and response contract stays shared.
  const handleCreateFromTemplate = async (template: TaskTemplate) => {
    try {
      await axios.post("/api/newtask", createPayloadFromTemplate(template));
      toast.success(`Created “${template.name}”`);
      refresh();
    } catch (err: any) {
      const message =
        err?.response?.data?.message || err?.message || "Failed to create from template";
      toast.error(message);
    }
  };

  // Restored after mount, not during the first render: reading localStorage in
  // the initialiser would make the server-rendered markup disagree with the
  // client and trip React's hydration check.
  useEffect(() => {
    try {
      setGroupByDue(window.localStorage.getItem(GROUP_PREF_KEY) === "true");
    } catch {
      // Private mode or a blocked storage partition: keep the flat default.
    }
  }, []);
  useEffect(() => {
    try {
      window.localStorage.setItem(GROUP_PREF_KEY, String(groupByDue));
    } catch {
      // Preference simply will not persist.
    }
  }, [groupByDue]);
  useEffect(() => {
    try {
      setHideCompleted(
        window.localStorage.getItem(HIDE_COMPLETED_PREF_KEY) === "true"
      );
    } catch {
      // Private mode or a blocked storage partition: keep the default.
    }
  }, []);
  useEffect(() => {
    try {
      window.localStorage.setItem(
        HIDE_COMPLETED_PREF_KEY,
        String(hideCompleted)
      );
    } catch {
      // Preference simply will not persist.
    }
  }, [hideCompleted]);
  const total = tasks.length;
  const completedCount = tasks.filter((t) => t.completed).length;
  const pinnedCount = tasks.filter((t) => t.pinned).length;
  const pendingCount = total - completedCount;
  const completionPct = total === 0 ? 0 : Math.round((completedCount / total) * 100);

  // The overview says "This Week", not "last seven days". Align its lower
  // bound with the Monday-start calendar week used by the due groups below,
  // so completions from the previous week are not reported as this week's.
  const weekStart = startOfWeek(new Date(), { weekStartsOn: 1 });
  const now = new Date();
  const completedThisWeek = tasks.filter((t) => {
    if (!t.completed || !t.completedAt) return false;
    const d = new Date(t.completedAt);
    // Bound above too: a future-dated completedAt (fast client clock or a
    // reimported backup) must not inflate the ongoing-week tally.
    return !isNaN(d.getTime()) && !isBefore(d, weekStart) && !isAfter(d, now);
  }).length;

  useEffect(() => {
    // Use the same local date-only parsing as the grouped view and the `is:`
    // search flags; raw `new Date("2026-11-28")` is the previous day in the
    // Americas, which made badges and rows disagree for imported tasks.
    const todayCount = tasks.filter((t) => {
      const d = dueDateOf(t);
      return !!d && isSameDay(d, new Date());
    }).length;
    const scheduledCount = tasks.filter((t) => dueDateOf(t) !== null).length;
    const tagCounts = new Map<string, number>();
    for (const t of tasks) {
      for (const tag of t.tags || []) {
        tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
      }
    }
    // Per-list totals for the sidebar badges. Keyed by the stored spelling,
    // which is exactly what `filter === "list:<name>"` compares against, and
    // counted over every non-trashed task so the number matches the rows the
    // list shows (completed included, like the Today/Next 7 badges).
    const listCounts: Record<string, number> = {};
    for (const t of tasks) {
      if (!t.list) continue;
      listCounts[t.list] = (listCounts[t.list] || 0) + 1;
    }
    const tags = Array.from(tagCounts.entries()).map(([name, count]) => ({
      name,
      count,
    })) as { name: string; count: number }[];
    // A local clock read rather than the render-scope `now`: that value is a
    // new Date on every render, so depending on it would re-run this effect
    // continuously.
    const clock = new Date();
    const next7Count = tasks.filter((t) => isDueWithinDays(t, clock)).length;
    const noDueDateCount = tasks.filter((t) => !hasDueDate(t)).length;
    // Matches `matchesFilter("overdue")` exactly: a dated, unfinished task
    // whose due instant is before today's start. Completed rows are excluded
    // here even though the other badges include them, because the Overdue view
    // itself hides them -- a badge counting finished work would send the user
    // to a list that does not contain it.
    const overdueCount = tasks.filter((t) => {
      if (t.completed) return false;
      const d = dueDateOf(t);
      return !!d && isBefore(d, startOfDay(clock));
    }).length;
    onStatsChange({
      today: todayCount,
      scheduled: scheduledCount,
      next7: next7Count,
      overdue: overdueCount,
      noDueDate: noDueDateCount,
      completed: completedCount,
      pinned: pinnedCount,
      tags,
      lists: listCounts,
    });
    // `dayTick` carries no value; it only forces this recount at local midnight.
  }, [tasks, onStatsChange, completedCount, pinnedCount, dayTick]);

  const lists = Array.from(new Set(tasks.map((t) => t.list).filter(Boolean)));

  // A list filter is only stale when the list no longer exists anywhere
  // (static lists + custom lists + lists currently used by tasks). A valid
  // but empty list must NOT snap the filter back to "all".
  const knownLists = Array.from(
    new Set([...lists, ...listNames.map((item) => item.name), ...customLists])
  );

  useEffect(() => {
    const isListFilter = filter.startsWith("list:");
    if (isListFilter && !knownLists.includes(filter.slice("list:".length))) {
      onFilterChange("all");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter, knownLists.join("|"), onFilterChange]);

  const term = search.trim().toLowerCase();
  const today = startOfDay(new Date());
  const trashView = filter === "trash";

  const matchesFilter = (t: Task) => {
    if (filter === "pinned") return !!t.pinned;
    // Completed is its own smart view. The hide-completed override lives in the
    // `filtered` derivation below; this only selects finished rows, so the view
    // and its sidebar badge always agree.
    if (filter === "done") return !!t.completed;
    if (filter === "today") {
      const d = dueDateOf(t);
      return !!d && isSameDay(d, new Date());
    }
    if (filter === "scheduled") return dueDateOf(t) !== null;
    if (filter === "overdue") {
      if (t.completed) return false;
      const d = dueDateOf(t);
      return !!d && isBefore(d, today);
    }
    // Smart views. Completed tasks are included exactly like "today" and
    // "scheduled" already are, so the sidebar badge and the list never disagree
    // — a badge counting only open tasks next to a list that also shows closed
    // ones is a discrepancy users read as a bug.
    if (filter === "next7") return isDueWithinDays(t, now);
    // `hasDueDate` treats an unparseable date as no date, matching how the
    // buckets below sort it.
    if (filter === "nodate") return !hasDueDate(t);
    if (filter.startsWith("list:")) {
      return t.list === filter.slice("list:".length);
    }
    if (filter.startsWith("tag:")) {
      return (t.tags || []).includes(filter.slice("tag:".length));
    }
    if (filter.startsWith("priority:")) {
      return t.priority === filter.slice("priority:".length);
    }
    return true;
  };

// Search: free text over title, description, notes, tags and subtasks -- tags
// and subtasks were the two places a task's text could live without being
// findable: "urgent" returned nothing while the chip sat one click away, and
// "call the dentist" was invisible even though the line was rendered on the
// row -- plus the operators the sidebar offers, so a query can express them
// without the mouse leaving the box: `#home`, `list:work`, `p:high`,
// `is:overdue`. Every part is ANDed with the rest. An unrecognised token,
// including an unknown `is:` or `list:` value, stays in the plain-text set, so
// `is: fine` still finds text reading "is: fine" instead of silently matching
// nothing. The matcher lives in one place because the active and trash
// branches had already drifted into two near-identical copies of it.
// Tags are normalized on write (#C++ -> "c", #Work/Life -> "worklife"). The
// search box lowercased the token but kept its punctuation, so typing the tag
// exactly as it was entered found nothing. Keep impossible tokens unmatchable
// rather than turning them into an empty substring that matches every tag.
const searchTag = (raw: string): string => normalizeTags([raw])[0] || "\u0000";

const searchQuery = (() => {
  const q = {
    text: [] as string[],
    tags: [] as string[],
    lists: [] as string[],
    priorities: [] as string[],
    flags: [] as string[],
  };
  for (const token of term.split(/\s+/).filter(Boolean)) {
    if (token.startsWith("#") && token.length > 1) {
      q.tags.push(searchTag(token.slice(1)));
      continue;
    }
    const match = /^(list|tag|p|priority|is):(.*)$/.exec(token);
    const value = match ? match[2] : "";
    if (match && value) {
      if (match[1] === "list") q.lists.push(value);
      else if (match[1] === "tag") q.tags.push(searchTag(value));
      else if (match[1] === "p" || match[1] === "priority")
        q.priorities.push(value);
      else if (SEARCH_FLAGS.has(value)) q.flags.push(value);
      else q.text.push(token);
      continue;
    }
    q.text.push(token);
  }
  return q;
})();

const matchesSearch = (t: Task) => {
  if (!term) return true;

  for (const list of searchQuery.lists) {
    // Partial, like the palette's `list:` token: a list named "work stuff"
    // should be reachable as `list:work` rather than silently not matching.
    if (!(t.list || "").toLowerCase().includes(list)) return false;
  }
  for (const priority of searchQuery.priorities) {
    if ((t.priority || "medium").toLowerCase() !== priority) return false;
  }
  for (const tag of searchQuery.tags) {
    if (!(t.tags || []).some((value) => value.toLowerCase().includes(tag)))
      return false;
  }
  for (const flag of searchQuery.flags) {
    if (!matchesFlag(t, flag)) return false;
  }
  if (searchQuery.text.length === 0) return true;
  // Every leftover word must appear somewhere in the task, so "call dentist"
  // finds "Call the dentist". The old plain-text branch matched the whole query
  // as one contiguous substring instead, so a multi-word search only worked
  // once an operator was added — the same words then matched as separate tokens.
  const haystack = [
    t.title,
    t.description || "",
    t.notes || "",
    ...(t.tags || []),
    ...(t.subtasks || []).map((s) => s.text),
  ]
    .join("\n")
    .toLowerCase();
  return searchQuery.text.every((word) => haystack.includes(word));
};

// Everything the active filter and search match. The alias below then applies
// the hide-completed preference, so selection, exports, batch actions and the
// "N shown" footer agree on what is actually on screen. Sidebar badges and the
// overview deliberately keep counting the whole task set.
const searchFiltered = tasks.filter((t) => matchesFilter(t) && matchesSearch(t));
const completedRequested = wantsCompleted(filter, search);
const hideApplied = hideCompleted && !completedRequested;
const filtered = hideApplied
  ? searchFiltered.filter((t) => !t.completed)
  : searchFiltered;
const hiddenCompletedCount = hideApplied
  ? searchFiltered.reduce((count, t) => (t.completed ? count + 1 : count), 0)
  : 0;

const trashedFiltered = trashView ? trashed.filter((t) => matchesSearch(t)) : [];

  // Selection is scoped to rows the current view actually shows. A batch action
  // can make its own targets stop matching — reopening a row in Completed or
  // moving it out of a `list:` view — without changing filter/search, so the
  // reset above never fires. Left unchecked, the toolbar kept acting on rows
  // the user could no longer see. The same rule covers hide-completed and
  // trash, where the visible set is a different array.
  const visibleSelectionKey = (trashView ? trashedFiltered : filtered)
    .map((t) => t.id)
    .join("|");
  useEffect(() => {
    const visible = new Set(
      visibleSelectionKey ? visibleSelectionKey.split("|") : []
    );
    // A range anchor from a previous view would stretch across unrelated rows.
    selectionAnchorRef.current = null;
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set<string>();
      let changed = false;
      Array.from(prev).forEach((id) => {
        if (visible.has(id)) next.add(id);
        else changed = true;
      });
      return changed ? next : prev;
    });
  }, [visibleSelectionKey]);

  // Reminders that have come due and were never acknowledged. Normally the 30s
  // scan delivers a browser notification and stamps them server-side; when the
  // Notification API is missing or the user blocked the prompt, that scan
  // returns before doing anything, so a reminder was silent everywhere except a
  // red chip on its own row -- and only if that row happened to be on screen.
  // The banner below is the in-app delivery channel for exactly that case.
  const dueReminders =
    filter === "trash"
      ? []
      : tasks.filter(
          (t) =>
            !t.completed &&
            (isReminderDue(t.remindAt, t.remindedAt) ||
              failedNotificationIds.has(t.id))
        );
  const reminderFallback =
    !remindersSupported ||
    notificationPermission !== "granted" ||
    failedNotificationIds.size > 0;

  const incomplete = filtered.filter((t) => !t.completed);
  const pinFirst = (a: Task, b: Task) =>
    Number(b.pinned ?? false) - Number(a.pinned ?? false);
  const completed = [...filtered.filter((t) => t.completed)].sort(pinFirst);
  // "Clear completed" is an action over the whole filtered view, not only the
  // rows currently painted: with Hide completed on, `completed` is empty while
  // the footer reports "N completed hidden", so the button sat at (0) and was
  // disabled. Target the pre-hide set so the count, the confirm dialog and the
  // delete all agree with that tally.
  const clearableCompleted = [
    ...searchFiltered.filter((t) => t.completed),
  ].sort(pinFirst);

  const allShownSelected =
    filtered.length > 0 && filtered.every((t) => selectedIds.has(t.id));
  const allTrashedShownSelected =
    trashedFiltered.length > 0 &&
    trashedFiltered.every((t) => selectedIds.has(t.id));
  const batchListOptions = Array.from(
    new Set<string>([
      ...listNames.map((item) => item.name),
      ...lists,
      ...customLists,
    ])
  );

  // Build tag chips from all active tasks, sorted by popularity.
  const tagCounts = new Map<string, number>();
  for (const t of tasks) {
    for (const tag of t.tags || []) {
      tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
    }
  }
  const tagChips = Array.from(tagCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12);
  const priorityRank: Record<string, number> = { high: 0, medium: 1, low: 2 };
  const dueTime = (t: Task) => dueDateOf(t)?.getTime() ?? Number.MAX_SAFE_INTEGER;
  const createdAtTime = (t: Task) =>
    !t.createdAt || isNaN(new Date(t.createdAt).getTime())
      ? 0
      : new Date(t.createdAt).getTime();
  const sortedIncomplete = [...incomplete].sort((a, b) => {
    const pinnedDiff = pinFirst(a, b);
    if (pinnedDiff !== 0) return pinnedDiff;
    const rank =
      (priorityRank[a.priority || "medium"] ?? 1) -
      (priorityRank[b.priority || "medium"] ?? 1);
    if (sort === "newest") return createdAtTime(b) - createdAtTime(a);
    if (sort === "title") return a.title.localeCompare(b.title);
    const dueDiff = dueTime(a) - dueTime(b);
    if (sort === "due") {
      if (dueDiff !== 0) return dueDiff;
      return rank;
    }
    if (sort === "priority") return rank;
    if (rank !== 0) return rank;
    return dueDiff;
  });

  // Grouped view, derived from the already-sorted list so each bucket keeps
  // the active sort. Recomputed every render on purpose: memoising on `tasks`
  // would miss the rows removed by `removedNextTaskIds` during a batch reopen.
  const dueGroups: DueGroup[] = groupTasksByDue(sortedIncomplete, now);

  // Same order the rows are rendered in: grouped buckets when grouping is on,
  // then the completed section (or the Trash list). Shift-click range selection
  // reads this so the highlighted span matches what the user actually sees.
  const visibleOrderIds = trashView
    ? trashedFiltered.map((t) => t.id)
    : [
        ...(groupByDue
          ? dueGroups.flatMap((group) => group.tasks.map((t) => t.id))
          : sortedIncomplete.map((t) => t.id)),
        ...completed.map((t) => t.id),
      ];

  // A selection narrows every export to exactly the checked rows, even when
  // those rows span several views. Without a selection the file still matches
  // the list the control sat next to - in the Trash view that is the trashed
  // rows, not the active list. Trash's own selection is deliberately excluded:
  // it drives Restore / Delete forever, and exporting active tasks from a bin
  // view would be surprising. The scope is part of the filename, so exports
  // taken from different views or selections do not overwrite each other in
  // Downloads.
  const exportSelection = !trashView ? selectedTasks : [];
  const exportRows = () =>
    exportSelection.length > 0
      ? exportSelection
      : trashView
        ? trashedFiltered
        : filtered;
  const exportFileName = (extension: string) => {
    const view =
      exportSelection.length > 0
        ? "selected"
        : trashView
          ? "trash"
          : filter.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "") ||
            "all";
    // Local calendar day, not the UTC one: an export taken at 8pm in UTC-5 is
    // already "tomorrow" in UTC, so the filename disagreed with the day the
    // user just worked through.
    const now = new Date();
    const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(
      2,
      "0"
    )}-${String(now.getDate()).padStart(2, "0")}`;
    return `taskflow-${view}-${stamp}.${extension}`;
  };
  const downloadFile = (contents: BlobPart, type: string, name: string) => {
    const url = URL.createObjectURL(new Blob([contents], { type }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
  };

  const handleExport = () => {
    const exported = exportRows();
    if (exported.length === 0) return;
    const payload = {
      app: "TaskFlow",
      exportedAt: new Date().toISOString(),
      count: exported.length,
      tasks: exported,
    };
    downloadFile(
      JSON.stringify(payload, null, 2),
      "application/json",
      exportFileName("json")
    );
    toast.success(`Exported ${exported.length} task${exported.length > 1 ? "s" : ""}`);
  };

  // Spreadsheet export. JSON is the backup format the importer round-trips;
  // CSV is the one that opens in Excel/Sheets/Numbers, which is what people
  // actually want when they are sharing a list or reporting on it. The BOM
  // makes Excel decode the file as UTF-8 -- without it, accented titles and
  // emoji come out as mojibake on open.
  const handleExportCsv = () => {
    const exported = exportRows();
    if (exported.length === 0) return;
    downloadFile(
      `\uFEFF${tasksToCsv(exported)}`,
      "text/csv;charset=utf-8",
      exportFileName("csv")
    );
    toast.success(`Exported ${plural(exported.length, "task")} to CSV`);
  };

  // Markdown checklist. Unlike CSV/JSON this is meant for humans — pasting a
  // view into a doc, issue or chat — so it keeps the same selection scope but
  // presents checkboxes, lists, tags and subtasks as readable text.
  const handleExportMarkdown = () => {
    const exported = exportRows();
    if (exported.length === 0) return;
    downloadFile(
      tasksToMarkdown(
        exported,
        `TaskFlow — ${trashView ? "Trash" : activeFilterLabel}`
      ),
      "text/markdown;charset=utf-8",
      exportFileName("md")
    );
    toast.success(`Exported ${plural(exported.length, "task")} to Markdown`);
  };

  // Calendar export. The file opens as a new calendar in Google Calendar,
  // Apple Calendar and Outlook; each dated task becomes a half-hour event,
  // with the reminder as an alarm and the cadence as a repeat rule. Rows
  // without a due date have nowhere to sit on a timeline, so they are counted
  // and named in the toast rather than silently dropped.
  const handleExportIcs = () => {
    const exported = exportRows();
    if (exported.length === 0) return;
    const result = tasksToIcs(exported, {
      calendarName: `TaskFlow (${trashView ? "Trash" : activeFilterLabel})`,
    });
    if (result.eventCount === 0) {
      toast.error(
        `Nothing to add to a calendar: ${plural(
          result.skipped,
          "task"
        )} ${result.skipped === 1 ? "has" : "have"} no due date`
      );
      return;
    }
    downloadFile(
      result.contents,
      "text/calendar;charset=utf-8",
      exportFileName("ics")
    );
    toast.success(
      `Exported ${plural(result.eventCount, "event")}${
        result.skipped > 0
          ? ` — ${result.skipped} undated skipped`
          : ""
      }`
    );
  };

  // The bell lives outside this component's tree, so local mutations are
  // invisible to it. The signature covers exactly the fields its badge counts
  // -- done, gone, due date -- so pinning a task or editing a note does not
  // trigger a refetch.
  const alertSignature = tasks
    .map((t) => `${t.id}:${t.scheduledAt || ""}:${t.completed ? 1 : 0}`)
    .join("|");
  useEffect(() => {
    notifyTasksChanged();
  }, [alertSignature]);

  const activeList = filter.startsWith("list:")
    ? filter.slice("list:".length)
    : null;
  const activeFilterLabel = activeList
    ? activeList
    : filter.startsWith("tag:")
    ? `#${filter.slice("tag:".length)}`
    : filter.startsWith("priority:")
    ? `${filter.slice("priority:".length)} priority`
    : FILTERS.find((f) => f.value === filter)?.label ??
    SMART_FILTER_LABELS[filter] ??
    "All";
  const heading = trashView
    ? "Trash"
    : `${activeFilterLabel} Tasks`;

  const handleToggleComplete = async (task: Task, value: boolean) => {
    if (!beginOp(task.id)) return;
    const previousTask = tasks.find((t) => t.id === task.id) ?? task;
    setTasks((prev) =>
      prev.map((t) =>
        t.id === task.id
          ? {
              ...t,
              completed: value,
              completedAt: value ? new Date().toISOString() : null,
            }
          : t
      )
    );
    try {
      const response = await axios.patch(`/api/task/${task.id}`, {
        completed: value,
      });
      const nextTask = response.data?.nextTask as Task | null | undefined;
      const removedNextTaskIds = response.data?.removedNextTaskIds as
        | string[]
        | undefined;
      if (value && nextTask) {
        setTasks((prev) =>
          prev.some((t) => t.id === nextTask.id) ? prev : [...prev, nextTask]
        );
        toast.success("Next occurrence scheduled");
      } else if (removedNextTaskIds && removedNextTaskIds.length > 0) {
        // Undoing a completion removes the pending occurrence this task
        // spawned; drop it from the local list too so no phantom remains.
        const removed = new Set(removedNextTaskIds);
        setTasks((prev) => prev.filter((t) => !removed.has(t.id)));
        // The removed occurrence can itself be selected (select a repeating
        // chain together with its successor, then reopen the parent). Leaving
        // the id in the batch selection made the toolbar count a task that no
        // longer exists, so batch Delete previewed more rows than it would
        // actually trash. The batch reopen path already prunes this way.
        setSelectedIds((prev) =>
          new Set(Array.from(prev).filter((id) => !removed.has(id)))
        );
        // The deleted occurrence may have its own undo entry from an earlier
        // batch action. Replaying it would PATCH a task the server just removed.
        forgetUndoFor(removedNextTaskIds);
      }
      // A single checkbox click is undoable for the same reason the batch
      // Complete/Reopen buttons are: a mis-click on a repeating task both
      // closes it and spawns (or deletes) a future occurrence, which is not
      // something the user can put back with a second click on the same row.
      // Replaying `completed: !value` is enough -- the server derives the
      // completedAt stamp and compensates the recurrence chain itself.
      pushUndo({
        kind: "edit",
        label: value ? "Undo complete (1 task)" : "Undo reopen (1 task)",
        prev: [{ id: task.id, patch: { completed: !value } }],
      });
    } catch {
      // Roll back only the fields this handler owns (completed/completedAt) —
      // a whole-task snapshot would clobber a concurrent update (e.g. a pin
      // or subtask edit) on the same task.
      setTasks((prev) =>
        prev.map((t) =>
          t.id === task.id
            ? {
                ...t,
                completed: previousTask.completed,
                completedAt: previousTask.completedAt,
              }
            : t
        )
      );
      toast.error("Failed to update task");
    } finally {
      endOp(task.id);
    }
  };
  toggleCompleteRef.current = handleToggleComplete;

  const handleTogglePin = async (task: Task) => {
    if (!beginOp(task.id)) {
      toast.error("Wait for the current update to finish");
      return;
    }
    const next = !task.pinned;
    const previousTask = tasks.find((t) => t.id === task.id) ?? task;
    setTasks((prev) =>
      prev.map((t) => (t.id === task.id ? { ...t, pinned: next } : t))
    );
    try {
      await axios.patch(`/api/task/${task.id}`, { pinned: next });
    } catch {
      setTasks((prev) =>
        prev.map((t) =>
          t.id === task.id ? { ...t, pinned: previousTask.pinned } : t
        )
      );
      toast.error("Failed to update pin");
    } finally {
      endOp(task.id);
    }
  };
  togglePinRef.current = handleTogglePin;

  const handleSnooze = async (task: Task) => {
    if (!task.recurrence || task.recurrence === "none") return;
    // The per-task pending set, not a single global slot. One slot only blocked
    // a repeat click on whichever row currently owned it, so snoozing A and
    // then B re-enabled A's button — and a second PATCH recomputed the next
    // occurrence from the date the first one had just committed, advancing the
    // chain two periods instead of one.
    if (!beginOp(task.id)) return;
    const previousTask = tasks.find((t) => t.id === task.id) ?? task;
    try {
      const response = await axios.patch(`/api/task/${task.id}`, {
        snooze: true,
      });
      const updated = response.data?.task as Task | null | undefined;
      if (updated) {
        // Write only the fields snooze owns. Spreading the whole server
        // snapshot would drop a subtask edit that was saved while this
        // request was in flight. The reminder rides along because the server
        // keeps its lead time relative to the new due date.
        setTasks((prev) =>
          prev.map((t) =>
            t.id === task.id
              ? {
                  ...t,
                  scheduledAt: updated.scheduledAt,
                  remindAt: updated.remindAt ?? null,
                  remindedAt: updated.remindedAt ?? null,
                }
              : t
          )
        );
        // A snoozed parent takes its whole pending tail with it. Without this,
        // a grandchild left behind on the old date looked like a duplicate
        // upcoming occurrence until the next refetch.
        applyMovedTasks((response.data?.movedTasks as Task[]) || []);
        const rawDate = updated.scheduledAt;
        const next = rawDate ? new Date(rawDate) : new Date(NaN);
        toast.success(
          !isNaN(next.getTime())
            ? `Snoozed until ${next.toLocaleDateString()}`
            : "Snoozed to next occurrence"
        );
      }
    } catch (err: any) {
      setTasks((prev) =>
        prev.map((t) =>
          t.id === task.id
            ? {
                ...t,
                scheduledAt: previousTask.scheduledAt,
                remindAt: previousTask.remindAt ?? null,
                remindedAt: previousTask.remindedAt ?? null,
              }
            : t
        )
      );
      // Surface the server's reason — e.g. a bounded series with no occurrence
      // left to snooze to — instead of a generic failure the user cannot act on.
      toast.error(
        err?.response?.data?.message || err?.message || "Failed to snooze task"
      );
    } finally {
      endOp(task.id);
    }
  };

  /**
   * Apply rows the server moved as a side effect of a parent edit. Rescheduling
   * a completed recurring task also rewrites its pending occurrence, and the
   * response body's `movedTasks` is the only signal the client gets — without
   * this the child row keeps its pre-move date and reminder.
   */
  const applyMovedTasks = (moved: Task[]) => {
    if (!moved.length) return;
    const byId = new Map(moved.map((t) => [t.id, dateFields(t)]));
    setTasks((prev) =>
      prev.map((t) => {
        const fields = byId.get(t.id);
        return fields ? { ...t, ...fields } : t;
      })
    );
  };

  /**
 * The day-of-month a reschedule lands on, read off the user's own calendar.
 *
 * A monthly task stores `monthlyDay` as its anchor, and the server can only
 * recover it from the instant with `new Date(...).getDate()` -- which resolves
 * in the *server's* timezone. East of UTC that is already tomorrow: moving a
 * task to the 15th at 00:00 local sends an instant that is still the 14th
 * server-side, so the anchor became 14. The due date kept rendering correctly,
 * which hid the damage until the task completed and every occurrence after it
 * spawned a day early. Sending the day explicitly is the same contract
 * `newtask` has always used.
 *
 * Only monthly tasks carry an anchor, and a cleared date has no anchor to set.
 */
function deferAnchor(
  task: Task,
  dueIso: string | null,
  preferredDay?: number | null
) {
  if (!dueIso || task.recurrence !== "monthly") return {};
  // A forward move lands on the day the user picked, so derive it from the
  // instant. A replay must instead restore the *stored* anchor: a Jan 31 task
  // currently shown as Feb 28 has monthlyDay 31, and deriving 28 from the
  // displayed date permanently drifted the series to the 28th.
  const storedDay =
    typeof preferredDay === "number" &&
    Number.isInteger(preferredDay) &&
    preferredDay >= 1 &&
    preferredDay <= 31
      ? preferredDay
      : null;
  const day = storedDay ?? new Date(dueIso).getDate();
  return Number.isInteger(day) ? { monthlyDay: day } : {};
}

  // Reschedule a single task. `null` clears the due date entirely.
  const handleDefer = async (task: Task, dueIso: string | null) => {
    if (!beginOp(task.id)) {
      toast.error("Wait for the current update to finish");
      return;
    }
    const previousTask = tasks.find((t) => t.id === task.id) ?? task;
    setTasks((prev) =>
      prev.map((t) =>
        t.id === task.id
          ? { ...t, scheduledAt: dueIso ?? undefined, remindedAt: null }
          : t
      )
    );
    try {
      const response = await axios.patch(`/api/task/${task.id}`, {
        deferTo: dueIso,
        ...deferAnchor(task, dueIso),
      });
      const updated = response.data?.task as Task | null | undefined;
      if (updated) {
        // Reconcile only what this action owns, per the same rule as snooze.
        setTasks((prev) =>
          prev.map((t) =>
            t.id === task.id ? { ...t, ...dateFields(updated) } : t
          )
        );
      }
      applyMovedTasks((response.data?.movedTasks as Task[]) || []);
      toast.success(dueIso ? `Moved to ${deferLabel(dueIso)}` : "Due date cleared");
    } catch {
      // Field-scoped rollback: restoring the whole task would clobber a
      // concurrent update on the same row (a pin, a subtask tick) and reinstate
      // a stale remindedAt that re-fires an acknowledged notification.
      setTasks((prev) =>
        prev.map((t) =>
          t.id === task.id ? { ...t, ...dateFields(previousTask) } : t
        )
      );
      toast.error("Failed to reschedule task");
    } finally {
      endOp(task.id);
    }
  };

  // Reschedule every selected task. `dueIso` is one instant shared by the whole
  // selection, `null` to clear it, or a per-row resolver. The resolver is what
  // the relative shift needs: "+3 days" is a different instant for every row,
  // and a row with no due date has no base to slide, so returning `undefined`
  // leaves that row alone instead of inventing a date for it.
  const handleBatchDefer = async (
    dueIso: string | null | ((task: Task) => string | null | undefined),
    successLabel?: string
  ) => {
    if (selectedTasks.length === 0) return;
    const target =
      typeof dueIso === "function"
        ? selectedTasks
            .map((task) => ({ task, to: dueIso(task) }))
            .filter(
              (row): row is { task: Task; to: string | null } =>
                row.to !== undefined
            )
        : selectedTasks.map((task) => ({ task, to: dueIso }));
    // Only a resolver can drop rows (a shared destination always applies), so
    // an empty plan means every selected task was ineligible.
    if (target.length === 0) {
      toast.error("Selected tasks have no due date to shift");
      return;
    }
    const previous = new Map(tasks.map((t) => [t.id, t]));
    const destination = new Map(target.map((row) => [row.task.id, row.to]));
    setTasks((prev) =>
      prev.map((t) =>
        destination.has(t.id)
          ? {
              ...t,
              scheduledAt: destination.get(t.id) ?? undefined,
              remindedAt: null,
            }
          : t
      )
    );
    const results = await Promise.allSettled(
      target.map(({ task, to }) =>
        axios.patch(`/api/task/${task.id}`, {
          deferTo: to,
          ...deferAnchor(task, to),
        })
      )
    );
    // Reconcile every success from its own response. The server owns the
    // reminder lead time and the monthly anchor, so the optimistic write left
    // rows showing a reminder chip the server had just discarded and a stale
    // day-of-month that snapped the next occurrence back.
    const applied = new Map<string, Partial<Task>>();
    const failedIds = new Set<string>();
    const moved: Task[] = [];
    // Keep each response's side effects with the parent that produced them.
    // An undo of one selected row may then restore that row's children without
    // trying to apply a sibling's chain (which the server would reject).
    const movedByParent = new Map<string, Task[]>();
    let missingPayload = false;
    results.forEach((r, i) => {
      const id = target[i].task.id;
      if (r.status === "rejected") {
        failedIds.add(id);
        return;
      }
      const updated = r.value?.data?.task as Task | null | undefined;
      if (updated) applied.set(id, dateFields(updated));
      else missingPayload = true;
      const sideEffects = (r.value?.data?.movedTasks as Task[]) || [];
      moved.push(...sideEffects);
      if (sideEffects.length) {
        movedByParent.set(id, [...(movedByParent.get(id) || []), ...sideEffects]);
      }
    });
    setTasks((prev) =>
      prev.map((t) => {
        if (applied.has(t.id)) return { ...t, ...applied.get(t.id)! };
        const before = previous.get(t.id);
        if (failedIds.has(t.id) && before) return { ...t, ...dateFields(before) };
        return t;
      })
    );
    if (failedIds.size > 0) {
      toast.error(
        `Failed to reschedule ${failedIds.size} of ${target.length} tasks`
      );
    } else {
      const destinations = target.map((row) => row.to);
      // `undefined` means "not uniform" and is distinguishable from the uniform
      // value `null` ("cleared"), which cannot be used as an existence test.
      const uniform = destinations.every((d) => d === destinations[0])
        ? destinations[0]
        : undefined;
      toast.success(
        successLabel ??
          (uniform === null
            ? `Cleared due date on ${plural(target.length, "task")}`
            : typeof uniform === "string"
              ? `Moved ${plural(target.length, "task")} to ${deferLabel(uniform)}`
              : `Rescheduled ${plural(target.length, "task")}`)
      );
    }
    // Re-fetch when a response carried no task, or a task was moved to a
    // different list by a concurrent action, so nothing is left stale.
    if (missingPayload || failedIds.size > 0) await refreshSilently();
    applyMovedTasks(moved);
    // Each row replays its OWN previous date — a shared date would collapse a
    // mixed-date selection onto one day. `deferTo: null` restores "no due
    // date". A monthly row also replays its stored `monthlyDay`, not the day
    // read off the clamped date currently on screen: restoring Feb 28 with
    // anchor 28 would make the next occurrence March 28 instead of March 31.
    // Rows the server rejected are excluded: they never changed, so replaying
    // them would only risk overwriting a concurrent edit.
    const undoable = target
      .map((row) => row.task)
      .filter((t) => !failedIds.has(t.id));
    if (undoable.length > 0) {
      pushUndo({
        kind: "edit",
        label: `Undo reschedule (${plural(undoable.length, "task")})`,
        prev: undoable.map((t) => {
          const before = previous.get(t.id);
          const was = before?.scheduledAt ?? null;
          // Children moved as a side effect were not in the selection, so they
          // have no row of their own in this undo. Carry their pre-move date
          // and reminder with the parent; otherwise the parent's replay moved
          // them back but silently dropped a reminder the forward move had
          // cleared for landing in the past.
          const restoredChildren = Array.from(
            new Map(
              (movedByParent.get(t.id) || [])
                .filter((child) => child.id !== t.id && previous.has(child.id))
                .map((child) => [child.id, child] as const)
            ).values()
          ).map((child) => {
            const childBefore = previous.get(child.id)!;
            return {
              id: child.id,
              scheduledAt: childBefore.scheduledAt ?? null,
              monthlyDay: childBefore.monthlyDay ?? null,
              remindAt: childBefore.remindAt ?? null,
            };
          });
          return {
            id: t.id,
            patch: {
              deferTo: was,
              ...deferAnchor(t, was, before?.monthlyDay),
              // The forward move can drop a reminder that would have landed in
              // the past. Replaying the old date alone re-derives the reminder
              // from the post-move value, so a dropped reminder stayed gone;
              // sending the recorded instant lets the server restore it (or
              // clear it once that instant is itself stale).
              ...(before?.remindAt ? { remindAt: before.remindAt } : {}),
              ...(restoredChildren.length
                ? { restoreMoved: restoredChildren }
                : {}),
            },
          };
        }),
      });
    }
  };

  // Relative shift. "+3 days" is not "move to the 15th": every row keeps its
  // own date and only slides, so a mixed-date selection does not collapse onto
  // one day. A row without a due date has nothing to shift, so it is skipped
  // rather than given a date; an overdue row shifts from today so it lands in
  // the future instead of staying overdue.
  const handleBatchShift = (days: number) => {
    if (selectedTasks.length === 0) return;
    const shiftable = selectedTasks.filter((t) => hasDueDate(t));
    if (shiftable.length === 0) {
      toast.error("Selected tasks have no due date to shift");
      return;
    }
    const skipped = selectedTasks.length - shiftable.length;
    void handleBatchDefer(
      (t) => {
        if (!hasDueDate(t)) return undefined;
        // `dueDateOf` reads date-only values on the user's calendar; a raw
        // `new Date(...)` shifted them by the UTC offset and could slide the
        // whole selection by an hour (or a day) when shifted in bulk.
        const current = dueDateOf(t);
        const base = current && isAfter(current, new Date()) ? current : new Date();
        return addDays(base, days).toISOString();
      },
      `Shifted ${plural(shiftable.length, "task")} by ${plural(days, "day")}${
        skipped > 0
          ? ` — ${plural(skipped, "task")} without a due date skipped`
          : ""
      }`
    );
  };

  /**
   * Bulk reminder write.
   *
   * Presets that are relative to a due date ("1 hour before") resolve against
   * each row's own date, while absolute choices ("Tomorrow morning", a picked
   * instant) give every selected task the same moment. Rows that cannot take
   * the chosen reminder — no due date, or a target already in the past — are
   * counted and reported instead of failing the whole batch.
   */
  const handleBatchSetReminder = async (
    preset: ReminderPresetId | "clear",
    customIso?: string | null
  ) => {
    if (selectedTasks.length === 0) return;
    const previous = new Map(tasks.map((t) => [t.id, t]));
    const target = selectedTasks;
    const plan: { task: Task; remindAt: string | null }[] = [];
    let skipped = 0;
    const custom =
      preset === "custom" && customIso ? new Date(customIso) : null;
    if (preset === "custom") {
      if (!custom || isNaN(custom.getTime())) return;
      if (custom.getTime() <= Date.now()) {
        toast.error("That reminder time is already in the past");
        return;
      }
    }
    for (const task of target) {
      if (preset === "clear") {
        plan.push({ task, remindAt: null });
        continue;
      }
      const when =
        preset === "custom"
          ? custom
          : resolveReminderAt(preset, task.scheduledAt);
      if (!when || isNaN(when.getTime()) || when.getTime() <= Date.now()) {
        skipped++;
        continue;
      }
      plan.push({ task, remindAt: when.toISOString() });
    }
    if (plan.length === 0) {
      toast.error(
        preset === "clear"
          ? "Nothing to clear"
          : "No selected task can take that reminder — check its due date"
      );
      return;
    }
    const byId = new Map(plan.map((p) => [p.task.id, p.remindAt]));
    setTasks((prev) =>
      prev.map((t) =>
        byId.has(t.id)
          ? { ...t, remindAt: byId.get(t.id)!, remindedAt: null }
          : t
      )
    );
    const results = await Promise.allSettled(
      plan.map((p) =>
        axios.patch(`/api/task/${p.task.id}`, { remindAt: p.remindAt })
      )
    );
    const failed = plan.filter((_, i) => results[i].status === "rejected");
    const succeeded = plan.filter((_, i) => results[i].status === "fulfilled");
    if (failed.length > 0) {
      const failedIds = new Set(failed.map((p) => p.task.id));
      rollbackFields(previous, failedIds, ["remindAt", "remindedAt"]);
      toast.error(
        `Failed to set reminders for ${failed.length} of ${plan.length} tasks`
      );
    }
    if (succeeded.length > 0) {
      pushUndo({
        kind: "edit",
        label:
          preset === "clear"
            ? `Undo clear reminders (${plural(succeeded.length, "task")})`
            : `Undo reminder (${plural(succeeded.length, "task")})`,
        prev: succeeded.map((p) => ({
          id: p.task.id,
          // Per-row previous value: a mixed selection may have had different
          // reminders. Replay rewrites a now-past instant to "cleared".
          patch: { remindAt: previous.get(p.task.id)?.remindAt ?? null },
        })),
      });
      toast.success(
        preset === "clear"
          ? `Cleared reminders on ${plural(succeeded.length, "task")}`
          : `Reminder set on ${plural(succeeded.length, "task")}`
      );
    }
    if (skipped > 0) {
      toast.error(
        `${plural(skipped, "task")} skipped — no future due date to remind from`
      );
    }
  };

  const handleSubtasks = async (task: Task, subtasks: Subtask[]) => {
    const previousTask = tasks.find((t) => t.id === task.id) ?? task;
    if (!beginOp(task.id)) return;
    setTasks((prev) =>
      prev.map((t) => (t.id === task.id ? { ...t, subtasks } : t))
    );
    try {
      const response = await axios.put(`/api/task/${task.id}`, { subtasks });
      // Reconcile with the server's stored list: the API trims, dedupes
      // (case-insensitively) and caps at 100 items, so the optimistic array
      // can contain rows the server silently dropped.
      const saved = response.data?.task?.subtasks as Subtask[] | undefined;
      if (Array.isArray(saved)) {
        setTasks((prev) =>
          prev.map((t) => (t.id === task.id ? { ...t, subtasks: saved } : t))
        );
      }
    } catch {
      setTasks((prev) =>
        prev.map((t) =>
          t.id === task.id
            ? { ...t, subtasks: previousTask.subtasks || [] }
            : t
        )
      );
      toast.error("Failed to update subtasks");
    } finally {
      endOp(task.id);
    }
  };

  const refreshSilently = useCallback(async () => {
    try {
      const response = await axios.get("/api/getalltasks");
      const freshTasks = response.data.tasks || [];
      const freshTrashed = response.data.trashed || [];
      setTasks(freshTasks);
      setTrashed(freshTrashed);
      // Re-sync the batch selection against the freshly fetched id set so the
      // "N selected" counter can never reference tasks that no longer exist.
      // Trashed ids count as live too: the Trash view is selectable now, and a
      // background refresh (reminder scan, focus, bell event) would otherwise
      // silently wipe a trash selection. Ids a handler intentionally removed
      // are pruned by that handler, not here.
      const live = new Set<string>([
        ...freshTasks.map((t: Task) => t.id),
        ...freshTrashed.map((t: Task) => t.id),
      ]);
      setSelectedIds((prev) => {
        if (prev.size === 0) return prev;
        return new Set(Array.from(prev).filter((id) => live.has(id)));
      });
      // Server-side compensations (reopening a recurring task deletes its
      // successor, permanent deletes take the pending tail) can remove rows a
      // handler never saw. The selection was already pruned here; history must
      // follow the same server truth or Ctrl+Z keeps offering a 404.
      setUndoStack((prev) => {
        const referenced = new Set<string>();
        for (const entry of prev) {
          if (entry.kind === "edit") entry.prev.forEach((p) => referenced.add(p.id));
          else entry.ids.forEach((id) => referenced.add(id));
        }
        const gone = new Set(
          Array.from(referenced).filter((id) => !live.has(id))
        );
        return gone.size ? dropUndoRows(prev, gone) : prev;
      });
    } catch {
      // ignore — next explicit refresh will surface errors
    }
  }, []);

  useEffect(() => {
    // The bell refreshes its own copy on focus; the list did not, so a
    // reminder dismissed or completed in another tab stayed on screen until a
    // manual reload. Its 30s scanner was reading the same stale snapshot.
    const onVisible = () => {
      // Do not overwrite an optimistic edit that is still waiting on the
      // server with an older snapshot from this refresh.
      if (document.visibilityState === "visible" && pendingRef.current.size === 0)
        refreshSilently();
    };
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refreshSilently]);

  const handleDelete = async (task: Task, series = false) => {
    const previous = new Map(tasks.map((t) => [t.id, t]));
    setTasks((prev) => prev.filter((t) => t.id !== task.id));
    try {
      // Soft delete — the task is recoverable from Trash. `series` also takes
      // the chain's upcoming occurrences, which may be rendered as their own
      // rows elsewhere in the list.
      const response = await axios.delete(
        `/api/task/${task.id}${series ? "?series=true" : ""}`
      );
      const returned = (response.data?.trashedTasks as Task[] | undefined) || [];
      const trashedTasks =
        returned.length > 0
          ? returned
          : [
              {
                ...task,
                trashed: true,
                trashedAt: new Date().toISOString(),
              },
            ];
      const trashedIds = new Set(trashedTasks.map((t) => t.id));
      // A series delete can move rows the user did not click, so remove every
      // id the server actually trashed instead of only the selected one.
      setTasks((prev) => prev.filter((t) => !trashedIds.has(t.id)));
      setTrashed((prev) => [
        ...trashedTasks.filter((t) => !prev.some((x) => x.id === t.id)),
        ...prev,
      ]);
      pushUndo({
        kind: "delete",
        label: `Undo delete (${plural(trashedTasks.length, "task")})`,
        ids: trashedTasks.map((t) => t.id),
      });
      // Keep the batch counter honest: prune every id this delete took.
      setSelectedIds((prev) => {
        const next = new Set(prev);
        trashedIds.forEach((id) => next.delete(id));
        return next;
      });
      toast.success(
        trashedTasks.length > 1
          ? `Moved ${plural(trashedTasks.length, "task")} to trash`
          : "Task moved to trash"
      );
    } catch {
      setTasks((prev) =>
        prev.some((t) => t.id === task.id)
          ? prev
          : [...prev, previous.get(task.id) ?? task]
      );
      toast.error("Failed to delete task");
    }
  };

/**
   * A permanent delete invalidates any pending undo that referenced those rows,
   * so the history cannot offer to restore a task that no longer exists. Edit
   * rows go too: replaying a field PATCH against a permanently deleted id can
   * only 404.
   *
   * Restoring a trashed task is the exception. It makes the row live again, so
   * a field undo recorded before it was trashed is still valid — pass
   * `keepEdits` to drop only the delete entries that the restore itself
   * already inverted. An import undo is NOT inverted by a restore (the row is
   * still an imported row), so it must survive untouched.
   */
  const forgetUndoFor = (ids: string[], keepEdits = false) => {
    const gone = new Set(ids);
    if (!keepEdits) {
      setUndoStack((prev) => dropUndoRows(prev, gone));
      return;
    }
    // Restoring a trashed row inverts only its delete entry. Field edits and
    // import entries remain replayable now that the row is live again.
    setUndoStack((prev) =>
      prev
        .map((entry) => {
          if (entry.kind !== "delete") return entry;
          const kept = entry.ids.filter((id) => !gone.has(id));
          if (kept.length === entry.ids.length) return entry;
          return kept.length
            ? {
                ...entry,
                ids: kept,
                label: `Undo delete (${plural(kept.length, "task")})`,
              }
            : null;
        })
        .filter((entry): entry is UndoEntry => entry !== null)
    );
  };

  /**
   * Replay the chosen batch action, discarding it and anything recorded after it.
   *
   * Entries are consumed newest-first as a LIFO stack rather than
   * independently: two actions can touch the same field, so replaying an older
   * one while a newer one is still applied would restore the wrong value.
   * Dropping everything above the replayed entry is what keeps the remaining
   * history consistent with what's on screen.
   *
   * Replay is field-scoped by construction — `edit` entries carry one PATCH body
   * per row — so a concurrent pin or subtask tick on the same task survives. A
   * partial failure keeps the failed subset as a shorter undo entry and
   * refetches, since the rows that succeeded must not be reverted a second time
   * but the rows that failed are still the user's to retry.
   */
  const handleUndo = async (index?: number) => {
    if (undoBusy || undoStack.length === 0) return;
    const target =
      index === undefined
        ? undoStack.length - 1
        : Math.min(Math.max(index, 0), undoStack.length - 1);
    const entry = undoStack[target];
    // Consumed by identity rather than by the render-time index. The replay
    // below is awaited and the batch toolbar plus "Complete all" stay live for
    // its whole duration, so another action can be recorded while the requests
    // are in flight. Slicing at the pre-await `target` would drop that brand-new
    // entry along with the replayed one, leaving an action the user was just
    // told succeeded with no way back.
    const consumedAt = entry.at;
    const dropConsumed = (prev: UndoEntry[]) => {
      // Identity first. `at` is a millisecond timestamp, so two entries pushed
      // in the same tick are indistinguishable by it, and matching the wrong one
      // would truncate the stack at the wrong place.
      const at = prev.indexOf(entry);
      const idx = at !== -1 ? at : prev.findIndex((e) => e.at === consumedAt);
      if (idx === -1) return prev;
      // Plain Undo removes only its own entry. It slices nothing above itself,
      // because the batch toolbar stays live during the replay: an action that
      // lands mid-flight was reported as succeeded, and truncating here used to
      // discard its undo entry too — leaving it with no way back. Replaying an
      // older entry from the history menu keeps the LIFO rule and drops
      // everything recorded after it, so the remaining history stays consistent
      // with what is on screen.
      if (index === undefined) {
        const next = prev.slice();
        next.splice(idx, 1);
        return next;
      }
      return prev.slice(0, idx);
    };
    setUndoBusy(true);
    try {
      // An import undo is the inverse of a create, so it removes rows for good
      // rather than restoring them. Everything else replays as a PATCH.
      const total =
        entry.kind === "import"
          ? entry.ids.length
          : entry.kind === "delete"
          ? entry.ids.length
          : entry.prev.length;
      if (total === 0) {
        // Nothing to replay: drop this entry too so the stack can't wedge.
        setUndoStack(dropConsumed);
        return;
      }
      const results = await Promise.allSettled(
        entry.kind === "import"
          ? entry.ids.map((id) =>
              axios.delete(`/api/task/${id}?permanent=true`)
            )
          : (entry.kind === "delete"
              ? entry.ids.map((id) => ({ id, patch: { restore: true } }))
              : entry.prev
            ).map((c) => {
              // A recorded past reminder cannot be re-armed; treat it as cleared
              // rather than letting the server reject the whole row.
              const patch =
                entry.kind === "edit"
                  ? futureSafeReminderPatch(c.patch)
                  : c.patch;
              return entry.kind === "edit" && entry.verb === "put"
                ? axios.put(`/api/task/${c.id}`, patch)
                : axios.patch(`/api/task/${c.id}`, patch);
            })
      );
      const ok = results.filter((r) => r.status === "fulfilled").length;
      if (ok === total) {
        // Fully consumed: replaying again would revert the same rows twice.
        setUndoStack(dropConsumed);
      } else {
        // Keep only the rows that failed. Dropping the whole entry here used to
        // strand them with no retry path even though the toast promised the
        // user could try again; replaying the whole entry would double-revert
        // the rows that did succeed.
        const failed = new Set(
          results
            .map((result, i) => (result.status === "rejected" ? i : -1))
            .filter((i) => i >= 0)
        );
        setUndoStack((prev) => {
          // Same identity-first lookup as the full-success path. `at` alone is
          // ambiguous when two entries land in one millisecond.
          const found = prev.indexOf(entry);
          const idx =
            found !== -1 ? found : prev.findIndex((e) => e.at === consumedAt);
          if (idx === -1) return prev;
          const failedRows =
            entry.kind === "edit"
              ? entry.prev.filter((_, i) => failed.has(i))
              : [];
          const failedIds =
            entry.kind === "delete" || entry.kind === "import"
              ? entry.ids.filter((_, i) => failed.has(i))
              : [];
          const remaining: UndoEntry | null =
            entry.kind === "edit"
              ? failedRows.length
                ? { ...entry, prev: failedRows }
                : null
              : failedIds.length
              ? {
                  ...entry,
                  ids: failedIds,
                  label:
                    entry.kind === "import"
                      ? `Undo import (${plural(failedIds.length, "task")})`
                      : `Undo delete (${plural(failedIds.length, "task")})`,
                }
              : null;
          // A history replay discards everything recorded after the chosen
          // entry, on partial failure too. Leaving those newer entries intact
          // made the next Ctrl+Z re-apply the action the user had just
          // discarded; only a plain undo keeps entries added mid-flight. The
          // failed subset stays retryable at the top of the shortened history.
          const next = index === undefined ? prev.slice() : prev.slice(0, idx);
          if (!remaining) return next;
          if (index === undefined) next[idx] = remaining;
          else next.push(remaining);
          return next;
        });
      }
      if (ok < total) {
        toast.error(
          `Undid ${ok} of ${total} — ${total - ok} could not be reverted`
        );
      } else {
        toast.success(
          entry.kind === "import"
            ? `Removed ${plural(ok, "task")}`
            : entry.kind === "delete"
            ? `Restored ${plural(ok, "task")}`
            : `Reverted ${plural(ok, "task")}`
        );
      }
      // Also drops rows that were trashed or removed elsewhere since the action.
      await refreshSilently();
    } catch {
      toast.error("Could not undo the last action");
    } finally {
      setUndoBusy(false);
      setUndoMenuOpen(false);
    }
  };

  // Keep the shortcut's handle current without re-binding the keydown listener.
  useEffect(() => {
    handleUndoRef.current = handleUndo;
  });

  type ImportPayload = {
    taskTitle: string;
    description: string;
    notes?: string;
    dueDate: string | null;
    list: string;
    priority: string;
    recurrence: Recurrence;
    monthlyDay?: number | null;
    repeatUntil?: string | null;
    tags: string[];
    subtasks?: Subtask[];
    completed?: boolean;
    completedAt?: string | null;
    pinned?: boolean;
    trashed?: boolean;
    trashedAt?: string | null;
    remindAt?: string | null;
  };

  const normalizeImportedSubtasks = (raw: unknown): Subtask[] => {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const out: Subtask[] = [];
    for (const s of raw as any[]) {
      const text = typeof s?.text === "string" ? s.text.trim().slice(0, 200) : "";
      if (!text || seen.has(text.toLowerCase())) continue;
      seen.add(text.toLowerCase());
      out.push({
        id: s?.id || `${Date.now()}-${out.length}-${Math.random().toString(36).slice(2, 8)}`,
        text,
        completed: s?.completed === true,
        createdAt: s?.createdAt,
      });
      if (out.length >= 100) break;
    }
    return out;
  };

  // A JSON backup can carry a bare `YYYY-MM-DD` from the CSV/Markdown paths.
  // `new Date("2026-12-01")` is UTC midnight, which is the previous evening in
  // the Americas, so parse that shape on the local calendar just like
  // `dueDateOf` and the CSV importer do. `endOfDay` keeps a repeat-until day
  // inclusive.
  const parseImportedDate = (raw: unknown, endOfDay = false): Date | null => {
    if (typeof raw !== "string" && typeof raw !== "number") return null;
    const value = String(raw);
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (dateOnly) {
      const date = new Date(
        Number(dateOnly[1]),
        Number(dateOnly[2]) - 1,
        Number(dateOnly[3]),
        endOfDay ? 23 : 0,
        endOfDay ? 59 : 0,
        endOfDay ? 59 : 0,
        endOfDay ? 999 : 0
      );
      return isNaN(date.getTime()) ? null : date;
    }
    const date = new Date(value);
    return isNaN(date.getTime()) ? null : date;
  };

  const normalizeImportedTask = (item: any): ImportPayload | null => {
    if (!item || typeof item !== "object") return null;
    const title =
      typeof item.title === "string" ? item.title.trim() : "";
    if (!title || title.length > 120) return null;
    const priority = ["low", "medium", "high"].includes(item.priority)
      ? item.priority
      : "medium";
    const rawDate = item.scheduledAt ?? item.date ?? null;
    let dueDate: string | null = null;
    if (rawDate) {
      const d = parseImportedDate(rawDate);
      if (d) dueDate = d.toISOString();
    }
    const list =
      typeof item.list === "string" && item.list.trim()
        ? // Lists are stored lowercase everywhere else (the CSV importer, the
          // quick-add parser and custom lists all normalize that way), so a
          // hand-written backup carrying "Work" must not create a second list
          // that only differs by case.
          item.list.trim().toLowerCase()
        : "default";
    const description =
      typeof item.description === "string" && item.description.trim()
        ? item.description.trim().slice(0, 100)
        : "";
    const notes =
      typeof item.notes === "string" && item.notes.trim()
        ? item.notes.trim().slice(0, 4000)
        : "";
    const recurrence: Recurrence = isRecurrence(item.recurrence)
      ? item.recurrence
      : isRecurrence(item.repeat)
      ? item.repeat
      : "none";
    let monthlyDay: number | null = null;
    if (Number.isInteger(item.monthlyDay) && item.monthlyDay >= 1 && item.monthlyDay <= 31) {
      monthlyDay = item.monthlyDay;
    }
    // End of the repeat series: only meaningful (and only kept) when the import
    // actually repeats; an invalid date is dropped rather than aborting the row.
    let repeatUntil: string | null = null;
    if (recurrence !== "none" && item.repeatUntil) {
      const d = parseImportedDate(item.repeatUntil, true);
      if (d) repeatUntil = d.toISOString();
    }
    // Preserve lifecycle fields on a reimport so a backup round-trip doesn't
    // resurrect completed/pinned work as brand-new open tasks.
    let completedAt: string | null = null;
    if (item.completed === true) {
      const rawCompletedAt = item.completedAt ?? null;
      const d = parseImportedDate(rawCompletedAt);
      if (d) completedAt = d.toISOString();
    }
    const subtasks = normalizeImportedSubtasks(item.subtasks);
    // A backup taken from the Trash view must land back in the Trash, not as a
    // fresh active duplicate. Guard the date: an invalid trashedAt would throw
    // on toISOString() and abort the whole import.
    let importedTrashedAt: string | null = null;
    if (item.trashed === true) {
      const rawTrashedAt = item.trashedAt;
      const d = parseImportedDate(rawTrashedAt);
      if (d) importedTrashedAt = d.toISOString();
    }
    // A reminder is an absolute instant, so it round-trips as-is. Trashed
    // tasks don't need one — the notification scan skips them anyway. Only a
    // reminder still in the future survives: the create endpoint rejects an
    // elapsed one (it would fire the moment the import lands), so a backup
    // taken after a reminder fired would otherwise be silently dropped.
    let remindAt: string | null = null;
    if (item.remindAt && item.trashed !== true) {
      const d = parseImportedDate(item.remindAt);
      if (d && d.getTime() > Date.now()) {
        remindAt = d.toISOString();
      }
    }
    return {
      taskTitle: title,
      description,
      notes,
      dueDate,
      list,
      priority,
      recurrence,
      repeatUntil,
      monthlyDay,
      tags: normalizeTags(item.tags),
      subtasks,
      completed: item.completed === true,
      completedAt: item.completed === true ? completedAt : null,
      pinned: item.pinned === true,
      trashed: item.trashed === true,
      trashedAt: importedTrashedAt,
      remindAt,
    };
  };

  const handleImportFile = async (file: File) => {
    setImporting(true);
    try {
      const text = await file.text();
      // JSON is the backup format, CSV the spreadsheet format, and calendar
      // (.ics) the timeline format; all three now round trip. A calendar file
      // is recognised by its header because downloads are frequently renamed,
      // while the extension is still trusted so a truncated file gets a
      // calendar-specific message instead of being read as CSV.
      const name = file.name.toLowerCase();
      const source = text.replace(/^\uFEFF/, "").trimStart();
      const isIcs =
        name.endsWith(".ics") || /^BEGIN:VCALENDAR/i.test(source);
      const isCsv =
        !isIcs &&
        (name.endsWith(".csv") ||
          (!name.endsWith(".json") && !/^[[{]/.test(source)));
      let items: any[] | null = null;
      let parserSkipped = 0;
      let emptyMessage = "The file contains no tasks";
      if (isIcs) {
        const parsedIcs = icsToTaskSeeds(text);
        items = parsedIcs.seeds;
        parserSkipped = parsedIcs.skipped;
        emptyMessage =
          parsedIcs.eventCount > 0
            ? "No importable calendar events found"
            : "The file contains no calendar events";
      } else if (isCsv) {
        items = csvToTaskSeeds(text);
      } else {
        const parsed = JSON.parse(text) as any;
        items = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.tasks)
          ? parsed.tasks
          : null;
      }
      if (!items) {
        toast.error("Invalid file: expected a tasks array or CSV rows");
        return;
      }
      if (items.length === 0) {
        toast.error(emptyMessage);
        return;
      }
      if (items.length > 2000) {
        // Every task is created by its own POST, so this cap is only a guard
        // against a pathological file. It must stay above the number of tasks
        // a user can realistically export, or the app would reject its own
        // backup and they could never restore it.
        toast.error("Too many tasks (max 2000 per import)");
        return;
      }
      const payloads = items
        .map(normalizeImportedTask)
        .filter((p): p is ImportPayload => p !== null);
      if (payloads.length === 0) {
        toast.error("No valid tasks found in the file");
        return;
      }
      let ok = 0;
      let fail = 0;
      const createdIds: string[] = [];
      for (const payload of payloads) {
        try {
          const response = await axios.post("/api/newtask", payload);
          ok++;
          // The create endpoint returns the new id so an accidental import can
          // be removed again through the same undo history as every batch
          // action. Missing/non-string ids are tolerated: the count still
          // reports the import, only the undo scope is smaller.
          const createdId = response.data?.id;
          if (typeof createdId === "string") createdIds.push(createdId);
        } catch {
          fail++;
        }
      }
      const skipped = items.length - payloads.length + parserSkipped;
      if (ok > 0) {
        toast.success(`Imported ${ok} of ${payloads.length} tasks`);
      }
      if (createdIds.length > 0) {
        // Importing the wrong file is the one bulk action with no per-row
        // confirmation, so it must be reversible. Undoing removes exactly the
        // rows this import created, even if hundreds were added.
        pushUndo({
          kind: "import",
          label: `Undo import (${plural(createdIds.length, "task")})`,
          ids: createdIds,
        });
      }
      if (fail > 0) toast.error(`${fail} task${fail > 1 ? "s" : ""} failed`);
      if (skipped > 0) {
        toast(`Skipped ${skipped} invalid entr${skipped === 1 ? "y" : "ies"}`);
      }
      refresh();
    } catch {
      toast.error(
        "Could not read the file. Make sure it is valid JSON, CSV, or iCalendar."
      );
    } finally {
      setImporting(false);
    }
  };

  const handleCompleteAll = async () => {
    // Operate on the visible (filtered/search) pending tasks only — never the
    // whole task list hidden behind the current filter.
    const pending = incomplete;
    if (pending.length === 0) return;
    const previous = new Map(tasks.map((t) => [t.id, t]));
    const hadRecurring = pending.some(
      (t) => t.recurrence && t.recurrence !== "none"
    );
    const ids = new Set(pending.map((t) => t.id));
    setTasks((prev) =>
      prev.map((t) =>
        ids.has(t.id)
          ? {
              ...t,
              completed: true,
              completedAt: t.completed ? t.completedAt : new Date().toISOString(),
            }
          : t
      )
    );
    const results = await Promise.allSettled(
      pending.map((t) =>
        axios.patch(`/api/task/${t.id}`, { completed: true })
      )
    );
    const failed = pending.filter((_, i) => results[i].status === "rejected");
    const succeededCount = pending.length - failed.length;
    if (failed.length > 0) {
      const failedIds = new Set(failed.map((t) => t.id));
      rollbackFields(previous, failedIds, ["completed", "completedAt"]);
      toast.error(`Failed to complete ${failed.length} of ${pending.length} tasks`);
    } else {
      toast.success(`${pending.length} task${pending.length > 1 ? "s" : ""} completed`);
    }
    if (hadRecurring && succeededCount > 0) {
      await refreshSilently();
      toast.success("Next occurrences scheduled for repeating tasks");
    }
    // "Complete all" is the widest-reaching control in the app: one click
    // completes every open task in the current view, with no confirm dialog.
    // Rows the server rejected are excluded so a replay only touches work that
    // actually changed.
    if (succeededCount > 0) {
      pushUndo({
        kind: "edit",
        label: `Undo complete (${plural(succeededCount, "task")})`,
        prev: pending
          .filter((_, i) => results[i].status === "fulfilled")
          .map((t) => ({
            id: t.id,
            // `completed` alone: the handler derives completedAt from it,
            // and reopening also removes any occurrence this spawned.
            patch: { completed: false },
          })),
      });
    }
  };

  const handleClearCompleted = async () => {
    // Clear the completed tasks in the filtered view, including rows currently
    // hidden by the Hide completed toggle. Those rows are still part of "this
    // view" — the footer counts them — so leaving them behind made the action
    // disagree with the number it just showed.
    const done = clearableCompleted;
    if (done.length === 0) return;
    const ids = new Set(done.map((t) => t.id));
    setTasks((prev) => prev.filter((t) => !ids.has(t.id)));
    // Prune the cleared ids from the batch selection too — otherwise the
    // toolbar keeps counting tasks that no longer exist, and batch Delete
    // would open a confirm dialog that silently does nothing.
    setSelectedIds((prev) =>
      new Set(Array.from(prev).filter((id) => !ids.has(id)))
    );
    const results = await Promise.allSettled(
      done.map((t) => axios.delete(`/api/task/${t.id}`))
    );
    const failed = done.filter((_, i) => results[i].status === "rejected");
    const succeeded = done.filter((_, i) => results[i].status === "fulfilled");
    if (failed.length > 0) {
      // The optimistic pass removed every cleared row, so a plain field
      // rollback cannot reach them: re-add the ones the server refused,
      // skipping any id that reappeared in the meantime.
      setTasks((prev) => [
        ...prev,
        ...failed.filter((t) => !prev.some((x) => x.id === t.id)),
      ]);
      toast.error(`Failed to move ${failed.length} task${failed.length > 1 ? "s" : ""} to trash`);
    } else {
      toast.success("Cleared completed tasks (moved to trash)");
    }
// Track what actually reached the trash even on partial failure.
    if (succeeded.length > 0) {
      setTrashed((prev) => [
        ...succeeded.map((t) => ({
          ...t,
          trashed: true,
          trashedAt: new Date().toISOString(),
        })),
        ...prev,
      ]);
      // Clearing completed is a bulk delete like any other, so it belongs in the
      // undo history: one mis-click can send dozens of tasks to the trash.
      pushUndo({
        kind: "delete",
        label: `Undo delete (${plural(succeeded.length, "task")})`,
        ids: succeeded.map((t) => t.id),
      });
    }
  };

  const duplicatePayload = (task: Task) => ({
    taskTitle: `${task.title} (copy)`,
    description: task.description || "",
    notes: task.notes || "",
    dueDate: task.scheduledAt || null,
    list: task.list,
    priority: task.priority || "medium",
    recurrence: task.recurrence || "none",
    repeatUntil: task.repeatUntil || null,
    tags: task.tags || [],
    // Untick the checklist and drop the ids. A copy is a new task with nothing
    // done yet, but spreading the rows copied `completed` along with the text,
    // so duplicating a task with every box ticked produced an OPEN task that
    // already read "3/3 done" -- the same bug the recurrence spawn had. The
    // server reassigns ids and createdAt, so carrying them over is noise too.
    subtasks: (task.subtasks || []).map((s) => ({
      text: s.text,
      completed: false,
    })),
    monthlyDay: task.recurrence === "monthly" ? task.monthlyDay : undefined,
    pinned: task.pinned === true,
    // Carry the reminder, but only while it is still in the future — a copy
    // should not pop a notification for a moment that has already passed.
    remindAt:
      task.remindAt && new Date(task.remindAt).getTime() > Date.now()
        ? task.remindAt
        : null,
  });

  const handleDuplicateTask = async (task: Task) => {
    try {
      const response = await axios.post("/api/newtask", duplicatePayload(task));
      toast.success("Task duplicated");
      // The copy has a brand-new id, so the original's undo entries cannot
      // remove it. Batch duplicate already records this; a single duplicate is
      // just as additive and deserves the same way back.
      const createdId = response.data?.id;
      if (typeof createdId === "string") {
        pushUndo({
          kind: "import",
          label: "Undo duplicate",
          ids: [createdId],
        });
      }
      await refreshSilently();
    } catch {
      toast.error("Failed to duplicate task");
    }
  };

  const handleBatchDuplicate = async () => {
    if (selectedTasks.length === 0) return;
    const createdIds: string[] = [];
    let ok = 0;
    let fail = 0;
    for (const task of selectedTasks) {
      try {
        const response = await axios.post("/api/newtask", duplicatePayload(task));
        ok++;
        const createdId = response.data?.id;
        if (typeof createdId === "string") createdIds.push(createdId);
      } catch {
        fail++;
      }
    }
    if (ok > 0) {
      toast.success(`Duplicated ${ok} task${ok > 1 ? "s" : ""}`);
      // A batch duplicate creates rows with no obvious way back: the copies are
      // new ids, so the delete undo entries for the originals cannot touch them.
      // Record the created ids as an import-style undo (permanent delete), the
      // same inverse a bulk import uses. Rows that returned no id still count as
      // duplicated, only the undo scope is smaller.
      if (createdIds.length > 0) {
        pushUndo({
          kind: "import",
          label: `Undo duplicate (${plural(createdIds.length, "task")})`,
          ids: createdIds,
        });
      }
      await refreshSilently();
    }
    if (fail > 0) {
      toast.error(`${fail} task${fail > 1 ? "s" : ""} could not be duplicated`);
    }
  };

  const handleRestoreTrashed = async (task: Task) => {
    try {
      await axios.patch(`/api/task/${task.id}`, { restore: true });
      setTrashed((prev) => prev.filter((t) => t.id !== task.id));
      dropFromSelection(task.id);
      // The delete entry that sent this row to Trash is now inverted. Field
      // edits recorded before the delete are still valid, though: the task is
      // live again, so keep those.
      forgetUndoFor([task.id], true);
      await refreshSilently();
      toast.success("Task restored from trash");
    } catch {
      toast.error("Could not restore task");
    }
  };

  const handleDeleteForever = async (task: Task) => {
    if (
      !window.confirm(
        `Permanently delete "${task.title}"? This cannot be undone.`
      )
    ) {
      return;
    }
    try {
      await axios.delete(`/api/task/${task.id}?permanent=true`);
      setTrashed((prev) => prev.filter((t) => t.id !== task.id));
      dropFromSelection(task.id);
      forgetUndoFor([task.id]);
      // A permanent delete also removes this chain's pending occurrence on the
      // server (the successor a completed recurring task spawned). That row is
      // still in the active list here, so refetch instead of leaving a phantom
      // task the user can click but cannot delete.
      await refreshSilently();
      toast.success("Task permanently deleted");
    } catch {
      toast.error("Could not delete task");
    }
  };

  /**
   * Select every row the Trash view is currently showing (search included),
   * mirroring the active list's "Select all shown" control.
   */
  const handleTrashSelectAllShown = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allTrashedShownSelected) {
        trashedFiltered.forEach((t) => next.delete(t.id));
      } else {
        trashedFiltered.forEach((t) => next.add(t.id));
      }
      return next;
    });
  };

  /**
   * Restore every selected trash row in one go. The rows leave the bin
   * optimistically, but a failed PATCH puts its row back so a partial result is
   * never hidden — the same contract `handleEmptyTrash` uses.
   */
  const handleBatchRestoreTrashed = async () => {
    const target = selectedTrashed;
    if (target.length === 0) return;
    const ids = new Set(target.map((t) => t.id));
    setTrashed((prev) => prev.filter((t) => !ids.has(t.id)));
    dropFromSelection(...Array.from(ids));
    const results = await Promise.allSettled(
      target.map((t) => axios.patch(`/api/task/${t.id}`, { restore: true }))
    );
    const failed = target.filter((_, i) => results[i].status === "rejected");
    const succeeded = target.filter((_, i) => results[i].status === "fulfilled");
    if (failed.length > 0) {
      setTrashed((prev) => [
        ...failed.filter((t) => !prev.some((x) => x.id === t.id)),
        ...prev,
      ]);
    }
    if (succeeded.length > 0) {
      // The restore inverts these delete entries; field edits survive.
      forgetUndoFor(
        succeeded.map((t) => t.id),
        true
      );
    }
    await refreshSilently();
    if (failed.length > 0) {
      toast.error(`Could not restore ${plural(failed.length, "task")}`);
    } else {
      toast.success(`Restored ${plural(target.length, "task")} from trash`);
    }
  };

  /** Permanently delete every selected trash row, keeping failed rows in bin. */
  const handleBatchDeleteForever = async () => {
    const target = selectedTrashed;
    if (target.length === 0) return;
    if (
      !window.confirm(
        `Permanently delete ${plural(target.length, "task")}? This cannot be undone.`
      )
    ) {
      return;
    }
    const results = await Promise.allSettled(
      target.map((t) => axios.delete(`/api/task/${t.id}?permanent=true`))
    );
    const failed = target.filter((_, i) => results[i].status === "rejected");
    const succeeded = target.filter((_, i) => results[i].status === "fulfilled");
    const succeededIds = new Set(succeeded.map((t) => t.id));
    setTrashed((prev) => prev.filter((t) => !succeededIds.has(t.id)));
    dropFromSelection(...Array.from(succeededIds));
    if (succeeded.length > 0) {
      // Gone for good, so neither a delete/import restore nor an edit replay
      // can still do anything useful.
      forgetUndoFor(succeeded.map((t) => t.id));
      // Successful permanent deletes may also have removed pending recurrence
      // successors from the active list.
      await refreshSilently();
    }
    if (failed.length > 0) {
      toast.error(`Failed to permanently delete ${plural(failed.length, "task")}`);
    } else {
      toast.success(`Permanently deleted ${plural(target.length, "task")}`);
    }
  };

  const handleEmptyTrash = async () => {
    if (trashed.length === 0) return;
    if (
      !window.confirm(
        `Permanently delete all ${trashed.length} task${trashed.length > 1 ? "s" : ""} in trash? This cannot be undone.`
      )
    ) {
      return;
    }
    const results = await Promise.allSettled(
      trashed.map((t) => axios.delete(`/api/task/${t.id}?permanent=true`))
    );
    const failed = trashed.filter((_, i) => results[i].status === "rejected");
    if (failed.length > 0) {
      const succeeded = trashed.filter(
        (_, i) => results[i].status === "fulfilled"
      );
      setTrashed((prev) =>
        prev.filter((t) => failed.some((f) => f.id === t.id))
      );
      // The fulfilled rows are gone for good, so any undo entry that could
      // restore them is dead weight.
      forgetUndoFor(succeeded.map((t) => t.id));
      dropFromSelection(...succeeded.map((t) => t.id));
      // Successful permanent deletes may also have removed pending recurrence
      // successors from the active list.
      await refreshSilently();
      toast.error(
        `Failed to permanently delete ${failed.length} task${failed.length > 1 ? "s" : ""}`
      );
      return;
    }
    setTrashed(emptyTasks);
    // Every row an undo could restore is gone. Forget just those ids rather
    // than wiping the whole history, which used to throw away still-valid
    // edit entries for tasks that were never in the trash.
    forgetUndoFor(trashed.map((t) => t.id));
    dropFromSelection(...trashed.map((t) => t.id));
    // Pending occurrences of any deleted recurring parents are gone server-side.
    await refreshSilently();
    toast.success("Trash emptied");
  };

  // Backups are taken from whichever list is on screen, so the same control
  // pair has to render in the Trash view too — it used to live only inside the
  // main toolbar, which the ternary never reached, making Trash unbackable.
  const importExportControls = (
    <>
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,.csv,.ics,application/json,text/csv,text/calendar"
        className="hidden"
        aria-label="Import tasks from JSON, CSV, or iCalendar"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) handleImportFile(file);
          e.target.value = "";
        }}
      />
      <Button
        size="sm"
        variant="outline"
        onClick={() => fileInputRef.current?.click()}
        disabled={importing}
        title="Import tasks from a JSON backup, a CSV spreadsheet, or a calendar (.ics) file"
      >
        <Upload className="mr-1.5 h-4 w-4" />
        {importing ? "Importing..." : "Import"}
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            size="sm"
            variant="outline"
            disabled={exportRows().length === 0}
            aria-label="Export tasks"
          >
            <Download className="mr-1.5 h-4 w-4" />
            Export
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuLabel>
            {exportSelection.length > 0
              ? `Export ${plural(exportSelection.length, "selected task")}`
              : "Export this view"}
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={handleExportCsv}>
            <span className="flex flex-col">
              <span>CSV (spreadsheet)</span>
              <span className="text-xs text-muted-foreground">
                Excel, Sheets, Numbers
              </span>
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={handleExportMarkdown}>
            <span className="flex flex-col">
              <span>Markdown (checklist)</span>
              <span className="text-xs text-muted-foreground">
                Paste into docs, issues or chat
              </span>
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={handleExportIcs}>
            <span className="flex flex-col">
              <span>Calendar (.ics)</span>
              <span className="text-xs text-muted-foreground">
                Events, reminders, repeats
              </span>
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={handleExport}>
            <span className="flex flex-col">
              <span>JSON (backup)</span>
              <span className="text-xs text-muted-foreground">
                Re-importable with Import
              </span>
            </span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Button
        size="sm"
        variant="outline"
        onClick={() => setShortcutsOpen(true)}
        aria-label="Keyboard shortcuts"
        title="Keyboard shortcuts (?)"
      >
        <Keyboard className="mr-1.5 h-4 w-4" />
        Shortcuts
      </Button>
    </>
  );

  // Live preview of what the capture box will create. Parsing is cheap (one
  // short line, no I/O), so it runs on every render instead of behind a memo.
  // The chips matter because the grammar is invisible otherwise: there is no
  // hint that `list:home` retargets the task or that `at 6pm` sets the clock.
  const quickPreview = quickTitle.trim() ? parseQuickAdd(quickTitle) : null;
  const quickPreviewTags = quickPreview ? normalizeTags(quickPreview.tags) : [];

  return (
    <main className="flex flex-1 flex-col gap-4 p-4 lg:gap-6 lg:p-6">
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        tasks={tasks}
        onToggleComplete={handleToggleComplete}
        onTogglePin={handleTogglePin}
        onNavigate={onFilterChange}
        onSearch={onSearchChange}
        onCreateTask={handlePaletteCreate}
        onCreateFromTemplate={handleCreateFromTemplate}
      />
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h1 className="text-lg font-semibold md:text-2xl">{heading}</h1>
        <div className="flex items-center gap-2">
          <Button
            onClick={toggleEdit}
            size="sm"
            variant={edit ? "outline" : "default"}
          >
            {edit ? "Done" : "Select"}
          </Button>
        </div>
      </div>

      {error ? (
        <div className="py-8 text-center text-muted-foreground" role="alert">
          <p>{error}</p>
          <div className="mt-4 flex justify-center gap-2">
            <Button
              variant="outline"
              onClick={() => {
                onSearchChange("");
                onFilterChange("all");
                refresh();
              }}
            >
              Retry
            </Button>
            <Button
              variant="default"
              // Same middleware bypass as the 401 path: an explicit "Go to
              // Login" must actually reach the login form even when a stale
              // `token` cookie is still in the browser, otherwise the auth-route
              // redirect sends the user straight back to this failing screen.
              onClick={() => router.replace("/login?expired=1")}
            >
              Go to Login
            </Button>
          </div>
        </div>
      ) : loading ? (
        <TaskItemsSkeleton />
      ) : trashView ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-muted-foreground">
              Tasks here were moved to trash. Restore them to keep them, or
              delete them permanently.
            </p>
            <div className="flex items-center gap-2">
              {importExportControls}
              <Button
                size="sm"
                variant="destructive"
                onClick={handleEmptyTrash}
                disabled={trashed.length === 0}
              >
                <Trash2 className="mr-1.5 h-4 w-4" />
                Empty trash
                <span className="ml-1 text-muted-foreground">({trashed.length})</span>
              </Button>
            </div>
          </div>

          {/* Trash select mode. `Select` in the header toggles `edit` for the
              whole page, so the bin reuses it: each row gains a checkbox and
              this toolbar restores or permanently deletes the picked rows in
              one round trip instead of one confirm per row. */}
          {edit && (
            <div
              className={`rounded-lg border p-3 transition-colors ${
                selectedTrashed.length > 0
                  ? "border-emerald-300 bg-emerald-50 dark:border-emerald-800 dark:bg-emerald-950/30"
                  : "border-dashed border-muted-foreground/30"
              }`}
            >
              {selectedTrashed.length > 0 ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold tabular-nums">
                    {selectedTrashed.length} selected
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={handleTrashSelectAllShown}
                  >
                    {allTrashedShownSelected ? "Deselect all" : "Select all shown"}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={resetSelection}>
                    Clear
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={handleBatchRestoreTrashed}
                  >
                    <Undo2 className="mr-1.5 h-4 w-4" />
                    Restore selected
                  </Button>
                  <Button
                    size="sm"
                    variant="destructive"
                    onClick={handleBatchDeleteForever}
                  >
                    <Trash2 className="mr-1.5 h-4 w-4" />
                    Delete forever
                  </Button>
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  Click checkboxes to select trashed tasks for restore or
                  permanent delete.
                </p>
              )}
            </div>
          )}

          {trashedFiltered.length > 0 ? (
            <div className="flex flex-col py-4 px-2 border rounded-lg border-dashed shadow-sm">
              {trashedFiltered.map((task) => (
                <div
                  key={task.id}
                  data-task-row={task.id}
                  data-task-row-kind="trash"
                  tabIndex={-1}
                  className="flex px-2 items-center justify-between space-x-2 w-full rounded-lg transition duration-300 ease-in-out group hover:bg-gray-100 dark:hover:bg-neutral-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:ring-offset-1"
                >
                  <div className="flex items-center min-w-0 gap-2">
                    {edit && (
                      <Checkbox
                        checked={selectedIds.has(task.id)}
                        onCheckedChange={() => handleSelect(task.id)}
                        aria-label={`Select trashed task "${task.title}"`}
                        className="h-4 w-4 shrink-0"
                      />
                    )}
                    <span className="text-sm font-medium p-2 leading-none truncate">
                      {task.title}
                    </span>
                    {task.scheduledAt && <DueLabel task={task} neutral />}
                    <TrashedAtLabel trashedAt={task.trashedAt} />
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => handleRestoreTrashed(task)}
                    >
                      <Undo2 className="mr-1.5 h-4 w-4" />
                      Restore
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      onClick={() => handleDeleteForever(task)}
                    >
                      <Trash2 className="mr-1.5 h-4 w-4" />
                      Delete
                    </Button>
                  </div>
                </div>
              ))}
              <div className="px-1 mt-1 text-xs text-muted-foreground">
                {trashedFiltered.length} trashed task
                {trashedFiltered.length === 1 ? "" : "s"}
              </div>
            </div>
          ) : (
            <div className="py-8 text-center text-muted-foreground">
              <p>{term ? "No matching trashed tasks" : "Trash is empty."}</p>
            </div>
          )}
        </>
      ) : (
        <>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleQuickAdd();
            }}
            className="flex items-center gap-2"
          >
            <Input
              ref={quickInputRef}
              value={quickTitle}
              onChange={(e) => setQuickTitle(e.target.value)}
              placeholder={
                'Add a task and press Enter  (press A anywhere to focus; try "Pay rent tomorrow at 6pm list:home #bills")'
              }
              aria-label="Quick add task"
              className="flex-1"
            />
            <Button
              type="submit"
              size="sm"
              disabled={quickAdding || !quickTitle.trim()}
            >
              {quickAdding ? "Adding..." : "Add"}
            </Button>
          </form>

          {quickPreview &&
            (quickPreview.dueDate ||
              quickPreview.list ||
              quickPreview.priority ||
              quickPreview.recurrence ||
              quickPreviewTags.length > 0) && (
              <div
                className="flex flex-wrap items-center gap-1.5 text-xs"
                aria-live="polite"
                aria-label="Preview of the task to be added"
              >
                {quickPreview.dueDate && (
                  <span className="inline-flex items-center gap-1 rounded-full border bg-muted/50 px-2 py-0.5 text-muted-foreground">
                    <CalendarDays className="h-3 w-3" />
                    {previewDueLabel(quickPreview.dueDate)}
                  </span>
                )}
                {quickPreview.list && (
                  <span className="inline-flex items-center gap-1 rounded-full border bg-muted/50 px-2 py-0.5 text-muted-foreground">
                    <ListChecks className="h-3 w-3" />
                    {quickPreview.list}
                  </span>
                )}
                {quickPreview.priority && (
                  <span className="inline-flex items-center gap-1 rounded-full border bg-muted/50 px-2 py-0.5 text-muted-foreground">
                    <Flag className="h-3 w-3" />
                    {quickPreview.priority} priority
                  </span>
                )}
                {quickPreview.recurrence && (
                  <span className="inline-flex items-center gap-1 rounded-full border bg-muted/50 px-2 py-0.5 text-muted-foreground">
                    <Repeat className="h-3 w-3" />
                    {quickPreview.recurrence}
                    {quickPreview.repeatUntil
                      ? ` until ${quickPreview.repeatUntil.toLocaleDateString(
                          undefined,
                          { month: "short", day: "numeric" }
                        )}`
                      : ""}
                  </span>
                )}
                {quickPreviewTags.map((tag) => (
                  <span
                    key={tag}
                    className="inline-flex items-center gap-1 rounded-full border bg-muted/50 px-2 py-0.5 text-muted-foreground"
                  >
                    <Hash className="h-3 w-3" />
                    {tag}
                  </span>
                ))}
              </div>
            )}

          {/* Overview / Stats */}
          <section
            aria-label="Task overview"
            className="rounded-lg border bg-card text-card-foreground shadow-sm p-4"
          >
            <div className="flex items-center gap-2 mb-1">
              <ListChecks className="h-4 w-4 text-muted-foreground" />
              <h2 className="text-sm font-medium">Overview</h2>
            </div>
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2 mb-3">
              <Stat
                icon={<ListChecks className="h-4 w-4" />}
                label="Total"
                value={total}
              />
              <Stat
                icon={<Circle className="h-4 w-4" />}
                label="Pending"
                value={pendingCount}
              />
              <Stat
                icon={<CheckCircle2 className="h-4 w-4" />}
                label="Completed"
                value={completedCount}
              />
              <Stat
                icon={<TrendingUp className="h-4 w-4" />}
                label="This Week"
                value={completedThisWeek}
              />
            </div>
            <div
              className="h-2 w-full overflow-hidden rounded-full bg-muted"
              role="progressbar"
              aria-valuenow={completionPct}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Task completion"
            >
              <div
                className="h-full rounded-full bg-emerald-500 transition-all duration-500"
                style={{ width: `${completionPct}%` }}
              />
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {completionPct}% of tasks completed
            </p>

            {/* Activity — 12-week heatmap with streaks */}
            <div className="mt-4">
              <ActivityHeatmap tasks={tasks} />
            </div>
          </section>

          {/* Filter chips */}
          <div className="flex flex-wrap gap-2" aria-label="Filter tasks">
            {FILTERS.map((f) => (
              <FilterChip
                key={f.value}
                active={filter === f.value}
                onClick={() => onFilterChange(f.value)}
                label={f.label}
              />
            ))}
            {lists.map((list) => (
              <FilterChip
                key={list}
                active={filter === `list:${list}`}
                onClick={() => onFilterChange(`list:${list}`)}
                label={list}
              />
            ))}
            {tagChips.map(([name, count]) => (
              <FilterChip
                key={`tag:${name}`}
                active={filter === `tag:${name}`}
                onClick={() => onFilterChange(`tag:${name}`)}
                label={`#${name} (${count})`}
              />
            ))}
            {(["high", "medium", "low"] as const).map((p) => (
              <FilterChip
                key={`priority:${p}`}
                active={filter === `priority:${p}`}
                onClick={() => onFilterChange(`priority:${p}`)}
                label={`${p} priority`}
              />
            ))}
          </div>

          {/* Batch select toolbar — visible when Edit/Select mode is on */}
          {edit && (
            <div
              className={`rounded-lg border p-3 transition-colors ${
                selectedIds.size > 0
                  ? "border-emerald-300 bg-emerald-50 dark:border-emerald-800 dark:bg-emerald-950/30"
                  : "border-dashed border-muted-foreground/30"
              }`}
            >
              <div className="flex flex-wrap items-center gap-2">
                {selectedIds.size > 0 ? (
                  <>
                    <span className="text-sm font-semibold tabular-nums">
                      {selectedIds.size} selected
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={handleSelectAllShown}
                    >
                      {allShownSelected ? "Deselect all" : "Select all shown"}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={resetSelection}>
                      Clear
                    </Button>
                  </>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    Click checkboxes to select tasks, or Shift-click to select a
                    range in the current view.
                  </p>
                )}
              </div>

              {selectedIds.size > 0 && (
                <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-emerald-200 dark:border-emerald-800 pt-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={handleBatchComplete}
                    disabled={selectedIncomplete.length === 0}
                  >
                    <CheckCircle2 className="mr-1.5 h-4 w-4" />
                    Complete
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={handleBatchReopen}
                    disabled={selectedCompleted.length === 0}
                  >
                    <Undo2 className="mr-1.5 h-4 w-4" />
                    Reopen
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={handleBatchDuplicate}
                    disabled={selectedTasks.length === 0}
                  >
                    <Copy className="mr-1.5 h-4 w-4" />
                    Duplicate
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={handleBatchPin}
                    disabled={selectedTasks.length === 0}
                  >
                    <Pin className="mr-1.5 h-4 w-4" />
                    {selectedTasks.every((t) => t.pinned) ? "Unpin" : "Pin"}
                  </Button>
                  <div className="flex items-center gap-1.5">
                    <Flag className="h-4 w-4 text-muted-foreground" />
                    <Select
                      key={`pri-${batchActionNonce}`}
                      onValueChange={(v) => {
                        setBatchActionNonce((n) => n + 1);
                        handleBatchSetPriority(
                          v as NonNullable<Task["priority"]>
                        );
                      }}
                    >
                      <SelectTrigger
                        className="h-8 min-w-[130px]"
                        aria-label="Set priority for selected"
                      >
                        <SelectValue placeholder="Set priority" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="high">High</SelectItem>
                        <SelectItem value="medium">Medium</SelectItem>
                        <SelectItem value="low">Low</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Repeat className="h-4 w-4 text-muted-foreground" />
                    <Select
                      key={`rec-${batchActionNonce}`}
                      onValueChange={(v) => {
                        setBatchActionNonce((n) => n + 1);
                        handleBatchSetRecurrence(v as Recurrence);
                      }}
                    >
                      <SelectTrigger
                        className="h-8 min-w-[130px]"
                        aria-label="Set repeat for selected"
                      >
                        <SelectValue placeholder="Set repeat" />
                      </SelectTrigger>
                      <SelectContent>
                        {RECURRENCE_OPTIONS.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  {batchListOptions.length > 0 && (
                    <div className="flex items-center gap-1.5">
                      <ListChecks className="h-4 w-4 text-muted-foreground" />
                      <Select
                        key={`list-${batchActionNonce}`}
                        onValueChange={(v) => {
                          setBatchActionNonce((n) => n + 1);
                          handleBatchSetList(v);
                        }}
                      >
                        <SelectTrigger
                          className="h-8 min-w-[130px]"
                          aria-label="Move selected to list"
                        >
                          <SelectValue placeholder="Move to list" />
                        </SelectTrigger>
                        <SelectContent>
                          {batchListOptions.map((l) => (
                            <SelectItem key={l} value={l}>
                              {l}
                            </SelectItem>
                          ))}
</SelectContent>
                    </Select>
                  </div>
                  )}
                  <div className="flex items-center gap-1.5">
                    <Hash className="h-4 w-4 text-muted-foreground" />
                    <Popover
                      open={tagPickerOpen}
                      onOpenChange={(o) => {
                        setTagPickerOpen(o);
                        if (!o) setTagDraft("");
                      }}
                    >
                      <PopoverTrigger asChild>
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-8 min-w-[100px]"
                          disabled={selectedTasks.length === 0}
                          aria-label="Tag selected tasks"
                        >
                          Tags
                        </Button>
                      </PopoverTrigger>
                      <PopoverContent align="start" className="w-64 p-2">
                        <div className="flex gap-1.5">
                          <Input
                            value={tagDraft}
                            placeholder="New tag"
                            className="h-8"
                            aria-label="New tag name"
                            onChange={(e) => setTagDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key !== "Enter") return;
                              e.preventDefault();
                              const tag = normalizeTags([tagDraft])[0];
                              if (!tag) return;
                              handleBatchTag(tag, "add");
                              setTagDraft("");
                            }}
                          />
                          <Button
                            size="sm"
                            className="h-8"
                            aria-label="Add this tag to selected tasks"
                            disabled={!normalizeTags([tagDraft])[0]}
                            onClick={() => {
                              const tag = normalizeTags([tagDraft])[0];
                              if (!tag) return;
                              handleBatchTag(tag, "add");
                              setTagDraft("");
                            }}
                          >
                            <Plus className="h-4 w-4" />
                          </Button>
                        </div>
                        {tagChips.length > 0 ? (
                          <div className="mt-2 max-h-56 overflow-y-auto">
                            {tagChips.map(([name, count]) => (
                              <div
                                key={name}
                                className="flex items-center justify-between gap-1 rounded px-1 py-0.5 hover:bg-accent"
                              >
                                <span className="truncate text-sm">
                                  #{name} ({count})
                                </span>
                                <span className="flex shrink-0 gap-0.5">
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    className="h-6 w-6 p-0"
                                    aria-label={`Add #${name} to selected`}
                                    title={`Add #${name}`}
                                    onClick={() => handleBatchTag(name, "add")}
                                  >
                                    <Plus className="h-3.5 w-3.5" />
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    className="h-6 w-6 p-0"
                                    aria-label={`Remove #${name} from selected`}
                                    title={`Remove #${name}`}
                                    onClick={() => handleBatchTag(name, "remove")}
                                  >
                                    <Minus className="h-3.5 w-3.5" />
                                  </Button>
                                </span>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <p className="mt-2 px-1 text-xs text-muted-foreground">
                            No tags yet. Type one above.
                          </p>
                        )}
                      </PopoverContent>
                    </Popover>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Bell className="h-4 w-4 text-muted-foreground" />
                    <Popover
                      open={reminderPickerOpen}
                      onOpenChange={(o) => {
                        setReminderPickerOpen(o);
                        if (!o) setBatchReminderDraft("");
                      }}
                    >
                      <PopoverTrigger asChild>
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-8 min-w-[110px]"
                          disabled={selectedTasks.length === 0}
                          aria-label="Set a reminder for selected tasks"
                        >
                          Remind
                        </Button>
                      </PopoverTrigger>
                      <PopoverContent align="start" className="w-64 p-2">
                        <p className="px-1 pb-1 text-xs font-medium text-muted-foreground">
                          Before each task&apos;s due date
                        </p>
                        <div className="grid gap-0.5">
                          {REMINDER_PRESETS.filter(
                            (p) =>
                              p.id !== "none" &&
                              p.id !== "custom" &&
                              p.id !== "tomorrow"
                          ).map((p) => (
                            <Button
                              key={p.id}
                              variant="ghost"
                              size="sm"
                              className="justify-start font-normal"
                              onClick={() => {
                                handleBatchSetReminder(p.id);
                                setReminderPickerOpen(false);
                              }}
                            >
                              {p.label}
                            </Button>
                          ))}
                        </div>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="mt-1 w-full justify-start font-normal"
                          onClick={() => {
                            handleBatchSetReminder("tomorrow");
                            setReminderPickerOpen(false);
                          }}
                        >
                          Tomorrow morning (9:00)
                        </Button>
                        <div className="mt-1 border-t pt-1.5">
                          <Input
                            type="datetime-local"
                            className="h-8"
                            aria-label="Custom reminder time for selected tasks"
                            value={batchReminderDraft}
                            onChange={(e) =>
                              setBatchReminderDraft(e.target.value)
                            }
                          />
                          <Button
                            size="sm"
                            className="mt-1.5 h-8 w-full"
                            disabled={!batchReminderDraft}
                            onClick={() => {
                              handleBatchSetReminder("custom", batchReminderDraft);
                              setBatchReminderDraft("");
                              setReminderPickerOpen(false);
                            }}
                          >
                            Set for all selected
                          </Button>
                        </div>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="mt-1 h-8 w-full justify-start font-normal text-red-600 hover:text-red-600"
                          onClick={() => {
                            handleBatchSetReminder("clear");
                            setReminderPickerOpen(false);
                          }}
                        >
                          Clear reminders
                        </Button>
                      </PopoverContent>
                    </Popover>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <CalendarClock className="h-4 w-4 text-muted-foreground" />
                    <Popover
                      open={batchDeferOpen}
                      onOpenChange={(o) => {
                        setBatchDeferOpen(o);
                        if (!o) setBatchDeferDraft("");
                      }}
                    >
                      <PopoverTrigger asChild>
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-8 min-w-[150px]"
                          disabled={selectedTasks.length === 0}
                          aria-label="Reschedule selected tasks"
                        >
                          Reschedule
                        </Button>
                      </PopoverTrigger>
                      <PopoverContent align="start" className="w-64 p-2">
                        <p className="px-1 pb-1 text-xs font-medium text-muted-foreground">
                          Move every selected task to
                        </p>
                        <div className="grid gap-0.5">
                          {DEFER_PRESETS.filter((p) => p.id !== "none").map(
                            (preset) => (
                              <Button
                                key={preset.id}
                                variant="ghost"
                                size="sm"
                                className="justify-start font-normal"
                                onClick={() => {
                                  // A batch has many different due dates, so
                                  // presets resolve against today rather than
                                  // any one task.
                                  const when = resolveDeferPreset(
                                    preset.id,
                                    null
                                  );
                                  if (when) {
                                    handleBatchDefer(when.toISOString());
                                  }
                                  setBatchDeferOpen(false);
                                }}
                              >
                                {preset.label}
                              </Button>
                            )
                          )}
                        </div>
                        <div className="mt-1 border-t pt-1.5">
                          <p className="px-1 pb-1 text-xs font-medium text-muted-foreground">
                            Or shift each from its own date
                          </p>
                          <div className="grid grid-cols-3 gap-1">
                            {BATCH_SHIFT_DAYS.map((days) => (
                              <Button
                                key={days}
                                variant="outline"
                                size="sm"
                                className="h-8 px-1 text-xs"
                                aria-label={`Shift selected tasks ${days} days later`}
                                onClick={() => {
                                  handleBatchShift(days);
                                  setBatchDeferOpen(false);
                                }}
                              >
                                +{days}d
                              </Button>
                            ))}
                          </div>
                        </div>
                        <div className="mt-1 border-t pt-1.5">
                          <Input
                            type="datetime-local"
                            className="h-8"
                            aria-label="Custom due date and time for selected tasks"
                            value={batchDeferDraft}
                            onChange={(e) =>
                              setBatchDeferDraft(e.target.value)
                            }
                          />
                          <Button
                            size="sm"
                            className="mt-1.5 h-8 w-full"
                            disabled={!batchDeferDraft}
                            onClick={() => {
                              const when = new Date(batchDeferDraft);
                              if (isNaN(when.getTime())) {
                                toast.error("Pick a valid date and time");
                                return;
                              }
                              if (when.getTime() <= Date.now()) {
                                toast.error(
                                  "That due date is already in the past"
                                );
                                return;
                              }
                              handleBatchDefer(when.toISOString());
                              setBatchDeferDraft("");
                              setBatchDeferOpen(false);
                            }}
                          >
                            Set for all selected
                          </Button>
                        </div>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="mt-1 h-8 w-full justify-start font-normal text-red-600 hover:text-red-600"
                          onClick={() => {
                            handleBatchDefer(null);
                            setBatchDeferOpen(false);
                          }}
                        >
                          Clear due dates
                        </Button>
                      </PopoverContent>
                    </Popover>
                  </div>
                  <Button
                    size="sm"
                    variant="destructive"
                    onClick={() => setConfirmBatchDelete(true)}
                  >
                    <Trash2 className="mr-1.5 h-4 w-4" />
                    Delete
                  </Button>
                </div>
              )}
            </div>
          )}

          {/* Bulk actions */}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={handleCompleteAll}
              disabled={incomplete.length === 0}
            >
              <CheckCheck className="mr-1.5 h-4 w-4" />
              Complete all
              <span className="ml-1 text-muted-foreground">
                ({incomplete.length})
              </span>
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setConfirmClear(true)}
              disabled={clearableCompleted.length === 0}
              className="text-red-600 hover:text-red-600"
            >
              <Trash2 className="mr-1.5 h-4 w-4" />
              Clear completed
              <span className="ml-1 text-muted-foreground">
                ({clearableCompleted.length})
              </span>
            </Button>
            {!trashView && (
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant={groupByDue ? "secondary" : "outline"}
                  onClick={() => setGroupByDue((v) => !v)}
                  aria-pressed={groupByDue}
                  title="Group open tasks into Overdue, Today, Tomorrow, This weekend, Later and No due date"
                >
                  <CalendarDays className="mr-1.5 h-4 w-4" />
                  Group by due date
                </Button>
              </div>
            )}
            {!trashView && (
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant={hideCompleted ? "secondary" : "outline"}
                  onClick={() => setHideCompleted((v) => !v)}
                  aria-pressed={hideCompleted}
                  title={
                    hideCompleted
                      ? "Show completed tasks again"
                      : "Hide completed tasks from this view"
                  }
                >
                  {hideCompleted ? (
                    <EyeOff className="mr-1.5 h-4 w-4" />
                  ) : (
                    <Eye className="mr-1.5 h-4 w-4" />
                  )}
                  Hide completed
                </Button>
              </div>
            )}
            <div className="flex items-center gap-1.5">
              <ArrowUpDown className="h-4 w-4 text-muted-foreground" />
              <Select value={sort} onValueChange={(v) => setSort(v as SortMode)}>
                <SelectTrigger
                  className="h-8 min-w-[180px] gap-1"
                  aria-label="Sort tasks"
                >
                  <SelectValue placeholder="Sort" />
                </SelectTrigger>
                <SelectContent>
                  {SORT_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
{undoStack.length > 0 ? (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => handleUndo()}
                  disabled={undoBusy}
                  className="text-emerald-600 hover:text-emerald-600"
                  // Always visible, never hover-gated: a transient control has
                  // to be discoverable at the moment it is the only way back.
                  title="Undo the last batch action (Cmd/Ctrl+Z)"
                >
                  <Undo2 className="mr-1.5 h-4 w-4" />
                  {undoStack[undoStack.length - 1].label}
                </Button>
                {/* One slot of undo only covered the most recent action, so a
                    second batch edit silently discarded the first one's way
                    back. This lists the whole recoverable history — clicking an
                    older entry replays it and discards everything recorded after
                    it, since newer actions may have overwritten the same field. */}
                {undoStack.length > 1 ? (
                  <DropdownMenu
                    open={undoMenuOpen}
                    onOpenChange={setUndoMenuOpen}
                  >
                    <DropdownMenuTrigger asChild>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={undoBusy}
                        className="px-2 text-emerald-600 hover:text-emerald-600"
                        aria-label={`Show undo history, ${undoStack.length} actions`}
                        title="Undo history"
                      >
                        <History className="h-4 w-4" />
                        <span className="ml-1 text-muted-foreground">
                          {undoStack.length}
                        </span>
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-72">
                      <DropdownMenuLabel className="text-xs text-muted-foreground">
                        Undo history — newest first
                      </DropdownMenuLabel>
                      {[...undoStack].reverse().map((entry, i) => {
                        const index = undoStack.length - 1 - i;
                        return (
                          <DropdownMenuItem
                            key={`${entry.at}-${index}`}
                            disabled={undoBusy}
                            // Selecting an older entry replays it and drops the
                            // newer ones, so the button and the list can never
                            // disagree about what the next undo will hit.
                            onSelect={() => handleUndo(index)}
                          >
                            <span className="min-w-0 flex-1 truncate">
                              {entry.label}
                            </span>
                          </DropdownMenuItem>
                        );
                      })}
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : null}
                {/* The button appears only after an action, so it is announced
                    rather than silently added to the page. Kept outside the
                    button so the live region is not nested in an interactive
                    element. The button's own text is its accessible name. */}
                <span className="sr-only" role="status" aria-live="polite">
                  {undoBusy
                    ? "Undoing the last batch action"
                    : `${undoStack[undoStack.length - 1].label} is available`}
                </span>
              </>
            ) : null}
            {importExportControls}
            <FocusTimer tasks={tasks} />
            <span className="ml-auto text-xs text-muted-foreground">
              {filtered.length} shown
              {hiddenCompletedCount > 0
                ? ` · ${hiddenCompletedCount} completed hidden`
                : ""}
              {refreshing ? " · refreshing…" : ""}
            </span>
          </div>

          {/* In-app reminder delivery: when system notifications are unavailable
              -- or were granted but the constructor threw -- this is the only
              surface the user actually sees. */}
          {reminderFallback && dueReminders.length > 0 && (
            <section
              aria-labelledby="due-reminders-heading"
              className="rounded-lg border border-violet-200 bg-violet-50/70 p-3 dark:border-violet-900 dark:bg-violet-950/30"
            >
              <div className="flex flex-wrap items-center gap-2">
                <BellRing className="h-4 w-4 shrink-0 text-violet-600 dark:text-violet-300" />
                <h2 id="due-reminders-heading" className="text-sm font-semibold">
                  {dueReminders.length === 1
                    ? "1 reminder is due"
                    : `${dueReminders.length} reminders are due`}
                </h2>
                {remindersSupported && notificationPermission !== "granted" && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="ml-auto h-7 px-2 text-xs"
                    onClick={requestReminderPermission}
                  >
                    Enable browser alerts
                  </Button>
                )}
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                {!remindersSupported
                  ? "This browser cannot show system notifications, so reminders appear here until you snooze or dismiss them."
                  : notificationPermission !== "granted"
                    ? "Browser notifications are off, so reminders appear here until you snooze or dismiss them."
                    : "Browser notifications could not be shown, so these reminders appear here until you snooze or dismiss them."}
              </p>
              <ul className="mt-2 flex flex-col gap-1">
                {dueReminders.slice(0, 3).map((task) => (
                  <li
                    key={task.id}
                    className="flex flex-wrap items-center gap-1.5"
                  >
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">
                      {task.title}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {reminderLabel(task.remindAt)}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs"
                      onClick={() =>
                        handleSnoozeReminder(
                          task,
                          new Date(Date.now() + 10 * 60_000)
                        )
                      }
                    >
                      Snooze 10 min
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs"
                      onClick={() => handleToggleComplete(task, true)}
                    >
                      Done
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 w-7 p-0"
                      aria-label={`Dismiss reminder for ${task.title}`}
                      title="Dismiss reminder"
                      onClick={() => handleDismissReminder(task)}
                    >
                      <X className="h-4 w-4" />
                    </Button>
                  </li>
                ))}
              </ul>
              {dueReminders.length > 3 && (
                <p className="mt-1 text-xs text-muted-foreground">
                  +{dueReminders.length - 3} more
                </p>
              )}
            </section>
          )}

          {/* Clear completed confirmation */}
          <Dialog open={confirmClear} onOpenChange={setConfirmClear}>
            <DialogContent className="sm:max-w-[400px]">
              <DialogHeader>
                <DialogTitle>Clear completed tasks?</DialogTitle>
                <DialogDescription>
                  This will move {clearableCompleted.length} completed task
                  {clearableCompleted.length === 1 ? "" : "s"} to Trash. You can
                  restore them from Trash later.
                </DialogDescription>
              </DialogHeader>
              <DialogFooter className="flex gap-2 sm:justify-end">
                <Button variant="outline" onClick={() => setConfirmClear(false)}>
                  Cancel
                </Button>
                <Button
                  variant="destructive"
                  onClick={() => {
                    setConfirmClear(false);
                    handleClearCompleted();
                  }}
                >
                  Clear
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          {/* Batch delete confirmation */}
          <Dialog open={confirmBatchDelete} onOpenChange={setConfirmBatchDelete}>
            <DialogContent className="sm:max-w-[400px]">
              <DialogHeader>
                <DialogTitle>Delete {selectedIds.size} task{selectedIds.size === 1 ? "" : "s"}?</DialogTitle>
                <DialogDescription>
                  This will move{" "}
                  {selectedTasks.length === 0
                    ? "the selected tasks"
                    : `"${selectedTasks
                        .slice(0, 3)
                        .map((t) => t.title)
                        .join('", "')}${selectedTasks.length > 3 ? '" and more' : '"'}`}{" "}
                  to Trash. You can restore them from Trash later.
                </DialogDescription>
              </DialogHeader>
              <DialogFooter className="flex gap-2 sm:justify-end">
                <Button
                  variant="outline"
                  onClick={() => setConfirmBatchDelete(false)}
                >
                  Cancel
                </Button>
                <Button variant="destructive" onClick={handleBatchDelete}>
                  Delete
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          {/* Incomplete Tasks */}
          {groupByDue && dueGroups.length > 0 ? (
            // Grouped by due date. Each group is its own labelled section with
            // its own dashed container, so the week reads as a shape instead
            // of one flat sorted list. The completed section below stays a
            // single hard section — grouping it would bury recently closed work
            // under date headers that no longer mean anything.
            <div className="flex flex-col gap-4">
              {dueGroups.map((group) => {
                const label = groupLabel(group.bucket);
                const headingId = `due-group-${group.bucket}`;
                const allGroupSelected = group.tasks.every((t) =>
                  selectedIds.has(t.id)
                );
                return (
                  <section
                    key={group.bucket}
                    aria-labelledby={headingId}
                    className="flex flex-col"
                  >
                    <div className="flex items-center gap-2 px-1">
                      <h2
                        id={headingId}
                        className="font-semibold text-sm text-muted-foreground"
                      >
                        {label} ({group.tasks.length})
                      </h2>
                      {/* Select mode only. Outside it the batch toolbar is not
                          rendered and the rows ignore `selected`, so a live
                          checkbox here would build a selection with no visible
                          trace — and "Select" would later reveal "3 selected"
                          over tasks the user never picked. */}
                      {edit && (
                        <Checkbox
                          checked={allGroupSelected}
                          onCheckedChange={() => handleToggleGroup(group)}
                          aria-label={`Select all ${group.tasks.length} tasks in ${label}`}
                          className="h-4 w-4"
                        />
                      )}
                    </div>
                    <div className="flex flex-col py-2 px-2 border rounded-lg border-dashed shadow-sm">
                      {group.tasks.map((task) => (
                        <TaskItem
                          key={task.id}
                          task={task}
                          edit={edit}
                          selected={selectedIds.has(task.id)}
                          onSelect={handleSelect}
                          onToggle={handleToggleComplete}
                          onTogglePin={handleTogglePin}
                          busy={pendingOps.has(task.id)}
                          onSnooze={handleSnooze}
                          onDelete={handleDelete}
                          onDuplicate={handleDuplicateTask}
                          focusMinutes={focusMinutesForTask(focusSessions, task.id)}
                          onFocusTask={requestFocusTask}
                          onSubtasks={handleSubtasks}
                          onRefresh={refresh}
                          onSetReminder={handleSetReminder}
                          onDismissReminder={handleDismissReminder}
                          onSnoozeReminder={handleSnoozeReminder}
                          onEnableReminders={requestReminderPermission}
                          onDefer={handleDefer}
                          remindersSupported={remindersSupported}
                        />
                      ))}
                    </div>
                  </section>
                );
              })}
              <div className="px-1">
                <AddTaskButton onTaskAdded={refresh} />
              </div>
            </div>
          ) : (
            <div className="flex flex-col py-4 px-2 border rounded-lg border-dashed shadow-sm">
              {sortedIncomplete.length > 0 ? (
                sortedIncomplete.map((task) => (
                  <TaskItem
                    key={task.id}
                    task={task}
                    edit={edit}
                    selected={selectedIds.has(task.id)}
                    onSelect={handleSelect}
                    onToggle={handleToggleComplete}
                    onTogglePin={handleTogglePin}
                    busy={pendingOps.has(task.id)}
                    onSnooze={handleSnooze}
                    onDelete={handleDelete}
                    onDuplicate={handleDuplicateTask}
                    focusMinutes={focusMinutesForTask(focusSessions, task.id)}
                    onFocusTask={requestFocusTask}
                    onSubtasks={handleSubtasks}
                    onRefresh={refresh}
                    onSetReminder={handleSetReminder}
                    onDismissReminder={handleDismissReminder}
                    onSnoozeReminder={handleSnoozeReminder}
                    onEnableReminders={requestReminderPermission}
                    onDefer={handleDefer}
                    remindersSupported={remindersSupported}
                  />
                ))
              ) : (
                <p className="text-muted-foreground">
                  {hiddenCompletedCount > 0
                    ? "Nothing open here — show completed tasks to see the rest."
                    : term || filter !== "all"
                      ? "No matching tasks"
                      : "No tasks yet — add one below!"}
                </p>
              )}
              <div className="px-1 mt-1">
                <AddTaskButton onTaskAdded={refresh} />
              </div>
            </div>
          )}

          {/* Completed Tasks */}
          {completed.length > 0 && (
            <>
              <h6 className="font-semibold mb-0">
                Completed Tasks ({completed.length})
              </h6>
              <div className="flex flex-col py-4 px-2 border rounded-lg border-dashed shadow-sm">
                {completed.map((task) => (
                  <TaskItem
                    key={task.id}
                    task={task}
                    edit={edit}
                    selected={selectedIds.has(task.id)}
                    onSelect={handleSelect}
                    onToggle={handleToggleComplete}
                    onTogglePin={handleTogglePin}
                    busy={pendingOps.has(task.id)}
                    onSnooze={handleSnooze}
                    onDelete={handleDelete}
                    onDuplicate={handleDuplicateTask}
                    focusMinutes={focusMinutesForTask(focusSessions, task.id)}
                    onFocusTask={requestFocusTask}
                    onSubtasks={handleSubtasks}
                    onRefresh={refresh}
                    onSetReminder={handleSetReminder}
                    onDismissReminder={handleDismissReminder}
                    onSnoozeReminder={handleSnoozeReminder}
                    onEnableReminders={requestReminderPermission}
                    onDefer={handleDefer}
                    remindersSupported={remindersSupported}
                  />
                ))}
              </div>
            </>
          )}
        </>
      )}
      <Dialog open={shortcutsOpen} onOpenChange={setShortcutsOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Keyboard shortcuts</DialogTitle>
            <DialogDescription>
              Work through the list without leaving the keyboard.
            </DialogDescription>
          </DialogHeader>
          <ul className="space-y-2 text-sm">
            {[
              { keys: "J / K", label: "Move between tasks" },
              { keys: "Enter", label: "Edit focused task" },
              { keys: "Space", label: "Complete / reopen focused task" },
              { keys: "P", label: "Pin / unpin focused task" },
              { keys: "A", label: "Focus quick add" },
              { keys: "Shift + click", label: "Select a range in batch mode" },
              { keys: "⌘ / Ctrl + K", label: "Open command palette" },
              { keys: "⌘ / Ctrl + Z", label: "Undo last action" },
              { keys: "?", label: "Show this help" },
            ].map((shortcut) => (
              <li
                key={shortcut.keys}
                className="flex items-center justify-between gap-4"
              >
                <span>{shortcut.label}</span>
                <kbd className="shrink-0 rounded border bg-muted px-2 py-0.5 font-mono text-xs">
                  {shortcut.keys}
                </kbd>
              </li>
            ))}
          </ul>
        </DialogContent>
      </Dialog>
    </main>
  );
}

// --------------------------------------------------------------------------------------

function Stat({
  icon,
  label,
  value,
}: {
  icon: React.ReactNode;
  label: string;
  value: number;
}) {
  return (
    <div className="flex items-center gap-1.5 text-sm">
      <span className="text-muted-foreground">{icon}</span>
      <span className="text-muted-foreground">{label}:</span>
      <span className="font-semibold tabular-nums">{value}</span>
    </div>
  );
}

// --------------------------------------------------------------------------------------

function FilterChip({
  active,
  onClick,
  label,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
}) {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      className={`rounded-full border px-3 py-1 text-sm capitalize transition-colors ${
        active
          ? "border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300"
          : "border-input text-muted-foreground hover:bg-muted"
      }`}
    >
      {label}
    </button>
  );
}

// --------------------------------------------------------------------------------------

function TaskItem({
  task,
  edit,
  selected,
  busy,
  onSelect,
  onToggle,
  onTogglePin,
  onSnooze,
  onDelete,
  onDuplicate,
  focusMinutes,
  onFocusTask,
  onSubtasks,
  onRefresh,
  onSetReminder,
  onDismissReminder,
  onSnoozeReminder,
  onEnableReminders,
  onDefer,
  remindersSupported,
}: {
  task: Task;
  edit: boolean;
  selected: boolean;
  busy: boolean;
  onSelect: (id: string, extend?: boolean) => void;
  onToggle: (task: Task, value: boolean) => void;
  onTogglePin: (task: Task) => void;
  onSnooze: (task: Task) => void;
  onDelete: (task: Task, series?: boolean) => void;
  onDuplicate: (task: Task) => void;
  focusMinutes: number;
  onFocusTask: (taskId: string) => void;
  onSubtasks: (task: Task, subtasks: Subtask[]) => void;
  onRefresh: () => void;
  onSetReminder: (task: Task, remindAt: string | null) => void;
  onDismissReminder: (task: Task) => void;
  onSnoozeReminder: (task: Task, until: Date) => void;
  onEnableReminders: () => void;
  onDefer: (task: Task, dueIso: string | null) => void;
  remindersSupported: boolean;
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const shiftSelectRef = useRef(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [subtasksOpen, setSubtasksOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  // The edit form snapshots the task on mount. Its DialogContent is portalled
  // and unmounted while closed, but the component itself survived, so a cancelled
  // edit (Escape / outside click) was still showing -- and eventually saving --
  // the old draft on the next open. Remount it for every opening instead.
  const [editSession, setEditSession] = useState(0);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [templateName, setTemplateName] = useState("");
  const [reminderOpen, setReminderOpen] = useState(false);
  const [customReminder, setCustomReminder] = useState(() =>
    toLocalDateTimeInput(task.remindAt)
  );
  const [deferPickerOpen, setDeferPickerOpen] = useState(false);
  const [newSubtask, setNewSubtask] = useState("");
  const isRecurring = !!task.recurrence && task.recurrence !== "none";

  const reminderDue = isReminderDue(task.remindAt, task.remindedAt);
  // The ring stays on once a reminder has fired until it is dismissed —
  // keying it off `reminderDue` alone would make the "already notified" state
  // invisible the instant the notification appeared.
  const reminderRinging = reminderDue || !!(task.remindAt && task.remindedAt);

  const applyReminderPreset = (preset: string) => {
    if (preset === "none") {
      setReminderOpen(false);
      onDismissReminder(task);
      return;
    }
    const when = resolveReminderAt(preset, task.scheduledAt);
    if (!when) return;
    if (when.getTime() <= Date.now()) {
      // Never silently drop a preset: the user is told why and picks another.
      toast.error("That reminder time is already in the past");
      return;
    }
    onSetReminder(task, when.toISOString());
    setReminderOpen(false);
  };

  const applyCustomReminder = () => {
    if (!customReminder) return;
    const when = resolveReminderAt("custom", null, customReminder);
    if (!when) {
      toast.error("Choose a valid reminder date and time");
      return;
    }
    if (when.getTime() <= Date.now()) {
      toast.error("That reminder time is already in the past");
      return;
    }
    onSetReminder(task, when.toISOString());
    setReminderOpen(false);
  };

  const subtasks = task.subtasks || [];
  const subtaskDone = subtasks.filter((s) => s.completed).length;

  const toggleSubtask = (id: string, completed: boolean) => {
    onSubtasks(
      task,
      subtasks.map((s) => (s.id === id ? { ...s, completed } : s))
    );
  };
  const removeSubtask = (id: string) => {
    onSubtasks(task, subtasks.filter((s) => s.id !== id));
  };
  const addSubtask = () => {
    const text = newSubtask.trim().slice(0, 200);
    if (!text) return;
    // The server caps a task at 100 subtasks and silently drops the overflow.
    // Appending optimistically anyway meant the row flashed up and then vanished
    // once the reconciled list came back, taking the typed text with it and
    // leaving no indication of why. Refuse it here with a reason, and keep the
    // text in the box so nothing is lost.
    if (subtasks.length >= 100) {
      toast.error("This task already has the maximum of 100 subtasks");
      return;
    }
    onSubtasks(task, [
      ...subtasks,
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        text,
        completed: false,
      },
    ]);
    setNewSubtask("");
  };
  const addSubtaskKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addSubtask();
    }
  };

  return (
    <>
    <div
      data-task-row={task.id}
      data-task-row-kind="task"
      tabIndex={-1}
      // Capture the modifier before Radix's checkbox handler runs; the change
      // callback itself only receives the checked value, not the pointer event.
      onClickCapture={(e) => {
        shiftSelectRef.current = edit && e.shiftKey;
      }}
      className={`flex px-2 items-center justify-between space-x-2 w-full rounded-lg transition duration-300 ease-in-out group focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:ring-offset-1 ${
        selected
          ? "bg-emerald-50 dark:bg-emerald-950/40 ring-1 ring-emerald-300 dark:ring-emerald-800"
          : "hover:bg-gray-100 dark:hover:bg-neutral-800"
      }`}
    >
      <div className="flex items-center min-w-0">
        <Checkbox
          id={`task-${task.id}`}
          checked={edit ? selected : !!task.completed}
          onCheckedChange={(v) => {
            const extend = shiftSelectRef.current;
            shiftSelectRef.current = false;
            if (edit) onSelect(task.id, extend);
            else onToggle(task, v === true);
          }}
          disabled={!edit && busy}
          aria-label={
            edit ? `Select ${task.title}` : `Mark ${task.title} as done`
          }
        />
        <label
          htmlFor={`task-${task.id}`}
          className={`text-sm font-medium p-2 leading-none truncate cursor-pointer ${
            task.completed ? "line-through text-muted-foreground" : ""
          }`}
        >
          {task.title}
        </label>
      </div>
      <div
        className={`flex items-center gap-1 shrink-0 transition-opacity ${
          // Hidden until hover on pointer devices only. `md:` is the first
          // breakpoint where a fine pointer is assumed, so phones and tablets
          // keep the cluster visible — @media (hover: none) never fires the
          // group-hover, which left Edit and Delete permanently invisible.
          // `focus-within` matters because opacity keeps the buttons focusable:
          // Tab did move into the cluster, but at md+ the user could not see
          // which icon had focus.
          edit ? "" : "opacity-100 md:opacity-0 md:group-hover:opacity-100 md:focus-within:opacity-100"
        }`}
      >
        <button
          aria-label={task.pinned ? `Unpin ${task.title}` : `Pin ${task.title}`}
          title={task.pinned ? "Unpin task" : "Pin task"}
          onClick={() => onTogglePin(task)}
          disabled={busy}
          className={`p-1 rounded disabled:opacity-50 disabled:cursor-not-allowed ${
            task.pinned
              ? "text-amber-600 hover:bg-amber-50 dark:hover:bg-amber-950"
              : "hover:bg-muted"
          }`}
        >
          <Pin className={`h-4 w-4 ${task.pinned ? "fill-amber-500" : ""}`} />
        </button>
        {!task.completed && (
          <>
            {focusMinutes > 0 && (
              <span
                className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400"
                title={`${focusMinutes} focus minute${focusMinutes === 1 ? "" : "s"} logged for this task`}
              >
                {focusMinutes}m
              </span>
            )}
            <button
              type="button"
              aria-label={`Focus on ${task.title}`}
              title="Start a focus session for this task"
              onClick={() => onFocusTask(task.id)}
              className="p-1 rounded text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-950"
            >
              <Timer className="h-4 w-4" />
            </button>
          </>
        )}
        {!task.completed && task.recurrence && task.recurrence !== "none" && (
          <button
            aria-label={`Snooze ${task.title}`}
            title="Snooze to next occurrence (stays incomplete)"
            onClick={() => onSnooze(task)}
            disabled={busy}
            className={`p-1 hover:bg-muted rounded ${
              busy ? "opacity-50 cursor-not-allowed" : ""
            }`}
          >
            <TimerReset className="h-4 w-4" />
          </button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              aria-label={`Reschedule ${task.title}`}
              title="Reschedule or clear due date"
              disabled={busy}
              className={`p-1 rounded disabled:opacity-50 disabled:cursor-not-allowed hover:bg-muted ${
                task.scheduledAt ? "" : "opacity-60"
              }`}
            >
              <CalendarClock className="h-4 w-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuLabel>Reschedule</DropdownMenuLabel>
            <DropdownMenuSeparator />
            {DEFER_PRESETS.filter((p) => p.id !== "none").map((preset) => (
              <DropdownMenuItem
                key={preset.id}
                onSelect={() =>
                  onDefer(task, resolveDeferPreset(preset.id, task.scheduledAt)?.toISOString() ?? null)
                }
              >
                {preset.label}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() => onDefer(task, null)}
              className={!task.scheduledAt ? "opacity-50" : ""}
            >
              No due date
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={(e) => {
                // Keep the menu open: selecting an item would otherwise
                // unmount the date input before it can be used.
                e.preventDefault();
                setDeferPickerOpen(true);
              }}
            >
              Pick a date...
            </DropdownMenuItem>
            {deferPickerOpen && (
              <div
                className="p-2"
                onClick={(e) => e.stopPropagation()}
                // Radix menus own the keyboard while open and would otherwise
                // swallow the date typed here as menu typeahead.
                onKeyDown={(e) => e.stopPropagation()}
              >
                <input
                  type="date"
                  aria-label={`New due date for ${task.title}`}
                  className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm"
                  onChange={(e) => {
                    if (!e.target.value) return;
                    // Build the local date by hand: `new Date("YYYY-MM-DD")`
                    // parses as UTC and lands a day early west of Greenwich.
                    const [y, m, d] = e.target.value.split("-").map(Number);
                    if (!y || !m || !d) return;
                    const base = task.scheduledAt
                      ? new Date(task.scheduledAt)
                      : new Date();
                    const when = new Date(
                      y,
                      m - 1,
                      d,
                      isNaN(base.getTime()) ? 12 : base.getHours(),
                      isNaN(base.getTime()) ? 0 : base.getMinutes()
                    );
                    if (when.getTime() <= Date.now()) {
                      toast.error("Pick a date in the future");
                      return;
                    }
                    onDefer(task, when.toISOString());
                    setDeferPickerOpen(false);
                  }}
                />
              </div>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        {task.notes && (
          <button
            aria-label={notesOpen ? `Hide notes for ${task.title}` : `Show notes for ${task.title}`}
            title={notesOpen ? "Hide notes" : "Show notes"}
            onClick={() => setNotesOpen((v) => !v)}
            className={`p-1 rounded ${
              notesOpen
                ? "text-sky-600 hover:bg-sky-50 dark:hover:bg-sky-950"
                : "hover:bg-muted"
            }`}
          >
            <StickyNote className="h-4 w-4" />
          </button>
        )}
        <button
          aria-label={
            subtasks.length > 0
              ? `Subtasks for ${task.title}: ${subtaskDone} of ${subtasks.length} done`
              : subtasksOpen
              ? `Hide subtasks for ${task.title}`
              : `Show subtasks for ${task.title}`
          }
          title={
            subtasks.length > 0
              ? `Subtasks (${subtaskDone}/${subtasks.length})`
              : "Subtasks / checklist"
          }
          onClick={() => setSubtasksOpen((v) => !v)}
          className={`flex items-center gap-1 p-1 rounded ${
            subtasksOpen ||
            (subtasks.length > 0 && subtaskDone === subtasks.length)
              ? "text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-950"
              : "hover:bg-muted"
          }`}
        >
          <ListChecks className="h-4 w-4" />
          {/* The count only appeared once the checklist panel was opened, so a
              collapsed row gave no hint that subtasks existed or how far along
              they were -- the one place a progress signal is worth having. */}
          {subtasks.length > 0 && (
            <span
              className={`text-[10px] font-medium tabular-nums ${
                subtaskDone === subtasks.length
                  ? "text-emerald-600"
                  : "text-muted-foreground"
              }`}
            >
              {subtaskDone}/{subtasks.length}
            </span>
          )}
        </button>
        {(task.tags || []).slice(0, 3).map((tag) => (
          <TagChip key={tag} tag={tag} />
        ))}
        {task.priority && task.priority !== "medium" && (
          <PriorityChip priority={task.priority} completed={!!task.completed} />
        )}
        {task.scheduledAt && <DueLabel task={task} />}
        {task.remindAt && (
          <ReminderChip
            remindAt={task.remindAt}
            due={reminderDue}
            onDismiss={() => onDismissReminder(task)}
            onSnooze={(until) => onSnoozeReminder(task, until)}
          />
        )}
        {task.recurrence && task.recurrence !== "none" && (
          <RecurrenceLabel recurrence={task.recurrence} repeatUntil={task.repeatUntil} />
        )}
        <Dialog
          open={editOpen}
          onOpenChange={(open) => {
            if (open) setEditSession((session) => session + 1);
            setEditOpen(open);
          }}
        >
          <DialogTrigger asChild>
            <button aria-label={`Edit ${task.title}`} className="p-1 hover:bg-muted rounded">
              <PencilEdit02Icon className="h-4 w-4" />
            </button>
          </DialogTrigger>
          <EditTaskDialogContent
            key={editSession}
            task={task}
            onSaved={() => {
              // The refresh swaps in a new task object, but the dialog's form
              // state is initialized once at mount. Closing on success prevents
              // a second save from replaying the original snapshot.
              setEditOpen(false);
              onRefresh();
            }}
          />
        </Dialog>
        <Dialog
          open={templateOpen}
          onOpenChange={(open) => {
            if (open) setTemplateName(task.title.slice(0, 60));
            setTemplateOpen(open);
          }}
        >
          <DialogTrigger asChild>
            <button
              aria-label={`Save ${task.title} as template`}
              title="Save as reusable template"
              className="p-1 hover:bg-muted rounded"
            >
              <BookmarkPlus className="h-4 w-4" />
            </button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Save as a template</DialogTitle>
              <DialogDescription>
                Stores the title, list, tags, subtasks and repeat cadence. Due and
                reminder times are saved relative to today, so reuse always
                schedules a fresh copy.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-2">
              <label htmlFor={`template-name-${task.id}`} className="text-sm font-medium">
                Template name
              </label>
              <Input
                id={`template-name-${task.id}`}
                value={templateName}
                maxLength={60}
                onChange={(e) => setTemplateName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" || !templateName.trim()) return;
                  saveTaskTemplate(templateFromTask(task, templateName));
                  toast.success("Template saved — type tpl: in the command palette to use it");
                  setTemplateOpen(false);
                }}
              />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setTemplateOpen(false)}>
                Cancel
              </Button>
              <Button
                disabled={!templateName.trim()}
                onClick={() => {
                  saveTaskTemplate(templateFromTask(task, templateName));
                  toast.success("Template saved — type tpl: in the command palette to use it");
                  setTemplateOpen(false);
                }}
              >
                Save template
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        <Dialog open={reminderOpen} onOpenChange={setReminderOpen}>
          <DialogTrigger asChild>
            <button
              aria-label={
                task.remindAt
                  ? `Change reminder for ${task.title}`
                  : `Set reminder for ${task.title}`
              }
              title={task.remindAt ? "Change reminder" : "Set reminder"}
              onClick={() => {
                if (remindersSupported && Notification.permission === "default") {
                  // Ask on the first deliberate click, not on page load.
                  onEnableReminders();
                }
                // The task may have been edited since this row mounted; start
                // from its current reminder instead of the mount-time draft.
                setCustomReminder(toLocalDateTimeInput(task.remindAt));
                setReminderOpen(true);
              }}
              className={`p-1 rounded ${
                task.remindAt
                  ? "text-violet-600 hover:bg-violet-50 dark:hover:bg-violet-950"
                  : "hover:bg-muted"
              }`}
            >
              {reminderRinging ? (
                <BellRing className="h-4 w-4" />
              ) : (
                <Bell className="h-4 w-4" />
              )}
            </button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-[360px]">
            <DialogHeader>
              <DialogTitle>Reminder</DialogTitle>
              <DialogDescription>
                {task.scheduledAt
                  ? "Reminders notify you while TaskFlow is open. If browser alerts are off, they still appear above your task list."
                  : "Set a due date to use relative reminders, or pick a custom time."}
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-1">
              {REMINDER_PRESETS.filter(
                (p) => p.id !== "custom" && (p.id !== "at-time" || task.scheduledAt)
              ).map((preset) => (
                <button
                  key={preset.id}
                  onClick={() => applyReminderPreset(preset.id as ReminderPresetId)}
                  disabled={preset.id !== "none" && !task.scheduledAt && preset.minutes != null}
                  className="flex items-center justify-between rounded-md px-3 py-2 text-sm text-left hover:bg-muted disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <span>{preset.label}</span>
                  {task.remindAt && preset.id === "at-time" ? (
                    <span className="text-xs text-muted-foreground">
                      {reminderLabel(task.remindAt)}
                    </span>
                  ) : null}
                </button>
              ))}
              <div className="mt-2 flex items-center gap-2">
                <label
                  htmlFor={`reminder-custom-${task.id}`}
                  className="text-sm text-muted-foreground"
                >
                  Custom
                </label>
                <input
                  id={`reminder-custom-${task.id}`}
                  type="datetime-local"
                  value={customReminder}
                  onChange={(e) => setCustomReminder(e.target.value)}
                  className="flex-1 rounded-md border border-input bg-background px-2 py-1.5 text-sm"
                />
                <Button
                  type="button"
                  size="sm"
                  onClick={applyCustomReminder}
                  disabled={!customReminder}
                >
                  Set
                </Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>
        <button
          aria-label={`Duplicate ${task.title}`}
          title="Duplicate task"
          onClick={() => onDuplicate(task)}
          className="p-1 hover:bg-muted rounded"
        >
          <Copy className="h-4 w-4" />
        </button>
        <span className="mx-1 h-4 w-px bg-border" aria-hidden="true" />
        <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
          <DialogTrigger asChild>
            <button
              aria-label={`Delete ${task.title}`}
              className="p-1 text-red-600 hover:bg-red-50 dark:hover:bg-red-950 rounded"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-[420px]">
            <DialogHeader>
              <DialogTitle>Delete task?</DialogTitle>
              <DialogDescription>
                {isRecurring ? (
                  <>
                    &ldquo;{task.title}&rdquo; is part of a repeating series.
                    Move just this task to Trash, or stop the series and move
                    its upcoming occurrences too? Everything can be restored
                    later.
                  </>
                ) : (
                  <>
                    Are you sure you want to delete &ldquo;{task.title}&rdquo;?
                    It will be moved to Trash and can be restored later.
                  </>
                )}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter className="flex gap-2 sm:justify-end">
              <Button
                variant="outline"
                onClick={() => setConfirmDelete(false)}
              >
                Cancel
              </Button>
              {isRecurring ? (
                <>
                  <Button
                    variant="outline"
                    onClick={() => {
                      setConfirmDelete(false);
                      onDelete(task, false);
                    }}
                  >
                    This task
                  </Button>
                  <Button
                    variant="destructive"
                    onClick={() => {
                      setConfirmDelete(false);
                      onDelete(task, true);
                    }}
                  >
                    Delete series
                  </Button>
                </>
              ) : (
                <Button
                  variant="destructive"
                  onClick={() => {
                    setConfirmDelete(false);
                    onDelete(task);
                  }}
                >
                  Delete
                </Button>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </div>
    {task.notes && notesOpen && (
      <div className="ml-9 mb-1 border-l-2 border-sky-200 dark:border-sky-900 pl-3 text-sm text-muted-foreground whitespace-pre-wrap break-words">
        {task.notes}
      </div>
    )}
    {subtasksOpen && (
      <div className="ml-9 mb-1 border-l-2 border-emerald-200 dark:border-emerald-900 pl-3">
        <div className="flex items-center justify-between py-1">
          <span className="text-xs font-medium text-muted-foreground">
            Subtasks ({subtaskDone}/{subtasks.length})
          </span>
        </div>
        {subtasks.map((s) => (
          <div key={s.id} className="flex items-center gap-2 py-0.5 group/sub">
            <Checkbox
              checked={s.completed}
              disabled={busy}
              onCheckedChange={(v) => toggleSubtask(s.id, v === true)}
              aria-label={`Mark subtask "${s.text}" as ${s.completed ? "pending" : "done"}`}
            />
            <span
              className={`flex-1 text-sm min-w-0 break-words ${
                s.completed ? "line-through text-muted-foreground" : ""
              }`}
            >
              {s.text}
            </span>
            <button
              aria-label={`Remove subtask "${s.text}"`}
              title="Remove subtask"
              disabled={busy}
              onClick={() => removeSubtask(s.id)}
              className="rounded p-1 text-muted-foreground opacity-0 group-hover/sub:opacity-100 hover:bg-muted hover:text-red-600"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
        <div className="flex items-center gap-2 py-1">
          <Input
            value={newSubtask}
            onChange={(e) => setNewSubtask(e.target.value)}
            onKeyDown={addSubtaskKeyDown}
            disabled={busy}
            placeholder="Add a subtask and press Enter"
            maxLength={200}
            className="h-7 text-sm ring-inset"
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy || !newSubtask.trim()}
            onClick={addSubtask}
          >
            Add
          </Button>
        </div>
      </div>
    )}
    </>
  );
}

// --------------------------------------------------------------------------------------

function TagChip({ tag }: { tag: string }) {
  return (
    <span className="flex items-center gap-1 rounded-full border border-neutral-200 bg-neutral-100 px-2 py-0.5 text-xs text-neutral-600 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300">
      #{tag}
    </span>
  );
}

// --------------------------------------------------------------------------------------

function ReminderChip({
  remindAt,
  due,
  onDismiss,
  onSnooze,
}: {
  remindAt: string;
  due: boolean;
  onDismiss: () => void;
  onSnooze: (until: Date) => void;
}) {
  const when = new Date(remindAt);
  const title = isNaN(when.getTime())
    ? "Reminder"
    : `Reminds ${when.toLocaleString()}`;
  return (
    <span
      className={`flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs ${
        due
          ? "border-red-200 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300"
          : "border-violet-200 bg-violet-50 text-violet-700 dark:border-violet-900 dark:bg-violet-950/40 dark:text-violet-300"
      }`}
      title={title}
    >
      <Bell className="h-3 w-3" />
      {reminderLabel(remindAt)}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            aria-label="Snooze reminder"
            title="Snooze"
            onClick={(e) => e.stopPropagation()}
            className="rounded-full p-0.5 hover:bg-black/10 dark:hover:bg-white/10"
          >
            <Clock className="h-3 w-3" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-40"
          onClick={(e) => e.stopPropagation()}
        >
          <DropdownMenuLabel>Snooze reminder</DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onSelect={() => onSnooze(new Date(Date.now() + 10 * 60_000))}
          >
            10 minutes
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => onSnooze(new Date(Date.now() + 60 * 60_000))}
          >
            1 hour
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => {
              const tomorrow = resolveReminderAt("tomorrow");
              if (tomorrow) onSnooze(tomorrow);
            }}
          >
            Tomorrow morning
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <button
        aria-label="Dismiss reminder"
        onClick={(e) => {
          e.stopPropagation();
          onDismiss();
        }}
        className="rounded-full p-0.5 hover:bg-black/10 dark:hover:bg-white/10"
      >
        <X className="h-3 w-3" />
      </button>
    </span>
  );
}

// --------------------------------------------------------------------------------------

function PriorityChip({
  priority,
  completed,
}: {
  priority: NonNullable<Task["priority"]>;
  completed: boolean;
}) {
  const tone =
    priority === "high"
      ? "text-red-600 border-red-200 bg-red-50 dark:border-red-900 dark:bg-red-950/40"
      : priority === "low"
      ? "text-sky-600 border-sky-200 bg-sky-50 dark:border-sky-900 dark:bg-sky-950/40"
      : "text-amber-600 border-amber-200 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/40";

  return (
    <span
      className={`flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs capitalize ${
        completed ? "opacity-50" : ""
      } ${tone}`}
    >
      <Flag className="h-3 w-3" />
      {priority}
    </span>
  );
}

// --------------------------------------------------------------------------------------

function RecurrenceLabel({
  recurrence,
  repeatUntil,
}: {
  recurrence: Recurrence;
  repeatUntil?: string | null;
}) {
  const endLabel = repeatUntil ? deferLabel(repeatUntil) : "";
  return (
    <span
      className="flex items-center gap-1 rounded-full border border-violet-200 bg-violet-50 px-2 py-0.5 text-xs text-violet-700 dark:border-violet-900 dark:bg-violet-950/40 dark:text-violet-300"
      title={endLabel ? `Repeats ${recurrence} until ${endLabel}` : `Repeats ${recurrence}`}
    >
      <Repeat className="h-3 w-3" />
      {recurrence}
      {endLabel && <span className="opacity-70">· until {endLabel}</span>}
    </span>
  );
}

// --------------------------------------------------------------------------------------

function DueLabel({ task, neutral = false }: { task: Task; neutral?: boolean }) {
  const { scheduledAt, completed } = task;
  const due = dueDateOf({ scheduledAt });
  if (!due) return null;

  const today = new Date();
  let label: string;
  let tone: string;

  if (neutral) {
    // A trashed row is not actionable, so it must never wear the red "Overdue"
    // chip: the task is already dealt with, and resurrecting it does not make
    // it late. Show the plain date instead of a relative urgency label.
    label = dateFnsFormat(due);
    tone = "text-muted-foreground";
  } else if (isSameDay(due, today)) {
    label = "Today";
    tone = completed
      ? "text-muted-foreground"
      : "text-amber-600";
  } else if (!completed && isBefore(due, startOfDay(today))) {
    label = `Overdue`;
    tone = "text-red-600";
  } else {
    label = dateFnsFormat(due);
    tone = completed ? "text-muted-foreground" : "text-muted-foreground";
  }

  return (
    <span
      className={`flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs ${tone}`}
      title={due.toLocaleString()}
    >
      <CalendarDays className="h-3 w-3" />
      {label}
    </span>
  );
}

/**
 * "Deleted 2 hours ago" for a trashed row. `trashedAt` is written by the
 * server on a soft delete and by the optimistic local trash path, but rows
 * imported into the bin historically carry no stamp, so a missing or corrupt
 * value renders nothing rather than "Invalid Date".
 */
function TrashedAtLabel({ trashedAt }: { trashedAt?: string | null }) {
  if (!trashedAt) return null;
  const deleted = new Date(trashedAt);
  if (isNaN(deleted.getTime())) return null;
  // A clock-skewed stamp in the near future would otherwise read "Deleted in
  // 3 minutes"; measuring from now says "less than a minute ago" instead.
  const when = deleted.getTime() > Date.now() ? new Date() : deleted;
  return (
    <span
      className="flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs text-muted-foreground"
      title={deleted.toLocaleString()}
    >
      <Trash2 className="h-3 w-3" />
      Deleted {formatDistanceToNow(when, { addSuffix: true })}
    </span>
  );
}

function dateFnsFormat(date: Date): string {
  const today = startOfDay(new Date());
  // addDays is DST-safe; the old +24h arithmetic could skip/duplicate a day
  // across a daylight-saving boundary.
  if (isSameDay(date, addDays(today, 1))) return "Tomorrow";
  // deferLabel carries the year-elision rule (omitted only for the current
  // year). The row chip used its own formatter and always dropped the year, so
  // a task due Jan 2027 read "Jan 5" here and "Jan 5, 2027" in the defer toast
  // and the command palette for the very same date.
  return deferLabel(date);
}

// --------------------------------------------------------------------------------------

function TaskItemsSkeleton() {
  return (
    <section
      aria-label="Loading tasks"
      className="flex flex-col gap-4 p-4 border rounded-lg"
    >
      <Skeleton className="h-4 w-[250px]" />
      <Skeleton className="h-4 w-[200px]" />
      <Skeleton className="h-4 w-[250px]" />
      <Skeleton className="h-4 w-[200px]" />
      <Skeleton className="h-4 w-[250px]" />
    </section>
  );
}