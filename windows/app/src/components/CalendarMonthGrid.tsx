import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from 'lucide-react';
import {
  addDaysToIso,
  buildMonthGrid,
  formatCalendarMonthTitle,
  getSystemFirstWeekday,
  parseIsoDay,
  todayIsoDay,
  type CalendarDayCell,
} from '../lib/date';
import type { ResolvedLocale } from '../lib/i18n';


export type CalendarPickerMode = 'days' | 'months' | 'years';

export interface CalendarMonthGridProps {
  viewYear: number;
  viewMonth0: number;
  onStepMonth: (delta: number) => void;
  onJumpMonth?: (year: number, month0: number) => void;
  onTodayClick: () => void;
  locale: ResolvedLocale;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
  selectedIsos: string[];
  pairedIso?: string;
  rangeStart?: string;
  rangeEnd?: string;
  invalid?: boolean;
  focusedIso: string;
  onFocusedIsoChange: (nextIso: string) => void;
  onSelectDate: (iso: string) => void;
  onEscape?: () => void;
  pickerMode?: CalendarPickerMode;
  onPickerModeChange?: (mode: CalendarPickerMode) => void;
  gridRef?: RefObject<HTMLDivElement | null>;
}

function getYearPageStart(year: number): number {
  return year - (((year % 12) + 12) % 12);
}

const EN_SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const VIEWPORT_PAD = 12;

export function computeFixedPopoverPosition(
  anchorRect: DOMRect,
  popoverWidth: number,
  popoverHeight: number,
  align: 'left' | 'right' = 'left',
  gap = 6,
): { top: number; left: number } {
  const effectiveWidth = Math.min(popoverWidth, Math.max(200, window.innerWidth - VIEWPORT_PAD * 2));
  const spaceBelow = window.innerHeight - anchorRect.bottom - VIEWPORT_PAD;
  const spaceAbove = anchorRect.top - VIEWPORT_PAD;
  let top: number;
  if (spaceBelow >= popoverHeight + gap) {
    top = anchorRect.bottom + gap;
  } else if (spaceAbove >= popoverHeight + gap) {
    top = anchorRect.top - popoverHeight - gap;
  } else if (spaceBelow >= spaceAbove) {
    top = Math.max(VIEWPORT_PAD, Math.min(window.innerHeight - popoverHeight - VIEWPORT_PAD, anchorRect.bottom + gap));
  } else {
    top = Math.max(VIEWPORT_PAD, anchorRect.top - popoverHeight - gap);
  }
  const preferredLeft = align === 'right' ? anchorRect.right - effectiveWidth : anchorRect.left;
  const left = Math.max(
    VIEWPORT_PAD,
    Math.min(window.innerWidth - effectiveWidth - VIEWPORT_PAD, preferredLeft),
  );
  return { top: Math.round(top), left: Math.round(left) };
}

