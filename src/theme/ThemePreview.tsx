import { getThemeTokens, type ThemeId } from "./tokens";
import jinxBg from "../assets/themes/jinx.jpg";

interface ThemePreviewProps {
  themeId: ThemeId;
}

function ansiColor(colors: string[], i: number): string {
  return colors[i % colors.length];
}

export default function ThemePreview({ themeId }: ThemePreviewProps) {
  const t = getThemeTokens(themeId);
  const c = t.termAnsi;
  const hasBgImage = !!t.backgroundImage;

  return (
    <svg width="100%" height="100%" viewBox="0 0 160 64" fill="none" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <clipPath id={`theme-clip-${themeId}`}>
          <rect width="160" height="64" rx="4" />
        </clipPath>
      </defs>

      <g clipPath={`url(#theme-clip-${themeId})`}>
        {/* Background image (for themes like jinx/aurora) */}
        {hasBgImage && (
          <image
            href={jinxBg}
            x="0"
            y="0"
            width="160"
            height="64"
            preserveAspectRatio="xMidYMid slice"
          />
        )}

        {/* Main background overlay — semi-transparent for image themes so the
            background photo shows through, opaque for plain themes */}
        <rect width="160" height="64" fill={t.bgPrimary} />

        {/* Title bar */}
        <rect width="160" height="10" fill={t.bgSecondary} />
        <rect x="6" y="3" width="3" height="3" rx="1.5" fill={t.textMuted} opacity="0.4" />
        <rect x="11" y="3" width="3" height="3" rx="1.5" fill={t.textMuted} opacity="0.4" />
        <rect x="16" y="3" width="3" height="3" rx="1.5" fill={t.textMuted} opacity="0.4" />
        <text x="80" y="7" textAnchor="middle" fill={t.textMuted} fontSize="4" fontWeight="500">Dshell</text>

        {/* Sidebar */}
        <rect x="0" y="10" width="28" height="54" fill={t.bgTertiary} />
        <rect x="6" y="16" width="16" height="2" rx="1" fill={t.textMuted} opacity="0.3" />
        <rect x="6" y="20" width="12" height="2" rx="1" fill={t.textMuted} opacity="0.3" />
        <rect x="6" y="26" width="16" height="2" rx="1" fill={t.accentPrimary} opacity="0.5" />
        <rect x="6" y="30" width="12" height="2" rx="1" fill={t.textMuted} opacity="0.3" />
        <rect x="6" y="36" width="16" height="2" rx="1" fill={t.textMuted} opacity="0.3" />
        <rect x="6" y="40" width="12" height="2" rx="1" fill={t.textMuted} opacity="0.3" />

        {/* Terminal lines */}
        <text x="34" y="18" fill={ansiColor(c, 0)} fontSize="3.5" fontFamily="monospace">$ </text>
        <text x="38" y="18" fill={t.termFg} fontSize="3.5" fontFamily="monospace">ssh user@host</text>

        <text x="34" y="24" fill={t.termFg} fontSize="3.5" fontFamily="monospace">Welcome to </text>
        <text x="64" y="24" fill={ansiColor(c, 2)} fontSize="3.5" fontFamily="monospace">Dshell</text>

        <text x="34" y="30" fill={t.termFg} fontSize="3.5" fontFamily="monospace">~$ </text>
        <text x="38" y="30" fill={ansiColor(c, 3)} fontSize="3.5" fontFamily="monospace">ls -la</text>

        <text x="34" y="36" fill={ansiColor(c, 4)} fontSize="3.5" fontFamily="monospace">-rw-r--r--  1 </text>
        <text x="66" y="36" fill={t.termFg} fontSize="3.5" fontFamily="monospace">main.rs</text>

        <text x="34" y="42" fill={ansiColor(c, 5)} fontSize="3.5" fontFamily="monospace">drwxr-xr-x  2 </text>
        <text x="66" y="42" fill={t.termFg} fontSize="3.5" fontFamily="monospace">src/</text>

        <text x="34" y="48" fill={ansiColor(c, 1)} fontSize="3.5" fontFamily="monospace">~$ </text>
        <text x="38" y="48" fill={ansiColor(c, 2)} fontSize="3.5" fontFamily="monospace">docker ps</text>

        {/* Cursor blink */}
        <rect x="56" y="46" width="2" height="4" fill={t.termCursor} opacity="0.7" rx="0.5" />
      </g>
    </svg>
  );
}
