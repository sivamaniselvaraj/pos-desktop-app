/**
 * The app icon (V monogram) drawn inline, so it stays sharp at any size.
 * Same drawing as assets/icon.svg (docs/APP_ICON.md). The green is the app
 * icon's own colour and does not follow the brand colour, like the Windows
 * taskbar and installer icon.
 */
export const APP_ICON_GREEN = '#41814f';

export function AppLogo({ size = 32, title }: { size?: number; title?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 1024 1024"
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      style={{ display: 'block', flexShrink: 0 }}
    >
      <rect width="1024" height="1024" rx="220" fill={APP_ICON_GREEN} />
      <path
        d="M316 316 L512 730 L708 316"
        fill="none"
        stroke="#fff"
        strokeWidth="104"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="512" cy="292" r="50" fill="#fff" />
    </svg>
  );
}
