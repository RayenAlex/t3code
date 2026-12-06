import { cn } from "../../../lib/utils";
import "./mascot.css";

export const MASCOT_AVATAR_IDS = [
  "plain-warm-gray",
  "glasses-purple",
  "beret-pink",
  "cap-cobalt",
  "magnifier-green",
  "bulb-yellow",
  "bunny-lilac",
  "sprout-teal",
  "bear-graphite",
  "cat-coffee",
  "headphones-indigo",
  "crown-amber",
  "wizard-violet",
  "astronaut-sky",
] as const;

export type MascotAvatarId = (typeof MASCOT_AVATAR_IDS)[number];

export interface MascotAvatarEntry {
  readonly id: MascotAvatarId;
  readonly defaultColor: string;
}

export const MASCOT_AVATAR_POOL: ReadonlyArray<MascotAvatarEntry> = [
  { id: "plain-warm-gray", defaultColor: "#78716c" },
  { id: "glasses-purple", defaultColor: "#8b5cf6" },
  { id: "beret-pink", defaultColor: "#ec4899" },
  { id: "cap-cobalt", defaultColor: "#3b82f6" },
  { id: "magnifier-green", defaultColor: "#10b981" },
  { id: "bulb-yellow", defaultColor: "#eab308" },
  { id: "bunny-lilac", defaultColor: "#a855f7" },
  { id: "sprout-teal", defaultColor: "#06b6d4" },
  { id: "bear-graphite", defaultColor: "#64748b" },
  { id: "cat-coffee", defaultColor: "#f97316" },
  { id: "headphones-indigo", defaultColor: "#6366f1" },
  { id: "crown-amber", defaultColor: "#f59e0b" },
  { id: "wizard-violet", defaultColor: "#7c3aed" },
  { id: "astronaut-sky", defaultColor: "#0ea5e9" },
];

const ROLE_TO_AVATAR_ID: Readonly<Record<string, MascotAvatarId>> = {
  pm: "plain-warm-gray",
  editor: "glasses-purple",
  frontend: "beret-pink",
  backend: "cap-cobalt",
  reviewer: "magnifier-green",
  ideator: "bulb-yellow",
  copywriter: "bunny-lilac",
  researcher: "sprout-teal",
  auditor: "bear-graphite",
  verifier: "bear-graphite",
  headphones: "headphones-indigo",
  crown: "crown-amber",
  cat_coffee: "cat-coffee",
};

const AVATAR_DEFAULT_COLOR = new Map<MascotAvatarId, string>(
  MASCOT_AVATAR_POOL.map((entry) => [entry.id, entry.defaultColor]),
);

const AVATAR_ID_SET = new Set<string>(MASCOT_AVATAR_IDS);

export function resolveMascotAvatarId(avatarIdOrRole?: string | null): MascotAvatarId {
  if (!avatarIdOrRole) return "plain-warm-gray";
  const trimmed = avatarIdOrRole.trim();
  if (AVATAR_ID_SET.has(trimmed)) return trimmed as MascotAvatarId;
  return ROLE_TO_AVATAR_ID[trimmed] ?? "plain-warm-gray";
}

export function resolveMascotColor(avatarIdOrRole?: string | null, customColor?: string): string {
  if (customColor && customColor.trim() !== "") return customColor.trim();
  const resolved = resolveMascotAvatarId(avatarIdOrRole);
  return AVATAR_DEFAULT_COLOR.get(resolved) ?? "#78716c";
}

const PLUSH = "var(--prd-mascot-plush)";
const SHADE = "var(--prd-mascot-shade)";
const STROKE = "var(--prd-mascot-stroke)";
const CHEEK = "var(--prd-mascot-cheek)";
const LENS = "var(--prd-mascot-lens)";
const HIGHLIGHT = "var(--prd-mascot-highlight)";
const GLOW = "var(--prd-mascot-glow)";
const LEAF = "var(--prd-mascot-leaf)";
const MAGNIFIER_TINT = "var(--prd-mascot-magnifier-tint)";

