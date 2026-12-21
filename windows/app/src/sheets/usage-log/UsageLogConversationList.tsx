import { ChevronRight } from 'lucide-react';
import { formatCompactTokens, formatInteger, formatUsd } from '../../lib/format';
import type { ResolvedLocale } from '../../lib/i18n';
import { displaySshHostLabel } from '../../lib/ssh';
import type { UsageConversationRow } from '../../lib/types';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatConversationTimeRange(firstTs: number, lastTs: number, unknownLabel: string): string {
  if (!(lastTs > 0)) return unknownLabel;
  const last = new Date(lastTs * 1000);
  const lastDatePart = `${pad2(last.getMonth() + 1)}-${pad2(last.getDate())}`;
  const lastTimePart = `${pad2(last.getHours())}:${pad2(last.getMinutes())}`;
  const lastStr = `${lastDatePart} ${lastTimePart}`;
  if (!(firstTs > 0) || lastTs - firstTs < 60) return lastStr;
  const first = new Date(firstTs * 1000);
  const firstDatePart = `${pad2(first.getMonth() + 1)}-${pad2(first.getDate())}`;
  const firstTimePart = `${pad2(first.getHours())}:${pad2(first.getMinutes())}`;
  const firstStr = `${firstDatePart} ${firstTimePart}`;
  if (firstStr === lastStr) return lastStr;
  if (first.getFullYear() === last.getFullYear() && firstDatePart === lastDatePart) {
    return `${firstStr}–${lastTimePart}`;
  }
  return `${firstStr}–${lastStr}`;
}

export interface UsageLogConversationListProps {
  rows: UsageConversationRow[];
  total: number;
  offset: number;
  pageSize: number;
  totalPages: number;
  pageInput: string;
  setPageInput: (v: string) => void;
  scope: string;
  loading: boolean;
  exporting: boolean;
  error: string | null;
  hasActiveFilters: boolean;
  hasSearchQuery: boolean;
  hasScopeFilter: boolean;
  masked: boolean;
  locale: ResolvedLocale;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
  maskText: (raw: string | undefined | null) => string;
  handleClearSearchOnly: () => void;
  handleClearAllFilters: () => void;
  handleSelectConversation: (conversationId: string, shortCode: string, title?: string) => void;
  handlePageStep: (nextOffset: number) => void;
  handleJumpPage: () => void;
  onRetry: () => void;
  onClose: () => void;
}