export function CalendarMonthGrid({
  viewYear,
  viewMonth0,
  onStepMonth,
  onJumpMonth,
  onTodayClick,
  locale,
  t,
  selectedIsos,
  pairedIso,
  rangeStart,
  rangeEnd,
  invalid = false,
  focusedIso,
  onFocusedIsoChange,
  onSelectDate,
  onEscape,
  pickerMode: controlledMode,
  onPickerModeChange,
  gridRef,
}: CalendarMonthGridProps) {
  const todayIso = todayIsoDay();
  const todayParts = useMemo(() => {
    const dt = parseIsoDay(todayIso) ?? new Date();
    return { year: dt.getFullYear(), month0: dt.getMonth() };
  }, [todayIso]);
  const firstWeekday: 0 | 1 = getSystemFirstWeekday();

  const [uncontrolledMode, setUncontrolledMode] = useState<CalendarPickerMode>('days');
  const pickerMode = controlledMode ?? uncontrolledMode;
  const setPickerMode = useCallback(
    (next: CalendarPickerMode) => {
      if (controlledMode === undefined) setUncontrolledMode(next);
      onPickerModeChange?.(next);
    },
    [controlledMode, onPickerModeChange],
  );
  const [yearPageStart, setYearPageStart] = useState<number>(() => getYearPageStart(viewYear));
  const [focusedMonth0, setFocusedMonth0] = useState<number>(viewMonth0);
  const [focusedYear, setFocusedYear] = useState<number>(viewYear);
  const monthGridRef = useRef<HTMLDivElement>(null);
  const yearGridRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setYearPageStart(getYearPageStart(viewYear));
    setFocusedMonth0(viewMonth0);
    setFocusedYear(viewYear);
  }, [viewMonth0, viewYear]);

  const jumpToMonth = useCallback(
    (nextYear: number, nextMonth0: number) => {
      if (onJumpMonth) {
        onJumpMonth(nextYear, nextMonth0);
      } else {
        const delta = (nextYear - viewYear) * 12 + (nextMonth0 - viewMonth0);
        if (delta !== 0) onStepMonth(delta);
      }
    },
    [onJumpMonth, onStepMonth, viewMonth0, viewYear],
  );

  const cells = useMemo<CalendarDayCell[]>(
    () => buildMonthGrid(viewYear, viewMonth0, firstWeekday, todayIso),
    [firstWeekday, todayIso, viewMonth0, viewYear],
  );

  const weekdayLabels = useMemo(() => {
    const sunFirst =
      locale === 'en'
        ? ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa']
        : ['日', '一', '二', '三', '四', '五', '六'];
    return firstWeekday === 0 ? sunFirst : [...sunFirst.slice(1), sunFirst[0]];
  }, [firstWeekday, locale]);

  const monthTitle = useMemo(
    () => formatCalendarMonthTitle(viewYear, viewMonth0, locale),
    [locale, viewMonth0, viewYear],
  );

  const headerTitle = useMemo(() => {
    if (pickerMode === 'months') {
      return locale === 'en' ? `${viewYear}` : `${viewYear} 年`;
    }
    if (pickerMode === 'years') {
      return `${yearPageStart} – ${yearPageStart + 11}`;
    }
    return monthTitle;
  }, [locale, monthTitle, pickerMode, viewYear, yearPageStart]);

  const headerDisplayTitle = useMemo(() => {
    if (pickerMode === 'days' && locale === 'en') {
      return `${EN_SHORT_MONTHS[viewMonth0] ?? ''} ${viewYear}`.trim();
    }
    return headerTitle;
  }, [headerTitle, locale, pickerMode, viewMonth0, viewYear]);

  const selectedSet = useMemo(() => new Set(selectedIsos.filter(Boolean)), [selectedIsos]);

  const selectionRangeBounds = useMemo(() => {
    if (invalid) return null;
    const rawA = rangeStart || selectedIsos[0];
    const rawB = rangeEnd || rangeStart || selectedIsos[selectedIsos.length - 1] || rawA;
    if (!rawA || !rawB) return null;
    const da = parseIsoDay(rawA);
    const db = parseIsoDay(rawB);
    if (!da || !db) return null;
    const lo = da <= db ? da : db;
    const hi = da <= db ? db : da;
    return {
      loYear: lo.getFullYear(),
      loMonth0: lo.getMonth(),
      hiYear: hi.getFullYear(),
      hiMonth0: hi.getMonth(),
    };
  }, [invalid, rangeEnd, rangeStart, selectedIsos]);

  const rangeBands = useMemo(() => {
    if (invalid || !rangeStart || !rangeEnd || rangeStart >= rangeEnd) return [];
    const bands: Array<{ key: string; left: number; top: number; width: number; radius: string }> = [];
    for (let row = 0; row < 6; row += 1) {
      const rowCells = cells.filter((c) => c.row === row && c.iso >= rangeStart && c.iso <= rangeEnd);
      if (rowCells.length === 0) continue;
      const first = rowCells[0]!;
      const last = rowCells[rowCells.length - 1]!;
      const isStartEdge = first.iso === rangeStart;
      const isEndEdge = last.iso === rangeEnd;
      const left = first.col * 32 + (isStartEdge ? 4 : 0);
      const width = (last.col - first.col + 1) * 32 - (isStartEdge ? 4 : 0) - (isEndEdge ? 4 : 0);
      const leftR = isStartEdge ? '12px' : '3px';
      const rightR = isEndEdge ? '12px' : '3px';
      bands.push({
        key: `band-${row}`,
        left,
        top: row * 28 + 2,
        width: Math.max(0, width),
        radius: `${leftR} ${rightR} ${rightR} ${leftR}`,
      });
    }
    return bands;
  }, [cells, invalid, rangeEnd, rangeStart]);

  const handleGridKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    let deltaDays = 0;
    if (e.key === 'ArrowLeft') deltaDays = -1;
    else if (e.key === 'ArrowRight') deltaDays = 1;
    else if (e.key === 'ArrowUp') deltaDays = -7;
    else if (e.key === 'ArrowDown') deltaDays = 7;
    else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onSelectDate(focusedIso || selectedIsos[0] || todayIso);
      return;
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onEscape?.();
      return;
    }
    if (deltaDays !== 0) {
      e.preventDefault();
      const nextIso = addDaysToIso(focusedIso || selectedIsos[0] || todayIso, deltaDays);
      onFocusedIsoChange(nextIso);
    }
  };

  const handleMonthGridKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    let delta = 0;
    if (e.key === 'ArrowLeft') delta = -1;
    else if (e.key === 'ArrowRight') delta = 1;
    else if (e.key === 'ArrowUp') delta = -3;
    else if (e.key === 'ArrowDown') delta = 3;
    else if (e.key === 'PageUp') {
      e.preventDefault();
      jumpToMonth(viewYear - 1, viewMonth0);
      return;
    } else if (e.key === 'PageDown') {
      e.preventDefault();
      jumpToMonth(viewYear + 1, viewMonth0);
      return;
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      jumpToMonth(viewYear, focusedMonth0);
      setPickerMode('days');
      window.requestAnimationFrame(() => gridRef?.current?.focus({ preventScroll: true }));
      return;
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setPickerMode('days');
      window.requestAnimationFrame(() => gridRef?.current?.focus({ preventScroll: true }));
      return;
    }
    if (delta !== 0) {
      e.preventDefault();
      let nextM = focusedMonth0 + delta;
      let yearDelta = 0;
      while (nextM < 0) {
        nextM += 12;
        yearDelta -= 1;
      }
      while (nextM > 11) {
        nextM -= 12;
        yearDelta += 1;
      }
      setFocusedMonth0(nextM);
      if (yearDelta !== 0) {
        jumpToMonth(viewYear + yearDelta, viewMonth0);
      }
    }
  };

  const handleYearGridKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    let delta = 0;
    if (e.key === 'ArrowLeft') delta = -1;
    else if (e.key === 'ArrowRight') delta = 1;
    else if (e.key === 'ArrowUp') delta = -3;
    else if (e.key === 'ArrowDown') delta = 3;
    else if (e.key === 'PageUp') {
      e.preventDefault();
      setYearPageStart((p) => p - 12);
      setFocusedYear((y) => y - 12);
      return;
    } else if (e.key === 'PageDown') {
      e.preventDefault();
      setYearPageStart((p) => p + 12);
      setFocusedYear((y) => y + 12);
      return;
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      jumpToMonth(focusedYear, viewMonth0);
      setPickerMode('months');
      window.requestAnimationFrame(() => monthGridRef.current?.focus({ preventScroll: true }));
      return;
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setPickerMode('months');
      window.requestAnimationFrame(() => monthGridRef.current?.focus({ preventScroll: true }));
      return;
    }
    if (delta !== 0) {
      e.preventDefault();
      const nextY = focusedYear + delta;
      setFocusedYear(nextY);
      if (nextY < yearPageStart || nextY >= yearPageStart + 12) {
        setYearPageStart(getYearPageStart(nextY));
      }
    }
  };

  const handleTitleClick = () => {
    if (pickerMode === 'days') {
      setFocusedMonth0(viewMonth0);
      setPickerMode('months');
      window.requestAnimationFrame(() => monthGridRef.current?.focus({ preventScroll: true }));
    } else if (pickerMode === 'months') {
      setYearPageStart(getYearPageStart(viewYear));
      setFocusedYear(viewYear);
      setPickerMode('years');
      window.requestAnimationFrame(() => yearGridRef.current?.focus({ preventScroll: true }));
    } else {
      setPickerMode('months');
      window.requestAnimationFrame(() => monthGridRef.current?.focus({ preventScroll: true }));
    }
  };

  const handleStepNav = (dir: -1 | 1) => {
    if (pickerMode === 'days') {
      onStepMonth(dir);
    } else if (pickerMode === 'months') {
      jumpToMonth(viewYear + dir, viewMonth0);
    } else {
      setYearPageStart((p) => p + dir * 12);
    }
  };

  const titleTooltip =
    pickerMode === 'days'
      ? t('usage.custom.pick_month_year')
      : pickerMode === 'months'
      ? t('usage.custom.pick_year')
      : t('usage.custom.back_to_months');

  const prevLabel =
    pickerMode === 'days'
      ? t('usage.custom.prev_month')
      : pickerMode === 'months'
      ? t('usage.custom.prev_year')
      : t('usage.custom.prev_years');

  const nextLabel =
    pickerMode === 'days'
      ? t('usage.custom.next_month')
      : pickerMode === 'months'
      ? t('usage.custom.next_year')
      : t('usage.custom.next_years');

  return (
    <div style={{ width: 224, margin: '0 auto' }}>
      <div className="gb-calendar-header">
        <button
          type="button"
          data-testid="win-calendar-title-btn"
          className="gb-calendar-title-btn tabular"
          aria-label={`${headerTitle} · ${titleTooltip}`}
          title={`${headerTitle} · ${titleTooltip}`}
          onClick={handleTitleClick}
        >
          <span className="gb-calendar-title-text">{headerDisplayTitle}</span>
          {pickerMode === 'years' ? (
            <ChevronUp size={12} strokeWidth={2.2} className="gb-calendar-title-chevron" aria-hidden="true" />
          ) : (
            <ChevronDown size={12} strokeWidth={2.2} className="gb-calendar-title-chevron" aria-hidden="true" />
          )}
        </button>
        <div className="gb-calendar-nav">
          <button
            type="button"
            data-testid="win-calendar-prev-btn"
            className="gb-calendar-nav-btn"
            aria-label={prevLabel}
            onClick={() => handleStepNav(-1)}
          >
            <ChevronLeft size={13.5} strokeWidth={2.1} />
          </button>
          <button
            type="button"
            className="gb-calendar-today-btn"
            onClick={() => {
              setPickerMode('days');
              onTodayClick();
            }}
          >
            {t('usage.custom.today')}
          </button>
          <button
            type="button"
            data-testid="win-calendar-next-btn"
            className="gb-calendar-nav-btn"
            aria-label={nextLabel}
            onClick={() => handleStepNav(1)}
          >
            <ChevronRight size={13.5} strokeWidth={2.1} />
          </button>
        </div>
      </div>

      {pickerMode === 'days' && (
        <>
          <div className="gb-calendar-weekdays" aria-hidden="true">
            {weekdayLabels.map((wd) => (
              <span key={wd} className="gb-calendar-weekday">
                {wd}
              </span>
            ))}
          </div>

          <div
            ref={gridRef}
            className="gb-calendar-grid-wrap"
            tabIndex={0}
            role="grid"
            aria-label={monthTitle}
            onKeyDown={handleGridKeyDown}
          >
            {rangeBands.map((band) => (
              <div
                key={band.key}
                className="gb-calendar-range-band"
                aria-hidden="true"
                style={{
                  left: band.left,
                  top: band.top,
                  width: band.width,
                  borderRadius: band.radius,
                }}
              />
            ))}

            <div className="gb-calendar-grid">
              {cells.map((cell) => {
                const isSelected = selectedSet.has(cell.iso);
                const isPaired = !invalid && Boolean(pairedIso && cell.iso === pairedIso && !isSelected);
                const isKbdFocused = cell.iso === focusedIso && !isSelected;
                const cls = [
                  'gb-calendar-day',
                  'tabular',
                  cell.inCurrentMonth ? '' : 'is-outside',
                  cell.isToday ? 'is-today' : '',
                  isPaired ? 'is-paired' : '',
                  isKbdFocused ? 'is-kbd-focused' : '',
                  isSelected ? 'is-selected' : '',
                ]
                  .filter(Boolean)
                  .join(' ');
                return (
                  <button
                    key={cell.iso}
                    type="button"
                    tabIndex={-1}
                    className={cls}
                    aria-label={cell.iso}
                    aria-selected={isSelected}
                    onClick={() => onSelectDate(cell.iso)}
                  >
                    <span className="gb-calendar-day-circle">
                      <span className="gb-calendar-day-num">{cell.day}</span>
                      {cell.isToday && !isSelected && (
                        <span className="gb-calendar-today-dot" aria-hidden="true" />
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </>
      )}

      {pickerMode === 'months' && (
        <div
          ref={monthGridRef}
          data-testid="win-calendar-months-grid"
          className="gb-calendar-picker-grid"
          tabIndex={0}
          role="grid"
          aria-label={headerTitle}
          onKeyDown={handleMonthGridKeyDown}
        >
          {Array.from({ length: 12 }, (_, m0) => {
            const label = locale === 'en' ? EN_SHORT_MONTHS[m0]! : `${m0 + 1}月`;
            const isSelected = m0 === viewMonth0;
            const isCurrent = viewYear === todayParts.year && m0 === todayParts.month0;
            const ymKey = viewYear * 12 + m0;
            const inRange = selectionRangeBounds
              ? ymKey >= selectionRangeBounds.loYear * 12 + selectionRangeBounds.loMonth0 &&
                ymKey <= selectionRangeBounds.hiYear * 12 + selectionRangeBounds.hiMonth0
              : false;
            const isKbd = m0 === focusedMonth0;
            const cls = [
              'gb-calendar-picker-cell',
              'tabular',
              isSelected ? 'is-selected' : '',
              inRange && !isSelected ? 'is-in-range' : '',
              isCurrent ? 'is-current' : '',
              isKbd ? 'is-kbd-focused' : '',
            ]
              .filter(Boolean)
              .join(' ');
            return (
              <button
                key={m0}
                type="button"
                tabIndex={-1}
                data-testid={`win-calendar-month-${m0 + 1}`}
                className={cls}
                aria-label={`${viewYear}-${String(m0 + 1).padStart(2, '0')}`}
                aria-selected={isSelected}
                onClick={() => {
                  jumpToMonth(viewYear, m0);
                  setPickerMode('days');
                }}
              >
                <span>{label}</span>
                {isCurrent && !isSelected && <span className="gb-calendar-picker-dot" aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      )}

      {pickerMode === 'years' && (
        <div
          ref={yearGridRef}
          data-testid="win-calendar-years-grid"
          className="gb-calendar-picker-grid"
          tabIndex={0}
          role="grid"
          aria-label={headerTitle}
          onKeyDown={handleYearGridKeyDown}
        >
          {Array.from({ length: 12 }, (_, idx) => {
            const y = yearPageStart + idx;
            const isSelected = y === viewYear;
            const isCurrent = y === todayParts.year;
            const inRange = selectionRangeBounds
              ? y >= selectionRangeBounds.loYear && y <= selectionRangeBounds.hiYear
              : false;
            const isKbd = y === focusedYear;
            const cls = [
              'gb-calendar-picker-cell',
              'tabular',
              isSelected ? 'is-selected' : '',
              inRange && !isSelected ? 'is-in-range' : '',
              isCurrent ? 'is-current' : '',
              isKbd ? 'is-kbd-focused' : '',
            ]
              .filter(Boolean)
              .join(' ');
            return (
              <button
                key={y}
                type="button"
                tabIndex={-1}
                data-testid={`win-calendar-year-${y}`}
                className={cls}
                aria-label={`${y}`}
                aria-selected={isSelected}
                onClick={() => {
                  jumpToMonth(y, viewMonth0);
                  setPickerMode('months');
                }}
              >
                <span>{y}</span>
                {isCurrent && !isSelected && <span className="gb-calendar-picker-dot" aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