function MascotBehind({ id, color }: { readonly id: MascotAvatarId; readonly color: string }) {
  switch (id) {
    case "bunny-lilac":
      return (
        <>
          <ellipse
            cx="30"
            cy="18"
            rx="5.5"
            ry="13"
            transform="rotate(-10 30 18)"
            fill={PLUSH}
            stroke={STROKE}
            strokeWidth="2"
          />
          <ellipse
            cx="30.3"
            cy="18.5"
            rx="2.6"
            ry="8.5"
            transform="rotate(-10 30.3 18.5)"
            fill={color}
            opacity="0.38"
          />
          <ellipse
            cx="50"
            cy="18"
            rx="5.5"
            ry="13"
            transform="rotate(10 50 18)"
            fill={PLUSH}
            stroke={STROKE}
            strokeWidth="2"
          />
          <ellipse
            cx="49.7"
            cy="18.5"
            rx="2.6"
            ry="8.5"
            transform="rotate(10 49.7 18.5)"
            fill={color}
            opacity="0.38"
          />
        </>
      );
    case "bear-graphite":
      return (
        <>
          <circle cx="24" cy="27" r="7.2" fill={PLUSH} stroke={STROKE} strokeWidth="2" />
          <circle cx="24" cy="27" r="3.6" fill={color} opacity="0.32" />
          <circle cx="56" cy="27" r="7.2" fill={PLUSH} stroke={STROKE} strokeWidth="2" />
          <circle cx="56" cy="27" r="3.6" fill={color} opacity="0.32" />
        </>
      );
    case "cat-coffee":
      return (
        <>
          <path
            d="M22 33 L21 17 L34 25 Z"
            fill={PLUSH}
            stroke={STROKE}
            strokeWidth="2"
            strokeLinejoin="round"
          />
          <path
            d="M58 33 L59 17 L46 25 Z"
            fill={PLUSH}
            stroke={STROKE}
            strokeWidth="2"
            strokeLinejoin="round"
          />
          <path d="M24 29 L23.5 21 L30.5 25.5 Z" fill={color} opacity="0.4" />
          <path d="M56 29 L56.5 21 L49.5 25.5 Z" fill={color} opacity="0.4" />
        </>
      );
    default:
      return null;
  }
}

