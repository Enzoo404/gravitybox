import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ChevronRight, Info, RotateCw, X } from 'lucide-react';
import { Modal } from '../components/Modal';
import { TierBadge } from '../components/TierBadge';
import { useApp } from '../context/AppContext';
import {
  displayAccountIdentity,
  formatCompactTokens,
  formatCompactUsd,
  formatUsd,
  normalizeTier,
} from '../lib/format';
import { backendRequest } from '../lib/tauri';
import type { ModelUsageRaw, UsageSummaryReply } from '../lib/types';
import {
  evaluateQuotaPoolEquivalence,
  type QuotaPoolEstimate,
  type UsageQuotaCycleOption,
} from '../lib/usage-cycles';

export interface QuotaEquivalenceModalProps {
  open: boolean;
  onClose: () => void;
  options: UsageQuotaCycleOption[];
  accountName?: string | null;
  accountEmail?: string | null;
  subscriptionTier?: string | null;
  targetAccountId: string | null;
  savedAccountCount?: number;
  refreshingQuota: boolean;
  onRefreshQuota: () => Promise<void> | void;
  onInspectCycle: (option: UsageQuotaCycleOption) => void;
}

interface LedgerWindowQuery {
  key: string;
  startSec: number;
  endExclusiveSec: number;
  accountId: string | null;
}

type RulesSection = 'formula' | 'tiers' | 'cache' | null;

function queryKeyOf(startSec: number, endExclusiveSec: number, accountId: string | null): string {
  return `${startSec}:${endExclusiveSec}:${accountId ?? 'all'}`;
}

