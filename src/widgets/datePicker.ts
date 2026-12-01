import { signal } from "../core/signals/signal";
import { domBinding } from "../reactivity/domBinding";
import { claimWidgetKey, isWidgetKeyEvent } from "./keyOwnership";

const boundDatePickers = new WeakMap<HTMLElement, () => void>();

export interface DatePickerOptions {
  initialDate?: Date;
  minDate?: Date;
  maxDate?: Date;
}

export function datePicker(options?: DatePickerOptions): {
  selectedDate: () => Date | null;
  select: (date: Date) => void;
  viewDate: () => Date;
  setViewDate: (date: Date) => void;
  nextMonth: () => void;
  prevMonth: () => void;
  nextYear: () => void;
  prevYear: () => void;
  daysInMonth: () => Array<{
    date: Date;
    isCurrentMonth: boolean;
    isToday: boolean;
    isSelected: boolean;
    isDisabled: boolean;
  }>;
  isDateDisabled: (date: Date) => boolean;
  isSelected: (date: Date) => boolean;
  /** WAI-ARIA Date Picker dialog grid wiring: `role=grid`, arrow nav,
   *  PageUp/Down (month), Shift+PageUp/Down (year), Home/End. */
  bind: (els: { grid: HTMLElement; cell: (date: Date) => HTMLElement | null }) => () => void;
} {
  const minDate = options?.minDate;
  const maxDate = options?.maxDate;
  const initialDate = options?.initialDate ?? null;

  const [selectedDate, setSelectedDate] = signal<Date | null>(initialDate);
  const [viewDate, setViewDate] = signal<Date>(initialDate ?? new Date());

  function isDateDisabled(date: Date): boolean {
    const d = stripTime(date);
    if (minDate && d < stripTime(minDate)) return true;
    if (maxDate && d > stripTime(maxDate)) return true;
    return false;
  }

  function stripTime(d: Date): Date {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
  }

  function sameDay(a: Date, b: Date): boolean {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }

  function select(date: Date): void {
    if (!isDateDisabled(date)) {
      setSelectedDate(date);
    }
  }

  // Use day=1 anchor before shifting month/year so .setMonth/.setFullYear
  // never overflow into the following month (e.g. Jan 31 → Feb → Mar 3).
  function shiftMonth(prev: Date, delta: number): Date {
    return new Date(prev.getFullYear(), prev.getMonth() + delta, 1);
  }

  function nextMonth(): void {
    setViewDate((prev) => shiftMonth(prev, 1));
  }

  function prevMonth(): void {
    setViewDate((prev) => shiftMonth(prev, -1));
  }

  function nextYear(): void {
    setViewDate((prev) => new Date(prev.getFullYear() + 1, prev.getMonth(), 1));
  }

  function prevYear(): void {
    setViewDate((prev) => new Date(prev.getFullYear() - 1, prev.getMonth(), 1));
  }

  // A plain reactive getter, not a `derived`: a derived subscribes to its
  // sources for as long as it lives and must be disposed, but nothing owns this
  // controller to dispose it, so every mount/unmount cycle left one behind.
  // Read in a tracked scope it subscribes the READER to `viewDate` and
  // `selectedDate`, and that edge goes away with the reader. It also reads
  // "today" afresh on every call instead of when the view last changed.
  const daysInMonth = () => {
    const vd = viewDate();
    const year = vd.getFullYear();
    const month = vd.getMonth();
    const today = new Date();
    const selected = selectedDate();

    // First day of the month
    const firstDay = new Date(year, month, 1);
    // Day of week for first day (0 = Sunday)
    const startDow = firstDay.getDay();

    // Last day of the month
    const lastDay = new Date(year, month + 1, 0);
    const totalDaysInMonth = lastDay.getDate();

    const days: Array<{
      date: Date;
      isCurrentMonth: boolean;
      isToday: boolean;
      isSelected: boolean;
      isDisabled: boolean;
    }> = [];

    // Fill leading days from previous month
    for (let i = startDow - 1; i >= 0; i--) {
      const date = new Date(year, month, -i);
      days.push({
        date,
        isCurrentMonth: false,
        isToday: sameDay(date, today),
        isSelected: selected !== null && sameDay(date, selected),
        isDisabled: isDateDisabled(date),
      });
    }

    // Fill current month days
    for (let d = 1; d <= totalDaysInMonth; d++) {
      const date = new Date(year, month, d);
      days.push({
        date,
        isCurrentMonth: true,
        isToday: sameDay(date, today),
        isSelected: selected !== null && sameDay(date, selected),
        isDisabled: isDateDisabled(date),
      });
    }

    // Fill trailing days to complete the last week (rows of 7)
    const remaining = days.length % 7;
    if (remaining > 0) {
      const trailingCount = 7 - remaining;
      for (let i = 1; i <= trailingCount; i++) {
        const date = new Date(year, month + 1, i);
        days.push({
          date,
          isCurrentMonth: false,
          isToday: sameDay(date, today),
          isSelected: selected !== null && sameDay(date, selected),
          isDisabled: isDateDisabled(date),
        });
      }
    }

    return days;
  };

  /** Check if a specific date is selected (reactive — safe inside each/map) */
  function isSelected(date: Date): boolean {
    const sel = selectedDate();
    return sel !== null && sameDay(date, sel);
  }

  return {
    selectedDate,
    select,
    viewDate,
    setViewDate,
    nextMonth,
    prevMonth,
    nextYear,
    prevYear,
    daysInMonth,
    isDateDisabled,
    /** Reactive check — use inside class bindings for per-day reactivity */
    isSelected,
    bind,
  };

  function bind(els: { grid: HTMLElement; cell: (date: Date) => HTMLElement | null }): () => void {
    const existing = boundDatePickers.get(els.grid);
    if (existing) return existing;

    // Capture the attributes bind() mutates so teardown can restore them.
    const prevGridRole = els.grid.getAttribute("role");
    const prevGridTabIndex = els.grid.getAttribute("tabindex");
    const prevGridLabel = els.grid.getAttribute("aria-label");

    els.grid.setAttribute("role", "grid");
    if (els.grid.tabIndex < 0) els.grid.tabIndex = 0;

    // Set when a keyboard navigation moves the view date, so the binding can move
    // real focus to the newly-current cell (not just the roving tabindex).
    let pendingFocus = false;

    // Original state of every cell this binding has written to, captured on
    // first touch. Cells no longer displayed are restored as soon as they leave
    // (month navigation), and teardown restores the rest — previously cells kept
    // role="gridcell", the picker's ARIA state and a roving tabindex forever.
    interface CellSnapshot {
      role: string | null;
      selected: string | null;
      disabled: string | null;
      tabindex: string | null;
    }
    const touchedCells = new Map<HTMLElement, CellSnapshot>();
    const restoreAttr = (el: HTMLElement, name: string, value: string | null) => {
      if (value === null) el.removeAttribute(name);
      else el.setAttribute(name, value);
    };
    const restoreCell = (cell: HTMLElement, snap: CellSnapshot) => {
      restoreAttr(cell, "role", snap.role);
      restoreAttr(cell, "aria-selected", snap.selected);
      restoreAttr(cell, "aria-disabled", snap.disabled);
      restoreAttr(cell, "tabindex", snap.tabindex);
    };

    const fxTeardown = domBinding(() => {
      const sel = selectedDate();
      const view = viewDate();
      const days = daysInMonth();
      // Give the grid an accessible name reflecting the month on display.
      els.grid.setAttribute("aria-label", view.toLocaleDateString(undefined, { month: "long", year: "numeric" }));
      let viewCell: HTMLElement | null = null;
      const displayed = new Set<HTMLElement>();
      for (const d of days) {
        const cell = els.cell(d.date);
        if (!cell) continue;
        displayed.add(cell);
        if (!touchedCells.has(cell)) {
          touchedCells.set(cell, {
            role: cell.getAttribute("role"),
            selected: cell.getAttribute("aria-selected"),
            disabled: cell.getAttribute("aria-disabled"),
            tabindex: cell.getAttribute("tabindex"),
          });
        }
        cell.setAttribute("role", "gridcell");
        cell.setAttribute("aria-selected", sel && isSameCalendarDay(sel, d.date) ? "true" : "false");
        if (d.isDisabled) cell.setAttribute("aria-disabled", "true");
        else cell.removeAttribute("aria-disabled");
        // Roving tabindex on focused-day (view date) cell.
        const isView = isSameCalendarDay(view, d.date);
        cell.tabIndex = isView ? 0 : -1;
        if (isView) viewCell = cell;
      }
      for (const [cell, snap] of touchedCells) {
        if (!displayed.has(cell)) {
          restoreCell(cell, snap);
          touchedCells.delete(cell);
        }
      }
      // After a keyboard move, follow the roving tabindex with real focus so
      // screen-reader / keyboard users land on the day they navigated to.
      if (pendingFocus && viewCell && typeof viewCell.focus === "function") {
        pendingFocus = false;
        viewCell.focus();
      }
    }, els.grid);

    function isSameCalendarDay(a: Date, b: Date): boolean {
      return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    }

    function shiftDays(delta: number): void {
      setViewDate((prev) => new Date(prev.getFullYear(), prev.getMonth(), prev.getDate() + delta));
    }

    const onKey = (e: KeyboardEvent) => {
      if (isWidgetKeyEvent(e)) return;
      if (
        e.key === "ArrowLeft" ||
        e.key === "ArrowRight" ||
        e.key === "ArrowUp" ||
        e.key === "ArrowDown" ||
        e.key === "Home" ||
        e.key === "End" ||
        e.key === "PageUp" ||
        e.key === "PageDown"
      ) {
        pendingFocus = true;
      }
      switch (e.key) {
        case "ArrowLeft":
          e.preventDefault();
          claimWidgetKey(e, "datePicker");
          shiftDays(-1);
          break;
        case "ArrowRight":
          e.preventDefault();
          claimWidgetKey(e, "datePicker");
          shiftDays(1);
          break;
        case "ArrowUp":
          e.preventDefault();
          claimWidgetKey(e, "datePicker");
          shiftDays(-7);
          break;
        case "ArrowDown":
          e.preventDefault();
          claimWidgetKey(e, "datePicker");
          shiftDays(7);
          break;
        case "Home":
          e.preventDefault();
          claimWidgetKey(e, "datePicker");
          setViewDate((p) => new Date(p.getFullYear(), p.getMonth(), p.getDate() - p.getDay()));
          break;
        case "End": {
          e.preventDefault();
          claimWidgetKey(e, "datePicker");
          setViewDate((p) => new Date(p.getFullYear(), p.getMonth(), p.getDate() + (6 - p.getDay())));
          break;
        }
        case "PageUp":
          e.preventDefault();
          claimWidgetKey(e, "datePicker");
          if (e.shiftKey) prevYear();
          else prevMonth();
          break;
        case "PageDown":
          e.preventDefault();
          claimWidgetKey(e, "datePicker");
          if (e.shiftKey) nextYear();
          else nextMonth();
          break;
        case "Enter":
        case " ":
          e.preventDefault();
          claimWidgetKey(e, "datePicker");
          select(viewDate());
          break;
      }
    };
    els.grid.addEventListener("keydown", onKey);

    // Idempotent, like Accordion/Tabs: a second call — possibly after the
    // element was bound again — must neither restore attributes over the new
    // binding nor drop its registration.
    let tornDown = false;
    const teardown = () => {
      if (tornDown) return;
      tornDown = true;
      if (boundDatePickers.get(els.grid) === teardown) boundDatePickers.delete(els.grid);
      fxTeardown();
      els.grid.removeEventListener("keydown", onKey);
      // Restore the grid attributes bind() mutated so the element can be
      // re-bound or reused cleanly (mirrors Accordion/Tabs/Popover).
      if (prevGridRole === null) els.grid.removeAttribute("role");
      else els.grid.setAttribute("role", prevGridRole);
      if (prevGridTabIndex === null) els.grid.removeAttribute("tabindex");
      else els.grid.setAttribute("tabindex", prevGridTabIndex);
      if (prevGridLabel === null) els.grid.removeAttribute("aria-label");
      else els.grid.setAttribute("aria-label", prevGridLabel);
      for (const [cell, snap] of touchedCells) restoreCell(cell, snap);
      touchedCells.clear();
    };
    boundDatePickers.set(els.grid, teardown);
    return teardown;
  }
}