function MascotFace({ id }: { readonly id: MascotAvatarId }) {
  switch (id) {
    case "plain-warm-gray":
      return (
        <>
          <circle cx="32.5" cy="43" r="2.4" fill={STROKE} />
          <circle cx="47.5" cy="43" r="2.4" fill={STROKE} />
          <ellipse cx="26.5" cy="47.5" rx="3.2" ry="1.9" fill={CHEEK} opacity="0.42" />
          <ellipse cx="53.5" cy="47.5" rx="3.2" ry="1.9" fill={CHEEK} opacity="0.42" />
          <path
            d="M36.5 48 Q40 50.6 43.5 48"
            fill="none"
            stroke={STROKE}
            strokeWidth="2"
            strokeLinecap="round"
          />
        </>
      );
    case "beret-pink":
      return (
        <>
          <circle cx="32.5" cy="43.5" r="2.6" fill={STROKE} />
          <circle cx="31.7" cy="42.5" r="0.9" fill={HIGHLIGHT} />
          <circle cx="47.5" cy="43.5" r="2.6" fill={STROKE} />
          <circle cx="46.7" cy="42.5" r="0.9" fill={HIGHLIGHT} />
          <ellipse cx="26" cy="48" rx="3.8" ry="2.2" fill={CHEEK} opacity="0.6" />
          <ellipse cx="54" cy="48" rx="3.8" ry="2.2" fill={CHEEK} opacity="0.6" />
          <path
            d="M36.5 48 Q40 51.8 43.5 48"
            fill="none"
            stroke={STROKE}
            strokeWidth="2"
            strokeLinecap="round"
          />
        </>
      );
    case "cap-cobalt":
      return (
        <>
          <path
            d="M29 44 Q32.5 41 36 44"
            fill="none"
            stroke={STROKE}
            strokeWidth="2.2"
            strokeLinecap="round"
          />
          <path
            d="M44 44 Q47.5 41 51 44"
            fill="none"
            stroke={STROKE}
            strokeWidth="2.2"
            strokeLinecap="round"
          />
          <ellipse cx="26.5" cy="48" rx="3.3" ry="1.9" fill={CHEEK} opacity="0.42" />
          <ellipse cx="53.5" cy="48" rx="3.3" ry="1.9" fill={CHEEK} opacity="0.42" />
          <path
            d="M37 49.5 Q40 51.8 43 49.5"
            fill="none"
            stroke={STROKE}
            strokeWidth="2"
            strokeLinecap="round"
          />
        </>
      );
    case "magnifier-green":
      return (
        <>
          <path d="M29 38.5 L35.5 40" stroke={STROKE} strokeWidth="1.8" strokeLinecap="round" />
          <path d="M44.5 40 L51 38.5" stroke={STROKE} strokeWidth="1.8" strokeLinecap="round" />
          <circle cx="32.5" cy="43.5" r="2.4" fill={STROKE} />
          <circle cx="47.5" cy="43.5" r="2.4" fill={STROKE} />
          <path
            d="M36.5 49 L43.5 48.5"
            fill="none"
            stroke={STROKE}
            strokeWidth="2"
            strokeLinecap="round"
          />
        </>
      );
    case "bulb-yellow":
      return (
        <>
          <path
            d="M29.5 44 Q32.5 40.5 35.5 44"
            fill="none"
            stroke={STROKE}
            strokeWidth="2.2"
            strokeLinecap="round"
          />
          <path
            d="M44.5 44 Q47.5 40.5 50.5 44"
            fill="none"
            stroke={STROKE}
            strokeWidth="2.2"
            strokeLinecap="round"
          />
          <ellipse cx="26.5" cy="48" rx="3.6" ry="2.1" fill={CHEEK} opacity="0.56" />
          <ellipse cx="53.5" cy="48" rx="3.6" ry="2.1" fill={CHEEK} opacity="0.56" />
          <path
            d="M35.5 48 Q40 53 44.5 48"
            fill="none"
            stroke={STROKE}
            strokeWidth="2"
            strokeLinecap="round"
          />
        </>
      );
    case "bunny-lilac":
      return (
        <>
          <circle cx="32.5" cy="43.5" r="2.4" fill={STROKE} />
          <circle cx="47.5" cy="43.5" r="2.4" fill={STROKE} />
          <ellipse cx="26" cy="47.5" rx="3.8" ry="2.2" fill={CHEEK} opacity="0.62" />
          <ellipse cx="54" cy="47.5" rx="3.8" ry="2.2" fill={CHEEK} opacity="0.62" />
          <path
            d="M35.5 48 Q37.8 50.8 40 48.2 Q42.2 50.8 44.5 48"
            fill="none"
            stroke={STROKE}
            strokeWidth="1.9"
            strokeLinecap="round"
          />
        </>
      );
    case "sprout-teal":
      return (
        <>
          <circle cx="32.5" cy="43.5" r="2.9" fill={STROKE} />
          <circle cx="31.6" cy="42.5" r="1" fill={HIGHLIGHT} />
          <circle cx="47.5" cy="43.5" r="2.9" fill={STROKE} />
          <circle cx="46.6" cy="42.5" r="1" fill={HIGHLIGHT} />
          <ellipse cx="26" cy="48" rx="3.4" ry="2" fill={CHEEK} opacity="0.48" />
          <ellipse cx="54" cy="48" rx="3.4" ry="2" fill={CHEEK} opacity="0.48" />
          <circle cx="40" cy="49" r="2.1" fill="none" stroke={STROKE} strokeWidth="1.8" />
        </>
      );
    default:
      return (
        <>
          <circle cx="32.5" cy="43" r="2.5" fill={STROKE} />
          <circle cx="47.5" cy="43" r="2.5" fill={STROKE} />
          <ellipse cx="26.5" cy="47.5" rx="3.5" ry="2" fill={CHEEK} opacity="0.52" />
          <ellipse cx="53.5" cy="47.5" rx="3.5" ry="2" fill={CHEEK} opacity="0.52" />
          <path
            d="M36.5 47.5 Q40 51 43.5 47.5"
            fill="none"
            stroke={STROKE}
            strokeWidth="2"
            strokeLinecap="round"
          />
        </>
      );
  }
}

