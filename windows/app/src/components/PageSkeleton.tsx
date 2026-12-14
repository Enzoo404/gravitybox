export function PageSkeleton() {
  return (
    <div className="gb-page-inner gb-page-skeleton" aria-busy="true" aria-live="polite">
      <div className="gb-page-skeleton-header">
        <div className="gb-page-skeleton-bar" style={{ width: 124, height: 26 }} />
        <div className="gb-page-skeleton-actions">
          <div className="gb-page-skeleton-bar" style={{ width: 88, height: 28 }} />
          <div className="gb-page-skeleton-bar" style={{ width: 72, height: 28 }} />
        </div>
      </div>

      <div className="gb-card gb-page-skeleton-card">
        <div className="gb-page-skeleton-bar" style={{ width: '32%', height: 18 }} />
        <div className="gb-page-skeleton-bar" style={{ width: '100%', height: 8, borderRadius: 999 }} />
        <div className="gb-page-skeleton-bar" style={{ width: '58%', height: 12 }} />
      </div>

      <div className="gb-page-skeleton-grid-3">
        {[0, 1, 2].map((idx) => (
          <div key={idx} className="gb-card gb-page-skeleton-card">
            <div className="gb-page-skeleton-bar" style={{ width: '54%', height: 12 }} />
            <div className="gb-page-skeleton-bar" style={{ width: '44%', height: 26 }} />
            <div className="gb-page-skeleton-bar" style={{ width: '76%', height: 11 }} />
          </div>
        ))}
      </div>

      <div className="gb-page-skeleton-grid-2">
        {[0, 1].map((idx) => (
          <div key={idx} className="gb-card gb-page-skeleton-card" style={{ minHeight: 132 }}>
            <div className="gb-page-skeleton-bar" style={{ width: '42%', height: 14 }} />
            <div className="gb-page-skeleton-bar" style={{ width: '100%', flex: 1 }} />
          </div>
        ))}
      </div>
    </div>
  );
}
