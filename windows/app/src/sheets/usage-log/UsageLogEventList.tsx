import type { ReactNode } from 'react';
import { Copy, Info } from 'lucide-react';
import { BrandIcons } from '../../components/ModelIcon';
import {
  formatCompactTokens,
  formatFullDateTime,
  formatInteger,
  formatOutputTps,
  formatUsd,
  modelRowDisplayLabel,
  maskEmail,
  thinkingEffortDisplayLabel,
} from '../../lib/format';
import type { ResolvedLocale } from '../../lib/i18n';
import { displaySshHostLabel } from '../../lib/ssh';
import type { UsageEventRow } from '../../lib/types';

function renderHighlightedText(text: string, query: string): ReactNode {
  const trimmed = query.trim();
  if (!trimmed) return text;
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(${escaped})`, 'gi');
  const parts = text.split(re);
  if (parts.length <= 1) return text;
  return parts.map((part, idx) =>
    idx % 2 === 1 ? (
      <mark
        key={idx}
        style={{
          background: 'rgba(10, 132, 255, 0.22)',
          color: 'inherit',
          borderRadius: 3,
          padding: '0 2px',
        }}
      >
        {part}
      </mark>
    ) : (
      <span key={idx}>{part}</span>
    ),
  );
}

export interface UsageLogEventListProps {
  rows: UsageEventRow[];
  total: number;
  offset: number;
  pageSize: number;
  totalPages: number;
  pageInput: string;
  setPageInput: (v: string) => void;
  scope: string;
  query: string;
  loading: boolean;
  exporting: boolean;
  reachable?: boolean;
  error: string | null;
  hasActiveFilters: boolean;
  hasSearchQuery: boolean;
  hasScopeFilter: boolean;
  masked: boolean;
  privacyMaskAccounts: boolean;
  locale: ResolvedLocale;
  isDark: boolean;
  normalizedSshHostsCount: number;
  accountOptionsCount: number;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
  maskText: (raw: string | undefined | null) => string;
  handleClearSearchOnly: () => void;
  handleClearAllFilters: () => void;
  handleCopyModelId: (rawModelId: string) => void;
  handlePageStep: (nextOffset: number) => void;
  handleJumpPage: () => void;
  onRetry: () => void;
  onClose: () => void;
}

export function UsageLogEventList({
  rows,
  total,
  offset,
  pageSize,
  totalPages,
  pageInput,
  setPageInput,
  scope,
  query,
  loading,
  exporting,
  reachable = true,
  error,
  hasActiveFilters,
  hasSearchQuery,
  hasScopeFilter,
  masked,
  privacyMaskAccounts,
  locale,
  isDark,
  normalizedSshHostsCount,
  accountOptionsCount,
  t,
  maskText,
  handleClearSearchOnly,
  handleClearAllFilters,
  handleCopyModelId,
  handlePageStep,
  handleJumpPage,
  onRetry,
  onClose,
}: UsageLogEventListProps) {
  return (
    <>
      {/* Event List */}
      <div
        style={{
          flex: 1,
          overflowY: 'auto',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          paddingRight: 2,
        }}
      >
        {rows.length > 0 && (!reachable || error) && (
          <div
            className="gb-subcard"
            data-testid="win-usage-log-offline-banner"
            style={{
              padding: '7px 10px',
              fontSize: 11.5,
              color: 'var(--warning)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <span>
              {!reachable
                ? t('menu_panel.usage.service_offline')
                : t('usage_log.status.read_failed', { error: maskText(error) })}
            </span>
            {reachable && error && (
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                disabled={loading || exporting}
                onClick={onRetry}
              >
                {t('usage.error.retry')}
              </button>
            )}
          </div>
        )}
        {error && rows.length === 0 ? (
          <div style={{ textAlign: 'center', color: 'var(--danger)', padding: 40, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
            <div>{!reachable ? t('menu_panel.usage.service_offline') : t('usage_log.status.read_failed', { error: maskText(error) })}</div>
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              disabled={!reachable || loading || exporting}
              onClick={onRetry}
            >
              {t('usage.error.retry')}
            </button>
          </div>
        ) : loading && rows.length === 0 ? (
          <div style={{ textAlign: 'center', color: 'var(--text-secondary)', padding: 40 }}>
            {t('usage_log.loading_rows')}
          </div>
        ) : rows.length === 0 ? (
          <div style={{ textAlign: 'center', color: 'var(--text-secondary)', padding: 40 }}>
            <div>{hasActiveFilters ? t('usage_log.status.no_match') : t('usage_log.empty.none')}</div>
            {hasActiveFilters && (
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, marginTop: 10 }}>
                {hasSearchQuery && (
                  <button
                    type="button"
                    className="gb-btn gb-btn-sm"
                    data-testid="win-usage-log-clear-search"
                    onClick={handleClearSearchOnly}
                  >
                    {t('usage_log.clear_search')}
                  </button>
                )}
                {hasScopeFilter && (
                  <button
                    type="button"
                    className="gb-btn gb-btn-sm"
                    data-testid="win-usage-log-clear-all"
                    onClick={handleClearAllFilters}
                  >
                    {t('usage_log.clear_all_filters')}
                  </button>
                )}
              </div>
            )}
          </div>
        ) : (
          rows.map((row, idx) => {
            const model = modelRowDisplayLabel(
              { ...row, model: row.model || row.modelId },
              locale,
            );
            const rawModelId = (row.modelId || row.model || '').trim();
            const inp = Number(row.inputTokens ?? row.input_tokens ?? 0);
            const out = Number(row.outputTokens ?? row.output_tokens ?? 0);
            const cached = Number(row.cachedTokens ?? row.cached_tokens ?? 0);
            const cacheWrite = Number(row.cacheWriteTokens ?? row.cache_write_tokens ?? 0);
            const totalTok = Number(row.totalTokens ?? row.total_tokens ?? inp + out + cached + cacheWrite);
            const usd = Number(row.estimatedUsd ?? row.estimated_usd ?? 0);
            const rawTs =
              typeof row.timestamp_seconds === 'number' &&
              Number.isFinite(row.timestamp_seconds) &&
              row.timestamp_seconds > 0
                ? row.timestamp_seconds * 1000
                : row.timestamp;
            const ts = rawTs
              ? typeof rawTs === 'number'
                ? formatFullDateTime(rawTs < 1e12 ? rawTs * 1000 : rawTs)
                : formatFullDateTime(new Date(rawTs))
              : t('usage_event.time_unknown');

            const effortLabel = thinkingEffortDisplayLabel(row.thinkingEffort ?? row.thinking_effort);
            const tpsText = formatOutputTps(row.outputTps ?? row.output_tps);

            const rowEnvId = row.environmentId || row.environment_id || '';
            const rowEnvKind = row.environmentKind || row.environment_kind || '';
            const isRemote = (rowEnvId && rowEnvId !== 'local') || rowEnvKind === 'ssh';
            const remoteHostLabel = isRemote
              ? displaySshHostLabel(
                  row.hostLabel ||
                    row.host_label ||
                    row.environmentLabel ||
                    row.environment_label ||
                    rowEnvId,
                  rowEnvId,
                  masked,
                  locale,
                  t('ssh.remote_fallback'),
                )
              : '';

            const rawAccountEmail = (row.accountEmail ?? row.account_email ?? '').trim();
            const accountBadgeText = rawAccountEmail
              ? privacyMaskAccounts
                ? maskEmail(rawAccountEmail)
                : rawAccountEmail
              : t('usage_event.env.unattributed_account');
            const accountConfidence = (row.accountConfidence ?? row.account_confidence ?? '').trim().toLowerCase();
            const isInferredAccount = accountConfidence === 'inferred';

            return (
              <div
                key={row.id ?? `${idx}-${ts}`}
                className="gb-card"
                style={{
                  padding: '10px 13px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexWrap: 'wrap' }}>
                    <BrandIcons modelId={rawModelId} fallbackName={model} size={14} isDark={isDark} />
                    <span
                      style={{
                        fontSize: 12.5,
                        fontWeight: 600,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        maxWidth: 260,
                      }}
                      title={rawModelId || model}
                    >
                      {renderHighlightedText(model, query)}
                    </span>
                    {rawModelId && (
                      <button
                        type="button"
                        className="gb-btn-ghost"
                        style={{
                          border: 'none',
                          padding: 2,
                          borderRadius: 4,
                          cursor: 'pointer',
                          display: 'inline-flex',
                          alignItems: 'center',
                          color: 'var(--text-secondary)',
                          flexShrink: 0,
                        }}
                        title={t('overview.copy_model_id')}
                        aria-label={t('overview.copy_model_id')}
                        onClick={() => handleCopyModelId(rawModelId)}
                      >
                        <Copy size={11} />
                      </button>
                    )}
                    {effortLabel && (
                      <span
                        className="gb-pill gb-pill-blue"
                        style={{ height: 17, fontSize: 10, padding: '0 6px', flexShrink: 0 }}
                      >
                        {effortLabel}
                      </span>
                    )}
                    {isRemote ? (
                      <span
                        className="gb-pill gb-pill-neutral"
                        style={{ flexShrink: 0 }}
                        title={masked ? remoteHostLabel : t('usage_log.env.ssh_label', { host: remoteHostLabel })}
                        aria-label={masked ? remoteHostLabel : t('usage_log.env.ssh_label', { host: remoteHostLabel })}
                      >
                        {masked ? remoteHostLabel : t('usage_log.env.ssh_label', { host: remoteHostLabel })}
                      </span>
                    ) : normalizedSshHostsCount > 0 ? (
                      <span className="gb-pill gb-pill-neutral" style={{ flexShrink: 0 }}>
                        {t('usage_event.env.local')}
                      </span>
                    ) : null}
                    {(rawAccountEmail || accountOptionsCount > 0) && (
                      <span
                        className="gb-pill gb-pill-neutral gb-pill-truncate"
                        style={{
                          maxWidth: 175,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                          flexShrink: 0,
                        }}
                        title={
                          isInferredAccount
                            ? `${accountBadgeText} · ${t('usage_event.env.inferred_account_tooltip')}`
                            : accountBadgeText
                        }
                      >
                        <span className="gb-ellipsis-text">{accountBadgeText}</span>
                        {isInferredAccount && (
                          <Info
                            size={10}
                            style={{ color: 'var(--warning)', flexShrink: 0 }}
                            aria-label={t('usage_event.env.inferred_account_tooltip')}
                          />
                        )}
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
                    <span className="tabular" style={{ fontSize: 12, fontWeight: 600 }}>
                      {formatCompactTokens(totalTok, locale, true)} Token
                    </span>
                    <span className="tabular" style={{ fontSize: 12, fontWeight: 600, color: 'var(--blue)' }}>
                      {row.priced === false && usd === 0 ? t('menu_panel.usage.unpriced') : formatUsd(usd)}
                    </span>
                  </div>
                </div>
                <div
                  className="tabular"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    fontSize: 11,
                    color: 'var(--text-secondary)',
                  }}
                >
                  <span>
                    {t('usage_event.input')} {formatCompactTokens(inp, locale, true)} ·{' '}
                    {t('usage_event.cache_read')} {formatCompactTokens(cached, locale, true)}
                    {cacheWrite > 0
                      ? ` · ${t('usage_event.cache_write')} ${formatCompactTokens(cacheWrite, locale, true)}`
                      : ''}{' '}
                    · {t('usage_event.output')} {formatCompactTokens(out, locale, true)}
                    {tpsText ? ` · ${tpsText}` : ''}
                  </span>
                  <span style={{ flexShrink: 0 }}>{ts}</span>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Status line */}
      {(!error || rows.length > 0) && (
        <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
          {rows.length > 0
            ? t('usage_log.status.page', {
                scope,
                total: formatInteger(total, locale),
                start: formatInteger(offset + 1, locale),
                end: formatInteger(offset + rows.length, locale),
              })
            : loading
              ? t('usage_log.loading')
              : hasActiveFilters
                ? t('usage_log.status.no_match')
                : t('usage_log.status.empty')}
        </div>
      )}

      {/* Pagination Footer */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: error && rows.length === 0 ? 'flex-end' : 'space-between', gap: 8 }}>
        {(!error || rows.length > 0) && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              disabled={!reachable || loading || exporting || offset <= 0}
              onClick={() => handlePageStep(Math.max(0, offset - pageSize))}
            >
              {t('usage_log.prev_page')}
            </button>
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              disabled={!reachable || loading || exporting || offset + rows.length >= total}
              onClick={() => handlePageStep(offset + pageSize)}
            >
              {t('usage_log.next_page')}
            </button>
            <input
              type="text"
              className="gb-input tabular"
              style={{ width: 46, height: 26, textAlign: 'center' }}
              aria-label={t('usage_log.page_a11y')}
              value={pageInput}
              disabled={!reachable || loading || exporting || total === 0}
              onChange={(e) => setPageInput(e.target.value)}
              onBlur={handleJumpPage}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleJumpPage();
              }}
            />
            <span className="tabular" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
              {t('usage_log.page_count', { pages: formatInteger(totalPages, locale) })}
            </span>
          </div>
        )}
        <button
          type="button"
          className="gb-btn gb-btn-primary"
          disabled={exporting}
          onClick={onClose}
        >
          {t('usage_log.done')}
        </button>
      </div>
    </>
  );
}
