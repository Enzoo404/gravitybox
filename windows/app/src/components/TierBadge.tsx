import { Sparkles } from 'lucide-react';

export function TierBadge({ tier }: { tier?: string | null }) {
  const clean = (tier ?? '').trim();
  if (!clean) return null;
  const upper = clean.toUpperCase();

  let cls = 'gb-pill gb-pill-neutral';
  let showStar = false;

  if (upper === 'PRO' || upper === 'PLUS') {
    cls = 'gb-pill gb-pill-blue';
    showStar = true;
  } else if (upper === 'ULTRA' || upper === 'MAX' || upper === 'ENTERPRISE' || upper === 'TEAM') {
    cls = 'gb-pill';
    showStar = true;
  }

  const customStyle =
    upper === 'ULTRA' || upper === 'MAX' || upper === 'ENTERPRISE' || upper === 'TEAM'
      ? {
          background: 'var(--tier-ultra-bg)',
          color: 'var(--tier-ultra-text)',
          border: '0.5px solid var(--tier-ultra-border)',
        }
      : undefined;

  return (
    <span className={cls} style={customStyle}>
      {showStar && <Sparkles size={10} strokeWidth={2.4} />}
      <span>{clean}</span>
    </span>
  );
}
