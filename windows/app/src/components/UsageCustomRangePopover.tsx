import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import {
  addDaysToIso,
  countInclusiveDays,
  getCustomDatePresetRange,
  parseIsoDay,
  todayIsoDay,
  type CustomDatePreset,
} from '../lib/date';
import type { ResolvedLocale } from '../lib/i18n';
import type { FixedUsagePeriodKey } from '../lib/types';
import type { UsageQuotaCycleOption } from '../lib/usage-cycles';
import { CalendarMonthGrid, computeFixedPopoverPosition, type CalendarPickerMode } from './CalendarMonthGrid';

const MAX_CUSTOM_DATE_RANGE_DAYS = 3660;
const POPOVER_WIDTH = 550;
const POPOVER_EST_HEIGHT = 414;

type SummaryMode = 'cycle' | 'common' | 'preset' | 'custom';

function getCommonPeriodRange(period: FixedUsagePeriodKey): { start: string; end: string } | null {
  const today = todayIsoDay();
  if (period === 'today') return { start: today, end: today };
  if (period === '7d') return { start: addDaysToIso(today, -6), end: today };
  if (period === '30d') return { start: addDaysToIso(today, -29), end: today };
  return null;
}

function formatDayWindow(start: string, end: string): string {
  if (start.length >= 10 && end.length >= 10 && start.slice(0, 4) === end.slice(0, 4)) {
    return `${start.slice(5)} 00:00 → ${end.slice(5)} 23:59`;
  }
  return `${start} → ${end}`;
}