function MascotProp({ id, color }: { readonly id: MascotAvatarId; readonly color: string }) {
  switch (id) {
    case "plain-warm-gray":
      return (
        <>
          <path
            d="M31 58 L40 64 L49 58"
            fill="none"
            stroke={color}
            strokeWidth="2.4"
            strokeLinecap="round"
          />
          <rect
            x="34.5"
            y="61"
            width="11"
            height="8"
            rx="2"
            fill={HIGHLIGHT}
            stroke={color}
            strokeWidth="1.6"
          />
          <line
            x1="37"
            y1="64.5"
            x2="43"
            y2="64.5"
            stroke={color}
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </>
      );
    case "glasses-purple":
      return (
        <>
          <circle cx="32" cy="43" r="6.4" fill={LENS} stroke={STROKE} strokeWidth="2.1" />
          <circle cx="48" cy="43" r="6.4" fill={LENS} stroke={STROKE} strokeWidth="2.1" />
          <line x1="38.4" y1="43" x2="41.6" y2="43" stroke={STROKE} strokeWidth="2.1" />
          <path
            d="M28.8 40.5 L30.8 39"
            stroke={HIGHLIGHT}
            strokeWidth="1.4"
            strokeLinecap="round"
            opacity="0.85"
          />
          <path
            d="M44.8 40.5 L46.8 39"
            stroke={HIGHLIGHT}
            strokeWidth="1.4"
            strokeLinecap="round"
            opacity="0.85"
          />
          <path
            d="M34 61 L40 64.5 L34 68 Z M46 61 L40 64.5 L46 68 Z"
            fill={color}
            stroke={STROKE}
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
          <circle cx="40" cy="64.5" r="2" fill={color} stroke={STROKE} strokeWidth="1.2" />
        </>
      );
    case "beret-pink":
      return (
        <>
          <path
            d="M21 29 C21 17, 56 15, 59 27 C55 31, 25 32, 21 29 Z"
            fill={color}
            stroke={STROKE}
            strokeWidth="2"
            strokeLinejoin="round"
          />
          <path
            d="M38 18 C39 14, 42 13, 44 15"
            fill="none"
            stroke={STROKE}
            strokeWidth="2.2"
            strokeLinecap="round"
          />
          <path
            d="M27 25 Q37 21 48 23"
            fill="none"
            stroke={HIGHLIGHT}
            strokeWidth="1.5"
            strokeLinecap="round"
            opacity="0.45"
          />
        </>
      );
    case "cap-cobalt":
      return (
        <>
          <path
            d="M26 26 L28 19 L52 19 L54 26 L51 28 L47 26 L43 28 L40 26 L37 28 L33 26 L29 28 Z"
            fill={color}
            stroke={STROKE}
            strokeWidth="1.9"
            strokeLinejoin="round"
          />
          <line
            x1="31"
            y1="22.5"
            x2="49"
            y2="22.5"
            stroke={HIGHLIGHT}
            strokeWidth="1.5"
            opacity="0.55"
            strokeLinecap="round"
          />
        </>
      );
    case "magnifier-green":
      return (
        <>
          <line
            x1="59"
            y1="56"
            x2="67"
            y2="64"
            stroke={STROKE}
            strokeWidth="4"
            strokeLinecap="round"
          />
          <line
            x1="59"
            y1="56"
            x2="67"
            y2="64"
            stroke={color}
            strokeWidth="2"
            strokeLinecap="round"
          />
          <circle
            cx="53.5"
            cy="50"
            r="8.2"
            fill={MAGNIFIER_TINT}
            stroke={color}
            strokeWidth="2.6"
          />
          <circle cx="53.5" cy="50" r="8.2" fill="none" stroke={STROKE} strokeWidth="1.2" />
          <path
            d="M49.5 46.5 A5 5 0 0 1 54 44.5"
            fill="none"
            stroke={HIGHLIGHT}
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </>
      );
    case "bulb-yellow":
      return (
        <>
          <path
            d="M40 7 C35 7, 32 10.5, 32 14.5 C32 17.2, 34 19, 35.8 20.6 L36.5 23 L43.5 23 L44.2 20.6 C46 19, 48 17.2, 48 14.5 C48 10.5, 45 7, 40 7 Z"
            fill={GLOW}
            stroke={STROKE}
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
          <rect
            x="36.8"
            y="23"
            width="6.4"
            height="3.2"
            rx="1.2"
            fill={color}
            stroke={STROKE}
            strokeWidth="1.5"
          />
          <path
            d="M27 14 L24 13 M53 14 L56 13 M30 8 L28 6 M50 8 L52 6"
            stroke={color}
            strokeWidth="2"
            strokeLinecap="round"
          />
        </>
      );
    case "sprout-teal":
      return (
        <>
          <path
            d="M40 26 C40 20, 40 16, 40 14"
            stroke={STROKE}
            strokeWidth="2"
            strokeLinecap="round"
          />
          <path
            d="M40 18 C34 11, 25 13, 27 19 C29 23, 36 22, 40 18 Z"
            fill={color}
            stroke={STROKE}
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
          <path
            d="M40 16 C45 9, 54 11, 52 17 C50 21, 43 20, 40 16 Z"
            fill={LEAF}
            stroke={STROKE}
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
        </>
      );
    case "bear-graphite":
      return (
        <>
          <circle cx="57" cy="59" r="7.5" fill={color} stroke={STROKE} strokeWidth="1.7" />
          <path
            d="M53.5 59 L56 61.5 L60.8 56.3"
            fill="none"
            stroke={HIGHLIGHT}
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      );
    case "cat-coffee":
      return (
        <>
          <rect
            x="50"
            y="54"
            width="12"
            height="11"
            rx="2.5"
            fill={color}
            stroke={STROKE}
            strokeWidth="1.7"
          />
          <path
            d="M62 56.5 C66 56.5, 66 62.5, 62 62.5"
            fill="none"
            stroke={STROKE}
            strokeWidth="1.7"
          />
        </>
      );
    case "headphones-indigo":
      return (
        <>
          <path
            d="M18 42 C18 20, 62 20, 62 42"
            fill="none"
            stroke={color}
            strokeWidth="4"
            strokeLinecap="round"
          />
          <path
            d="M18 42 C18 20, 62 20, 62 42"
            fill="none"
            stroke={STROKE}
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <rect
            x="14"
            y="37"
            width="7"
            height="14"
            rx="3.5"
            fill={color}
            stroke={STROKE}
            strokeWidth="1.8"
          />
          <rect
            x="59"
            y="37"
            width="7"
            height="14"
            rx="3.5"
            fill={color}
            stroke={STROKE}
            strokeWidth="1.8"
          />
        </>
      );
    case "crown-amber":
      return (
        <>
          <path
            d="M29 25 L31 14 L37 20 L40 12 L43 20 L49 14 L51 25 Z"
            fill={color}
            stroke={STROKE}
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
          <circle cx="40" cy="11.5" r="1.8" fill={GLOW} stroke={STROKE} strokeWidth="1.1" />
        </>
      );
    case "wizard-violet":
      return (
        <>
          <path
            d="M22 27 L58 27 L40 8 Z"
            fill={color}
            stroke={STROKE}
            strokeWidth="1.9"
            strokeLinejoin="round"
          />
          <ellipse
            cx="40"
            cy="27"
            rx="20"
            ry="3.2"
            fill={color}
            stroke={STROKE}
            strokeWidth="1.7"
          />
          <circle cx="40" cy="18" r="2.1" fill={GLOW} />
        </>
      );
    case "astronaut-sky":
      return (
        <>
          <line
            x1="40"
            y1="24"
            x2="40"
            y2="14"
            stroke={STROKE}
            strokeWidth="2"
            strokeLinecap="round"
          />
          <circle cx="40" cy="12" r="2.6" fill={color} stroke={STROKE} strokeWidth="1.5" />
          <rect
            x="25"
            y="36"
            width="30"
            height="15"
            rx="7.5"
            fill={LENS}
            stroke={color}
            strokeWidth="2.1"
          />
          <path
            d="M29 40 L34 39"
            stroke={HIGHLIGHT}
            strokeWidth="1.6"
            strokeLinecap="round"
            opacity="0.85"
          />
        </>
      );
    default:
      return null;
  }
}

