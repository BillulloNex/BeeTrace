import * as Headless from "@headlessui/react";
import { CalendarIcon, CheckIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon } from "@heroicons/react/16/solid";
import clsx from "clsx";
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Button } from "../catalyst/button";
import { Field, Label } from "../catalyst/fieldset";
import { Input } from "../catalyst/input";
import { PRESETS, formatCustomRange, parseRange, presetFor, withRange, type PresetKey, type TimeRange } from "../range";

// ------------------------------------------------------------------ state (kept in the URL, see range.ts)

export interface RangeState extends TimeRange {
  setPreset: (key: PresetKey) => void;
  setCustom: (from: number, to: number) => void;
}

export function useRange(defaultKey: PresetKey = "7d"): RangeState {
  const [params, setParams] = useSearchParams();
  const range = parseRange(params, defaultKey, Date.now());
  const set = (next: PresetKey | { from: number; to: number }) => setParams((prev) => withRange(prev, next), { replace: true });
  return { ...range, setPreset: (key) => set(key), setCustom: (from, to) => set({ from, to }) };
}

// ------------------------------------------------------------------ picker

function Chip({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <span
      className={clsx(
        className,
        "inline-flex h-5 min-w-8 shrink-0 items-center justify-center rounded-md px-1.5 font-mono text-xs/5 font-medium",
        "bg-zinc-950/5 text-zinc-700 dark:bg-white/10 dark:text-zinc-200",
      )}
    >
      {children}
    </span>
  );
}

/** Langfuse-style time range button: presets plus a calendar for custom ranges. */
export function RangePicker({ range }: { range: RangeState }) {
  const preset = range.key === "custom" ? undefined : presetFor(range.key);
  const label = preset ? preset.label : formatCustomRange(range.from, range.to, Date.now());
  return (
    <Headless.Popover className="max-w-full">
      <Headless.PopoverButton as={Button} outline className="max-w-full" title={label}>
        {preset ? <Chip>{preset.key}</Chip> : <CalendarIcon data-slot="icon" />}
        <span className="truncate">{label}</span>
        <ChevronDownIcon data-slot="icon" />
      </Headless.PopoverButton>
      <Headless.PopoverPanel
        anchor="bottom end"
        transition
        className={clsx(
          "z-50 w-80 max-w-[calc(100vw-2rem)] rounded-xl p-1",
          "[--anchor-gap:--spacing(2)] [--anchor-padding:--spacing(4)]",
          "bg-white shadow-lg ring-1 ring-zinc-950/10 dark:bg-zinc-800 dark:ring-white/10 dark:ring-inset",
          "outline outline-transparent focus:outline-hidden",
          "transition data-closed:opacity-0 data-leave:duration-100 data-leave:ease-in",
        )}
      >
        {({ close }) => <PickerPanel range={range} close={() => close()} />}
      </Headless.PopoverPanel>
    </Headless.Popover>
  );
}

function PickerPanel({ range, close }: { range: RangeState; close: () => void }) {
  const [view, setView] = useState<"list" | "calendar">("list");
  if (view === "calendar") {
    return (
      <CalendarView
        range={range}
        onBack={() => setView("list")}
        onApply={(from, to) => {
          range.setCustom(from, to);
          close();
        }}
      />
    );
  }
  return (
    <PresetList
      current={range.key}
      onPick={(key) => {
        range.setPreset(key);
        close();
      }}
      onCalendar={() => setView("calendar")}
    />
  );
}

const ITEM = clsx(
  "group flex w-full items-center gap-3 rounded-lg px-3.5 py-2.5 text-left sm:px-3 sm:py-1.5",
  "text-base/6 text-zinc-950 sm:text-sm/6 dark:text-white",
  "hover:bg-zinc-950/5 focus:outline-hidden focus-visible:bg-blue-500 focus-visible:text-white dark:hover:bg-white/5",
);

