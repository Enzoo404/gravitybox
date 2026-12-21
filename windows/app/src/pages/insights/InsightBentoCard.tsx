import type { CSSProperties } from 'react';
import { Activity, ChevronRight, Sparkles, X } from 'lucide-react';
import type {
  DevProfileDimension,
  DevProfileModifier,
  InsightCardPayload,
} from '../../lib/types';
import {
  BentoMicroVisual,
  CARD_META,
  MiniRadarSvg,
  num,
} from './InsightsMicroVisuals';

export interface InsightBentoCardProps {
  card: InsightCardPayload;
  weight: 'hero' | 'wide' | 'standard';
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
  onSelect: (id: string) => void;
}

export function InsightBentoCard({
  card,
  weight,
  t,
  onSelect,
}: InsightBentoCardProps) {
  const setSelectedCardId = onSelect;
    const meta = CARD_META[card.id] ?? {
      Icon: Activity,
      color: 'var(--icon-blue)',
      bg: 'var(--icon-blue-bg)',
      border: 'var(--icon-blue-border)',
    };
    const isQuotaCollecting = card.id === 'quota_value' && card.data?.status === 'collecting';
    const isProfileCalibrating = card.id === 'dev_profile' && card.data?.status === 'calibrating';
    const useWarningBadge = isQuotaCollecting || isProfileCalibrating;
    const useSemanticUnitColor = card.id === 'compute_value' || card.id === 'cache_hit';
    const rawBadge = isQuotaCollecting
      ? t('insights.ui.status.collecting')
      : isProfileCalibrating
      ? t('insights.ui.status.calibrating')
      : (card.badge || '');
    const envShare = (card.data?.environment_share as Record<string, unknown> | undefined) ?? {};
    const hideZeroSshBadge =
      card.id === 'session_depth' &&
      (!Boolean(envShare.has_ssh) || num(envShare.ssh_share_pct, 0) <= 0.05) &&
      rawBadge.toUpperCase().includes('SSH');
    const baseBadgeText = hideZeroSshBadge ? '' : rawBadge;
    const scopeAllEnvBadge =
      card.id === 'quota_value' && Boolean(card.data?.scope_ignores_env_filter)
        ? t('insights.quota_value.scope_all_env_badge')
        : '';
    const badgeText = [baseBadgeText, scopeAllEnvBadge].filter(Boolean).join(' · ');
    const badgeStyle = useWarningBadge
      ? {
          background: 'var(--warning-soft)',
          color: 'var(--warning)',
          border: '0.5px solid var(--warning-border)',
        }
      : {
          background: meta.bg,
          color: meta.color,
          border: `0.5px solid ${meta.border}`,
        };
    const tileStyle = { '--insight-accent-border': meta.border } as CSSProperties;

    if (card.id === 'dev_profile' && weight === 'hero') {
      const dims = Array.isArray(card.data?.dimensions) ? (card.data.dimensions as DevProfileDimension[]) : [];
      const modifiers = Array.isArray(card.data?.modifiers) ? (card.data.modifiers as DevProfileModifier[]) : [];
      const traits = Array.isArray(card.data?.traits) ? (card.data.traits as string[]) : [];
      const chips = modifiers.length > 0 ? modifiers.slice(0, 2).map((m) => m.label) : traits.slice(0, 2);

      return (
        <button
          key={card.id}
          type="button"
          data-testid={`insight-card-${card.id}`}
          className="gb-card gb-insight-tile gb-focusable"
          onClick={() => setSelectedCardId(card.id)}
          style={{
            ...tileStyle,
            padding: '14px 16px',
            textAlign: 'left',
            cursor: 'pointer',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            gap: 10,
            minWidth: 0,
            minHeight: 148,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {card.title}
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
              {badgeText && (
                <span
                  className="gb-pill tabular"
                  style={{
                    ...badgeStyle,
                    fontWeight: 500,
                    maxWidth: 136,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {badgeText}
                </span>
              )}
              <ChevronRight size={14} className="gb-insight-chevron" />
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
            <MiniRadarSvg dims={dims} />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0, flex: 1 }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0 }}>
                <span
                  style={{
                    fontSize: 19.5,
                    fontWeight: 800,
                    color: 'var(--text)',
                    lineHeight: 1.15,
                    letterSpacing: '-0.02em',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {card.headline_value || '—'}
                </span>
                {card.headline_unit && (
                  <span style={{ fontSize: 11, fontWeight: 500, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
                    {card.headline_unit}
                  </span>
                )}
              </div>
              {chips.length > 0 && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'nowrap', overflow: 'hidden' }}>
                  {chips.map((label, idx) => (
                    <span
                      key={idx}
                      style={{
                        padding: '2.5px 8px',
                        borderRadius: 999,
                        fontSize: 10.5,
                        fontWeight: 500,
                        background: 'var(--subcard)',
                        border: '0.5px solid var(--border)',
                        color: 'var(--text-secondary)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        maxWidth: '52%',
                      }}
                    >
                      {label}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div
            style={{
              fontSize: 11.5,
              color: 'var(--text-secondary)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {card.summary_line || card.narrative?.[0] || card.subtitle || ''}
          </div>
        </button>
      );
    }

    return (
      <button
        key={card.id}
        type="button"
        data-testid={`insight-card-${card.id}`}
        className="gb-card gb-insight-tile gb-focusable"
        onClick={() => setSelectedCardId(card.id)}
        style={{
          ...tileStyle,
          padding: '14px 16px',
          textAlign: 'left',
          cursor: 'pointer',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          minWidth: 0,
          minHeight: 148,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minHeight: 22 }}>
          <span style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {card.title}
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
            {badgeText && (
              <span
                className="gb-pill tabular"
                style={{
                  ...badgeStyle,
                  fontWeight: 500,
                  maxWidth: 136,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {badgeText}
              </span>
            )}
            <ChevronRight size={14} className="gb-insight-chevron" />
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0 }}>
          <span
            className="tabular"
            style={{
              fontSize: 22.5,
              fontWeight: 800,
              color: 'var(--text)',
              lineHeight: 1.15,
              letterSpacing: '-0.02em',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {(() => {
              if (card.id === 'model_mix') {
                const topModels = Array.isArray(card.data?.top_models)
                  ? (card.data?.top_models as Array<Record<string, unknown>>)
                  : [];
                const firstShort = String(topModels[0]?.short_name ?? '').trim();
                if (firstShort) return firstShort;
              }
              return card.headline_value || '—';
            })()}
          </span>
          {card.headline_unit && (
            <span
              className="tabular"
              style={{
                fontSize: 11.5,
                fontWeight: useSemanticUnitColor ? 600 : 500,
                color: useSemanticUnitColor ? meta.color : 'var(--text-secondary)',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {card.headline_unit}
            </span>
          )}
        </div>

        <BentoMicroVisual card={card} color={meta.color} />

        <div
          style={{
            marginTop: 'auto',
            fontSize: 11.5,
            color: 'var(--text-secondary)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {card.summary_line || card.narrative?.[0] || card.subtitle || ''}
        </div>
      </button>
    );
}

export interface InsightYearEndCardProps {
  seasonalYear: number;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
  openAnnualReport: (year?: number) => void;
  dismissYearEndCard: () => void;
}

export function InsightYearEndCard({
  seasonalYear,
  t,
  openAnnualReport,
  dismissYearEndCard,
}: InsightYearEndCardProps) {
  const showYearEndCard = true;
  const handleDismiss = () => {
    dismissYearEndCard();
    window.requestAnimationFrame(() => {
      const nextTarget =
        document.querySelector<HTMLElement>('[data-testid="insights-annual-report-btn"]') ??
        document.querySelector<HTMLElement>('[data-testid^="insight-card-"]');
      nextTarget?.focus();
    });
  };

  return (
    <>
      {showYearEndCard && (
        <div
          data-testid="insights-year-end-card"
          className="gb-card gb-insight-tile gb-year-end-tile"
          style={{
            position: 'relative',
            padding: 0,
            ['--insight-accent-border' as string]: 'var(--blue-border)',
          }}
        >
          <button
            type="button"
            data-testid="insights-year-end-open-btn"
            className="gb-focusable"
            onClick={() => openAnnualReport(seasonalYear)}
            style={{
              width: '100%',
              minWidth: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 14,
              background: 'transparent',
              border: 'none',
              padding: '12px 48px 12px 16px',
              textAlign: 'left',
              color: 'inherit',
              font: 'inherit',
              cursor: 'pointer',
              borderRadius: 'inherit',
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, flex: 1 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                <Sparkles size={13.5} style={{ color: 'var(--icon-indigo)', flexShrink: 0 }} />
                <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {t('insights.ui.year_end_card.title', { year: String(seasonalYear) })}
                </span>
                <span
                  className="gb-pill"
                  style={{
                    background: 'var(--icon-indigo-bg)',
                    color: 'var(--icon-indigo)',
                    border: '0.5px solid var(--icon-indigo-border)',
                    fontSize: 10,
                    fontWeight: 600,
                    padding: '1.5px 7px',
                    flexShrink: 0,
                  }}
                >
                  {t('insights.ui.year_end_card.badge')}
                </span>
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {t('insights.ui.year_end_card.subtitle')}
              </div>
            </div>

            <span className="gb-year-end-cta-pill" style={{ flexShrink: 0 }}>
              <span>{t('insights.ui.year_end_card.cta')}</span>
              <ChevronRight size={12.5} className="gb-insight-chevron" style={{ color: 'var(--blue-text)' }} />
            </span>
          </button>

          <button
            type="button"
            data-testid="insights-year-end-dismiss-btn"
            className="gb-year-end-dismiss gb-focusable"
            title={t('insights.ui.year_end_card.dismiss')}
            aria-label={t('insights.ui.year_end_card.dismiss')}
            style={{
              position: 'absolute',
              right: 14,
              top: '50%',
              transform: 'translateY(-50%)',
              zIndex: 2,
            }}
            onClick={handleDismiss}
          >
            <X size={12} />
          </button>
        </div>
      )}
    </>
  );
}
