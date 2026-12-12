import styles from '../styles/LoadingCloche.module.css';

/**
 * Loading animation: a serving cloche whose lid lifts as steam rises, then
 * closes again (docs/LOADING_ANIMATION.md). Drawn in the brand colour
 * (--brand, --brand-dark, --brand-soft), so it follows Settings > Appearance.
 * `size="large"` is the full-screen splash, `size="small"` the placeholder
 * while a page opens.
 */
export function LoadingCloche({
  size = 'large',
  label = 'Getting things ready…',
}: {
  size?: 'large' | 'small';
  label?: string;
}) {
  return (
    <div className={size === 'large' ? styles.large : styles.small} role="status" aria-live="polite">
      <svg className={styles.cloche} viewBox="0 0 120 100" aria-hidden="true">
        <g className={styles.steam} fill="none" strokeWidth="3" strokeLinecap="round">
          <path d="M48 46 q-5 -7 0 -14 q5 -7 0 -14" />
          <path d="M60 46 q-5 -7 0 -14 q5 -7 0 -14" />
          <path d="M72 46 q-5 -7 0 -14 q5 -7 0 -14" />
        </g>
        <rect x="14" y="76" width="92" height="6" rx="3" className={styles.plate} />
        <ellipse cx="60" cy="74" rx="34" ry="4" className={styles.dish} />
        <g className={styles.lid}>
          <path d="M22 72 a38 34 0 0 1 76 0 z" className={styles.dome} />
          <circle cx="60" cy="36" r="5" className={styles.knob} />
          <path
            d="M34 58 a28 24 0 0 1 14 -14"
            stroke="#fff"
            strokeOpacity="0.5"
            strokeWidth="4"
            fill="none"
            strokeLinecap="round"
          />
        </g>
      </svg>
      <span className={styles.label}>{label}</span>
    </div>
  );
}