export function MascotAvatar({
  avatarId,
  color,
  size = 36,
  className,
}: {
  readonly avatarId?: string | null;
  readonly color?: string;
  readonly size?: number;
  readonly className?: string;
}) {
  const resolvedId = resolveMascotAvatarId(avatarId);
  const accent = resolveMascotColor(resolvedId, color);
  return (
    <svg
      data-prd-mascot={resolvedId}
      viewBox="0 0 80 80"
      width={size}
      height={size}
      aria-hidden="true"
      className={cn("block shrink-0", className)}
    >
      <rect data-prd-mascot-backdrop="" x="2" y="2" width="76" height="76" rx="20" fill={accent} />
      <MascotBehind id={resolvedId} color={accent} />
      <path
        d="M21 48 C21 31, 29 24, 40 24 C51 24, 59 31, 59 48 C59 61, 52 69, 40 69 C28 69, 21 61, 21 48 Z"
        fill={PLUSH}
        stroke={STROKE}
        strokeWidth="2.1"
      />
      <path
        d="M25 56 C28 64, 52 64, 55 56 C53 65, 47 68, 40 68 C33 68, 27 65, 25 56 Z"
        fill={SHADE}
      />
      <MascotFace id={resolvedId} />
      <MascotProp id={resolvedId} color={accent} />
    </svg>
  );
}