export function QuotaEquivalenceModal({
  open,
  onClose,
  options,
  accountName,
  accountEmail,
  subscriptionTier,
  targetAccountId,
  savedAccountCount = 1,
  refreshingQuota,
  onRefreshQuota,
  onInspectCycle,
}: QuotaEquivalenceModalProps) {
  const { t, locale, config, reachable, maskText } = useApp();
  const masked = Boolean(config.privacyMaskAccounts);

  const [ledgerByWindow, setLedgerByWindow] = useState<Record<string, ModelUsageRaw[]>>({});
  const [ledgerErrorsByWindow, setLedgerErrorsByWindow] = useState<Record<string, boolean>>({});
  const [quotaRefreshError, setQuotaRefreshError] = useState<string>('');
  const [loadingKeys, setLoadingKeys] = useState<Set<string>>(() => new Set());
  const [refreshTick, setRefreshTick] = useState(0);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [rulesHighlight, setRulesHighlight] = useState<RulesSection>(null);
  const [rulesTriggerKey, setRulesTriggerKey] = useState<string | null>(null);
  const reqSeqRef = useRef(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const infoBtnRef = useRef<HTMLButtonElement | null>(null);

  // Place initial dialog focus on the modal container itself so opening via mouse
  // does not leave a loud focus ring on any interactive trigger,
  // while keeping full Tab / Shift+Tab / Escape keyboard navigation intact.
  useEffect(() => {
    if (!open) {
      setRulesOpen(false);
      setRulesHighlight(null);
      setRulesTriggerKey(null);
      return;
    }
    const dialogPanel = rootRef.current?.closest<HTMLElement>('[role="dialog"]');
    dialogPanel?.focus();
  }, [open]);

  // Close rules popover on outside pointer click while open.
  useEffect(() => {
    if (!open || !rulesOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (target.closest('[data-rules-trigger="true"]')) return;
      setRulesOpen(false);
      setRulesTriggerKey(null);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
    };
  }, [open, rulesOpen]);

  const handleModalClose = () => {
    if (rulesOpen) {
      setRulesOpen(false);
      setRulesTriggerKey(null);
      infoBtnRef.current?.focus();
      return;
    }
    onClose();
  };

  const toggleRules = (section: RulesSection, triggerKey: string) => {
    if (rulesOpen && rulesTriggerKey === triggerKey) {
      setRulesOpen(false);
      setRulesHighlight(null);
      setRulesTriggerKey(null);
      return;
    }
    setRulesHighlight(section);
    setRulesTriggerKey(triggerKey);
    setRulesOpen(true);
  };

  const windowQueries = useMemo<LedgerWindowQuery[]>(() => {
    const seen = new Map<string, LedgerWindowQuery>();
    for (const opt of options) {
      if (
        !opt.isAvailable ||
        opt.isStale ||
        opt.isExpired ||
        opt.isIdle ||
        opt.startSec === null ||
        opt.endExclusiveSec === null ||
        opt.endExclusiveSec <= opt.startSec ||
        (opt.remainingPct ?? 100) > 95
      ) {
        continue;
      }
      const accId = (opt.targetAccountId ?? targetAccountId ?? '').trim() || null;
      if (!accId && savedAccountCount > 1) {
        continue;
      }
      const key = queryKeyOf(opt.startSec, opt.endExclusiveSec, accId);
      if (!seen.has(key)) {
        seen.set(key, {
          key,
          startSec: opt.startSec,
          endExclusiveSec: opt.endExclusiveSec,
          accountId: accId,
        });
      }
    }
    return Array.from(seen.values());
  }, [options, savedAccountCount, targetAccountId]);

  const windowQueriesRef = useRef<LedgerWindowQuery[]>(windowQueries);
  windowQueriesRef.current = windowQueries;

  const querySignature = useMemo(
    () => windowQueries.map((q) => q.key).join('|'),
    [windowQueries],
  );

  // Strictly read-only ledger aggregation on open — NEVER fires background quota RPCs.
  useEffect(() => {
    if (!open) {
      reqSeqRef.current += 1;
      setLoadingKeys(new Set());
      setLedgerByWindow({});
      setLedgerErrorsByWindow({});
      setQuotaRefreshError('');
      return;
    }
    const queries = windowQueriesRef.current;
    if (!reachable || queries.length === 0) {
      setLedgerByWindow({});
      if (!reachable && queries.length > 0) {
        const errs: Record<string, boolean> = {};
        for (const q of queries) errs[q.key] = true;
        setLedgerErrorsByWindow(errs);
      } else {
        setLedgerErrorsByWindow({});
      }
      setLoadingKeys(new Set());
      return;
    }

    let cancelled = false;
    const seq = ++reqSeqRef.current;
    setLoadingKeys(new Set(queries.map((q) => q.key)));

    void Promise.all(
      queries.map(async (q) => {
        try {
          const reply = await backendRequest<UsageSummaryReply>({
            command: 'usage_summary',
            period: 'custom',
            startSec: q.startSec,
            endExclusiveSec: q.endExclusiveSec,
            environmentId: 'all',
            ...(q.accountId && q.accountId !== 'all' ? { accountId: q.accountId } : {}),
          });
          const rows = reply?.byModel ?? reply?.models ?? [];
          return [q.key, Array.isArray(rows) ? rows : [], false] as const;
        } catch {
          return [q.key, [] as ModelUsageRaw[], true] as const;
        }
      }),
    ).then((entries) => {
      if (cancelled || reqSeqRef.current !== seq) return;
      const next: Record<string, ModelUsageRaw[]> = {};
      const nextErrs: Record<string, boolean> = {};
      for (const [k, rows, failed] of entries) {
        next[k] = rows;
        if (failed) nextErrs[k] = true;
      }
      setLedgerByWindow(next);
      setLedgerErrorsByWindow(nextErrs);
      setLoadingKeys(new Set());
    });

    return () => {
      cancelled = true;
    };
  }, [open, reachable, querySignature, refreshTick]);

  const estimates = useMemo<Array<{ est: QuotaPoolEstimate; isLoading: boolean }>>(() => {
    return options.map((opt) => {
      const rawAcc = (opt.targetAccountId ?? targetAccountId ?? '').trim();
      const multiAccountAmbiguous = !rawAcc && savedAccountCount > 1;
      const winKey =
        !multiAccountAmbiguous && opt.startSec !== null && opt.endExclusiveSec !== null
          ? queryKeyOf(opt.startSec, opt.endExclusiveSec, rawAcc || null)
          : '';
      const isLoading = Boolean(winKey && loadingKeys.has(winKey));
      const models = winKey ? ledgerByWindow[winKey] ?? [] : [];
      const failed = winKey ? Boolean(ledgerErrorsByWindow[winKey]) : false;
      const forceUnavailable =
        multiAccountAmbiguous &&
        opt.isAvailable &&
        !opt.isStale &&
        !opt.isExpired &&
        !opt.isIdle &&
        opt.startSec !== null &&
        opt.endExclusiveSec !== null &&
        opt.endExclusiveSec > opt.startSec &&
        (opt.remainingPct ?? 100) <= 95;
      return {
        est: evaluateQuotaPoolEquivalence(opt, models, failed, forceUnavailable),
        isLoading,
      };
    });
  }, [options, ledgerByWindow, ledgerErrorsByWindow, loadingKeys, savedAccountCount, targetAccountId]);

  const resolvedTier = normalizeTier(subscriptionTier, locale);
  const hasRawIdentity = Boolean((accountName ?? '').trim() || (accountEmail ?? '').trim());
  const identity = displayAccountIdentity(accountName, accountEmail, locale, masked);
  const accountDisplay = useMemo(() => {
    if (!hasRawIdentity) return t('usage.quota_est.no_account');
    const cleanName = (accountName ?? '').trim();
    const cleanEmail = (accountEmail ?? '').trim();
    if (cleanName && cleanEmail && cleanName.toLowerCase() !== cleanEmail.toLowerCase()) {
      return `${identity.name} (${identity.email})`;
    }
    return identity.email || identity.name || t('usage.quota_est.no_account');
  }, [accountEmail, accountName, hasRawIdentity, identity.email, identity.name, t]);

  const handleRefreshClick = async () => {
    if (refreshingQuota) return;
    setRulesOpen(false);
    setQuotaRefreshError('');
    try {
      await onRefreshQuota();
    } catch (err) {
      setQuotaRefreshError(err instanceof Error ? err.message : String(err));
    }
    setRefreshTick((v) => v + 1);
  };

  const renderBadge = (est: QuotaPoolEstimate) => {
    const triggerKey = `badge:${est.option.id}`;
    const makeBadge = (pillClass: string, label: string, section: RulesSection) => (
      <button
        type="button"
        data-rules-trigger="true"
        className={`gb-pill ${pillClass} gb-quota-est-badge gb-quota-est-badge-btn gb-focusable`}
        aria-label={t('usage.quota_est.info_a11y')}
        onClick={() => toggleRules(section, triggerKey)}
      >
        {label}
      </button>
    );

    if (est.status === 'ready') {
      if (est.isUnpriced) return makeBadge('gb-pill-warning', t('usage.quota_est.badge.unpriced'), 'formula');
      if (est.isPartialPricing) return makeBadge('gb-pill-warning', t('usage.quota_est.badge.partial'), 'formula');
      return null;
    }
    if (est.status === 'stale') return makeBadge('gb-pill-warning', t('usage.quota_est.badge.stale'), 'tiers');
    if (est.status === 'ledger_error') return makeBadge('gb-pill-danger', t('usage.quota_est.badge.ledger_error'), 'formula');
    if (est.status === 'low_sample') return makeBadge('gb-pill-neutral', t('usage.quota_est.badge.low'), 'tiers');
    if (est.status === 'idle') return makeBadge('gb-pill-neutral', t('usage.quota_est.badge.idle'), 'tiers');
    if (est.status === 'no_ledger') return makeBadge('gb-pill-neutral', t('usage.quota_est.badge.no_ledger'), 'formula');
    return makeBadge('gb-pill-neutral', t('usage.quota_est.badge.unavailable'), 'formula');
  };

  const renderCard = ({ est, isLoading: cardLoading }: { est: QuotaPoolEstimate; isLoading: boolean }) => {
    const { option } = est;
    const isCaution =
      !cardLoading &&
      (est.status === 'stale' ||
        est.status === 'ledger_error' ||
        (est.status === 'ready' && (est.isPartialPricing || est.isUnpriced)));
    const isReadySurface = !cardLoading && est.status === 'ready';
    const isNeutralTrack =
      !cardLoading &&
      !isCaution &&
      est.status !== 'ready';

    const canInspect =
      !cardLoading &&
      est.status !== 'ledger_error' &&
      option.isAvailable &&
      option.startSec !== null &&
      option.endExclusiveSec !== null &&
      option.endExclusiveSec > (option.startSec ?? 0);

    const guardDescKey =
      est.status === 'low_sample'
        ? 'usage.quota_est.hint.low'
        : est.status === 'idle'
        ? 'usage.quota_est.hint.idle'
        : est.status === 'stale'
        ? 'usage.quota_est.hint.stale'
        : est.status === 'ledger_error'
        ? 'usage.quota_est.hint_title.ledger_error'
        : est.status === 'no_ledger'
        ? 'usage.quota_est.hint.no_ledger'
        : 'usage.quota_est.hint.unavailable';

    const badge = cardLoading ? null : renderBadge(est);
    const showHeaderWindow = !badge && Boolean(option.metaText) && est.status !== 'idle';
    const familyLabel =
      option.familyTitle?.trim() ||
      (option.familyKey && option.familyKey !== 'all' ? option.familyKey : '');
    const displayTitle = familyLabel
      ? t(option.window === '5h' ? 'usage.quota_est.card_title_5h' : 'usage.quota_est.card_title_weekly', {
          family: familyLabel,
        })
      : option.menuTitle;

    const showUsedSummary =
      cardLoading ||
      est.status === 'ready' ||
      est.status === 'low_sample' ||
      est.status === 'no_ledger' ||
      est.status === 'ledger_error' ||
      est.status === 'idle' ||
      (est.status === 'stale' && est.usedPct !== null && est.remainingPct !== null);

    const leftMeta = (() => {
      if (cardLoading && est.usedPct !== null) {
        return t('usage.quota_est.used_only', { used: est.usedPct });
      }
      if (est.status === 'ready' && est.usedPct !== null) {
        const usedPart = t('usage.quota_est.used_only', { used: est.usedPct });
        const spendPart = est.isUnpriced
          ? formatCompactTokens(est.poolTokens, locale, true)
          : `${est.isPartialPricing ? '≥ ' : ''}${formatUsd(est.poolUsd)}`;
        return `${usedPart} · ${spendPart}`;
      }
      if (showUsedSummary && est.usedPct !== null) {
        return t('usage.quota_est.used_only', { used: est.usedPct });
      }
      return option.metaText || t('usage.quota_est.badge.unavailable');
    })();

    const rightMeta =
      showUsedSummary && est.remainingPct !== null
        ? t('usage.quota_est.remaining_only', { rem: est.remainingPct })
        : '';

    const fullTokStr = formatCompactTokens(est.impliedFullTokens ?? 0, locale, true);
    const cacheText =
      est.cacheRatePct !== null ? t('usage.quota_est.cache_rate', { pct: est.cacheRatePct }) : '';

    return (
      <div
        key={option.id}
        data-testid={`win-quota-est-card-${option.id}`}
        className={`gb-quota-est-card ${isReadySurface ? 'is-ready' : 'is-muted'}`}
      >
        {/* Layer 1: Single-line Header (Clean pool title + status badge or clickable window+chevron button) */}
        <div className="gb-quota-est-card-head">
          <span className="gb-quota-est-card-title">{displayTitle}</span>
          <div className="gb-quota-est-card-head-right">
            {badge ? (
              <>
                {badge}
                {canInspect && (
                  <button
                    type="button"
                    className="gb-quota-est-window-btn gb-focusable"
                    data-testid={`win-quota-est-inspect-${option.id}`}
                    aria-label={t('usage.quota_est.view_cycle')}
                    onClick={() => {
                      onClose();
                      onInspectCycle(option);
                    }}
                  >
                    <ChevronRight size={12} strokeWidth={2.2} className="gb-quota-est-window-chevron" aria-hidden="true" />
                  </button>
                )}
              </>
            ) : canInspect ? (
              <button
                type="button"
                className="gb-quota-est-window-btn gb-focusable"
                data-testid={`win-quota-est-inspect-${option.id}`}
                aria-label={t('usage.quota_est.view_cycle')}
                onClick={() => {
                  onClose();
                  onInspectCycle(option);
                }}
              >
                {showHeaderWindow && <span className="gb-quota-est-window-label tabular">{option.metaText}</span>}
                <ChevronRight size={12} strokeWidth={2.2} className="gb-quota-est-window-chevron" aria-hidden="true" />
              </button>
            ) : showHeaderWindow ? (
              <span className="gb-quota-est-card-meta tabular">{option.metaText}</span>
            ) : null}
          </div>
        </div>

        {/* Layer 2: Single Hero Metric + Compact Subline */}
        <div className="gb-quota-est-card-body">
          {cardLoading ? (
            <div className="gb-quota-est-hero-stack">
              <div className="gb-quota-est-hero is-dash">—</div>
              <div className="gb-quota-est-subline">{t('usage.quota_est.loading')}</div>
            </div>
          ) : est.status === 'ready' ? (
            est.isUnpriced ? (
              <div className="gb-quota-est-hero-stack">
                <div className="gb-quota-est-hero tabular">
                  <span className="gb-quota-est-prefix">≈ </span>
                  <span>{fullTokStr}</span>
                  <span className="gb-quota-est-hero-unit"> tokens</span>
                </div>
                <div className="gb-quota-est-subline tabular">
                  {cacheText ? `${t('usage.quota_est.unpriced_value')} · ${cacheText}` : t('usage.quota_est.unpriced_value')}
                </div>
              </div>
            ) : (
              <div className="gb-quota-est-hero-stack">
                <div className="gb-quota-est-hero tabular">
                  <span className="gb-quota-est-prefix">{est.isPartialPricing ? '≥ ' : '≈ '}</span>
                  <span>
                    {(est.impliedFullUsd ?? 0) >= 1_000
                      ? formatCompactUsd(est.impliedFullUsd ?? 0)
                      : formatUsd(est.impliedFullUsd ?? 0)}
                  </span>
                </div>
                <div className="gb-quota-est-subline tabular">
                  {cacheText ? `≈ ${fullTokStr} tokens · ${cacheText}` : `≈ ${fullTokStr} tokens`}
                </div>
              </div>
            )
          ) : (
            <div className="gb-quota-est-hero-stack">
              <div className="gb-quota-est-hero is-dash">—</div>
              <div className="gb-quota-est-subline is-guard">{t(guardDescKey)}</div>
            </div>
          )}

          {/* Layer 3: Progress track + Unified Measured Footer */}
          <div className="gb-quota-est-progress-wrap">
            <div className="gb-quota-est-progress-track">
              <div
                className={`gb-quota-est-progress-fill${isCaution ? ' is-warn' : isNeutralTrack ? ' is-neutral' : ''}`}
                style={{ width: `${showUsedSummary ? Math.max(0, Math.min(100, est.usedPct ?? 0)) : 0}%` }}
              />
            </div>
            <div className="gb-quota-est-measured-row tabular">
              <span className="gb-quota-est-used-summary">{leftMeta}</span>
              {!cardLoading && est.status === 'ledger_error' ? (
                <button
                  type="button"
                  className="gb-quota-est-inspect-btn gb-focusable"
                  data-testid={`win-quota-est-retry-${option.id}`}
                  disabled={!reachable}
                  onClick={() => {
                    if (!reachable) return;
                    setRulesOpen(false);
                    setRefreshTick((v) => v + 1);
                  }}
                >
                  <span>{t('usage.quota_est.retry_ledger')}</span>
                  <ChevronRight size={11} strokeWidth={2.2} aria-hidden="true" />
                </button>
              ) : rightMeta ? (
                <span className="gb-quota-est-measured-meta tabular">{rightMeta}</span>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    );
  };

  return (
    <Modal open={open} onClose={handleModalClose} maxWidth={640} ariaLabelledBy="gb-quota-est-title">
      <div ref={rootRef} data-testid="win-quota-est-modal" className="gb-quota-est-modal">
        {/* Header */}
        <div className="gb-quota-est-header">
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <h2 id="gb-quota-est-title" className="gb-quota-est-title">
                {t('usage.quota_est.title')}
              </h2>
              {resolvedTier && <TierBadge tier={resolvedTier} />}
            </div>
            <div className="gb-quota-est-subtitle" key={masked ? 'masked' : 'clear'}>
              <span className="gb-privacy-text-fade">{accountDisplay}</span>
              <span className="gb-quota-est-dot">·</span>
              <span>{t('usage.quota_est.scope_note')}</span>
            </div>
          </div>

          <button
            ref={infoBtnRef}
            type="button"
            data-rules-trigger="true"
            data-testid="win-quota-est-info-btn"
            className={`gb-quota-est-info-btn gb-focusable${rulesOpen ? ' is-open' : ''}`}
            aria-label={t('usage.quota_est.info_a11y')}
            aria-expanded={rulesOpen}
            onClick={() => {
              toggleRules(null, 'info');
            }}
          >
            <Info size={15} strokeWidth={1.85} aria-hidden="true" />
          </button>
        </div>

        {/* Inline quota refresh error banner */}
        {quotaRefreshError && (
          <div
            data-testid="win-quota-est-error-banner"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 7,
              padding: '7px 10px',
              borderRadius: 8,
              fontSize: 11,
              fontWeight: 500,
              color: 'var(--warning)',
              background: 'color-mix(in srgb, var(--warning) 10%, transparent)',
              border: '1px solid color-mix(in srgb, var(--warning) 28%, transparent)',
            }}
          >
            <AlertTriangle size={12.5} style={{ flexShrink: 0 }} />
            <span>{t('usage.quota_est.quota_refresh_failed', { error: maskText(quotaRefreshError) })}</span>
          </div>
        )}

        {/* Body: 2x2 Pool Comparison Grid */}
        <div className="gb-quota-est-scroll">
          {options.length === 0 ? (
            <div className="gb-quota-est-empty">{t('usage.quota_est.empty')}</div>
          ) : (
            <div className={`gb-quota-est-grid${estimates.length === 1 ? ' is-single' : ''}`}>
              {estimates.map(renderCard)}
            </div>
          )}
        </div>

        <div className="gb-divider" />

        {/* Footer */}
        <div className="gb-quota-est-footer">
          <div className="gb-quota-est-footnote">{t('usage.quota_est.footnote')}</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            <button
              type="button"
              className="gb-btn"
              data-testid="win-quota-est-refresh-btn"
              disabled={!reachable || refreshingQuota}
              onClick={() => void handleRefreshClick()}
            >
              <RotateCw size={12} className={refreshingQuota ? 'gb-spin' : undefined} />
              <span>{t('usage.quota_est.refresh_quota')}</span>
            </button>
            <button
              type="button"
              className="gb-btn gb-btn-primary"
              data-testid="win-quota-est-done-btn"
              onClick={onClose}
            >
              {t('usage_log.done')}
            </button>
          </div>
        </div>

        {/* Rules Explanation Popover */}
        {rulesOpen && (() => {
          const splitTierDesc = (raw: string): [string, string] => {
            const idx = raw.indexOf(' — ');
            if (idx === -1) return ['', raw];
            return [raw.slice(0, idx), raw.slice(idx + 3)];
          };
          const tierRows: Array<{ pct: string; state: string; detail: string }> = [
            { pct: '0%', ...(() => { const [state, detail] = splitTierDesc(t('usage.quota_est.rules.tier_idle')); return { state, detail }; })() },
            { pct: '1%–4%', ...(() => { const [state, detail] = splitTierDesc(t('usage.quota_est.rules.tier_low')); return { state, detail }; })() },
            { pct: '≥ 5%', ...(() => { const [state, detail] = splitTierDesc(t('usage.quota_est.rules.tier_standard')); return { state, detail }; })() },
          ];

          return (
            <div
              ref={popoverRef}
              data-testid="win-quota-est-rules-popover"
              className="gb-quota-est-popover"
              role="dialog"
              aria-label={t('usage.quota_est.rules.title')}
            >
              <div className="gb-quota-est-popover-head">
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <Info size={13.5} strokeWidth={1.9} style={{ color: 'var(--blue-text)', flexShrink: 0 }} aria-hidden="true" />
                  <span className="gb-quota-est-popover-title">{t('usage.quota_est.rules.title')}</span>
                </div>
                <button
                  type="button"
                  className="gb-quota-est-popover-close gb-focusable"
                  aria-label={t('usage_log.done')}
                  onClick={() => {
                    setRulesOpen(false);
                    setRulesTriggerKey(null);
                    infoBtnRef.current?.focus();
                  }}
                >
                  <X size={13} strokeWidth={2} aria-hidden="true" />
                </button>
              </div>

              <div className="gb-quota-est-popover-sep" />

              <div className={`gb-quota-est-popover-sec${rulesHighlight === 'formula' ? ' is-highlighted' : ''}`}>
                <div className="gb-quota-est-popover-sec-title">{t('usage.quota_est.rules.formula_title')}</div>
                <div className="gb-quota-est-popover-sec-body">{t('usage.quota_est.rules.formula_body')}</div>
              </div>

              <div className="gb-quota-est-popover-sep" />

              <div className={`gb-quota-est-popover-sec${rulesHighlight === 'tiers' ? ' is-highlighted' : ''}`}>
                <div className="gb-quota-est-popover-sec-title">{t('usage.quota_est.rules.tiers_title')}</div>
                <div className={`gb-quota-est-popover-tiers${locale === 'en' ? ' is-en' : ''}`}>
                  {tierRows.map((row) => (
                    <div key={row.pct} className="gb-quota-est-popover-tier-row">
                      <span className="gb-quota-est-popover-pct tabular">{row.pct}</span>
                      <span className="gb-quota-est-popover-tier-state">{row.state}</span>
                      <span className="gb-quota-est-popover-tier-detail">{row.detail}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="gb-quota-est-popover-sep" />

              <div className={`gb-quota-est-popover-sec${rulesHighlight === 'cache' ? ' is-highlighted' : ''}`}>
                <div className="gb-quota-est-popover-sec-title">{t('usage.quota_est.rules.cache_title')}</div>
                <div className="gb-quota-est-popover-sec-body">{t('usage.quota_est.rules.cache_body')}</div>
              </div>
            </div>
          );
        })()}
      </div>
    </Modal>
  );
}
