import type { Dispatch, RefObject, SetStateAction } from 'react';
import {
  Copy,
  Download,
  FileText,
  FolderDown,
  Image as ImageIcon,
  RotateCw,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import type { ExportKind } from './poster-helpers';

export interface AnnualReportTopBarProps {
  standalone: boolean;
  selectedYear: string;
  setSelectedYear: (year: string) => void;
  yearOptions: Array<{ id: string; label: string }>;
  scopeLabel?: string;
  accountId: string;
  environmentId: string;
  maskText?: (raw: string | undefined | null) => string;
  styleMenuRef: RefObject<HTMLDivElement | null>;
  styleMenuOpen: boolean;
  setStyleMenuOpen: Dispatch<SetStateAction<boolean>>;
  exportMenuRef: RefObject<HTMLDivElement | null>;
  exportMenuOpen: boolean;
  setExportMenuOpen: Dispatch<SetStateAction<boolean>>;
  appliedNickname: string;
  nicknameDraft: string;
  setNicknameDraft: (v: string) => void;
  nicknameInputRef: RefObject<HTMLInputElement | null>;
  nicknameInvalidEmail: boolean;
  handleApplyNickname: () => void;
  posterTheme: 'light' | 'dark';
  setPosterTheme: (theme: 'light' | 'dark') => void;
  posterLocale: 'zh-Hans' | 'en';
  setPosterLocale: (loc: 'zh-Hans' | 'en') => void;
  actionsDisabled: boolean;
  exporting: ExportKind | null;
  exportProgress: string;
  handleCopyCurrentPoster: () => Promise<void>;
  handleExport: (kind: Exclude<ExportKind, 'copy'>) => Promise<void>;
  onClose: () => void;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
}

export function AnnualReportTopBar({
  standalone,
  selectedYear,
  setSelectedYear,
  yearOptions,
  scopeLabel,
  accountId,
  environmentId,
  maskText,
  styleMenuRef,
  styleMenuOpen,
  setStyleMenuOpen,
  exportMenuRef,
  exportMenuOpen,
  setExportMenuOpen,
  appliedNickname,
  nicknameDraft,
  setNicknameDraft,
  nicknameInputRef,
  nicknameInvalidEmail,
  handleApplyNickname,
  posterTheme,
  setPosterTheme,
  posterLocale,
  setPosterLocale,
  actionsDisabled,
  exporting,
  exportProgress,
  handleCopyCurrentPoster,
  handleExport,
  onClose,
  t,
}: AnnualReportTopBarProps) {
  return (
      <div
        data-tauri-drag-region={standalone ? '' : undefined}
        style={{
          height: 42,
          padding: '0 14px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <select
            className="gb-select"
            aria-label={t('annual_report.ui.window_title')}
            value={selectedYear}
            onChange={(e) => setSelectedYear(e.target.value)}
            style={{
              height: 25,
              fontSize: 12,
              fontWeight: 600,
              padding: '0 22px 0 8px',
              width: 'auto',
              minWidth: 74,
              flexShrink: 0,
            }}
          >
            {yearOptions.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>

          {scopeLabel && (accountId !== 'all' || environmentId !== 'all') && (() => {
            const safeScope = maskText ? maskText(scopeLabel) : scopeLabel;
            return (
              <span
                className="gb-pill gb-pill-neutral"
                title={safeScope}
                style={{
                  fontSize: 10.5,
                  maxWidth: 108,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {safeScope}
              </span>
            );
          })()}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {/* Edit Popover Trigger (Icon-Only: Theme + Language + Optional Handle) */}
          <div ref={styleMenuRef} style={{ position: 'relative' }}>
            <button
              type="button"
              data-testid="annual-style-btn"
              className={`gb-btn gb-icon-btn${styleMenuOpen ? ' active' : ''}`}
              title={t('annual_report.ui.edit_popover')}
              aria-label={t('annual_report.ui.edit_popover')}
              aria-expanded={styleMenuOpen}
              aria-haspopup="dialog"
              style={{ width: 28, height: 26 }}
              onClick={() => {
                setExportMenuOpen(false);
                setStyleMenuOpen((prev) => {
                  const next = !prev;
                  if (next) {
                    setNicknameDraft(appliedNickname);
                  }
                  return next;
                });
              }}
            >
              <SlidersHorizontal size={13.5} />
            </button>

            {styleMenuOpen && (
              <div
                role="dialog"
                data-testid="annual-style-popover"
                aria-label={t('annual_report.ui.edit_popover')}
                className="gb-dropdown"
                style={{
                  width: 280,
                  padding: 12,
                  right: 0,
                  left: 'auto',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                  zIndex: 60,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
                    {t('annual_report.ui.poster_theme_label')}
                  </span>
                  <div className="gb-segmented" role="group">
                    <button
                      type="button"
                      className={`gb-segmented-btn${posterTheme === 'dark' ? ' active' : ''}`}
                      style={{ height: 22, padding: '0 10px', fontSize: 11.5 }}
                      onClick={() => {
                        if (posterTheme !== 'dark') {
                          setPosterTheme('dark');
                        }
                      }}
                    >
                      {t('insights.ui.export.theme_dark')}
                    </button>
                    <button
                      type="button"
                      className={`gb-segmented-btn${posterTheme === 'light' ? ' active' : ''}`}
                      style={{ height: 22, padding: '0 10px', fontSize: 11.5 }}
                      onClick={() => {
                        if (posterTheme !== 'light') {
                          setPosterTheme('light');
                        }
                      }}
                    >
                      {t('insights.ui.export.theme_light')}
                    </button>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
                    {t('annual_report.ui.poster_language_label')}
                  </span>
                  <div className="gb-segmented" role="group" data-testid="annual-poster-language-segment">
                    <button
                      type="button"
                      data-testid="annual-lang-zh"
                      className={`gb-segmented-btn${posterLocale === 'zh-Hans' ? ' active' : ''}`}
                      style={{ height: 22, padding: '0 10px', fontSize: 11.5 }}
                      onClick={() => {
                        if (posterLocale !== 'zh-Hans') {
                          setPosterLocale('zh-Hans');
                        }
                      }}
                    >
                      {t('annual_report.ui.poster_lang_zh')}
                    </button>
                    <button
                      type="button"
                      data-testid="annual-lang-en"
                      className={`gb-segmented-btn${posterLocale === 'en' ? ' active' : ''}`}
                      style={{ height: 22, padding: '0 10px', fontSize: 11.5 }}
                      onClick={() => {
                        if (posterLocale !== 'en') {
                          setPosterLocale('en');
                        }
                      }}
                    >
                      {t('annual_report.ui.poster_lang_en')}
                    </button>
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                  <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
                    {t('annual_report.ui.nickname_label')}
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <input
                      ref={nicknameInputRef}
                      type="text"
                      className="gb-input"
                      data-testid="annual-nickname-input"
                      value={nicknameDraft}
                      onChange={(e) => setNicknameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          e.stopPropagation();
                          handleApplyNickname();
                        }
                      }}
                      placeholder={t('insights.ui.export.nickname_placeholder')}
                      maxLength={24}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        height: 28,
                        fontSize: 12,
                        borderColor: nicknameInvalidEmail ? 'var(--danger-border)' : undefined,
                      }}
                    />
                    <button
                      type="button"
                      data-testid="annual-nickname-apply"
                      className="gb-btn gb-btn-sm gb-btn-primary"
                      disabled={nicknameInvalidEmail}
                      style={{ height: 28, padding: '0 10px', fontSize: 11.5, flexShrink: 0 }}
                      onClick={handleApplyNickname}
                    >
                      {t('annual_report.ui.nickname_apply')}
                    </button>
                  </div>
                  {nicknameInvalidEmail && (
                    <span style={{ fontSize: 11, color: 'var(--danger)', lineHeight: 1.35 }}>
                      {t('insights.ui.export.nickname_email_rejected')}
                    </span>
                  )}
                </div>

                <div style={{ fontSize: 10.5, color: 'var(--text-tertiary)', lineHeight: 1.4 }}>
                  {t('annual_report.ui.privacy_hint')}
                </div>
              </div>
            )}
          </div>

          {/* Unified Share & Export Menu */}
          <div ref={exportMenuRef} style={{ position: 'relative' }}>
            <button
              type="button"
              data-testid="annual-export-btn"
              className="gb-btn gb-btn-sm gb-btn-primary"
              disabled={actionsDisabled}
              style={{ height: 26, padding: '0 10px', fontSize: 11.5 }}
              onClick={() => {
                setStyleMenuOpen(false);
                setExportMenuOpen((prev) => !prev);
              }}
              aria-expanded={exportMenuOpen}
              aria-haspopup="menu"
            >
              {exporting && exporting !== 'copy' ? <RotateCw size={12.5} className="gb-spin" /> : null}
              <span>
                {exportProgress
                  ? `${t('annual_report.ui.share_menu')} ${exportProgress}`
                  : t('annual_report.ui.share_menu')}
              </span>
            </button>

            {exportMenuOpen && (
              <div
                role="menu"
                className="gb-dropdown"
                style={{ minWidth: 196, right: 0, left: 'auto', zIndex: 60 }}
              >
                <div
                  role="presentation"
                  style={{
                    fontSize: 10.5,
                    fontWeight: 600,
                    color: 'var(--text-tertiary)',
                    padding: '4px 10px 3px',
                    userSelect: 'none',
                  }}
                >
                  {t('annual_report.ui.share_section_current')}
                </div>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="annual-copy-image-item"
                  className="gb-dropdown-item"
                  onClick={() => void handleCopyCurrentPoster()}
                >
                  <Copy size={13} />
                  <span>{t('annual_report.ui.copy_image')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="annual-export-current-png"
                  className="gb-dropdown-item"
                  onClick={() => void handleExport('slide')}
                >
                  <Download size={13} />
                  <span>{t('annual_report.ui.export_current_png')}</span>
                </button>
                <div className="gb-dropdown-sep" />
                <div
                  role="presentation"
                  style={{
                    fontSize: 10.5,
                    fontWeight: 600,
                    color: 'var(--text-tertiary)',
                    padding: '4px 10px 3px',
                    userSelect: 'none',
                  }}
                >
                  {t('annual_report.ui.share_section_full')}
                </div>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="annual-export-all-pngs"
                  className="gb-dropdown-item"
                  onClick={() => void handleExport('batch')}
                >
                  <FolderDown size={13} />
                  <span>{t('annual_report.ui.export_all_pngs')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="annual-export-long-png"
                  className="gb-dropdown-item"
                  onClick={() => void handleExport('long')}
                >
                  <ImageIcon size={13} />
                  <span>{t('annual_report.ui.export_long')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="annual-export-pdf"
                  className="gb-dropdown-item"
                  onClick={() => void handleExport('pdf')}
                >
                  <FileText size={13} />
                  <span>{t('annual_report.ui.export_pdf')}</span>
                </button>
              </div>
            )}
          </div>

          {/* Close Button (Esc / X) */}
          <button
            type="button"
            data-testid="annual-close-btn"
            className="gb-btn gb-btn-ghost gb-icon-btn"
            title={t('common.close_esc')}
            aria-label={t('common.close')}
            style={{ width: 26, height: 26 }}
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </div>
  );
}
