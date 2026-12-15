import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
  locale?: 'zh-Hans' | 'en';
  fallbackTitle?: string;
  fallbackDescription?: string;
  reloadLabel?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    hasError: false,
    message: '',
  };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    const message = error instanceof Error ? error.message : String(error ?? '');
    return { hasError: true, message };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Keep boundary resilient without leaking PII or crashing WebView
  }

  private handleReload = (): void => {
    this.setState({ hasError: false, message: '' });
    if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
      window.location.reload();
    }
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }
    const isZh = this.props.locale
      ? this.props.locale === 'zh-Hans'
      : typeof navigator !== 'undefined' && /^zh\b/i.test(navigator.language || '');
    const title = this.props.fallbackTitle ?? (isZh ? '界面渲染异常' : 'Something went wrong');
    const description =
      this.props.fallbackDescription ??
      (isZh
        ? '渲染当前视图时发生意外错误，可重新加载以恢复。'
        : 'An unexpected error occurred while rendering this view. Reload to recover.');
    const reloadLabel = this.props.reloadLabel ?? (isZh ? '重新加载' : 'Reload');

    return (
      <div
        role="alert"
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 10,
          width: '100%',
          height: '100%',
          minHeight: 240,
          padding: 24,
          textAlign: 'center',
          background: 'var(--bg)',
          color: 'var(--text)',
          boxSizing: 'border-box',
        }}
      >
        <div style={{ fontSize: 15, fontWeight: 600 }}>{title}</div>
        <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', maxWidth: 420 }}>{description}</div>
        <button type="button" className="gb-btn gb-btn-primary gb-btn-sm" onClick={this.handleReload}>
          {reloadLabel}
        </button>
      </div>
    );
  }
}
