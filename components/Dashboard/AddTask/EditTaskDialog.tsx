import React, { useState } from "react";
import { SelectSingleEventHandler } from "react-day-picker";
import { Button } from "@/components/ui/button";
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { listNames } from "@/lib/Data";
import { useCustomLists } from "@/lib/customLists";
import { RECURRENCE_OPTIONS, type Recurrence } from "@/lib/recurrence";
import { normalizeTags } from "@/lib/tags";
import { dateValueOf } from "@/lib/dueGroups";
import { Task } from "@/types";
import { cn } from "@/lib/utils";
import { format } from "date-fns";
import axios from "axios";
import toast from "react-hot-toast";
import { Bell, Repeat } from "lucide-react";

import SearchList02Icon from "@/public/svg/icons/SearchList02Icon";
import Calendar02Icon from "@/public/svg/icons/Calendar02Icon";
import CalendarUpload01Icon from "@/public/svg/icons/CalendarUpload01Icon";

// `datetime-local` speaks local wall-clock time, not UTC, so the stored instant
// has to be shifted before it can be shown in an input.
function toLocalInputValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate()
  )}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Local calendar day only — re-picking the same day can change seconds. */
function dayKey(date?: Date): string {
  if (!date || isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

export function EditTaskDialogContent({
  task,
  onSaved,
}: {
  task: Task;
  onSaved?: () => void;
}) {
  const [title, setTitle] = useState(task.title);
  const [description, setDescription] = useState(task.description || "");
  const [notes, setNotes] = useState(task.notes || "");
  const [list, setList] = useState(task.list);
  const [priority, setPriority] = useState<string>(task.priority || "medium");
  const [recurrence, setRecurrence] = useState<Recurrence>(
    task.recurrence || "none"
  );
  const [tagsText, setTagsText] = useState((task.tags || []).join(", "));
  // Frozen at mount alongside the reminder so a save can tell "the user moved
  // the due date" from "the user opened the dialog and edited an unrelated
  // field". A clamped occurrence (Feb 28 for a Jan 31 series) must keep its
  // original anchor when only the notes change.
  const [initialDate] = useState<Date | undefined>(() => {
    // An imported date-only value means the user's calendar day, not UTC
    // midnight. Parsing it raw made the picker (and the next save) move a
    // Dec 1 task to Nov 30 west of Greenwich.
    return dateValueOf(task.scheduledAt ?? task.date) ?? undefined;
  });
  const [selectedDate, setSelectedDate] = useState<Date | undefined>(initialDate);
  // Frozen at mount so the save can tell "user edited the reminder" from
  // "user opened the dialog and hit save".
  const [initialRemindAt] = useState(() => {
    const d = dateValueOf(task.remindAt);
    // datetime-local needs a local, second-precision value.
    return d ? toLocalInputValue(d) : "";
  });
  const [remindAt, setRemindAt] = useState(initialRemindAt);
  // End of the repeat series, as a local YYYY-MM-DD value for <input type="date">.
  const [repeatUntil, setRepeatUntil] = useState(() => {
    const d = dateValueOf(task.repeatUntil);
    if (!d) return "";
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  });
  const [isSaving, setIsSaving] = useState(false);
  const customLists = useCustomLists();
  const listOptions = Array.from(
    new Set([list, ...listNames.map((item) => item.name), ...customLists])
  );

  const handleDateSelected: SelectSingleEventHandler = (date) => {
    if (date instanceof Date && !isNaN(date.getTime())) {
      // The calendar chooses a DAY, but `selectedDate` carries a time-of-day
      // and handleSave sends the whole instant. Replacing it outright dropped a
      // 09:00 due time to midnight, which then re-anchored a lead-time reminder
      // (the server preserves the reminder's distance from the due instant), so
      // re-picking the same day while renaming could silently move the
      // reminder. Keep the time the task already had; when there was no date,
      // the calendar's midnight is the only sensible default.
      if (selectedDate) {
        const kept = new Date(date);
        kept.setHours(selectedDate.getHours(), selectedDate.getMinutes(), 0, 0);
        setSelectedDate(kept);
        return;
      }
      setSelectedDate(date);
    }
  };

  const handleSave = async () => {
    if (!title.trim()) {
      toast.error("Title is required");
      return;
    }
    // A reminder that already passed fires on the next 30s poll, re-raising a
    // notification the user has seen. The inline add form, the row presets and
    // the custom-time picker all reject it; this raw datetime-local field did
    // not. Checked before the request so the user gets the reason inline, and
    // enforced again server-side in case the client guard is bypassed.
    //
    // Only when the field was actually edited: a reminder that already fired
    // still sits in the dialog, so guarding it unconditionally blocked saving
    // any unrelated change ("Reminder must be in the future") on a task whose
    // reminder had gone off. An untouched past value is never sent anyway.
    if (
      remindAt !== initialRemindAt &&
      remindAt &&
      new Date(remindAt).getTime() <= Date.now()
    ) {
      toast.error("Reminder must be in the future");
      return;
    }
    // Only an actual day change re-anchors a monthly series. A clamped
    // occurrence displays Feb 28 while the stored anchor is still the 31st;
    // deriving the anchor from that display on every save silently drifted
    // "pay rent on the 31st" to the 28th after an unrelated notes edit.
    const dueDateChanged = dayKey(selectedDate) !== dayKey(initialDate);
    const monthlyDayPayload =
      recurrence === "monthly" && selectedDate
        ? dueDateChanged
          ? selectedDate.getDate()
          : task.monthlyDay ?? selectedDate.getDate()
        : undefined;
    setIsSaving(true);
    try {
      await axios.put(`/api/task/${task.id}`, {
        taskTitle: title,
        description,
        notes,
        list,
        priority,
        dueDate: selectedDate ? selectedDate.toISOString() : null,
        recurrence,
        // Always sent: switching recurrence off clears the end date (the API
        // strips it for a non-repeating task anyway), and leaving it out on a
        // recurrence edit would keep a stale end date on the series. Parsed as
        // local end-of-day, matching how the date picker is read.
        repeatUntil:
          recurrence !== "none" && repeatUntil
            ? new Date(`${repeatUntil}T23:59:59.999`).toISOString()
            : null,
        tags: normalizeTags(tagsText),
        monthlyDay: monthlyDayPayload,
        // Absent key = "leave the reminder alone"; only send it when the field
        // was actually edited, so opening the dialog can't clear a reminder.
        ...(remindAt !== initialRemindAt
          ? {
              remindAt: remindAt
                ? new Date(remindAt).toISOString()
                : null,
            }
          : {}),
      });
      toast.success("Task updated successfully");
      onSaved?.();
    } catch (error: any) {
      toast.error(error?.response?.data?.message || "Failed to update task");
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <DialogContent className="sm:max-w-[425px]">
      <DialogHeader>
        <DialogTitle>Edit task</DialogTitle>
        <DialogDescription>Make changes to your tasks here.</DialogDescription>
      </DialogHeader>
      <div className="grid gap-4 py-4">
        <div className="items-center gap-4">
          <Label htmlFor="title" className="pl-1 text-right">
            Title
          </Label>
          <Input
            id="title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={120}
            className="ring-inset"
          />
        </div>

        <div className="items-center gap-4">
          <Label htmlFor="description" className="pl-1 text-right">
            Description
          </Label>
          <Input
            id="description"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={100}
            className="line-clamp-3 ring-inset"
          />
        </div>

        <div className="items-center gap-4">
          <Label htmlFor="notes" className="pl-1 text-right">
            Notes
          </Label>
          <Textarea
            id="notes"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            maxLength={4000}
            placeholder="Optional — add context, links, or a checklist"
            className="mt-1 resize-none"
          />
        </div>

        <div className="items-center gap-4">
          <Label htmlFor="tags" className="pl-1 text-right">
            Tags
          </Label>
          <Input
            id="tags"
            value={tagsText}
            onChange={(e) => setTagsText(e.target.value)}
            placeholder="Comma separated, max 5"
            maxLength={100}
            className="ring-inset"
          />
        </div>

        <div className="flex items-center gap-4">
          <div className="flex justify-center items-center gap-1">
            <SearchList02Icon />
            <Label htmlFor="list" className="text-right">
              List
            </Label>
          </div>
          <Select value={list} onValueChange={setList}>
            <SelectTrigger className="ring-inset min-w-[150px]">
              <SelectValue placeholder={task.list} />
            </SelectTrigger>
            <SelectContent>
              {listOptions.map((name) => (
                <SelectItem key={name} value={name} className="capitalize">
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="flex items-center gap-4">
          <div className="flex justify-center items-center gap-1">
            <SearchList02Icon />
            <Label htmlFor="priority" className="text-right">
              Priority
            </Label>
          </div>
          <Select value={priority} onValueChange={setPriority}>
            <SelectTrigger className="ring-inset min-w-[150px]">
              <SelectValue placeholder="Medium" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="low" className="capitalize">
                Low
              </SelectItem>
              <SelectItem value="medium" className="capitalize">
                Medium
              </SelectItem>
              <SelectItem value="high" className="capitalize">
                High
              </SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="flex items-center gap-4">
          <div className="flex justify-center items-center gap-1">
            <Repeat />
            <Label htmlFor="recurrence" className="text-right">
              Repeat
            </Label>
          </div>
          <Select value={recurrence} onValueChange={(v) => setRecurrence(v as Recurrence)}>
            <SelectTrigger className="ring-inset min-w-[150px]">
              <SelectValue placeholder="Does not repeat" />
            </SelectTrigger>
            <SelectContent>
              {RECURRENCE_OPTIONS.map((opt) => (
                <SelectItem key={opt.value} value={opt.value} className="capitalize">
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {recurrence !== "none" && (
          <div className="flex items-center gap-4">
            <div className="flex justify-center items-center gap-1">
              <Repeat />
              <Label htmlFor="repeat-until" className="text-right">
                Until
              </Label>
            </div>
            <Input
              id="repeat-until"
              type="date"
              value={repeatUntil}
              onChange={(e) => setRepeatUntil(e.target.value)}
              className="min-w-[150px]"
              aria-label="Repeat until date (leave empty for no end)"
            />
            {repeatUntil && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => setRepeatUntil("")}
              >
                No end
              </Button>
            )}
          </div>
        )}

        <div className="flex items-center gap-4">
          <div className="flex justify-center items-center gap-1">
            <Calendar02Icon />
            <Label htmlFor="date" className="text-right">
              Date
            </Label>
          </div>
          <Popover>
            <PopoverTrigger asChild>
              <Button
                variant="outline"
                className={cn(
                  "min-w-[150px] pl-3 text-left font-normal text-muted-foreground"
                )}
              >
                {selectedDate ? format(selectedDate, "PPP") : "Select date"}
                <CalendarUpload01Icon className="ml-2 h-4 w-4 opacity-50" />
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-auto" align="start">
              <Calendar
                mode="single"
                selected={selectedDate}
                onSelect={handleDateSelected}
                initialFocus
              />
              {selectedDate && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="mt-2 w-full"
                  onClick={() => setSelectedDate(undefined)}
                >
                  Clear date
                </Button>
              )}
            </PopoverContent>
          </Popover>
        </div>

        <div className="flex items-center gap-4">
          <div className="flex justify-center items-center gap-1">
            <Bell className="h-4 w-4" />
            <Label htmlFor="remindAt" className="text-right">
              Reminder
            </Label>
          </div>
          <Input
            id="remindAt"
            type="datetime-local"
            value={remindAt}
            onChange={(e) => setRemindAt(e.target.value)}
            className="min-w-[200px]"
          />
          {remindAt && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setRemindAt("")}
            >
              Clear
            </Button>
          )}
        </div>
      </div>

      <DialogFooter>
        <Button type="button" onClick={handleSave} disabled={isSaving}>
          {isSaving ? "Saving..." : "Save changes"}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