function PresetList({
  current,
  onPick,
  onCalendar,
}: {
  current: TimeRange["key"];
  onPick: (key: PresetKey) => void;
  onCalendar: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // Arrow keys move between rows (Tab works too).
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const items = [...(ref.current?.querySelectorAll<HTMLButtonElement>("[data-range-item]") ?? [])];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    const n = items.length;
    const next = e.key === "Home" ? 0 : e.key === "End" ? n - 1 : (i + (e.key === "ArrowDown" ? 1 : -1) + n) % n;
    items[next]?.focus();
  };
  const chipFocus = "group-focus-visible:bg-white/20 group-focus-visible:text-white";
  return (
    <div ref={ref} onKeyDown={onKeyDown} aria-label="Time range">
      {PRESETS.map((p) => (
        <button
          key={p.key}
          type="button"
          data-range-item
          autoFocus={p.key === current}
          aria-current={p.key === current ? "true" : undefined}
          className={ITEM}
          onClick={() => onPick(p.key)}
        >
          <Chip className={chipFocus}>{p.key}</Chip>
          <span className="flex-1">{p.label}</span>
          {p.key === current ? <CheckIcon className="size-4 shrink-0 fill-current" /> : null}
        </button>
      ))}
      <div className="mx-3.5 my-1 h-px bg-zinc-950/5 sm:mx-3 dark:bg-white/10" />
      <button
        type="button"
        data-range-item
        autoFocus={current === "custom"}
        aria-current={current === "custom" ? "true" : undefined}
        className={ITEM}
        onClick={onCalendar}
      >
        <span className="inline-flex h-5 min-w-8 shrink-0 items-center justify-center">
          <CalendarIcon className="size-4 fill-zinc-500 group-focus-visible:fill-white dark:fill-zinc-400" />
        </span>
        <span className="flex-1">Select from calendar</span>
        {current === "custom" ? <CheckIcon className="size-4 shrink-0 fill-current" /> : null}
      </button>
    </div>
  );
}

// ------------------------------------------------------------------ calendar

const startOfDay = (ms: number | Date) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
};
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const sameDay = (a: Date | null, b: Date | null) => !!a && !!b && a.getTime() === b.getTime();
const pad = (n: number) => String(n).padStart(2, "0");
const timeOf = (ms: number) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
/** Local day + "HH:MM[:SS]" → epoch ms. */
const at = (day: Date, time: string) => {
  const [h = 0, m = 0, s = 0] = time.split(":").map((v) => Number(v) || 0);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m, s).getTime();
};

function timeZoneLabel(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const offset = new Intl.DateTimeFormat(undefined, { timeZoneName: "shortOffset" })
    .formatToParts(new Date())
    .find((p) => p.type === "timeZoneName")?.value;
  return offset ? `${zone} (${offset})` : zone;
}

