import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ArrowUpRight,
  Clock,
  Cpu,
  DollarSign,
  Gauge,
  Layers,
  RotateCw,
  Scale,
  Sparkles,
  UserCheck,
  Zap,
} from 'lucide-react';
import { useAccountsState, useAppActions, useAppShell, useLiveStatus } from '../context/AppContext';
import { formatAccountOptionLabel } from '../lib/format';
import { backendRequest } from '../lib/tauri';
import type { InsightCardPayload, InsightsRangeId, InsightsSummaryReply } from '../lib/types';
import { AnnualReportModal } from '../sheets/AnnualReportModal';
import { InsightDetailModal } from '../sheets/InsightDetailModal';

const RANGE_OPTIONS: Array<{ id: InsightsRangeId; labelKey: string }> = [
  { id: '30d', labelKey: 'insights.ui.range.30d' },
  { id: '90d', labelKey: 'insights.ui.range.90d' },
  { id: '365d', labelKey: 'insights.ui.range.365d' },
  { id: 'all', labelKey: 'insights.ui.range.all' },
];

const CARD_META: Record<
  string,
  { Icon: typeof Scale; color: string; bg: string; border: string; asBars?: boolean }
> = {
  quota_value: {
    Icon: Scale,
    color: 'var(--icon-blue)',
    bg: 'var(--icon-blue-bg)',
    border: 'var(--icon-blue-border)',
  },
  compute_value: {
    Icon: DollarSign,
    color: 'var(--icon-emerald)',
    bg: 'var(--icon-emerald-bg)',
    border: 'var(--icon-emerald-border)',
    asBars: true,
  },
  model_mix: {
    Icon: Cpu,
    color: 'var(--icon-indigo)',
    bg: 'var(--icon-indigo-bg)',
    border: 'var(--icon-indigo-border)',
    asBars: true,
  },
  cache_hit: {
    Icon: Zap,
    color: 'var(--icon-teal)',
    bg: 'var(--icon-teal-bg)',
    border: 'var(--icon-teal-border)',
  },
  coding_rhythm: {
    Icon: Clock,
    color: 'var(--icon-blue)',
    bg: 'var(--icon-blue-bg)',
    border: 'var(--icon-blue-border)',
    asBars: true,
  },
  token_velocity: {
    Icon: Gauge,
    color: 'var(--icon-amber)',
    bg: 'var(--icon-amber-bg)',
    border: 'var(--icon-amber-border)',
  },
  session_depth: {
    Icon: Layers,
    color: 'var(--icon-indigo)',
    bg: 'var(--icon-indigo-bg)',
    border: 'var(--icon-indigo-border)',
    asBars: true,
  },
  dev_profile: {
    Icon: UserCheck,
    color: 'var(--icon-emerald)',
    bg: 'var(--icon-emerald-bg)',
    border: 'var(--icon-emerald-border)',
    asBars: true,
  },
};

function MiniSparkline({ values, color, asBars }: { values: number[]; color: string; asBars?: boolean }) {
  const clean = values.filter((n) => Number.isFinite(n));
  if (clean.length < 2) {
    return (
      <div style={{ height: 34, display: 'flex', alignItems: 'center' }}>
        <div style={{ width: '100%', height: 1, background: 'var(--divider)' }} />
      </div>
    );
  }
  const W = 180;
  const H = 34;
  const maxVal = Math.max(1e-6, ...clean);
  const minVal = Math.min(0, ...clean);
  const span = Math.max(1e-6, maxVal - minVal);

  if (asBars) {
    const slot = W / clean.length;
    const bw = Math.max(3, Math.min(12, slot * 0.62));
    return (
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} aria-hidden="true">
        {clean.map((v, i) => {
          const h = Math.max(3, ((v - minVal) / span) * (H - 6));
          return (
            <rect
              key={i}
              x={slot * i + (slot - bw) / 2}
              y={H - h - 2}
              width={bw}
              height={h}
              rx={2}
              fill={color}
              opacity={0.78}
            />
          );
        })}
      </svg>
    );
  }

  const pts = clean.map((v, i) => {
    const x = (W * i) / (clean.length - 1);
    const y = H - 4 - ((v - minVal) / span) * (H - 8);
    return { x, y };
  });
  const line = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const area = `${line} L${W},${H} L0,${H} Z`;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} preserveAspectRatio="none" aria-hidden="true">
      <path d={area} fill={color} opacity={0.12} />
      <path d={line} fill="none" stroke={color} strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const DEFAULT_CARD_ORDER = [
  'quota_value',
  'compute_value',
  'model_mix',
  'cache_hit',
  'coding_rhythm',
  'token_velocity',
  'session_depth',
  'dev_profile',
];

