import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { Calendar as CalendarIcon, ChevronDown, ChevronUp } from 'lucide-react';
import {
  addDaysToIso,
  addMonthsToIso,
  parseIsoDay,
  todayIsoDay,
} from '../lib/date';
import type { ResolvedLocale } from '../lib/i18n';
import {
  CalendarMonthGrid,
  computeFixedPopoverPosition,
  type CalendarMonthGridProps,
  type CalendarPickerMode,
} from './CalendarMonthGrid';

export {
  CalendarMonthGrid,
  computeFixedPopoverPosition,
  type CalendarMonthGridProps,
  type CalendarPickerMode,
};

const POPOVER_WIDTH = 248;
const POPOVER_EST_HEIGHT = 252;

export interface DatePickerProps {
  value: string;
  onChange: (nextIso: string) => void;
  role?: 'single' | 'rangeStart' | 'rangeEnd';
  rangeStart?: string;
  rangeEnd?: string;
  invalid?: boolean;
  disabled?: boolean;
  locale: ResolvedLocale;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
  ariaLabel: string;
  open?: boolean;
  onOpenChange?: (next: boolean) => void;
  testId?: string;
}


export function DatePicker({
  value,
  onChange,
  role = 'single',
  rangeStart,
  rangeEnd,
  invalid = false,
  disabled = false,
  locale,
  t,
  ariaLabel,
  open: controlledOpen,
  onOpenChange,
  testId,
}: DatePickerProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isControlled = controlledOpen !== undefined;
  const isOpen = isControlled ? controlledOpen : uncontrolledOpen;

  const setOpen = useCallback(
    (next: boolean) => {
      if (disabled && next) return;
      if (!isControlled) {
        setUncontrolledOpen(next);
      }
      onOpenChange?.(next);
    },
    [disabled, isControlled, onOpenChange],
  );

  const rootRef = useRef<HTMLDivElement>(null);
  const mainBtnRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);

  const valueRef = useRef(value);
  valueRef.current = value;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const repeatDelayRef = useRef<number | null>(null);
  const repeatIntervalRef = useRef<number | null>(null);

  const clearRepeatTimers = useCallback(() => {
    if (repeatDelayRef.current !== null) {
      window.clearTimeout(repeatDelayRef.current);
      repeatDelayRef.current = null;
    }
    if (repeatIntervalRef.current !== null) {
      window.clearInterval(repeatIntervalRef.current);
      repeatIntervalRef.current = null;
    }
  }, []);

  useEffect(() => clearRepeatTimers, [clearRepeatTimers]);

  useEffect(() => {
    if (disabled) {
      clearRepeatTimers();
      setOpen(false);
    }
  }, [clearRepeatTimers, disabled, setOpen]);

  const parsedValue = useMemo(() => parseIsoDay(value) ?? new Date(), [value]);
  const [viewYM, setViewYM] = useState<{ year: number; month0: number }>(() => ({
    year: parsedValue.getFullYear(),
    month0: parsedValue.getMonth(),
  }));
  const { year: viewYear, month0: viewMonth0 } = viewYM;
  const [focusedIso, setFocusedIso] = useState(value);
  const [pickerMode, setPickerMode] = useState<CalendarPickerMode>('days');
  const pickerModeRef = useRef<CalendarPickerMode>(pickerMode);
  pickerModeRef.current = pickerMode;
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });

  useEffect(() => {
    if (isOpen) {
      const dt = parseIsoDay(value) ?? new Date();
      setViewYM({ year: dt.getFullYear(), month0: dt.getMonth() });
      setFocusedIso(value || todayIsoDay());
      setPickerMode('days');
    }
  }, [isOpen, value]);

  const updatePopoverPosition = useCallback(() => {
    const anchor = rootRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const popHeight = popoverRef.current?.offsetHeight || POPOVER_EST_HEIGHT;
    setPopoverPos(computeFixedPopoverPosition(rect, POPOVER_WIDTH, popHeight, 'left'));
  }, []);

  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePopoverPosition();
  }, [isOpen, updatePopoverPosition, viewYear, viewMonth0]);

  useEffect(() => {
    if (!isOpen) return;
    const raf = window.requestAnimationFrame(() => {
      updatePopoverPosition();
      gridRef.current?.focus({ preventScroll: true });
    });
    const onResizeOrScroll = () => updatePopoverPosition();
    const onOutsidePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (rootRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (pickerModeRef.current === 'years') {
          setPickerMode('months');
        } else if (pickerModeRef.current === 'months') {
          setPickerMode('days');
        } else {
          setOpen(false);
          mainBtnRef.current?.focus();
        }
      }
    };
    window.addEventListener('resize', onResizeOrScroll);
    window.addEventListener('scroll', onResizeOrScroll, true);
    document.addEventListener('pointerdown', onOutsidePointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', onResizeOrScroll);
      window.removeEventListener('scroll', onResizeOrScroll, true);
      document.removeEventListener('pointerdown', onOutsidePointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [isOpen, setOpen, updatePopoverPosition]);

  const stepByDirection = useCallback(
    (dir: 1 | -1, modifiers?: { altKey?: boolean; shiftKey?: boolean }) => {
      if (disabled) return;
      const cur = valueRef.current;
      const next = modifiers?.altKey
        ? addMonthsToIso(cur, dir)
        : addDaysToIso(cur, modifiers?.shiftKey ? dir * 7 : dir);
      onChangeRef.current(next);
    },
    [disabled],
  );

  const handleStepPointerDown = (dir: 1 | -1) => (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (disabled || e.button !== 0) return;
    e.preventDefault();
    const mods = { altKey: e.altKey, shiftKey: e.shiftKey };
    stepByDirection(dir, mods);
    clearRepeatTimers();
    repeatDelayRef.current = window.setTimeout(() => {
      repeatIntervalRef.current = window.setInterval(() => {
        stepByDirection(dir, mods);
      }, 95);
    }, 380);
  };

  const handleMainKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      stepByDirection(1, { altKey: e.altKey, shiftKey: e.shiftKey });
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      stepByDirection(-1, { altKey: e.altKey, shiftKey: e.shiftKey });
    } else if (e.key === 'Escape' && isOpen) {
      e.preventDefault();
      setOpen(false);
    }
  };

  const stepMonth = useCallback((delta: number) => {
    setViewYM((prev) => {
      const nextDate = new Date(prev.year, prev.month0 + delta, 1, 12, 0, 0, 0);
      return { year: nextDate.getFullYear(), month0: nextDate.getMonth() };
    });
  }, []);

  const pickDate = useCallback(
    (iso: string) => {
      onChangeRef.current(iso);
      setOpen(false);
      mainBtnRef.current?.focus();
    },
    [setOpen],
  );

  const handleFocusedIsoChange = useCallback((nextIso: string) => {
    setFocusedIso(nextIso);
    const nextDate = parseIsoDay(nextIso);
    if (nextDate) {
      setViewYM((prev) =>
        nextDate.getFullYear() !== prev.year || nextDate.getMonth() !== prev.month0
          ? { year: nextDate.getFullYear(), month0: nextDate.getMonth() }
          : prev,
      );
    }
  }, []);

  const pairedIso = useMemo(() => {
    if (role === 'rangeStart') return rangeEnd;
    if (role === 'rangeEnd') return rangeStart;
    return undefined;
  }, [rangeEnd, rangeStart, role]);

  const selectedIsos = useMemo(() => (value ? [value] : []), [value]);

  const rootClassName = [
    'gb-datepicker',
    isOpen ? 'is-open' : '',
    invalid ? 'is-invalid' : '',
    disabled ? 'is-disabled' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div ref={rootRef} className={rootClassName} data-testid={testId}>
      <button
        ref={mainBtnRef}
        type="button"
        className="gb-datepicker-main"
        disabled={disabled}
        aria-label={`${ariaLabel}: ${value}`}
        aria-description={t('usage.custom.open_calendar')}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        onClick={() => setOpen(!isOpen)}
        onKeyDown={handleMainKeyDown}
      >
        <CalendarIcon size={12} strokeWidth={1.9} className="gb-datepicker-icon" aria-hidden="true" />
        <span className="gb-datepicker-text tabular">{value || '----/--/--'}</span>
      </button>

      <div className="gb-datepicker-stepper" aria-hidden={disabled}>
        <button
          type="button"
          className="gb-datepicker-step-btn"
          tabIndex={-1}
          disabled={disabled}
          aria-label={`${ariaLabel} · ${t('usage.custom.step_up')}`}
          onPointerDown={handleStepPointerDown(1)}
          onPointerUp={clearRepeatTimers}
          onPointerLeave={clearRepeatTimers}
          onPointerCancel={clearRepeatTimers}
        >
          <svg width="9" height="5.5" viewBox="0 0 9 5.5" fill="none" aria-hidden="true">
            <path
              d="M1.6 4.15L4.5 1.35L7.4 4.15"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
        <div className="gb-datepicker-step-sep" aria-hidden="true" />
        <button
          type="button"
          className="gb-datepicker-step-btn"
          tabIndex={-1}
          disabled={disabled}
          aria-label={`${ariaLabel} · ${t('usage.custom.step_down')}`}
          onPointerDown={handleStepPointerDown(-1)}
          onPointerUp={clearRepeatTimers}
          onPointerLeave={clearRepeatTimers}
          onPointerCancel={clearRepeatTimers}
        >
          <svg width="9" height="5.5" viewBox="0 0 9 5.5" fill="none" aria-hidden="true">
            <path
              d="M1.6 1.35L4.5 4.15L7.4 1.35"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      </div>

      {isOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            className="gb-calendar-popover"
            role="dialog"
            aria-label={ariaLabel}
            style={{ top: popoverPos.top, left: popoverPos.left }}
          >
            <CalendarMonthGrid
              viewYear={viewYear}
              viewMonth0={viewMonth0}
              onStepMonth={stepMonth}
              onJumpMonth={(y, m0) => setViewYM({ year: y, month0: m0 })}
              onTodayClick={() => pickDate(todayIsoDay())}
              locale={locale}
              t={t}
              selectedIsos={selectedIsos}
              pairedIso={pairedIso}
              rangeStart={rangeStart}
              rangeEnd={rangeEnd}
              invalid={invalid}
              focusedIso={focusedIso}
              onFocusedIsoChange={handleFocusedIsoChange}
              onSelectDate={pickDate}
              pickerMode={pickerMode}
              onPickerModeChange={setPickerMode}
              onEscape={() => {
                setOpen(false);
                mainBtnRef.current?.focus();
              }}
              gridRef={gridRef}
            />
          </div>,
          document.body,
        )}
    </div>
  );
}