export function UsageLogConversationList({
  rows,
  total,
  offset,
  pageSize,
  totalPages,
  pageInput,
  setPageInput,
  scope,
  loading,
  exporting,
  error,
  hasActiveFilters,
  hasSearchQuery,
  hasScopeFilter,
  masked,
  locale,
  t,
  maskText,
  handleClearSearchOnly,
  handleClearAllFilters,
  handleSelectConversation,
  handlePageStep,
  handleJumpPage,
  onRetry,
  onClose,
}: UsageLogConversationListProps) {
  return (
    <>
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
        {error ? (
          <div style={{ textAlign: 'center', color: 'var(--danger)', padding: 40, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
            <div>{t('usage_log.status.read_failed', { error: maskText(error) })}</div>
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              disabled={loading || exporting}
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
            <div>{hasActiveFilters ? t('usage_log.status.no_match') : t('usage_log.conv.empty')}</div>
            {hasActiveFilters && (
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, marginTop: 10 }}>
                {hasSearchQuery && (
                  <button type="button" className="gb-btn gb-btn-sm" onClick={handleClearSearchOnly}>
                    {t('usage_log.clear_search')}
                  </button>
                )}
                {hasScopeFilter && (
                  <button type="button" className="gb-btn gb-btn-sm" onClick={handleClearAllFilters}>
                    {t('usage_log.clear_all_filters')}
                  </button>
                )}
              </div>
            )}
          </div>
        ) : (
          rows.map((row) => {
            const code = row.short_code || row.conversation_id.slice(0, 6).toUpperCase();
            const rawTitle = (row.title ?? '').trim();
            const rawWorkspace = (row.workspace_name ?? '').trim();
            const sourceKind = row.source_kind ?? 'ide';
            const displayTitle = masked
              ? t('usage_log.conv.masked_title', { code })
              : rawTitle
                ? rawTitle
                : sourceKind === 'cli'
                  ? t('usage_log.conv.cli_title', { code })
                  : t('usage_log.conv.untitled', { code });
            const workspaceDisplay = !masked && rawWorkspace ? rawWorkspace : '';

            const isSsh = row.environment_kind === 'ssh' || row.environment_id.startsWith('ssh:');
            const sshHost = isSsh
              ? displaySshHostLabel(
                  row.environment_label || row.environment_id,
                  row.environment_id,
                  masked,
                  locale,
                  t('ssh.remote_fallback'),
                )
              : '';
            const timeText = formatConversationTimeRange(
              row.first_timestamp_seconds,
              row.last_timestamp_seconds,
              t('usage_event.time_unknown'),
            );
            const metaParts: string[] = [timeText];
            if (row.turn_count > 0) {
              metaParts.push(t('usage_log.conv.turns', { count: formatInteger(row.turn_count, locale) }));
            }
            metaParts.push(t('usage_log.conv.requests', { count: formatInteger(row.request_count, locale) }));
            const subagentCount = row.subagent_count ?? 0;
            if (subagentCount > 0) {
              metaParts.push(t('usage_log.conv.subagents', { count: formatInteger(subagentCount, locale) }));
            }
            const costText =
              row.priced && typeof row.estimated_usd === 'number' && Number.isFinite(row.estimated_usd)
                ? formatUsd(row.estimated_usd)
                : '—';

            return (
              <button
                key={row.conversation_id}
                type="button"
                className="gb-subcard"
                data-testid={`win-usage-conv-row-${code}`}
                aria-label={t('usage_log.conv.row_a11y', {
                  code,
                  count: formatInteger(row.request_count, locale),
                })}
                onClick={() => handleSelectConversation(row.conversation_id, code, rawTitle || undefined)}
                style={{
                  width: '100%',
                  textAlign: 'left',
                  padding: '10px 12px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  cursor: 'pointer',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <span
                    style={{
                      fontWeight: 600,
                      fontSize: 12.5,
                      color: 'var(--text)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      minWidth: 0,
                    }}
                  >
                    {displayTitle}
                  </span>
                  {workspaceDisplay && (
                    <span
                      className="gb-pill"
                      style={{
                        height: 18,
                        fontSize: 10,
                        padding: '0 6px',
                        maxWidth: 132,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        flexShrink: 0,
                      }}
                    >
                      {workspaceDisplay}
                    </span>
                  )}
                  {isSsh && (
                    <span
                      className="gb-pill gb-pill-blue"
                      style={{ height: 18, fontSize: 10, padding: '0 6px', flexShrink: 0 }}
                    >
                      {t('usage_log.env.ssh_label', { host: sshHost })}
                    </span>
                  )}
                  <span style={{ flex: 1 }} />
                  <span
                    className="tabular"
                    style={{
                      fontWeight: 600,
                      fontSize: 12.5,
                      color: row.priced ? 'var(--text)' : 'var(--text-secondary)',
                      flexShrink: 0,
                    }}
                  >
                    {costText}
                  </span>
                  <ChevronRight size={13} style={{ color: 'var(--text-secondary)', flexShrink: 0 }} />
                </div>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 12,
                    fontSize: 11,
                    color: 'var(--text-secondary)',
                    minWidth: 0,
                  }}
                >
                  <span
                    className="tabular"
                    style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}
                  >
                    {metaParts.join(' · ')}
                  </span>
                  <span style={{ flex: 1 }} />
                  <span className="tabular" style={{ fontWeight: 500, color: 'var(--text)', flexShrink: 0 }}>
                    {formatCompactTokens(row.total_tokens, locale, true)} tok
                  </span>
                </div>
              </button>
            );
          })
        )}
      </div>

      {/* Footer / Pagination */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {!error && (
          <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
            {rows.length > 0
              ? t('usage_log.conv.status_page', {
                  scope: scope || t('usage_log.scope.default'),
                  total: formatInteger(total, locale),
                  start: formatInteger(offset + 1, locale),
                  end: formatInteger(offset + rows.length, locale),
                })
              : loading
                ? t('usage_log.loading')
                : hasActiveFilters
                  ? t('usage_log.status.no_match')
                  : t('usage_log.conv.empty')}
          </div>
        )}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: error ? 'flex-end' : 'space-between', gap: 8 }}>
          {!error && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                disabled={loading || exporting || offset <= 0}
                onClick={() => handlePageStep(Math.max(0, offset - pageSize))}
              >
                {t('usage_log.prev_page')}
              </button>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                disabled={loading || exporting || offset + rows.length >= total}
                onClick={() => handlePageStep(offset + pageSize)}
              >
                {t('usage_log.next_page')}
              </button>
              <input
                type="text"
                className="gb-input tabular"
                aria-label={t('usage_log.page_a11y')}
                style={{ width: 48, height: 28, textAlign: 'center', padding: '0 6px' }}
                value={pageInput}
                disabled={loading || exporting || total === 0}
                onChange={(e) => setPageInput(e.target.value)}
                onBlur={handleJumpPage}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleJumpPage();
                }}
              />
              <span className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                {t('usage_log.page_count', { pages: formatInteger(totalPages, locale) })}
              </span>
            </div>
          )}
          <button type="button" className="gb-btn gb-btn-primary" disabled={exporting} onClick={onClose}>
            {t('usage_log.done')}
          </button>
        </div>
      </div>
    </>
  );
}
