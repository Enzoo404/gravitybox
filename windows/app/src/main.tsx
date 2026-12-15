import { StrictMode, Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/global.css';
import { ErrorBoundary } from './components/ErrorBoundary';
import { AppProvider } from './context/AppContext';

const MainWindow = lazy(() => import('./windows/MainWindow').then((m) => ({ default: m.MainWindow })));
const TrayWindow = lazy(() => import('./windows/TrayWindow').then((m) => ({ default: m.TrayWindow })));
const AnnualReportWindow = lazy(() =>
  import('./windows/AnnualReportWindow').then((m) => ({ default: m.AnnualReportWindow })),
);

// VC-P3-13 / PE-04: Pre-initialize theme attribute before first React paint (keeps strict CSP without unsafe-inline)
(() => {
  try {
    const cached = localStorage.getItem('gb.theme');
    const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
    const dark = cached === 'dark' || (cached !== 'light' && prefersDark);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  } catch {
    // Ignore storage/matchMedia unavailability
  }
})();

function resolveWindowRole(): 'main' | 'tray' | 'annual' {
  const hash = (window.location.hash || '').toLowerCase();
  if (hash.startsWith('#tray')) return 'tray';
  if (hash.startsWith('#annual')) return 'annual';
  const params = new URLSearchParams(window.location.search);
  if (params.get('window') === 'tray') return 'tray';
  if (params.get('window') === 'annual') return 'annual';
  return 'main';
}

const role = resolveWindowRole();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      {role === 'annual' ? (
        <Suspense fallback={<div style={{ width: '100%', height: '100%', background: 'var(--bg)' }} />}>
          <AnnualReportWindow />
        </Suspense>
      ) : (
        <AppProvider windowRole={role}>
          <Suspense fallback={<div style={{ width: '100%', height: '100%', background: 'var(--bg)' }} />}>
            {role === 'tray' ? <TrayWindow /> : <MainWindow />}
          </Suspense>
        </AppProvider>
      )}
    </ErrorBoundary>
  </StrictMode>,
);