export function InsightsPage() {
  const { t, locale, config } = useAppShell();
  const { accountsPayload } = useAccountsState();
  const { sshEnvironments } = useLiveStatus();
  const { showToast } = useAppActions();
  const privacyMaskAccounts = Boolean(config.privacyMaskAccounts);

  const [range, setRange] = useState<InsightsRangeId>('90d');
  const [accountId, setAccountId] = useState<string>('all');
  const [environmentId, setEnvironmentId] = useState<string>('all');
  const [loading, setLoading] = useState<boolean>(false);
  const [report, setReport] = useState<InsightsSummaryReply['report'] | null>(null);
  const [selectedCard, setSelectedCard] = useState<InsightCardPayload | null>(null);
  const [annualOpen, setAnnualOpen] = useState<boolean>(false);

  const fetchInsights = useCallback(async (force = false) => {
    setLoading(true);
    try {
      const reply = await backendRequest<InsightsSummaryReply>({
        command: 'insights_summary',
        range,
        accountId,
        environmentId,
        force,
      });
      if (reply?.ok && reply.report) {
        setReport(reply.report);
      } else if (reply?.error) {
        showToast(reply.error, true);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setLoading(false);
    }
  }, [range, accountId, environmentId, locale, showToast]);

  useEffect(() => {
    void fetchInsights(false);
  }, [fetchInsights]);

  const accounts = useMemo(() => {
    return Array.isArray(accountsPayload?.accounts) ? accountsPayload.accounts : [];
  }, [accountsPayload]);

  const sshEnvs = useMemo(() => {
    return Array.isArray(sshEnvironments) ? sshEnvironments : [];
  }, [sshEnvironments]);

  const hasSsh = Boolean(report?.filters?.has_ssh_data || sshEnvs.length > 0);
  const cards = useMemo(() => {
    const dict = report?.cards;
    if (!dict) return [];
    const order = Array.isArray(report?.card_order) && report.card_order.length > 0
      ? report.card_order
      : DEFAULT_CARD_ORDER;
    return order
      .map((id) => dict[id])
      .filter((c): c is InsightCardPayload => Boolean(c));
  }, [report]);
  const availableYears = useMemo(
    () =>
      Array.isArray(report?.meta?.available_years) && report.meta.available_years.length > 0
        ? report.meta.available_years
        : [new Date().getFullYear()],
    [report],
  );

  const footerText = useMemo(() => {
    const meta = report?.meta;
    if (meta && (meta.total_requests ?? 0) > 0 && meta.actual_start_date && meta.actual_end_date) {
      return t('insights.ui.footer_coverage', {
        start: meta.actual_start_date,
        end: meta.actual_end_date,
        days: String(meta.active_days ?? 0),
        requests: String(meta.total_requests ?? 0),
      });
    }
    return t('insights.ui.empty_footer');
  }, [report, t]);

  return (
    <div className="gb-page-inner" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* Page Header & Filters */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <h1 style={{ margin: 0, fontSize: 20, fontWeight: 700, letterSpacing: '-0.02em' }}>
            {t('nav.insights')}
          </h1>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', gap: 3, background: 'var(--subcard)', padding: 3, borderRadius: 'var(--radius-control)' }}>
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`gb-btn gb-btn-sm ${range === opt.id ? 'gb-btn-primary' : 'gb-btn-ghost'}`}
                onClick={() => setRange(opt.id)}
              >
                {t(opt.labelKey)}
              </button>
            ))}
          </div>

          <select
            className="gb-select"
            value={accountId}
            onChange={(e) => setAccountId(e.target.value)}
            aria-label={t('usage.account.all')}
            style={{ height: 30, fontSize: 12, maxWidth: 168 }}
          >
            <option value="all">{t('usage.account.all')}</option>
            {accounts.map((acc) => {
              const id = String(acc.id ?? '');
              if (!id) return null;
              const label = formatAccountOptionLabel(
                {
                  id,
                  email: String(acc.email ?? ''),
                  name: String(acc.name ?? ''),
                  label: String(acc.name || acc.email || id),
                },
                privacyMaskAccounts,
              );
              return (
                <option key={id} value={id}>
                  {label}
                </option>
              );
            })}
          </select>

          {hasSsh && (
            <select
              className="gb-select"
              value={environmentId}
              onChange={(e) => setEnvironmentId(e.target.value)}
              aria-label={t('ssh.scope.all')}
              style={{ height: 30, fontSize: 12, maxWidth: 150 }}
            >
              <option value="all">{t('ssh.scope.all')}</option>
              <option value="local">{t('ssh.scope.local')}</option>
              <option value="ssh">{t('insights.ui.env.ssh_only')}</option>
              {sshEnvs.map((env) => {
                const id = String(env.environmentId ?? env.id ?? '');
                if (!id) return null;
                return (
                  <option key={id} value={id}>
                    {String(env.hostLabel ?? env.host_label ?? env.label ?? id)}
                  </option>
                );
              })}
            </select>
          )}

          <button
            type="button"
            className="gb-btn gb-btn-sm"
            disabled={loading}
            onClick={() => void fetchInsights(true)}
          >
            <RotateCw size={13} className={loading ? 'gb-spin' : ''} />
            <span>{t('common.refresh')}</span>
          </button>
        </div>
      </div>

      {/* Annual Report Hero Card */}
      <div
        className="gb-card"
        style={{
          padding: '16px 18px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 14,
          background: 'var(--card)',
          borderColor: 'var(--blue-border)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
          <div
            style={{
              width: 38,
              height: 38,
              borderRadius: 10,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: 'var(--icon-blue-bg)',
              border: '1px solid var(--icon-blue-border)',
              color: 'var(--icon-blue)',
              flexShrink: 0,
            }}
          >
            <Sparkles size={18} />
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--text)' }}>
              {t('insights.ui.annual_banner.title', { year: String(availableYears[0] ?? new Date().getFullYear()) })}
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
              {t('insights.ui.annual_banner.subtitle')}
            </div>
          </div>
        </div>
        <button
          type="button"
          className="gb-btn gb-btn-primary gb-btn-sm"
          style={{ flexShrink: 0 }}
          onClick={() => setAnnualOpen(true)}
        >
          <span>{t('insights.ui.annual_banner.cta')}</span>
        </button>
      </div>

      {/* 2x4 Bento Card Grid */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
          gap: 12,
        }}
      >
        {cards.map((card) => {
          const meta = CARD_META[card.id] ?? {
            Icon: Activity,
            color: 'var(--icon-blue)',
            bg: 'var(--icon-blue-bg)',
            border: 'var(--icon-blue-border)',
          };
          const IconComp = meta.Icon;
          const isCollecting = card.id === 'quota_value' && card.data?.status === 'collecting';
          return (
            <button
              key={card.id}
              type="button"
              className="gb-card gb-focusable"
              onClick={() => setSelectedCard(card)}
              style={{
                padding: '14px 16px',
                textAlign: 'left',
                cursor: 'pointer',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  <span
                    style={{
                      width: 26,
                      height: 26,
                      borderRadius: 7,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      background: meta.bg,
                      border: `1px solid ${meta.border}`,
                      color: meta.color,
                      flexShrink: 0,
                    }}
                  >
                    <IconComp size={14} />
                  </span>
                  <span style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--text)' }}>{card.title}</span>
                </div>
                {isCollecting ? (
                  <span className="gb-pill" style={{ background: 'var(--warning-soft)', color: 'var(--warning)', fontSize: 10.5 }}>
                    {t('insights.ui.status.collecting')}
                  </span>
                ) : (
                  <ArrowUpRight size={14} style={{ color: 'var(--text-tertiary)', flexShrink: 0 }} />
                )}
              </div>

              <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' }}>
                <span className="tabular" style={{ fontSize: 22, fontWeight: 700, color: 'var(--text)', lineHeight: 1.15 }}>
                  {card.headline_value || '—'}
                </span>
                {card.headline_unit && (
                  <span style={{ fontSize: 11.5, fontWeight: 600, color: meta.color }}>
                    {card.headline_unit}
                  </span>
                )}
              </div>

              <MiniSparkline values={Array.isArray(card.sparkline) ? card.sparkline : []} color={meta.color} asBars={meta.asBars} />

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
        })}
      </div>

      {/* Footer Coverage */}
      <div style={{ fontSize: 11.5, color: 'var(--text-tertiary)', paddingTop: 2 }}>{footerText}</div>

      {/* Modals */}
      <InsightDetailModal
        open={Boolean(selectedCard)}
        card={selectedCard}
        range={range}
        accountId={accountId}
        environmentId={environmentId}
        onClose={() => setSelectedCard(null)}
      />

      <AnnualReportModal
        open={annualOpen}
        availableYears={availableYears}
        accountId={accountId}
        environmentId={environmentId}
        onClose={() => setAnnualOpen(false)}
      />
    </div>
  );
}