export function UsageCustomRangePopover({
  anchorRef,
  onClose,
  startDate,
  endDate,
  cycleOptions,
  activeCycleId,
  activeCalendarPreset,
  commonPeriods,
  activeCommonPeriod,
  locale,
  t,
  onSelectCommonPeriod,
  onSelectCycle,
  onSelectPreset,
  onApplyDates,
}: {
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  startDate: string;
  endDate: string;
  cycleOptions: UsageQuotaCycleOption[];
  activeCycleId: string | null;
  activeCalendarPreset: CustomDatePreset | null;
  commonPeriods?: Array<{ key: FixedUsagePeriodKey; label: string }>;
  activeCommonPeriod?: FixedUsagePeriodKey | null;
  locale: ResolvedLocale;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
  onSelectCommonPeriod?: (period: FixedUsagePeriodKey) => void;
  onSelectCycle: (option: UsageQuotaCycleOption) => void;
  onSelectPreset: (preset: CustomDatePreset) => void;
  onApplyDates: (start: string, end: string) => void;
}) {
  const initialMode: SummaryMode = useMemo(() => {
    if (activeCycleId && cycleOptions.some((o) => o.id === activeCycleId && o.isAvailable)) return 'cycle';
    if (activeCalendarPreset) return 'preset';
    if (activeCommonPeriod) return 'common';
    return 'custom';
  }, [activeCalendarPreset, activeCommonPeriod, activeCycleId, cycleOptions]);

  const initialDates = useMemo(() => {
    if (initialMode === 'common' && activeCommonPeriod) {
      const r = getCommonPeriodRange(activeCommonPeriod);
      if (r) return r;
    }
    return { start: startDate, end: endDate };
  }, [activeCommonPeriod, endDate, initialMode, startDate]);

  const [summaryMode, setSummaryMode] = useState<SummaryMode>(initialMode);
  const [draftStart, setDraftStart] = useState(initialDates.start);
  const [draftEnd, setDraftEnd] = useState(initialDates.end);
  const [isCustomDraftModified, setIsCustomDraftModified] = useState(false);
  const [pickingStart, setPickingStart] = useState(true);
  const initialAnchor = parseIsoDay(initialDates.end) ?? parseIsoDay(initialDates.start) ?? new Date();
  const [viewYM, setViewYM] = useState<{ year: number; month0: number }>({
    year: initialAnchor.getFullYear(),
    month0: initialAnchor.getMonth(),
  });
  const [focusedIso, setFocusedIso] = useState(initialDates.end || initialDates.start || todayIsoDay());
  const [pickerMode, setPickerMode] = useState<CalendarPickerMode>('days');
  const pickerModeRef = useRef<CalendarPickerMode>(pickerMode);
  pickerModeRef.current = pickerMode;
  const popoverRef = useRef<HTMLDivElement>(null);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number }>(() => {
    const anchor = anchorRef.current;
    if (anchor) {
      return computeFixedPopoverPosition(anchor.getBoundingClientRect(), POPOVER_WIDTH, POPOVER_EST_HEIGHT, 'right');
    }
    return { top: 64, left: 12 };
  });

  const updatePosition = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const popWidth = popoverRef.current?.offsetWidth || POPOVER_WIDTH;
    const popHeight = popoverRef.current?.offsetHeight || POPOVER_EST_HEIGHT;
    setPopoverPos(computeFixedPopoverPosition(rect, popWidth, popHeight, 'right'));
  }, [anchorRef]);

  useLayoutEffect(() => {
    updatePosition();
  }, [updatePosition, viewYM.year, viewYM.month0, activeCycleId, summaryMode]);

  useEffect(() => {
    const raf = window.requestAnimationFrame(() => updatePosition());
    const onReposition = () => updatePosition();
    const onOutsidePointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (anchorRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        if (pickerModeRef.current === 'years') {
          setPickerMode('months');
        } else if (pickerModeRef.current === 'months') {
          setPickerMode('days');
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('resize', onReposition);
    window.addEventListener('scroll', onReposition, true);
    document.addEventListener('mousedown', onOutsidePointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', onReposition);
      window.removeEventListener('scroll', onReposition, true);
      document.removeEventListener('mousedown', onOutsidePointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [anchorRef, onClose, updatePosition]);

  const activeCycle = useMemo(
    () =>
      summaryMode === 'cycle' && activeCycleId
        ? cycleOptions.find((o) => o.id === activeCycleId && o.isAvailable) ?? null
        : null,
    [activeCycleId, cycleOptions, summaryMode],
  );

  const isAllCommon = summaryMode === 'common' && activeCommonPeriod === 'all';
  const isCustomMode = summaryMode === 'custom';

  const dayCount = useMemo(
    () => (isAllCommon ? null : countInclusiveDays(draftStart, draftEnd)),
    [draftStart, draftEnd, isAllCommon],
  );
  const isReversed = !isAllCommon && (!draftStart || !draftEnd || draftStart > draftEnd);
  const isTooLarge = !isAllCommon && !isReversed && dayCount !== null && dayCount > MAX_CUSTOM_DATE_RANGE_DAYS;
  const isValid = isAllCommon || (!isReversed && !isTooLarge && dayCount !== null);

  const ensureEditableDates = useCallback(() => {
    if (isAllCommon) {
      const today = todayIsoDay();
      setDraftStart(startDate || today);
      setDraftEnd(endDate || today);
    }
    setSummaryMode('custom');
    setIsCustomDraftModified(true);
  }, [endDate, isAllCommon, startDate]);

  const handleDayClick = useCallback(
    (iso: string) => {
      setPickerMode('days');
      setFocusedIso(iso);
      const parsed = parseIsoDay(iso);
      if (parsed) {
        setViewYM((prev) =>
          parsed.getFullYear() !== prev.year || parsed.getMonth() !== prev.month0
            ? { year: parsed.getFullYear(), month0: parsed.getMonth() }
            : prev,
        );
      }
      if (isAllCommon || pickingStart) {
        setDraftStart(iso);
        if (isAllCommon || draftEnd < iso) setDraftEnd(iso);
        setPickingStart(false);
      } else {
        if (iso < draftStart) {
          setDraftEnd(draftStart);
          setDraftStart(iso);
        } else {
          setDraftEnd(iso);
        }
        setPickingStart(true);
      }
      setSummaryMode('custom');
      setIsCustomDraftModified(true);
    },
    [draftEnd, draftStart, isAllCommon, pickingStart],
  );

  const stepMonth = useCallback((delta: number) => {
    setViewYM((prev) => {
      const next = new Date(prev.year, prev.month0 + delta, 1, 12, 0, 0, 0);
      return { year: next.getFullYear(), month0: next.getMonth() };
    });
  }, []);

  const handleTodayClick = useCallback(() => {
    setPickerMode('days');
    handleDayClick(todayIsoDay());
  }, [handleDayClick]);

  const handleFocusedIsoChange = useCallback((nextIso: string) => {
    setFocusedIso(nextIso);
    const parsed = parseIsoDay(nextIso);
    if (parsed) {
      setViewYM((prev) =>
        parsed.getFullYear() !== prev.year || parsed.getMonth() !== prev.month0
          ? { year: parsed.getFullYear(), month0: parsed.getMonth() }
          : prev,
      );
    }
  }, []);

  const selectedIsos = useMemo(() => {
    if (isAllCommon) return [];
    const out: string[] = [];
    if (draftStart) out.push(draftStart);
    if (draftEnd && draftEnd !== draftStart) out.push(draftEnd);
    return out;
  }, [draftStart, draftEnd, isAllCommon]);

  const presets: Array<[CustomDatePreset, string]> = [
    ['this_week', t('usage.custom.preset.this_week')],
    ['last_week', t('usage.custom.preset.last_week')],
    ['this_month', t('usage.custom.preset.this_month')],
    ['last_month', t('usage.custom.preset.last_month')],
    ['this_year', t('usage.custom.preset.this_year')],
  ];

  const daysBadgeText =
    dayCount !== null
      ? dayCount === 1
        ? t('usage.custom.single_day')
        : t('usage.custom.days_count', { days: dayCount })
      : '';

  const summary = useMemo(() => {
    if (activeCycle) {
      return {
        badge:
          activeCycle.window === '5h'
            ? t('usage.custom.cycle.duration_5h')
            : t('usage.custom.cycle.duration_7d'),
        title: activeCycle.menuTitle,
        metric:
          typeof activeCycle.remainingPct === 'number'
            ? t('usage.custom.cycle.remaining_pct', { pct: activeCycle.remainingPct })
            : '',
        range: activeCycle.rangeSummaryText,
        note: activeCycle.countdownText,
      };
    }
    if (summaryMode === 'common' && activeCommonPeriod) {
      if (activeCommonPeriod === 'all') {
        return {
          badge: t('usage.custom.badge.common'),
          title: t('usage.period.all'),
          metric: t('usage.custom.summary.all_history_badge'),
          range: t('usage.custom.summary.all_history_range'),
          note: t('usage.custom.summary.all_history_note'),
        };
      }
      return {
        badge: t('usage.custom.badge.common'),
        title: t(`usage.period.${activeCommonPeriod}`),
        metric: daysBadgeText,
        range: formatDayWindow(draftStart, draftEnd),
        note: t(activeCommonPeriod === 'today' ? 'usage.custom.summary.full_day' : 'usage.custom.summary.inclusive'),
      };
    }
    if (summaryMode === 'preset' && activeCalendarPreset) {
      return {
        badge: t('usage.custom.badge.preset'),
        title: t(`usage.custom.preset.${activeCalendarPreset}`),
        metric: isValid ? daysBadgeText : '',
        range: formatDayWindow(draftStart, draftEnd),
        note: t(`usage.custom.summary.preset_${activeCalendarPreset}`),
      };
    }
    if (!isValid) {
      return {
        badge: t('usage.custom.badge.custom'),
        title: t('usage.custom.section.date_range'),
        metric: '',
        range: t('usage.custom.summary.invalid_range'),
        note: '',
      };
    }
    const pending = isCustomDraftModified || draftStart !== startDate || draftEnd !== endDate;
    return {
      badge: t('usage.custom.badge.custom'),
      title: t('usage.custom.section.date_range'),
      metric: daysBadgeText,
      range: formatDayWindow(draftStart, draftEnd),
      note: t(pending ? 'usage.custom.summary.pending_apply' : 'usage.custom.summary.inclusive'),
    };
  }, [
    activeCalendarPreset,
    activeCommonPeriod,
    activeCycle,
    daysBadgeText,
    draftEnd,
    draftStart,
    endDate,
    isCustomDraftModified,
    isValid,
    startDate,
    summaryMode,
    t,
  ]);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={t('usage.period.custom')}
      data-testid="win-usage-custom-popover"
      className="gb-custom-range-popover"
      style={{
        top: popoverPos.top,
        left: popoverPos.left,
      }}
    >
      {/* Left column: Optional Single-Row 4-Segment Common Bar + Single-Line Official Quota Cycles + Calendar Presets */}
      <div
        style={{
          width: 244,
          flexShrink: 0,
          borderRight: '1px solid var(--divider)',
          padding: '9px 7px',
          display: 'flex',
          flexDirection: 'column',
          gap: 1.5,
        }}
      >
        {commonPeriods && commonPeriods.length > 0 && (
          <>
            <div
              data-testid="win-usage-common-section"
              style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--text-secondary)', padding: '2px 8px 2px' }}
            >
              {t('usage.custom.section.common')}
            </div>
            <div className="gb-custom-common-seg" role="radiogroup" aria-label={t('usage.custom.section.common')}>
              {commonPeriods.map((item) => {
                const isSelected = summaryMode === 'common' && activeCommonPeriod === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    data-testid={`win-usage-common-${item.key}`}
                    className={`gb-custom-common-btn${isSelected ? ' is-selected' : ''}`}
                    onClick={() => {
                      setPickerMode('days');
                      onSelectCommonPeriod?.(item.key);
                    }}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
            <div style={{ height: 1, background: 'var(--divider)', margin: '4px 6px' }} />
          </>
        )}
        <div style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--text-secondary)', padding: '2px 8px 2px' }}>
          {t('usage.custom.section.quota_cycles')}
        </div>
        {cycleOptions.map((opt) => {
          const isSelected = summaryMode === 'cycle' && opt.isAvailable && opt.id === activeCycleId;
          return (
            <button
              key={opt.id}
              type="button"
              disabled={!opt.isAvailable}
              title={opt.subtitle || undefined}
              data-testid={`win-usage-cycle-${opt.id}`}
              className={`gb-custom-range-item${isSelected ? ' is-selected' : ''}`}
              onClick={() => {
                if (!opt.isAvailable) return;
                setPickerMode('days');
                onSelectCycle(opt);
              }}
            >
              <span style={{ fontSize: 12, fontWeight: isSelected ? 600 : 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>
                {opt.menuTitle}
              </span>
              <span className="tabular" style={{ fontSize: 10.5, color: isSelected ? 'var(--blue-text)' : 'var(--text-secondary)', whiteSpace: 'nowrap', flexShrink: 0 }}>
                {opt.metaText}
              </span>
            </button>
          );
        })}

        <div style={{ height: 1, background: 'var(--divider)', margin: '4px 6px' }} />

        <div style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--text-secondary)', padding: '2px 8px 2px' }}>
          {t('usage.custom.section.calendar_presets')}
        </div>
        {presets.map(([key, label]) => {
          const isSelected = summaryMode === 'preset' && activeCalendarPreset === key;
          const previewRange = getCustomDatePresetRange(key, undefined, locale);
          return (
            <button
              key={key}
              type="button"
              className={`gb-custom-range-item${isSelected ? ' is-selected' : ''}`}
              onClick={() => {
                setPickerMode('days');
                onSelectPreset(key);
              }}
            >
              <span style={{ fontSize: 12, fontWeight: isSelected ? 600 : 400 }}>{label}</span>
              <span className="tabular" style={{ fontSize: 10.5, color: isSelected ? 'var(--blue-text)' : 'var(--text-secondary)' }}>
                {previewRange.start.slice(5)}–{previewRange.end.slice(5)}
              </span>
            </button>
          );
        })}
      </div>

      {/* Right column: Unified Header + Always-On 2x2 Summary Card + Date Inputs + Calendar Grid + Pinned Footer */}
      <div style={{ flex: 1, padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexShrink: 0 }}>
          <span style={{ fontSize: 12, fontWeight: 600 }}>
            {t('usage.custom.section.selected_range')}
          </span>
          <span className="gb-pill gb-pill-blue tabular" style={{ fontSize: 10.5 }}>
            {summary.badge}
          </span>
        </div>

        {/* Always-on 2x2 Summary Card (Zero Layout Shift) */}
        <div
          data-testid="win-usage-summary-card"
          style={{
            background: 'var(--blue-soft)',
            border: '1px solid var(--blue-border)',
            borderRadius: 8,
            padding: '7px 9px',
            display: 'flex',
            flexDirection: 'column',
            gap: 3,
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
            <strong style={{ fontSize: 11.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {summary.title}
            </strong>
            {summary.metric && (
              <span className="tabular" style={{ fontSize: 11, color: 'var(--blue-text)', fontWeight: 600, flexShrink: 0 }}>
                {summary.metric}
              </span>
            )}
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <span className="tabular" style={{ fontSize: 10.5, color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {summary.range}
            </span>
            {summary.note && (
              <span className="tabular" style={{ fontSize: 10.5, color: 'var(--text-secondary)', flexShrink: 0, whiteSpace: 'nowrap' }}>
                {summary.note}
              </span>
            )}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
          <input
            type="date"
            aria-label={t('usage.custom.start_date')}
            data-testid="win-usage-start-picker"
            className="gb-input tabular"
            style={{
              flex: 1,
              minWidth: 0,
              height: 26,
              fontSize: 11.5,
              padding: '0 6px',
              opacity: isCustomMode ? 1 : 0.78,
              borderColor: isCustomMode && pickingStart ? 'var(--blue)' : undefined,
            }}
            value={isAllCommon ? '' : draftStart}
            onFocus={() => {
              ensureEditableDates();
              setPickerMode('days');
              setPickingStart(true);
            }}
            onChange={(e) => {
              setPickerMode('days');
              setSummaryMode('custom');
              setIsCustomDraftModified(true);
              setDraftStart(e.target.value);
            }}
          />
          <span style={{ color: 'var(--text-secondary)', fontSize: 11 }}>→</span>
          <input
            type="date"
            aria-label={t('usage.custom.end_date')}
            data-testid="win-usage-end-picker"
            className="gb-input tabular"
            style={{
              flex: 1,
              minWidth: 0,
              height: 26,
              fontSize: 11.5,
              padding: '0 6px',
              opacity: isCustomMode ? 1 : 0.78,
              borderColor: isCustomMode && !pickingStart ? 'var(--blue)' : undefined,
            }}
            value={isAllCommon ? '' : draftEnd}
            onFocus={() => {
              ensureEditableDates();
              setPickerMode('days');
              setPickingStart(false);
            }}
            onChange={(e) => {
              setPickerMode('days');
              setSummaryMode('custom');
              setIsCustomDraftModified(true);
              setDraftEnd(e.target.value);
            }}
          />
        </div>

        {!isValid && (
          <div style={{ fontSize: 11, color: 'var(--warning)', fontWeight: 500, flexShrink: 0 }}>
            {isTooLarge
              ? t('usage.custom.range_too_large', { max: MAX_CUSTOM_DATE_RANGE_DAYS })
              : t('usage.custom.invalid_range')}
          </div>
        )}

        {/* Shared CalendarMonthGrid connected-pill calendar */}
        <div className="gb-custom-range-calendar-box" style={{ flexShrink: 0 }}>
          <CalendarMonthGrid
            viewYear={viewYM.year}
            viewMonth0={viewYM.month0}
            onStepMonth={stepMonth}
            onJumpMonth={(y, m0) => setViewYM({ year: y, month0: m0 })}
            onTodayClick={handleTodayClick}
            locale={locale}
            t={t}
            selectedIsos={selectedIsos}
            rangeStart={!isAllCommon && isValid ? draftStart : undefined}
            rangeEnd={!isAllCommon && isValid ? draftEnd : undefined}
            invalid={!isValid}
            focusedIso={focusedIso}
            onFocusedIsoChange={handleFocusedIsoChange}
            onSelectDate={handleDayClick}
            pickerMode={pickerMode}
            onPickerModeChange={setPickerMode}
            onEscape={onClose}
          />
        </div>

        <div style={{ marginTop: 'auto', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, paddingTop: 6, borderTop: '1px solid var(--divider)', flexShrink: 0 }}>
          <span data-testid="win-custom-calendar-hint" style={{ fontSize: 10.5, color: 'var(--text-secondary)', marginLeft: 10 }}>
            {t('usage.custom.calendar_hint')}
          </span>
          <button
            type="button"
            className="gb-btn gb-btn-primary gb-btn-sm"
            disabled={isAllCommon || !isValid}
            style={{ height: 25, padding: '0 11px', fontSize: 11.5 }}
            onClick={() => !isAllCommon && isValid && onApplyDates(draftStart, draftEnd)}
          >
            {t('usage.custom.apply')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
