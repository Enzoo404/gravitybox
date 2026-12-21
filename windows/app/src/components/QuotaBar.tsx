import type { QuotaGroupView, QuotaWindowView } from '../lib/quota';
import { formatBarTitleParts } from '../lib/quota';
import type { ResolvedLocale } from '../lib/i18n';
import { BrandIcons } from './ModelIcon';

function barTone(pct: number | null, stale: boolean): { fill: string; textColor: string } {
  if (pct === null) {
    return { fill: 'transparent', textColor: 'var(--text-secondary)' };
  }
  if (stale) {
    return { fill: 'var(--text-tertiary)', textColor: 'var(--warning)' };
  }
  if (pct <= 10) {
    return { fill: 'var(--quota-low)', textColor: 'var(--danger)' };
  }
  if (pct <= 30) {
    return { fill: 'var(--quota-warn)', textColor: 'var(--warning)' };
  }
  return {
    fill: 'linear-gradient(90deg, var(--bar-grad-top) 0%, var(--bar-grad-bottom) 100%)',
    textColor: 'var(--text)',
  };
}

export function QuotaMeterRow({
  title,
  periodSuffix,
  brands,
  showBrands = true,
  window: win,
  isDark,
  compact = false,
}: {
  title: string;
  periodSuffix?: string | null;
  brands?: Array<'gemini' | 'claude' | 'openai'>;
  showBrands?: boolean;
  window: QuotaWindowView;
  isDark: boolean;
  compact?: boolean;
}) {
  const { fill, textColor } = barTone(win.percentage, win.stale);
  const pct = win.percentage;
  const fillWidth = pct === null ? 0 : pct === 0 ? 0 : Math.max(2, Math.min(100, pct));
  const fullTitle = periodSuffix ? `${title} · ${periodSuffix}` : title;

  const hasMetaSubrow = Boolean(periodSuffix || win.resetText);

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: compact ? 3.5 : 4.5,
        minWidth: 0,
      }}
      title={win.unknownReason || undefined}
    >
      {/* Row 1: Brand icon + full model name + percentage */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          minWidth: 0,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            minWidth: 0,
            flex: 1,
          }}
        >
          {showBrands && <BrandIcons brands={brands} fallbackName={title} size={compact ? 14 : 15} isDark={isDark} />}
          <span
            className="gb-ellipsis-text"
            style={{
              minWidth: 0,
              flex: 1,
              fontSize: compact ? 12 : 12.5,
              fontWeight: 600,
              color: 'var(--text)',
            }}
            title={fullTitle}
            aria-label={fullTitle}
          >
            {title}
          </span>
        </div>
        <span
          className="tabular"
          style={{
            fontSize: compact ? 12.5 : 13,
            fontWeight: 700,
            color: textColor,
            minWidth: 38,
            textAlign: 'right',
            flexShrink: 0,
          }}
        >
          {pct !== null ? `${pct}%` : win.placeholder}
        </span>
      </div>

      {/* Row 2: Quota bar */}
      <div
        style={{
          height: compact ? 6 : 6.5,
          borderRadius: 999,
          background: 'var(--track)',
          overflow: 'hidden',
          position: 'relative',
        }}
      >
        {fillWidth > 0 && (
          <div
            className="gb-quota-fill"
            style={{
              width: `${fillWidth}%`,
              height: '100%',
              borderRadius: 999,
              background: fill,
              boxShadow: win.stale ? undefined : 'inset 0 1px 0 rgba(255, 255, 255, 0.24)',
              transition: 'width 260ms var(--ease-hover)',
            }}
          />
        )}
      </div>

      {/* Row 3: Cycle label & reset countdown (prevents squeezing model names at 880px width) */}
      {hasMetaSubrow && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            minWidth: 0,
            fontSize: 10.5,
            lineHeight: 1.25,
          }}
        >
          <span
            className="gb-quota-period-suffix gb-ellipsis-text"
            style={{ minWidth: 0, color: 'var(--text-secondary)' }}
          >
            {periodSuffix || ''}
          </span>
          {win.resetText && (
            <span
              className="tabular"
              style={{
                color: win.stale ? 'var(--warning)' : 'var(--text-secondary)',
                whiteSpace: 'nowrap',
                flexShrink: 0,
              }}
            >
              {win.resetText}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

export function QuotaGroupsGrid({
  coreGroups,
  standaloneGroups,
  locale: _locale,
  isDark,
  compact = false,
}: {
  coreGroups: QuotaGroupView[];
  standaloneGroups: QuotaGroupView[];
  locale: ResolvedLocale;
  isDark: boolean;
  compact?: boolean;
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: compact ? 9 : 11 }}>
      {coreGroups.map((group) => (
        <div
          key={group.key}
          style={{
            display: 'grid',
            gridTemplateColumns: group.windows.length > 1 ? 'repeat(2, minmax(0, 1fr))' : '1fr',
            gap: compact ? 12 : 16,
          }}
        >
          {group.windows.map((win) => {
            const parts = formatBarTitleParts(group, win);
            return (
              <QuotaMeterRow
                key={`${group.key}-${win.id}`}
                title={parts.modelName}
                periodSuffix={parts.periodLabel}
                brands={group.brands}
                window={win}
                isDark={isDark}
                compact={compact}
              />
            );
          })}
        </div>
      ))}

      {standaloneGroups.length > 0 && (
        <>
          {coreGroups.length > 0 && <div className="gb-divider" />}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
              gap: compact ? 12 : 16,
            }}
          >
            {standaloneGroups.map((group) =>
              group.windows.map((win) => {
                const parts = formatBarTitleParts(group, win);
                return (
                  <QuotaMeterRow
                    key={`${group.key}-${win.id}`}
                    title={parts.modelName}
                    periodSuffix={parts.periodLabel}
                    brands={group.brands}
                    window={win}
                    isDark={isDark}
                    compact={compact}
                  />
                );
              }),
            )}
          </div>
        </>
      )}
    </div>
  );
}