function CalendarView({
  range,
  onBack,
  onApply,
}: {
  range: TimeRange;
  onBack: () => void;
  onApply: (from: number, to: number) => void;
}) {
  const today = startOfDay(Date.now());
  const [start, setStart] = useState<Date>(() => startOfDay(range.from));
  const [end, setEnd] = useState<Date | null>(() => startOfDay(range.to));
  const [startTime, setStartTime] = useState(() => timeOf(range.from));
  const [endTime, setEndTime] = useState(() => timeOf(range.to));
  const [hover, setHover] = useState<Date | null>(null);
  const [focus, setFocus] = useState<Date>(() => (startOfDay(range.to) > today ? today : startOfDay(range.to)));
  const [month, setMonth] = useState(() => new Date(focus.getFullYear(), focus.getMonth(), 1));
  const grid = useRef<HTMLDivElement>(null);
  // Focus the day under the roving tab stop on open and after keyboard moves.
  const moved = useRef(true);

  useEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    grid.current?.querySelector<HTMLButtonElement>(`[data-day="${focus.getTime()}"]`)?.focus();
  }, [focus]);

  const pick = (d: Date) => {
    if (end === null) {
      if (d < start) {
        setEnd(start);
        setStart(d);
      } else setEnd(d);
    } else {
      setStart(d);
      setEnd(null);
    }
    setFocus(d);
  };

  const goTo = (d: Date) => {
    const next = d > today ? today : d;
    moved.current = true;
    setFocus(next);
    if (next.getMonth() !== month.getMonth() || next.getFullYear() !== month.getFullYear()) {
      setMonth(new Date(next.getFullYear(), next.getMonth(), 1));
    }
  };

  const onGridKey = (e: React.KeyboardEvent) => {
    const steps: Record<string, () => Date> = {
      ArrowLeft: () => addDays(focus, -1),
      ArrowRight: () => addDays(focus, 1),
      ArrowUp: () => addDays(focus, -7),
      ArrowDown: () => addDays(focus, 7),
      Home: () => addDays(focus, -focus.getDay()),
      End: () => addDays(focus, 6 - focus.getDay()),
      PageUp: () => new Date(focus.getFullYear(), focus.getMonth() - 1, focus.getDate()),
      PageDown: () => new Date(focus.getFullYear(), focus.getMonth() + 1, focus.getDate()),
    };
    const step = steps[e.key];
    if (!step) return;
    e.preventDefault();
    goTo(step());
  };

  const shiftMonth = (n: number) => {
    const m = new Date(month.getFullYear(), month.getMonth() + n, 1);
    setMonth(m);
    // Keep the roving focus target inside the visible month.
    const last = new Date(m.getFullYear(), m.getMonth() + 1, 0);
    const f = new Date(m.getFullYear(), m.getMonth(), Math.min(focus.getDate(), last.getDate()));
    setFocus(f > today ? today : f);
  };

  const lead = month.getDay();
  const daysInMonth = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const cells: (Date | null)[] = [
    ...Array.from({ length: lead }, () => null),
    ...Array.from({ length: daysInMonth }, (_, i) => new Date(month.getFullYear(), month.getMonth(), i + 1)),
  ];
  while (cells.length % 7) cells.push(null);

  const rangeEnd = end ?? (hover && hover >= start ? hover : null);
  const weekdays = Array.from({ length: 7 }, (_, i) =>
    new Date(2026, 1, 1 + i).toLocaleDateString(undefined, { weekday: "short" }).slice(0, 2),
  );
  const atLatestMonth = month.getFullYear() === today.getFullYear() && month.getMonth() === today.getMonth();

  const from = at(start, startTime);
  const to = at(end ?? start, endTime);
  const invalid = !(from < to);

  return (
    <div className="p-2">
      <div className="flex items-center justify-between">
        <Button plain aria-label="Previous month" onClick={() => shiftMonth(-1)}>
          <ChevronLeftIcon />
        </Button>
        <div className="text-sm/6 font-medium text-zinc-950 dark:text-white" aria-live="polite">
          {month.toLocaleDateString(undefined, { month: "long", year: "numeric" })}
        </div>
        <Button plain aria-label="Next month" disabled={atLatestMonth} onClick={() => shiftMonth(1)}>
          <ChevronRightIcon />
        </Button>
      </div>

      <div className="mt-2 grid grid-cols-7 text-center text-xs/6 text-zinc-500 dark:text-zinc-400" aria-hidden="true">
        {weekdays.map((w) => (
          <div key={w}>{w}</div>
        ))}
      </div>
      <div ref={grid} className="grid grid-cols-7 gap-y-0.5" onKeyDown={onGridKey} onMouseLeave={() => setHover(null)}>
        {cells.map((d, i) => {
          if (!d) return <div key={`blank-${i}`} />;
          const disabled = d > today;
          const isStart = sameDay(d, start);
          const isEnd = sameDay(d, rangeEnd);
          const inside = !!rangeEnd && d > start && d < rangeEnd;
          return (
            <div
              key={d.getTime()}
              className={clsx(
                "flex justify-center",
                (inside || (isStart && rangeEnd && !isEnd) || (isEnd && !isStart)) && "bg-blue-500/10 dark:bg-blue-400/15",
                isStart && rangeEnd && !isEnd && "rounded-l-lg",
                isEnd && !isStart && "rounded-r-lg",
              )}
            >
              <button
                type="button"
                data-day={d.getTime()}
                tabIndex={sameDay(d, focus) ? 0 : -1}
                disabled={disabled}
                aria-pressed={isStart || isEnd}
                aria-label={d.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" })}
                onClick={() => pick(d)}
                onMouseEnter={() => setHover(d)}
                onFocus={() => setFocus(d)}
                className={clsx(
                  "relative size-9 rounded-lg text-sm/6 tabular-nums focus:outline-hidden focus-visible:ring-2 focus-visible:ring-blue-500",
                  isStart || isEnd
                    ? "bg-blue-500 font-medium text-white"
                    : disabled
                      ? "text-zinc-300 dark:text-zinc-600"
                      : "text-zinc-950 hover:bg-zinc-950/5 dark:text-white dark:hover:bg-white/10",
                  sameDay(d, today) && !(isStart || isEnd) && "font-semibold text-blue-600 dark:text-blue-400",
                )}
              >
                {d.getDate()}
              </button>
            </div>
          );
        })}
      </div>

      <div className="mt-4 grid grid-cols-2 gap-3">
        <Field>
          <Label>Start time</Label>
          <Input type="time" step={1} value={startTime} onChange={(e) => setStartTime(e.target.value)} />
        </Field>
        <Field>
          <Label>End time</Label>
          <Input type="time" step={1} value={endTime} onChange={(e) => setEndTime(e.target.value)} />
        </Field>
      </div>
      <p className="mt-2 text-xs/5 text-zinc-500 dark:text-zinc-400">
        {invalid ? (
          <span className="text-red-600 dark:text-red-400">The end must be after the start.</span>
        ) : (
          <>Local time: {timeZoneLabel()}</>
        )}
      </p>

      <div className="mt-3 flex justify-between gap-2">
        <Button plain onClick={onBack}>
          <ChevronLeftIcon />
          Presets
        </Button>
        <Button disabled={invalid} onClick={() => onApply(from, to)}>
          Apply
        </Button>
      </div>
    </div>
  );
}
