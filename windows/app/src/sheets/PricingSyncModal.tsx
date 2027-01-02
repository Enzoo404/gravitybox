import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, RotateCw } from 'lucide-react';
import { Modal } from '../components/Modal';
import { useApp } from '../context/AppContext';
import { backendRequest, openExternalUrl } from '../lib/tauri';
import type { PricingPayload } from '../lib/types';
import {
  canRecheckPricing,
  resolvePricingModalHeaderState,
  shouldLoadPricingOnModalState,
} from './pricing-modal-helpers';

function fmtRate(val: number | undefined): string {
  if (val === undefined || !Number.isFinite(val)) return '$0.00';
  const s = val.toFixed(4).replace(/\.?0+$/, '');
  const parts = s.split('.');
  if (parts.length === 1) return `$${parts[0]}.00`;
  if (parts[1].length === 1) return `$${parts[0]}.${parts[1]}0`;
  return `$${s}`;
}

function fmtThreshold(tokens: number): string {
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`;
  if (tokens >= 1_000 && tokens % 1_000 === 0) return `${tokens / 1_000}K`;
  return String(tokens);
}

function fmtCheckTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function availabilityRank(av?: string): number {
  if (av === 'available') return 0;
  if (av === 'tier_locked') return 1;
  if (av === 'other_tier_only') return 2;
  if (av === 'retired') return 3;
  return 0;
}

function familyRank(key: string): number {
  const l = key.toLowerCase();
  if (l.startsWith('gemini-')) return 0;
  if (l.startsWith('claude-')) return 1;
  if (l.startsWith('gpt-') || /^o[1-9]\d*/.test(l)) return 2;
  return 3;
}

function seriesRank(key: string, brand: number): number {
  const l = key.toLowerCase();
  if (brand === 0) {
    if (l.includes('flash-lite')) return 3;
    if (l.includes('flash')) return 2;
    if (l.includes('pro')) return 1;
    return 0;
  }
  if (brand === 1) {
    if (l.includes('sonnet')) return 1;
    if (l.includes('haiku')) return 2;
    return 0;
  }
  if (brand === 2) {
    if (l.includes('mini') || l.includes('nano') || l.includes('oss')) return 1;
    return 0;
  }
  return 0;
}

function extractVersionTuple(key: string): number[] {
  const m = key.match(/(\d+(?:[.-]\d+)*)/);
  if (!m) return [0];
  return m[1].split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0);
}

function compareFamilyAndVersion(a: string, b: string): number {
  const fa = familyRank(a);
  const fb = familyRank(b);
  if (fa !== fb) return fa - fb;
  const va = extractVersionTuple(a);
  const vb = extractVersionTuple(b);
  const len = Math.max(va.length, vb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (vb[i] ?? 0) - (va[i] ?? 0);
    if (diff !== 0) return diff;
  }
  const sa = seriesRank(a, fa);
  const sb = seriesRank(b, fb);
  if (sa !== sb) return sa - sb;
  return a.localeCompare(b);
}

export function PricingSyncModal({
  open,
  initialPayload,
  onClose,
}: {
  open: boolean;
  initialPayload?: PricingPayload | null;
  onClose: () => void;
}) {
  const { t, reachable, fetchDashboard, fetchUsage, showToast, maskText } = useApp();
  const [payload, setPayload] = useState<PricingPayload | null>(initialPayload ?? null);
  const [checking, setChecking] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retiredExpanded, setRetiredExpanded] = useState(false);
  const reqSeqRef = useRef(0);
  const payloadRef = useRef<PricingPayload | null>(payload);
  payloadRef.current = payload;
  const loadErrorRef = useRef<string | null>(loadError);
  loadErrorRef.current = loadError;
  const prevReachableRef = useRef(reachable);
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    const reconnected = !prevReachableRef.current && reachable;
    prevReachableRef.current = reachable;
    if (!open) {
      reqSeqRef.current += 1;
      setChecking(false);
      setLoadError(null);
      return;
    }
    if (initialPayload && !reconnected) {
      reqSeqRef.current += 1;
      setPayload(initialPayload);
      setLoadError(null);
      setChecking(false);
      return;
    }
    if (!reachable) {
      reqSeqRef.current += 1;
      setChecking(false);
      if (payloadRef.current === null) {
        setLoadError(tRef.current('backend.error.not_connected'));
      }
      return;
    }
    if (
      !shouldLoadPricingOnModalState({
        open,
        reachable,
        hasPayload: payloadRef.current !== null,
        hasLoadError: Boolean((loadErrorRef.current ?? '').trim()),
        hasInitialPayload: Boolean(initialPayload),
        reconnected,
      })
    ) {
      return;
    }
    const seq = ++reqSeqRef.current;
    setChecking(true);
    setLoadError(null);
    void backendRequest<PricingPayload>({ command: 'api_pricing_get' })
      .then((res) => {
        if (reqSeqRef.current !== seq) return;
        setPayload(res);
        setLoadError(null);
      })
      .catch((e) => {
        if (reqSeqRef.current !== seq) return;
        const msg = e instanceof Error ? e.message : String(e);
        setLoadError(msg);
        showToast(msg, true);
      })
      .finally(() => {
        if (reqSeqRef.current === seq) {
          setChecking(false);
        }
      });
    return () => {
      reqSeqRef.current += 1;
    };
  }, [open, initialPayload, reachable, showToast]);

  const handleRecheck = async () => {
    if (!canRecheckPricing({ reachable, checking })) return;
    const seq = ++reqSeqRef.current;
    setChecking(true);
    setLoadError(null);
    try {
      const res = await backendRequest<PricingPayload>({ command: 'pricing_sync_check' });
      if (reqSeqRef.current !== seq) return;
      setPayload(res);
      setLoadError(null);
      if (res.synced) {
        void fetchDashboard(true);
        void fetchUsage('today', true);
      }
    } catch (err) {
      if (reqSeqRef.current !== seq) return;
      const msg = err instanceof Error ? err.message : String(err);
      setLoadError(msg);
      showToast(t('pricing_sheet.check_failed', { error: msg }), true);
    } finally {
      if (reqSeqRef.current === seq) {
        setChecking(false);
      }
    }
  };

  const prices = payload?.prices ?? {};
  const retiredPrices = payload?.retiredPrices ?? {};
  const allRateEntries = { ...retiredPrices, ...prices };
  const catalogState = payload?.modelCatalogState ?? payload?.catalogState ?? {};
  const pricingStatus = payload?.pricingStatus ?? {};
  const unpricedLive = payload?.unpricedLiveModels ?? [];

  const allKeys = Object.keys(prices);
  const currentKeys: string[] = [];
  const otherTierKeys: string[] = [];
  const retiredKeySet = new Set<string>(Object.keys(retiredPrices));

  for (const key of allKeys) {
    const av = catalogState[key]?.availability;
    if (av === 'retired') retiredKeySet.add(key);
    else if (av === 'other_tier_only') otherTierKeys.push(key);
    else currentKeys.push(key);
  }
  const retiredKeys = Array.from(retiredKeySet);

  const sortCurrentOrOther = (list: string[]) =>
    [...list].sort((a, b) => {
      const oa = catalogState[a]?.hostOrder;
      const ob = catalogState[b]?.hostOrder;
      if (oa !== undefined && ob !== undefined) {
        return oa !== ob ? oa - ob : compareFamilyAndVersion(a, b);
      }
      if (oa !== undefined) return -1;
      if (ob !== undefined) return 1;
      const ra = availabilityRank(catalogState[a]?.availability);
      const rb = availabilityRank(catalogState[b]?.availability);
      if (ra !== rb) return ra - rb;
      return compareFamilyAndVersion(a, b);
    });

  const sortedCurrent = sortCurrentOrOther(currentKeys);
  const sortedOther = sortCurrentOrOther(otherTierKeys);
  const sortedRetired = [...retiredKeys].sort(compareFamilyAndVersion);

  const activeCount = allKeys.length + unpricedLive.length;
  const modelCount = activeCount > 0 ? activeCount : (payload?.status?.modelCount ?? 0);
  const version = payload?.version ?? payload?.status?.feedVersion ?? payload?.status?.version ?? '';
  const healedRecords = payload?.healedCount ?? payload?.healedRecords ?? 0;
  const { isInitialLoading, effectiveSynced, activeError } = resolvePricingModalHeaderState({
    payload,
    checking,
    loadError,
    reachable,
  });
  const lastCheckMs =
    payload?.status?.lastCheckAt ??
    payload?.status?.lastCheckedAt ??
    payload?.status?.lastSyncAt ??
    payload?.status?.lastSyncedAt ??
    0;

  const activeTierLabel =
    sortedCurrent
      .map((k) => (catalogState[k]?.activeTier ?? '').trim())
      .find((tier) => tier.length > 0) ?? '';
  const currentSectionTitle = activeTierLabel
    ? t('pricing_sheet.section.current_named', { tier: activeTierLabel })
    : t('pricing_sheet.section.current');

  const headerTitle = isInitialLoading
    ? t('usage_log.loading')
    : effectiveSynced
      ? healedRecords > 0
        ? t('pricing_sheet.synced_healed')
        : t('pricing_sheet.synced')
      : t('pricing_sheet.sync_incomplete');
  const headerSub = isInitialLoading
    ? ''
    : effectiveSynced
      ? healedRecords > 0
        ? t('pricing_sheet.healed_sub', { count: healedRecords })
        : ''
      : activeError
        ? t('pricing_sheet.check_hint', { error: maskText(activeError) })
        : t('pricing_sheet.remote_unreachable');

  const summaryPillText = lastCheckMs > 0
    ? t('pricing_sheet.pill.count', {
        state: effectiveSynced
          ? t('pricing_sheet.pill.synced_at', { time: fmtCheckTime(lastCheckMs) })
          : t('pricing_sheet.pill.checked_at', { time: fmtCheckTime(lastCheckMs) }),
        count: modelCount,
      })
    : version && version !== 'unknown'
      ? t('pricing_sheet.pill.version_count', { version, count: modelCount })
      : t('pricing_sheet.pill.active_count', { count: modelCount });

  const renderRateCard = (key: string, dimmed = false) => {
    const entry = allRateEntries[key];
    if (!entry) return null;
    const cat = catalogState[key];
    const displayName = cat?.displayName || entry.displayName || '';
    const state =
      pricingStatus[key] ||
      entry.provenance?.verification ||
      entry.provenance?.state ||
      entry.state ||
      cat?.state ||
      'historical';
    const checkedAt = entry.provenance?.checkedAt || '';
    const validUntil = entry.provenance?.validUntil || '';
    const sourceUrl = entry.provenance?.sourceUrl || '';

    const stateLabel =
      state === 'confirmed'
        ? t('pricing_sheet.state.confirmed')
        : state === 'user'
        ? t('pricing_sheet.state.user')
        : state === 'expired'
        ? t('pricing_sheet.state.expired')
        : t('pricing_sheet.state.historical');

    let pillText = '';
    let pillClass = 'gb-pill-neutral';
    let showHistoricalInline = false;

    if (state === 'expired') {
      pillText = stateLabel;
      pillClass = 'gb-pill-warning';
    } else if (state === 'user') {
      pillText = stateLabel;
      pillClass = 'gb-pill-blue';
    } else if (dimmed) {
      pillText = t('pricing_sheet.availability.retired');
      pillClass = 'gb-pill-neutral';
    } else if (cat?.availability === 'tier_locked') {
      pillText = t('pricing_sheet.availability.tier_locked');
      pillClass = 'gb-pill-warning';
    } else if (cat?.availability === 'other_tier_only') {
      const tiers = (cat.availableInTiers ?? cat.tiers ?? []).map((x) => x.trim()).filter(Boolean);
      pillText = tiers.length > 0
        ? t('pricing_sheet.availability.other_tier_named', { tiers: tiers.join('/') })
        : t('pricing_sheet.availability.other_tier');
      pillClass = 'gb-pill-neutral';
    } else if (state === 'historical') {
      showHistoricalInline = true;
    }

    const rateParts = [
      t('pricing_sheet.rate.input', { rate: fmtRate(entry.input) }),
      t('pricing_sheet.rate.cache_read', { rate: fmtRate(entry.cached) }),
    ];
    if (entry.cacheWrite !== undefined) {
      if (entry.cacheWrite > 0) {
        rateParts.push(t('pricing_sheet.rate.cache_write', { rate: fmtRate(entry.cacheWrite) }));
      } else if (entry.cacheWrite === 0) {
        rateParts.push(t('pricing_sheet.rate.cache_write_free'));
      }
    }
    rateParts.push(t('pricing_sheet.rate.output', { rate: fmtRate(entry.output) }));

    const contextTierLines = (entry.contextTiers ?? [])
      .filter((tier) => Number.isFinite(tier.thresholdTokens) && tier.thresholdTokens > 0)
      .map((tier) => {
        const parts = [
          t('pricing_sheet.rate.input', { rate: fmtRate(tier.input) }),
          t('pricing_sheet.rate.cache_read', { rate: fmtRate(tier.cached) }),
        ];
        if (tier.cacheWrite !== undefined) {
          if (tier.cacheWrite > 0) {
            parts.push(t('pricing_sheet.rate.cache_write', { rate: fmtRate(tier.cacheWrite) }));
          } else if (tier.cacheWrite === 0) {
            parts.push(t('pricing_sheet.rate.cache_write_free'));
          }
        }
        parts.push(t('pricing_sheet.rate.output', { rate: fmtRate(tier.output) }));
        return t('pricing_sheet.rate.context_tier', {
          threshold: fmtThreshold(tier.thresholdTokens),
          rates: parts.join(' · '),
        });
      });

    return (
      <div
        key={key}
        style={{
          padding: '6px 4px',
          display: 'flex',
          flexDirection: 'column',
          gap: 5,
          opacity: dimmed ? 0.8 : 1,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 7, minWidth: 0 }}>
            <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>
              {displayName && displayName.toLowerCase() !== key.toLowerCase() ? displayName : key}
            </span>
            {displayName && displayName.toLowerCase() !== key.toLowerCase() && (
              <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{key}</span>
            )}
          </div>
          {pillText && (
            <span className={`gb-pill ${pillClass}`}>{pillText}</span>
          )}
        </div>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexWrap: 'wrap',
            fontSize: 11.5,
          }}
        >
          <span className="tabular" style={{ fontWeight: 500, color: 'var(--text)' }}>
            {rateParts.join(' · ')}
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 10.5, color: 'var(--text-secondary)' }}>
            {showHistoricalInline && <span>{stateLabel}</span>}
            {checkedAt && <span>{t('pricing_sheet.date.checked_at', { date: checkedAt })}</span>}
            {validUntil && (
              <span title={validUntil}>{t('pricing_sheet.date.valid_until', { date: validUntil.slice(0, 10) })}</span>
            )}
            {sourceUrl.startsWith('https://') && (
              <button
                type="button"
                style={{
                  border: 'none',
                  background: 'transparent',
                  padding: 0,
                  color: 'var(--blue-text)',
                  cursor: 'pointer',
                  fontSize: 10.5,
                  fontWeight: 500,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 2,
                }}
                onClick={() =>
                  void openExternalUrl(sourceUrl).catch((e) =>
                    showToast(e instanceof Error ? e.message : String(e), true),
                  )
                }
              >
                <span>{t('pricing_sheet.source_link')}</span>
              </button>
            )}
          </div>
        </div>
        {contextTierLines.map((line, idx) => (
          <div key={idx} className="tabular" style={{ fontSize: 10.5, color: 'var(--text-secondary)' }}>
            {line}
          </div>
        ))}
      </div>
    );
  };

  return (
    <Modal open={open} onClose={onClose} maxWidth={650} ariaLabelledBy="gb-pricing-sync-title">
      <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 12, maxHeight: '85vh' }}>
        {/* Header */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <div
              className="gb-icon-badge"
              style={{
                width: 32,
                height: 32,
                background: isInitialLoading
                  ? 'var(--blue-soft)'
                  : effectiveSynced
                    ? 'var(--success-soft)'
                    : 'var(--warning-soft)',
                border: isInitialLoading
                  ? '0.5px solid var(--blue-border)'
                  : effectiveSynced
                    ? '0.5px solid var(--success-border)'
                    : '0.5px solid var(--warning-border)',
                color: isInitialLoading
                  ? 'var(--blue-text)'
                  : effectiveSynced
                    ? 'var(--success)'
                    : 'var(--warning)',
              }}
            >
              {isInitialLoading ? (
                <RotateCw size={15} className="gb-spin" />
              ) : effectiveSynced ? (
                <CheckCircle2 size={16} />
              ) : (
                <AlertTriangle size={16} />
              )}
            </div>
            <div style={{ minWidth: 0 }}>
              <div id="gb-pricing-sync-title" style={{ fontSize: 16, fontWeight: 700 }}>{headerTitle}</div>
              {headerSub && (
                <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 1 }}>
                  {headerSub}
                </div>
              )}
            </div>
          </div>
          {modelCount > 0 && (
            <span className={`gb-pill ${effectiveSynced ? 'gb-pill-blue' : 'gb-pill-warning'}`}>
              {summaryPillText}
            </span>
          )}
        </div>

        {/* Scrollable Model Pricing List */}
        <div
          className="gb-card"
          style={{
            flex: '0 1 auto',
            maxHeight: '56vh',
            overflowY: 'auto',
            padding: 12,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          {unpricedLive.length > 0 && (
            <div
              style={{
                padding: '9px 11px',
                borderRadius: 9,
                background: 'var(--warning-soft)',
                border: '0.5px solid var(--warning-border)',
                fontSize: 11.5,
                color: 'var(--warning)',
              }}
            >
              {t('pricing_sheet.unpriced_summary_banner', { count: unpricedLive.length })}
            </div>
          )}

          {unpricedLive.map((m, idx) => (
            <div key={m.key}>
              {idx > 0 && <div className="gb-divider" style={{ marginBottom: 6 }} />}
              <div style={{ padding: '6px 4px', display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 7, minWidth: 0 }}>
                  <span style={{ fontSize: 13, fontWeight: 600 }}>{m.displayName || m.key}</span>
                  {m.displayName && m.displayName.toLowerCase() !== m.key.toLowerCase() && (
                    <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{m.key}</span>
                  )}
                </div>
                <span className="gb-pill gb-pill-warning">
                  {m.disabled
                    ? t('pricing_sheet.availability.unpriced_locked')
                    : t('pricing_sheet.availability.unpriced_live')}
                </span>
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                {Array.isArray(m.variants) && m.variants.length > 0
                  ? t('pricing_sheet.unpriced_variants', { variants: m.variants.join(' · ') })
                  : t('pricing_sheet.unpriced_live_desc')}
              </div>
              </div>
            </div>
          ))}

          {sortedCurrent.length > 0 && (
            <>
              {(sortedOther.length > 0 || unpricedLive.length > 0 || activeTierLabel) && (
                <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-secondary)', paddingTop: 2 }}>
                  {currentSectionTitle}
                </div>
              )}
              {sortedCurrent.map((k, idx) => (
                <div key={k}>
                  {idx > 0 && <div className="gb-divider" style={{ marginBottom: 6 }} />}
                  {renderRateCard(k)}
                </div>
              ))}
            </>
          )}

          {sortedOther.length > 0 && (
            <>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-secondary)', paddingTop: 6 }}>
                {t('pricing_sheet.section.other_tier')}
              </div>
              {sortedOther.map((k, idx) => (
                <div key={k}>
                  {idx > 0 && <div className="gb-divider" style={{ marginBottom: 6 }} />}
                  {renderRateCard(k)}
                </div>
              ))}
            </>
          )}

          {sortedRetired.length > 0 && (
            <div style={{ paddingTop: 6 }}>
              <button
                type="button"
                className="gb-btn gb-btn-ghost gb-btn-sm"
                style={{ paddingLeft: 4 }}
                onClick={() => setRetiredExpanded((v) => !v)}
              >
                <span>
                  {retiredExpanded
                    ? t('pricing_sheet.retired.toggle_expanded', { count: sortedRetired.length })
                    : t('pricing_sheet.retired.toggle_collapsed', { count: sortedRetired.length })}
                </span>
              </button>
              {retiredExpanded && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>
                  {sortedRetired.map((k, idx) => (
                    <div key={k}>
                      {idx > 0 && <div className="gb-divider" style={{ marginBottom: 6 }} />}
                      {renderRateCard(k, true)}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {allKeys.length === 0 && sortedRetired.length === 0 && unpricedLive.length === 0 && !checking && (
            <div style={{ textAlign: 'center', color: 'var(--text-secondary)', padding: 36 }}>
              {t('pricing_sheet.empty')}
            </div>
          )}
        </div>

        <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{t('pricing_sheet.note')}</div>

        <div className="gb-divider" />

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button
            type="button"
            className="gb-btn"
            disabled={!canRecheckPricing({ reachable, checking })}
            onClick={handleRecheck}
          >
            <RotateCw size={12} className={checking ? 'gb-spin' : undefined} />
            <span>{t('pricing_sheet.recheck')}</span>
          </button>
          <button type="button" className="gb-btn gb-btn-primary" onClick={onClose}>
            {t('pricing_sheet.done')}
          </button>
        </div>
      </div>
    </Modal>
  );
}
