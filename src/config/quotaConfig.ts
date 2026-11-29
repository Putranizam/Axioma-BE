/**
 * Centralized Daily Token Quota & Plan Tier Configuration for Axioma Backend.
 * Adjust token limits, model weights, media costs, and tier metadata strictly from this file.
 */

export type QuotaModelKey = "omni" | "pro" | "architect" | "media";
export type QuotaPlanId = "free" | "pro";
export type CheckoutPlanId = "pro" | "topup";
export type AccountTier = "super_admin" | "user" | "guest";

export interface TierResolvableUser {
  id?: string;
  authenticated?: boolean;
  email?: string;
  appMetadata?: Record<string, unknown>;
}

function parsePositiveEnvInt(envKey: string, fallback: number): number {
  const raw = process.env[envKey];
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function parseNonNegativeEnvInt(envKey: string, fallback: number): number {
  const raw = process.env[envKey];
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

function formatTokensId(amount: number): string {
  return Math.max(0, Math.round(amount)).toLocaleString("id-ID");
}

export const USER_TOKEN_QUOTA_EXCEEDED_MESSAGE =
  "Batas token harian tercapai. Kuota akan otomatis di-reset besok.";

export const GUEST_QUOTA_EXCEEDED_MESSAGE =
  "Kuota Mode Tamu telah habis. Hubungkan akun untuk mendapatkan token harian yang jauh lebih besar.";

/** Dynamic 3-tier daily limit readers (always reflect current `process.env`). */
export function getUserDailyTokenLimit(): number {
  return parsePositiveEnvInt(
    "USER_DAILY_TOKENS",
    parsePositiveEnvInt("DAILY_FREE_TOKENS", 500_000)
  );
}

export function getUserImageDailyLimit(): number {
  return parseNonNegativeEnvInt("USER_IMAGE_DAILY_LIMIT", 100);
}

export function getUserVideoDailyLimit(): number {
  return parseNonNegativeEnvInt("USER_VIDEO_DAILY_LIMIT", 10);
}

export function getGuestDailyTokenLimit(): number {
  return parsePositiveEnvInt("GUEST_DAILY_TOKENS", 10_000);
}

export function getGuestImageDailyLimitConfig(): number {
  return parseNonNegativeEnvInt("GUEST_IMAGE_DAILY_LIMIT", 5);
}

export function getGuestVideoDailyLimit(): number {
  return parseNonNegativeEnvInt("GUEST_VIDEO_DAILY_LIMIT", 2);
}

/**
 * Parses `SUPER_ADMIN_EMAILS` and `ADMIN_EMAILS` from `process.env` (comma-separated, lowercase).
 */
export function getSuperAdminEmailSet(): Set<string> {
  const combined = `${process.env.SUPER_ADMIN_EMAIL || ""},${process.env.SUPER_ADMIN_EMAILS || ""},${process.env.ADMIN_EMAILS || ""}`;
  const set = new Set<string>();
  for (const part of combined.split(",")) {
    const clean = part.trim().toLowerCase();
    if (clean && clean.includes("@")) {
      set.add(clean);
    }
  }
  return set;
}

/**
 * Resolves the server-verified 3-tier role (`"super_admin" | "user" | "guest"`).
 * NEVER trusts client-supplied flags; strictly evaluates Supabase Auth JWT `authenticated`, `email`, and `app_metadata.role`.
 */
export function getUserTier(user?: TierResolvableUser | null): AccountTier {
  if (!user || user.authenticated !== true) {
    return "guest";
  }

  const emailLower = typeof user.email === "string" ? user.email.trim().toLowerCase() : "";
  if (emailLower && getSuperAdminEmailSet().has(emailLower)) {
    return "super_admin";
  }

  const appRole =
    user.appMetadata && typeof user.appMetadata.role === "string"
      ? user.appMetadata.role.trim().toLowerCase()
      : "";
  if (appRole === "super_admin" || appRole === "admin") {
    return "super_admin";
  }

  return "user";
}

/** Daily token allowance for logged-in Free users (override via `USER_DAILY_TOKENS` or `DAILY_FREE_TOKENS`). */
export const DAILY_FREE_TOKENS = getUserDailyTokenLimit();

/** Daily token allowance for Pro users (override via `process.env.DAILY_PRO_TOKENS`). */
export const DAILY_PRO_TOKENS = parsePositiveEnvInt(
  "DAILY_PRO_TOKENS",
  Math.max(500_000, DAILY_FREE_TOKENS)
);

/** Minimum remaining tokens required to initiate a new text chat request. */
export const MIN_TOKENS_TO_START = parsePositiveEnvInt("MIN_TOKENS_TO_START", 250);

/** Fixed token cost per direct image/video generation request. */
export const MEDIA_TOKEN_COST = parsePositiveEnvInt("MEDIA_TOKEN_COST", 2_500);

/** Per-agent billing multiplier applied to measured token consumption. */
export const MODEL_TOKEN_MULTIPLIER: Readonly<Record<QuotaModelKey, number>> = {
  omni: 1.0,
  pro: 1.0,
  architect: 1.25,
  media: 1.0,
} as const;

export function getDailyTokenLimitForPlan(plan: QuotaPlanId): number {
  const userBase = getUserDailyTokenLimit();
  const proLimit = parsePositiveEnvInt("DAILY_PRO_TOKENS", Math.max(500_000, userBase));
  return plan === "pro" ? Math.max(userBase, proLimit) : userBase;
}

export interface TopupTokenPack {
  id: string;
  tokens: number;
  label: string;
  priceIdr: number;
  priceLabel: string;
}

export const TOPUP_TOKEN_PACKS: readonly TopupTokenPack[] = [
  {
    id: "topup-100k",
    tokens: 100_000,
    label: `+${formatTokensId(100_000)} Token`,
    priceIdr: 15_000,
    priceLabel: "Rp 15.000",
  },
  {
    id: "topup-300k",
    tokens: 300_000,
    label: `+${formatTokensId(300_000)} Token`,
    priceIdr: 35_000,
    priceLabel: "Rp 35.000",
  },
] as const;

export interface PlanTierDefinition {
  id: "free" | "pro" | "topup";
  name: string;
  priceIdr: number;
  priceLabel: string;
  billingCycle: "daily_reset" | "monthly" | "one_time";
  tokens: number;
  description: string;
  highlights: readonly string[];
}

export const PLAN_TIERS: Readonly<Record<"free" | "pro" | "topup", PlanTierDefinition>> = {
  free: {
    id: "free",
    name: "Axioma Gratis",
    priceIdr: 0,
    priceLabel: "Rp0",
    billingCycle: "daily_reset",
    tokens: DAILY_FREE_TOKENS,
    description: `${formatTokensId(DAILY_FREE_TOKENS)} token gratis setiap hari (reset pukul 00.00 WIB).`,
    highlights: [
      `${formatTokensId(DAILY_FREE_TOKENS)} token harian otomatis reset pukul 00.00 WIB`,
      `Bobot token: Omni ${MODEL_TOKEN_MULTIPLIER.omni}× · Pro ${MODEL_TOKEN_MULTIPLIER.pro}× · Architect ${String(MODEL_TOKEN_MULTIPLIER.architect).replace(".", ",")}×`,
      `Generasi media: ${formatTokensId(MEDIA_TOKEN_COST)} token / permintaan`,
    ],
  },
  pro: {
    id: "pro",
    name: "Axioma Pro",
    priceIdr: 49_000,
    priceLabel: "Rp49.000/bulan",
    billingCycle: "monthly",
    tokens: DAILY_PRO_TOKENS,
    description: `Kuota besar ${formatTokensId(DAILY_PRO_TOKENS)} token harian untuk seluruh model AI premium.`,
    highlights: [
      `${formatTokensId(DAILY_PRO_TOKENS)} token harian otomatis reset pukul 00.00 WIB`,
      "Akses penuh semua model AI premium (coding & analisis mendalam)",
      "Upload dokumen & gambar lebih leluasa dengan prioritas kecepatan",
    ],
  },
  topup: {
    id: "topup",
    name: `Top-Up ${formatTokensId(TOPUP_TOKEN_PACKS[0].tokens)} Token`,
    priceIdr: TOPUP_TOKEN_PACKS[0].priceIdr,
    priceLabel: `Rp${formatTokensId(TOPUP_TOKEN_PACKS[0].priceIdr)} / ${formatTokensId(TOPUP_TOKEN_PACKS[0].tokens)} token`,
    billingCycle: "one_time",
    tokens: TOPUP_TOKEN_PACKS[0].tokens,
    description: `Tambahan ${formatTokensId(TOPUP_TOKEN_PACKS[0].tokens)} token ekstra tanpa langganan bulanan, masa aktif selamanya.`,
    highlights: [
      `+${formatTokensId(TOPUP_TOKEN_PACKS[0].tokens)} token ekstra langsung aktif`,
      "Sekali beli, masa aktif selamanya lintas hari",
      `Tersedia juga paket +${formatTokensId(TOPUP_TOKEN_PACKS[1].tokens)} token (Rp${formatTokensId(TOPUP_TOKEN_PACKS[1].priceIdr)})`,
    ],
  },
} as const;

/**
 * Maps an agent ID / engine mode / media flag into one of the 4 canonical quota model keys.
 */
export function resolveQuotaModelKey(params: {
  agentId?: string;
  engineMode?: string;
  isMedia?: boolean;
}): QuotaModelKey {
  if (params.isMedia) {
    return "media";
  }

  const normalizedAgent = (params.agentId || "").trim().toLowerCase();
  const normalizedEngine = (params.engineMode || "").trim().toLowerCase();

  if (normalizedAgent.includes("architect") || normalizedEngine === "architect") {
    return "architect";
  }
  if (
    normalizedAgent.includes("omni") ||
    normalizedEngine === "omni" ||
    normalizedEngine === "fast"
  ) {
    return "omni";
  }
  if (normalizedAgent.includes("pro") || normalizedEngine === "pro") {
    return "pro";
  }

  return "pro";
}
