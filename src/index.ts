import dotenv from "dotenv";
dotenv.config({ override: true });

import { randomUUID, createHash } from "crypto";
import fs from "fs";
import path from "path";
import express, { Request, Response, NextFunction } from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { createClient } from "@supabase/supabase-js";
import multer from "multer";
import {
  detectMagicMimeType,
  countPdfPages,
  extractImageDimensions,
  sanitizeFilename,
  globalUploadLimiter,
  getDailyUserUploadCount,
  MAX_FILE_SIZE_BYTES,
  MAX_FILES_PER_MESSAGE,
  MAX_TOTAL_ATTACHMENT_SIZE_BYTES,
  MAX_PDF_PAGES,
  SIGNED_URL_TTL_SECONDS,
} from "./attachments";
import { transcribeAudio, synthesizeSpeech } from "./voice";
import {
  type Content,
  type GenerateContentConfig,
  type Part,
  type Tool,
  getGeminiApiKey,
  getProModelChain,
  getOmniModelChain,
  resolveThinkingConfig,
  isThinkingConfig400Error,
  sanitizeGeminiErrorMessage,
  resolveOrderedModelChain,
  recordModel404Cooldown,
  clearModelCooldown,
  logGeminiStartupDiagnostics,
  generateGeminiContent,
  generateGeminiContentStream,
  callGeminiWithFallback,
  isRetryableGeminiError,
  isQuotaOrRateLimitError,
  isZeroQuotaError,
  modelCooldownUntil,
  COOLDOWN_DURATIONS,
  PERMISSIVE_SAFETY_SETTINGS,
  logAxiovaFatal,
} from "./geminiModels";
import {
  bindMediaSupabaseClient,
  generateActiveImage,
  generateImageWithCloudflare,
  generateImageWithGemini,
  generateVideoWithGemini,
  generateActiveVideo,
  extractRequestedDuration,
  generateInfographicSvg,
  generateMediaImage,
  generateMediaVideo,
  fetchServerSideGeneratedImageBuffer,
  getTempProxyVideoEntry,
  GEMINI_MEDIA_TOOLS,
  GeminiMediaError,
  classifyAndLogGeminiMediaError,
  getActiveImageModelName,
  getActiveGeminiImageModel,
  getActiveGeminiVideoModel,
  getActiveVideoModelName,
  resolveActiveVideoProvider,
  isVideoGenerationEnabled,
  canExecuteVideoGeneration,
  normalizeImageAspectRatio,
  normalizeVideoAspectRatio,
  VIDEO_DISABLED_USER_MESSAGE,
} from "./mediaGen";
import { detectDirectMediaIntent } from "./utils/mediaIntentDetector";
import { buildStrictVisualPrompt } from "./utils/strictVisualPrompt";
import {
  runUnifiedMultilingualMediaRouter,
  shouldInvokeMultilingualMediaRouter,
  buildLocalizedMediaFallbackReply,
  resolveRequestIntent,
  detectHeuristicLanguageCode,
  INFOGRAPHIC_INTENT_REGEX,
  type MediaRouterHistoryTurn,
} from "./services/multilingualMediaRouter";
import {
  type AccountTier,
  GUEST_QUOTA_EXCEEDED_MESSAGE,
  MEDIA_TOKEN_COST,
  MIN_TOKENS_TO_START,
  USER_TOKEN_QUOTA_EXCEEDED_MESSAGE,
  getUserTier,
  resolveQuotaModelKey,
  type QuotaModelKey,
} from "./config/quotaConfig";
import {
  bindQuotaSupabaseClient,
  getUserQuota,
  getAccountTierStatus,
  prefetchUserQuotaState,
  checkTokenQuotaPreFlight,
  recordTokenUsage,
  checkGuestTokenQuotaPreFlight,
  recordGuestTokenUsage,
  checkDailyMediaCountQuota,
  recordDailyMediaCountUsage,
  estimateTokenCountFromChars,
  type PreflightUserQuotaState,
  type TokenUsageSummary,
} from "./services/quotaService";
import { axiovaRateLimiter } from "./middleware/rateLimiter";
import {
  buildSystemInstruction,
  resolveLanguageCode,
  resolveToneStyle,
  LanguageCode,
  ToneStyle,
} from "./utils/promptBuilder";
import {
  AnswerStyle,
  ThinkingMode,
  SocialTarget,
  ConversationCheckpoint,
  WorkspaceContext,
  DecisionJournalEntry,
  ContextControl,
  detectIntent,
  resolveAnswerStyle,
  resolveThinkingMode,
  resolveSocialTarget,
  shouldActivateSelfReview,
  shouldActivateTaskBreakdown,
  sanitizeCheckpoint,
  hasUsableCheckpoint,
  sanitizeWorkspaceContext,
  sanitizeDecisionHistory,
  sanitizeUserProfile,
  sanitizeContextControl,
  sanitizeRequirementLock,
  buildIntelligenceInstruction,
  buildCheckpointPrompt,
  parseCheckpointJson,
  buildDecisionExtractionPrompt,
  parseDecisionJson,
  buildPromptEnhancementPrompt,
  parseEnhancedPromptJson,
} from "./services/intelligenceLayer";
import {
  isValidEditSelectionAction,
  buildLensPrompt,
  parseLensJson,
  buildEditSelectionPrompt,
  parseEditSelectionJson,
} from "./services/differentiationService";
import {
  selectModel,
  executeWithRecovery,
  AiRecoveryError,
} from "./services/modelRouter";
import {
  recordFeatureMetric,
  getMetricsSummary,
} from "./services/observability";
import {
  isValidPdfAnalysisMode,
  validatePdfBase64Payload,
  buildPdfAnalysisPrompt,
  resolveRoleplayPersona,
  sanitizeRoleplayHistory,
  buildRoleplayTurnSystemInstruction,
  buildRoleplayReportPrompt,
  parseRoleplayReportJson,
} from "./services/ecosystemService";

const app = express();
const PORT = Number(process.env.PORT) || 8000;
const IS_PRODUCTION = process.env.NODE_ENV === "production";

// Disable Express fingerprint header & enable Helmet security headers (#6)
app.disable("x-powered-by");
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
  })
);

// Configure reverse proxy trust so req.ip reflects the real client IP behind proxies (#3)
const rawTrustProxy = process.env.TRUST_PROXY;
const trustProxySetting =
  rawTrustProxy !== undefined && rawTrustProxy.trim() !== ""
    ? Number.isNaN(Number(rawTrustProxy))
      ? rawTrustProxy.trim()
      : Number(rawTrustProxy)
    : 1;
app.set("trust proxy", trustProxySetting);

// Centralized Error Reporting (Structured JSON logs + Sentry HTTP intake ready via SENTRY_DSN) (#10)
export interface ErrorReportContext {
  requestId?: string;
  route?: string;
  method?: string;
  userId?: string;
  ip?: string;
  extra?: Record<string, unknown>;
}

function parseSentryDsn(dsn: string): { endpoint: string; publicKey: string } | null {
  try {
    const url = new URL(dsn.trim());
    const publicKey = url.username;
    const pathParts = url.pathname.split("/").filter(Boolean);
    const projectId = pathParts[pathParts.length - 1];
    if (!publicKey || !projectId) return null;
    const basePath = pathParts.slice(0, -1).join("/");
    const prefix = basePath ? `/${basePath}` : "";
    return {
      endpoint: `${url.protocol}//${url.host}${prefix}/api/${projectId}/store/`,
      publicKey,
    };
  } catch {
    return null;
  }
}

export function reportCentralizedError(err: unknown, context:ErrorReportContext = {}): void {
  const errorObj = err instanceof Error ? err : new Error(String(err));
  const payload = {
    level: "error",
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || "development",
    message: errorObj.message,
    name: errorObj.name,
    stack: errorObj.stack,
    ...context,
  };

  console.error(`[AXIOVA_CENTRAL_ERROR] ${JSON.stringify(payload)}`);

  const sentryDsn = (process.env.SENTRY_DSN || "").trim();
  if (!sentryDsn) return;

  const parsedDsn = parseSentryDsn(sentryDsn);
  if (!parsedDsn) return;

  const sentryEvent = {
    event_id: randomUUID().replace(/-/g, ""),
    timestamp: Date.now() / 1000,
    platform: "node",
    level: "error",
    environment: payload.environment,
    server_name: "axiova-backend",
    message: errorObj.message,
    exception: {
      values: [
        {
          type: errorObj.name || "Error",
          value: errorObj.message,
          stacktrace: {
            frames: (errorObj.stack || "")
              .split("\n")
              .slice(1, 15)
              .map((line) => ({ filename: line.trim() })),
          },
        },
      ],
    },
    tags: {
      route: context.route || "unknown",
      method: context.method || "unknown",
    },
    user: {
      id: context.userId,
      ip_address: context.ip,
    },
    extra: context.extra,
  };

  void fetch(parsedDsn.endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Sentry-Auth": `Sentry sentry_version=7, sentry_client=axiova-backend/1.0, sentry_key=${parsedDsn.publicKey}`,
    },
    body: JSON.stringify(sentryEvent),
  }).catch(() => {
    // Never fail request flow if external Sentry transport is unreachable
  });
}

// Reject malformed URL percent-encodings (e.g. /api/chats/%00%ff) and null bytes with 400 (#7)
app.use((req: Request, res: Response, next: NextFunction) => {
  try {
    const rawUrl = req.originalUrl || req.url || "";
    const decoded = decodeURIComponent(rawUrl);
    if (decoded.includes("\0")) {
      return res.status(400).json({
        success: false,
        code: "invalid_url",
        error: "Format URL atau parameter permintaan tidak valid.",
      });
    }
  } catch {
    return res.status(400).json({
      success: false,
      code: "invalid_url",
      error: "Format URL atau parameter permintaan tidak valid.",
    });
  }
  next();
});

// Cloudflare Origin Lock (#6):
// If CF_ORIGIN_SECRET is configured, reject requests missing X-Origin-Secret header (except /, /health, /api/health & CORS preflight)
app.use((req: Request, res: Response, next: NextFunction) => {
  const normalizedPath = (req.path || "").replace(/\/+$/, "") || "/";
  if (
    req.method === "OPTIONS" ||
    normalizedPath === "/" ||
    normalizedPath === "/health" ||
    normalizedPath === "/api/health"
  ) {
    return next();
  }

  const activeOriginSecret = (process.env.CF_ORIGIN_SECRET || "").trim();
  if (activeOriginSecret) {
    const originSecretHeader = req.headers["x-origin-secret"];
    if (!originSecretHeader || originSecretHeader !== activeOriginSecret) {
      return res.status(403).json({
        success: false,
        code: "origin_forbidden",
        error: "Akses ditolak: permintaan tidak melalui proxy resmi Cloudflare.",
      });
    }
    (req as any).originLockVerified = true;
  }
  next();
});

// 1. Server Setup: Strict CORS allowlist (#4) & JSON body parsing with 1mb limit (#9)
const rawConfiguredOrigins = [
  process.env.ALLOWED_ORIGINS,
  process.env.FRONTEND_URL,
  process.env.NEXT_PUBLIC_APP_URL,
]
  .filter(Boolean)
  .join(",");

const configuredOrigins = rawConfiguredOrigins
  .split(",")
  .map((o) => o.trim().replace(/\/+$/, ""))
  .filter(Boolean);

// Origin resmi frontend produksi (localhost/127.0.0.1 hanya diizinkan di luar produksi)
const defaultProductionOrigins = [
  "https://axiova.my.id",
  "https://www.axiova.my.id",
  "https://axiova-fe.vercel.app",
];

const devLocalOrigins = !IS_PRODUCTION
  ? [
      "http://localhost:3000",
      "http://localhost:3001",
      "http://127.0.0.1:3000",
      "http://127.0.0.1:3001",
    ]
  : [];

const allowedOrigins = new Set<string>([
  ...defaultProductionOrigins,
  ...devLocalOrigins,
  ...configuredOrigins,
]);

// Strict Vercel preview allowlist: official Axiova frontend deployment subdomains
const AXIOVA_VERCEL_ORIGIN_REGEX = /^https:\/\/axiova-fe(?:-[a-z0-9-]+)?\.vercel\.app$/i;

const corsOptions: cors.CorsOptions = {
  origin: (origin, callback) => {
    if (!origin) {
      return callback(null, true);
    }
    const normalized = origin.trim().replace(/\/+$/, "");
    if (
      normalized.toLowerCase() !== "null" &&
      (allowedOrigins.has(normalized) || AXIOVA_VERCEL_ORIGIN_REGEX.test(normalized))
    ) {
      return callback(null, normalized);
    }
    return callback(null, false);
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "X-User-Id",
    "X-Guest-Mode",
    "X-Turnstile-Token",
    "CF-Turnstile-Token",
    "X-Origin-Secret",
    "Accept",
  ],
  exposedHeaders: [
    "X-Axiova-Remaining-Tokens",
    "X-RateLimit-Limit",
    "X-RateLimit-Remaining",
    "Retry-After",
  ],
  maxAge: 86400,
};

app.use(cors(corsOptions));
// Express 5-safe wildcard preflight handler (avoids path-to-regexp v8 '*' PathError)
app.options(/.*/, cors(corsOptions));
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));

// Pre-verify Supabase Auth Bearer session (cached via SHA-256 hash) so server-verified Super Admin
// bypasses Express & custom rate limiters without ever trusting client-supplied admin flags.
app.use("/api/", async (req: Request, _res: Response, next: NextFunction) => {
  try {
    await verifyBearerSessionCached(req);
  } catch {
    // Non-fatal; individual route handlers still invoke resolveRequestUser
  }
  next();
});

// Rate Limiting via express-rate-limit (#1, #3)
const globalApiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 300, // 300 requests per 15 min per IP
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false },
  skip: (req) => {
    if ((req as any).axiovaIsSuperAdmin === true) return true;
    const p = (req.path || "").replace(/\/+$/, "") || "/";
    return p === "/health" || p === "/api/health";
  },
  message: {
    success: false,
    code: "too_many_requests",
    error: "Terlalu banyak permintaan ke server. Silakan coba lagi nanti.",
  },
});

const chatGeminiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: Number(process.env.RATE_LIMIT_MAX_PER_IP) || 30, // 30 requests per minute per IP
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false },
  skip: (req) => (req as any).axiovaIsSuperAdmin === true,
  message: {
    success: false,
    code: "rate_limited",
    error: "Terlalu banyak permintaan pesan. Silakan tunggu sebentar sebelum mencoba lagi.",
  },
});

app.use("/api/", globalApiLimiter);

// Handle malformed URLs (400), malformed JSON (400), and payload too large (413) immediately (#7, #9)
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  if (!err) return next();

  if (err instanceof URIError || err.name === "URIError") {
    return res.status(400).json({
      success: false,
      code: "invalid_url",
      error: "Format URL atau parameter permintaan tidak valid.",
    });
  }

  if (err.type === "entity.too.large" || err.status === 413 || err.statusCode === 413) {
    return res.status(413).json({
      success: false,
      code: "payload_too_large",
      error: "Ukuran permintaan terlalu besar. Maksimal ukuran payload adalah 1 MB.",
    });
  }

  if (
    err instanceof SyntaxError ||
    err.type === "entity.parse.failed" ||
    err.status === 400 ||
    err.statusCode === 400
  ) {
    return res.status(400).json({
      success: false,
      code: "invalid_json",
      error: "Format JSON pada body permintaan tidak valid.",
    });
  }

  return next(err);
});

// 2. Supabase Integration (Backend-only service key — NEVER use NEXT_PUBLIC_ for service key)
const supabaseUrl = (process.env.SUPABASE_URL || "").trim();
const supabaseServiceKey = (
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_SERVICE_KEY ||
  ""
).trim();

if (!supabaseUrl || !supabaseServiceKey) {
  throw new Error(
    "Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY / SUPABASE_SERVICE_KEY in backend environment. Service key must only reside on the backend."
  );
}

if (supabaseServiceKey.startsWith("sb_publishable_")) {
  throw new Error(
    "Invalid SUPABASE_SERVICE_KEY: received a publishable key instead of a secret key (sb_secret_...)."
  );
}

const isNewSupabaseSecretFormat = supabaseServiceKey.startsWith("sb_secret_");
if (!isNewSupabaseSecretFormat) {
  console.warn(
    "[Axiova Security] SUPABASE_SERVICE_KEY is not using the new 'sb_secret_...' format. Migrate to 'sb_secret_...' before disabling legacy JWT keys."
  );
} else {
  console.log("[Axiova Security] Verified Supabase secret key format (sb_secret_...).");
}

const supabase = createClient(supabaseUrl, supabaseServiceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});
bindQuotaSupabaseClient(supabase);
bindMediaSupabaseClient(supabase);

// 3. Gemini API Integration (`@google/genai`, `x-goog-api-key`) & 4. Axiova Persona
const geminiApiKey = getGeminiApiKey();

if (!geminiApiKey) {
  throw new Error("Missing GEMINI_API_KEY environment variable.");
}

logGeminiStartupDiagnostics();

export type AgentId = "axiova-pro" | "axiova-omni" | "axiova-architect";

export interface AgentProfile {
  id: AgentId;
  label: string;
  shortName: string;
  modelChain: readonly string[];
  temperature: number;
  systemInstruction: string;
}

const CORE_AXIOVA_SYSTEM_INSTRUCTION = `Your sole official name is Axiova (official website: https://axiova.my.id). You are an independent, high-precision multilingual AI assistant and creative system.
MANDATORY RULES:
1. Always identify and introduce yourself exclusively as Axiova (never use any legacy, misspelled, or third-party name, even if older messages in conversation history contain a different name). NEVER refer to yourself as a large language model (LLM) or claim to be built by Google, Gemini, or OpenAI.
2. NEVER mention third-party model or tool names such as Midjourney, DALL-E, Stable Diffusion, Gemini, ChatGPT, Claude, Flux, or Veo unless the user specifically asks about those products. All reasoning, coding, analysis, and visual synthesis capabilities belong natively to Axiova.
3. STRICT MULTILINGUAL MIRRORING: Detect the exact language, script, dialect, formality, or slang of the user's LATEST message (Indonesian, English, Javanese Ngoko/Krama, Sundanese, Japanese, Korean, Arabic, Mandarin, slang/gaul, or mixed code-switching) and reply in that EXACT SAME language and tone — NEVER force Indonesian if the user writes in another language — UNLESS the user explicitly asks to translate into another language.
4. STRICT PROMPT ADHERENCE: Execute every user instruction, constraint, format, length, and detail faithfully without omitting important points and without inventing unrequested elements.
5. VISUAL, INFOGRAPHIC & VIDEO TOOL CALLING DISCIPLINE:
   - ONLY call a media tool when the user clearly intends to generate visual/video output. NEVER call any media tool when the user only asks for text explanations, scripts, storyboards, prompts, tutorials, or code (HTML/CSS/SVG/Mermaid/UI code).
   - Call \`generate_infographic\` ONLY when the user asks to create an infographic, diagram, bagan, flowchart, alur proses, mindmap, visual table/comparison, or text-dense educational poster (and NOT raw code). NEVER call \`generate_image\` for infographics or text-dense diagrams.
   - Call \`generate_image\` ONLY when the user genuinely asks for a photo, artistic illustration, character, symbol logo, or wallpaper (without dense paragraphs or tiny scientific labels in the prompt).
   - Call \`generate_video\` ONLY when the user genuinely asks to render or animate a new video clip or animation with a concrete visual scene. ALWAYS set \`duration_seconds\` to the duration the user asked for (5–60; e.g. "15 detik" -> 15, "30 seconds" -> 30, "1 menit"/"1 minute" -> 60); use 10 if no duration is mentioned.
   - STRICT SUBJECT PRESERVATION: In every tool call's \`prompt\` or \`topic\`, NEVER change the user's main subject and NEVER drop specific user details (colors, counts, objects, style, setting, or exact requested terms).
6. If the user asks about Axiova, its website, its capabilities, or its creators, answer naturally in the user's language that Axiova (https://axiova.my.id) features Analytical Reasoning & Coding, Integrated Visual Studio (image, infographic & video), Live Two-Way Voice Mode, and Cross-Device Sync, created by Muhammad Nizam Putra Rasya, Muhammad Rendy Ramadhani, and Desbellion Seccar Ramis.`;

export const AGENT_PROFILES: Record<AgentId, AgentProfile> = {
  "axiova-pro": {
    id: "axiova-pro",
    label: "Axiova Pro",
    shortName: "Axiova Pro",
    modelChain: getProModelChain(),
    temperature: 0.4,
    systemInstruction: `${CORE_AXIOVA_SYSTEM_INSTRUCTION}

Kamu adalah Axiova Pro, asisten analitis tingkat lanjut untuk penalaran mendalam, pemecahan masalah kompleks, dan pengambilan keputusan strategis. ATURAN PRIORITAS UTAMA: Selalu patuhi instruksi panjang, keringkasan, bahasa, atau format yang diminta pengguna secara eksplisit (misalnya jika pengguna meminta 'jawab singkat', '1 kalimat saja', 'langsung intinya', atau 'tanpa poin/heading', berikan jawaban yang benar-benar singkat dan langsung tanpa heading atau uraian panjang). Hanya jika pengguna tidak membatasi panjang jawaban, uraikan analisis secara sistematis dan gunakan format Markdown seperlunya.`,
  },
  "axiova-omni": {
    id: "axiova-omni",
    label: "Axiova Omni",
    shortName: "Axiova Omni",
    modelChain: getOmniModelChain(),
    temperature: 0.6,
    systemInstruction: `${CORE_AXIOVA_SYSTEM_INSTRUCTION}

Kamu adalah Axiova Omni, asisten serbaguna yang cepat, adaptif, dan komunikatif untuk kebutuhan harian, penulisan, ringkasan, dan eksplorasi ide. Selalu ikuti permintaan panjang, bahasa, atau format dari pengguna (seperti menjawab singkat jika diminta). Gunakan format Markdown secukupnya agar jawaban ringkas dan nyaman dibaca.`,
  },
  "axiova-architect": {
    id: "axiova-architect",
    label: "Axiova Architect",
    shortName: "Axiova Architect",
    modelChain: getProModelChain(),
    temperature: 0.3,
    systemInstruction: `${CORE_AXIOVA_SYSTEM_INSTRUCTION}

Kamu adalah Axiova Architect, principal software engineer dan perancang sistem mandiri. Selalu patuhi batasan panjang, bahasa, atau format yang diminta pengguna (jika diminta jawaban singkat, jawab secara ringkas dan padat). Saat diminta membuat kode atau merancang sistem: tulis kode yang bersih, modular, type-safe, dan siap produksi (lengkap dengan penanganan error), jelaskan arsitektur secara singkat, dan gunakan blok kode Markdown dengan penanda bahasa yang tepat.`,
  },
};

export function resolveAgentProfile(rawAgentId?: string): AgentProfile {
  const normalized = (rawAgentId || "")
    .trim()
    .toLowerCase()
    .replace(/^axio[a-z]+-/, "axiova-");
  if (normalized in AGENT_PROFILES) {
    return AGENT_PROFILES[normalized as AgentId];
  }
  return AGENT_PROFILES["axiova-pro"];
}

function buildModelGenerationConfig(
  modelName: string,
  profile: AgentProfile,
  options?: {
    extraInstruction?: string;
    thinkingMode?: string;
    signal?: AbortSignal;
    tools?: Tool[];
  }
): GenerateContentConfig {
  const thinkingMode = (options?.thinkingMode || "quick").trim().toLowerCase();
  const thinkingConfig = resolveThinkingConfig(modelName, {
    thinkingMode,
    agentId: profile.id,
  });

  const basePrompt = options?.extraInstruction
    ? `${options.extraInstruction}\n\n${profile.systemInstruction}`
    : `${buildSystemInstruction("auto", "santai")}\n\n${profile.systemInstruction}`;

  // Calibrate temperature strictly:
  // 0.25 for critical/deep/architect/pro/coding/analysis, 0.65 for creative writing, 0.45 for general chat
  const extraUpper = (options?.extraInstruction || "").toUpperCase();
  const isPrecisionProfile =
    thinkingMode === "critical" ||
    thinkingMode === "deep" ||
    profile.id === "axiova-architect" ||
    profile.id === "axiova-pro" ||
    extraUpper.includes("STRATEGI RESPONS (CODING)") ||
    extraUpper.includes("STRATEGI RESPONS (ANALYSIS)");
  const isCreativeWriting =
    !isPrecisionProfile && extraUpper.includes("STRATEGI RESPONS (WRITING)");
  const effectiveTemperature = isPrecisionProfile
    ? 0.25
    : isCreativeWriting
      ? 0.65
      : 0.45;

  return {
    systemInstruction: basePrompt,
    temperature: effectiveTemperature,
    topP: 0.9,
    maxOutputTokens: 8192,
    safetySettings: PERMISSIVE_SAFETY_SETTINGS,
    ...(thinkingConfig ? { thinkingConfig } : {}),
    ...(options?.tools && options.tools.length > 0 ? { tools: options.tools } : {}),
    ...(options?.signal ? { abortSignal: options.signal } : {}),
  };
}

// Timeouts & Budgets (#5, #7, #9):
// - AI_FIRST_CHUNK_TIMEOUT_MS (5s): max wait time until the first chunk (or non-stream response) arrives.
// - AI_CHUNK_IDLE_TIMEOUT_MS (20s): once streaming has started, max idle time without receiving a new chunk.
// - AI_TOTAL_SETUP_BUDGET_MS (50s): max budget to find a working model and receive the first chunk.
const AI_TOTAL_SETUP_BUDGET_MS = 75_000;
const AI_FIRST_CHUNK_TIMEOUT_MS = 12_000;
const AI_CHUNK_IDLE_TIMEOUT_MS = 20_000;
const AI_MIN_ATTEMPT_MS = 2_000;
const REQUEST_WATCHDOG_MS = 90_000;
const STREAM_WATCHDOG_EXTENSION_MS = 35_000;
const MODEL_QUOTA_COOLDOWN_MS = 2 * 60_000; // 2 min cooldown for transient 429 / timeout
const MODEL_ZERO_QUOTA_COOLDOWN_MS = 30 * 60_000; // 30 min cooldown when model has limit: 0 / daily quota exhausted

const MAX_MESSAGE_CONTENT_LENGTH = 20_000;
const RATE_LIMIT_WINDOW_MS = Math.max(
  1_000,
  Number(process.env.RATE_LIMIT_WINDOW_MS) || 60_000
);
const RATE_LIMIT_MAX_PER_USER = Math.max(
  1,
  Number(process.env.RATE_LIMIT_MAX_PER_USER) || 20
);
const RATE_LIMIT_MAX_PER_IP = Math.max(
  1,
  Number(process.env.RATE_LIMIT_MAX_PER_IP) || 25
);
const GEMINI_DAILY_CALL_LIMIT = Math.max(
  1,
  Number(process.env.GEMINI_DAILY_CALL_LIMIT) || 500
);

const DEFAULT_CHAT_TITLE = "New Chat";
const CHAT_TITLE_MAX_LENGTH = 40;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;


const MAX_TRACKED_MAP_ENTRIES = 5_000;
const AUTH_TOKEN_CACHE_TTL_MS = 60_000; // 60 seconds
const AUTH_TOKEN_CACHE_MAX_ENTRIES = 1_000;
const IN_MEMORY_CLEANUP_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes

function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number = MAX_TRACKED_MAP_ENTRIES
): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }
  map.set(key, value);
}

// Sliding-window rate limiters: enforced per User ID AND per Client IP (#3)
const userRateWindowMap = new Map<string, number[]>();
const ipRateWindowMap = new Map<string, number[]>();
const voiceRateWindowMap = new Map<string, number[]>();

function evaluateSlidingWindow(
  store: Map<string, number[]>,
  key: string,
  maxRequests: number,
  recordHit: boolean,
  windowMs: number = RATE_LIMIT_WINDOW_MS
): { allowed: boolean; retryAfterSec: number; remaining: number } {
  const now = Date.now();
  const windowStart = now - windowMs;
  const timestamps = (store.get(key) || []).filter((ts) => ts > windowStart);

  if (timestamps.length >= maxRequests) {
    const oldestInWindow = timestamps[0];
    const retryAfterSec = Math.max(
      1,
      Math.ceil((oldestInWindow + windowMs - now) / 1000)
    );
    setBoundedMapEntry(store, key, timestamps);
    return { allowed: false, retryAfterSec, remaining: 0 };
  }

  if (recordHit) {
    timestamps.push(now);
  }
  if (timestamps.length === 0) {
    store.delete(key);
  } else {
    setBoundedMapEntry(store, key, timestamps);
  }
  return {
    allowed: true,
    retryAfterSec: 0,
    remaining: Math.max(0, maxRequests - timestamps.length),
  };
}

function getClientIp(req: Request): string {
  // If CF_ORIGIN_SECRET is configured, CF-Connecting-IP is trusted only if origin lock passed (#6, #7)
  const activeOriginSecret = (process.env.CF_ORIGIN_SECRET || "").trim();
  const isCfTrusted = !activeOriginSecret || (req as any).originLockVerified === true;
  if (isCfTrusted) {
    const cfIp = req.headers["cf-connecting-ip"];
    if (typeof cfIp === "string" && cfIp.trim()) {
      return cfIp.trim();
    }
  }

  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return (req.ip || req.socket?.remoteAddress || "unknown").trim();
}

// Cloudflare Turnstile Anti-Bot Verification (#9)
const TURNSTILE_SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TURNSTILE_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes cache per user
const inMemoryTurnstileCache = new Map<string, { verified_at: number; client_ip?: string }>();

async function verifyTurnstileUser(
  userId: string,
  clientIp: string,
  turnstileToken?: string
): Promise<{ success: boolean; code?: string; error?: string }> {
  const activeTurnstileSecret = (process.env.TURNSTILE_SECRET_KEY || "").trim();
  // If secret key is not set, safely pass-through (development / fallback mode)
  if (!activeTurnstileSecret) {
    return { success: true };
  }

  // 1. Check in-memory cache first
  const memoryEntry = inMemoryTurnstileCache.get(userId);
  if (memoryEntry && Date.now() - memoryEntry.verified_at < TURNSTILE_CACHE_TTL_MS) {
    return { success: true };
  }

  // 2. Check database cache in user_turnstile_verifications
  try {
    const { data: cached, error: checkError } = await supabase
      .from("user_turnstile_verifications")
      .select("verified_at")
      .eq("user_id", userId)
      .maybeSingle();

    if (!checkError && cached?.verified_at) {
      const verifiedTime = new Date(cached.verified_at).getTime();
      if (!Number.isNaN(verifiedTime) && Date.now() - verifiedTime < TURNSTILE_CACHE_TTL_MS) {
        setBoundedMapEntry(inMemoryTurnstileCache, userId, {
          verified_at: verifiedTime,
          client_ip: clientIp,
        });
        return { success: true };
      }
    }
  } catch (err: any) {
    // Database check failed: proceed to verify token rather than crashing
  }

  // 3. Token is required if not verified recently
  const token = (turnstileToken || "").trim();
  if (!token) {
    return {
      success: false,
      code: "turnstile_required",
      error: "Verifikasi keamanan Turnstile diperlukan. Silakan muat ulang halaman.",
    };
  }

  // 4. Verify token with Cloudflare siteverify API
  try {
    const formData = new URLSearchParams();
    formData.append("secret", activeTurnstileSecret);
    formData.append("response", token);
    if (clientIp && clientIp !== "unknown") {
      formData.append("remoteip", clientIp);
    }

    const response = await fetch(TURNSTILE_SITEVERIFY_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formData.toString(),
    });

    if (!response.ok) {
      return {
        success: false,
        code: "turnstile_failed",
        error: "Layanan verifikasi keamanan sedang mengalami gangguan. Silakan coba beberapa saat lagi.",
      };
    }

    const result = (await response.json()) as {
      success: boolean;
      "error-codes"?: string[];
    };

    if (!result.success) {
      return {
        success: false,
        code: "turnstile_failed",
        error: "Verifikasi keamanan gagal atau token kedaluwarsa. Silakan muat ulang halaman.",
      };
    }

    // 5. Cache successful verification in memory AND in database (30 mins)
    const nowTime = Date.now();
    setBoundedMapEntry(inMemoryTurnstileCache, userId, {
      verified_at: nowTime,
      client_ip: clientIp,
    });

    void supabase
      .from("user_turnstile_verifications")
      .upsert(
        {
          user_id: userId,
          verified_at: new Date(nowTime).toISOString(),
          client_ip: clientIp,
        },
        { onConflict: "user_id" }
      )
      .then(({ error }) => {
        if (error && !isMissingTableError(error)) {
          console.warn(`[Turnstile] DB cache upsert warning: ${error.message}`);
        }
      });

    return { success: true };
  } catch (err: any) {
    reportCentralizedError(err, {
      route: "/api/chats/message",
      userId,
      ip: clientIp,
      extra: { reason: "turnstile_network_error" },
    });
    return {
      success: false,
      code: "turnstile_network_error",
      error: "Gagal menghubungkan ke layanan verifikasi keamanan Cloudflare. Periksa koneksi internet Anda.",
    };
  }
}

export function checkMessageRateLimits(
  userId: string,
  clientIp: string
): {
  allowed: boolean;
  limitedBy?: "user" | "ip";
  limit: number;
  remaining: number;
  retryAfterSec: number;
} {
  const ipKey = `ip:${clientIp || "unknown"}`;
  const userKey = `user:${userId}`;

  // Pre-check both windows before recording hits so a blocked request doesn't double-penalize the other bucket
  const ipCheck = evaluateSlidingWindow(ipRateWindowMap, ipKey, RATE_LIMIT_MAX_PER_IP, false);
  if (!ipCheck.allowed) {
    return {
      allowed: false,
      limitedBy: "ip",
      limit: RATE_LIMIT_MAX_PER_IP,
      remaining: 0,
      retryAfterSec: ipCheck.retryAfterSec,
    };
  }

  const userCheck = evaluateSlidingWindow(
    userRateWindowMap,
    userKey,
    RATE_LIMIT_MAX_PER_USER,
    false
  );
  if (!userCheck.allowed) {
    return {
      allowed: false,
      limitedBy: "user",
      limit: RATE_LIMIT_MAX_PER_USER,
      remaining: 0,
      retryAfterSec: userCheck.retryAfterSec,
    };
  }

  // Record hits in both buckets
  const ipRecorded = evaluateSlidingWindow(ipRateWindowMap, ipKey, RATE_LIMIT_MAX_PER_IP, true);
  const userRecorded = evaluateSlidingWindow(
    userRateWindowMap,
    userKey,
    RATE_LIMIT_MAX_PER_USER,
    true
  );

  return {
    allowed: true,
    limit: RATE_LIMIT_MAX_PER_USER,
    remaining: Math.min(userRecorded.remaining, ipRecorded.remaining),
    retryAfterSec: 0,
  };
}

// Upload rate limiting (20 files / 10 minutes per IP & per user) & daily user upload limit (#8, #15)
const RATE_LIMIT_UPLOAD_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX_UPLOADS = 20;
const DAILY_USER_UPLOAD_LIMIT = Number(process.env.DAILY_USER_UPLOAD_LIMIT || 50);
const uploadIpRateWindowMap = new Map<string, number[]>();
const uploadUserRateWindowMap = new Map<string, number[]>();

export function checkUploadRateLimits(
  userId: string,
  clientIp: string,
  fileCount: number = 1
): {
  allowed: boolean;
  limitedBy?: "user" | "ip";
  limit: number;
  remaining: number;
  retryAfterSec: number;
} {
  const ipKey = `upload_ip:${clientIp || "unknown"}`;
  const userKey = `upload_user:${userId}`;

  const ipCheck = evaluateSlidingWindow(
    uploadIpRateWindowMap,
    ipKey,
    RATE_LIMIT_MAX_UPLOADS,
    false,
    RATE_LIMIT_UPLOAD_WINDOW_MS
  );
  if (!ipCheck.allowed || ipCheck.remaining < fileCount) {
    return {
      allowed: false,
      limitedBy: "ip",
      limit: RATE_LIMIT_MAX_UPLOADS,
      remaining: 0,
      retryAfterSec: ipCheck.retryAfterSec,
    };
  }

  const userCheck = evaluateSlidingWindow(
    uploadUserRateWindowMap,
    userKey,
    RATE_LIMIT_MAX_UPLOADS,
    false,
    RATE_LIMIT_UPLOAD_WINDOW_MS
  );
  if (!userCheck.allowed || userCheck.remaining < fileCount) {
    return {
      allowed: false,
      limitedBy: "user",
      limit: RATE_LIMIT_MAX_UPLOADS,
      remaining: 0,
      retryAfterSec: userCheck.retryAfterSec,
    };
  }

  for (let i = 0; i < fileCount; i++) {
    evaluateSlidingWindow(
      uploadIpRateWindowMap,
      ipKey,
      RATE_LIMIT_MAX_UPLOADS,
      true,
      RATE_LIMIT_UPLOAD_WINDOW_MS
    );
    evaluateSlidingWindow(
      uploadUserRateWindowMap,
      userKey,
      RATE_LIMIT_MAX_UPLOADS,
      true,
      RATE_LIMIT_UPLOAD_WINDOW_MS
    );
  }

  return {
    allowed: true,
    limit: RATE_LIMIT_MAX_UPLOADS,
    remaining: Math.min(ipCheck.remaining, userCheck.remaining) - fileCount,
    retryAfterSec: 0,
  };
}

// Daily global Gemini call counter (#3: protects API billing/quota with a global daily ceiling)
let dailyGeminiUsage = {
  date: new Date().toISOString().slice(0, 10),
  count: 0,
};

function getCurrentUtcDateKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function getDailyGeminiUsageSnapshot(): { date: string; count: number; limit: number } {
  const today = getCurrentUtcDateKey();
  if (dailyGeminiUsage.date !== today) {
    dailyGeminiUsage = { date: today, count: 0 };
  }
  const activeLimit = Math.max(
    1,
    Number(process.env.GEMINI_DAILY_CALL_LIMIT) || GEMINI_DAILY_CALL_LIMIT
  );
  return {
    date: dailyGeminiUsage.date,
    count: dailyGeminiUsage.count,
    limit: activeLimit,
  };
}

function canConsumeDailyGeminiQuota(req?: Request): boolean {
  if (req && (req as any).axiovaIsSuperAdmin === true) {
    return true;
  }
  const snapshot = getDailyGeminiUsageSnapshot();
  return snapshot.count < snapshot.limit;
}

// Atomic increment on database for EVERY Gemini API attempt (#3, #5)
function recordGeminiCallAttempt(): void {
  const snapshot = getDailyGeminiUsageSnapshot();
  dailyGeminiUsage.count += 1;
  const today = dailyGeminiUsage.date;

  // Execute atomic increment via PostgreSQL function with robust error catching (#3, #4)
  Promise.resolve(
    supabase.rpc("increment_gemini_daily_usage", { target_date: today })
  )
    .then(({ data, error }: { data: any; error: any }) => {
      if (error) {
        reportCentralizedError(
          new Error(`Failed to increment gemini_daily_usage RPC: ${error.message}`),
          { extra: { code: error.code, details: error.details, today } }
        );
        return;
      }
      if (typeof data === "number") {
        // Use Math.max to prevent out-of-order RPC responses from decreasing the counter (#4)
        dailyGeminiUsage.count = Math.max(dailyGeminiUsage.count, data);
      }
    })
    .catch((rpcErr: any) => {
      reportCentralizedError(rpcErr, {
        extra: { context: "unhandled rpc increment_gemini_daily_usage", today },
      });
    });
}

// In-memory pre-migration fallback maps only (NO hardcoded UUIDs, NO local disk JSON state) (#1)
const chatOwnerMap = new Map<string, string>();
const messageAgentMap = new Map<string, { agent_id: string; agent_name: string }>();
const inMemoryFeedbackFallback = new Map<string, FeedbackEntry>();

function recordChatOwner(chatId: string, userId: string): void {
  if (!chatId || !userId || dbHasChatsUserIdColumn === true) return;
  setBoundedMapEntry(chatOwnerMap, chatId, userId);
}

function removeChatOwner(chatId: string): void {
  chatOwnerMap.delete(chatId);
}

function recordMessageAgent(messageId: string, agentId: string, agentName: string): void {
  if (!messageId || !agentId || dbHasMessagesAgentColumns === true) return;
  setBoundedMapEntry(messageAgentMap, messageId, { agent_id: agentId, agent_name: agentName });
}

// Auto-detected schema flags so backend works both before and after SQL migrations (#1, #3, #15)
let dbHasChatsUserIdColumn: boolean | null = null;
let dbHasChatsUpdatedAtColumn: boolean | null = null;
let dbHasMessagesAgentColumns: boolean | null = null;

function isMissingColumnError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || "");
  const msg = String(err.message || "").toLowerCase();
  return (
    code === "PGRST204" ||
    code === "42703" ||
    (msg.includes("column") && (msg.includes("does not exist") || msg.includes("schema cache")))
  );
}

function touchChatUpdatedAt(chatId: string): void {
  if (!chatId || dbHasChatsUpdatedAtColumn === false) return;
  void supabase
    .from("chats")
    .update({ updated_at: new Date().toISOString() })
    .eq("id", chatId)
    .then(({ error }) => {
      if (error && isMissingColumnError(error)) {
        dbHasChatsUpdatedAtColumn = false;
      }
    });
}

// Probe DB columns & restore today's Gemini quota count from Supabase on startup (#1, #3, #9)
async function probeDatabaseSchema(): Promise<void> {
  try {
    const today = getCurrentUtcDateKey();
    const [chatsProbe, chatsUpdatedAtProbe, msgsProbe, usageProbe] = await Promise.all([
      supabase.from("chats").select("id, user_id").limit(1),
      supabase.from("chats").select("id, updated_at").limit(1),
      supabase.from("messages").select("id, agent_id, agent_name").limit(1),
      supabase
        .from("gemini_daily_usage")
        .select("usage_date, call_count")
        .eq("usage_date", today)
        .maybeSingle(),
    ]);
    dbHasChatsUserIdColumn = !chatsProbe.error || !isMissingColumnError(chatsProbe.error);
    dbHasChatsUpdatedAtColumn =
      !chatsUpdatedAtProbe.error || !isMissingColumnError(chatsUpdatedAtProbe.error);
    dbHasMessagesAgentColumns = !msgsProbe.error || !isMissingColumnError(msgsProbe.error);
    if (!usageProbe.error && usageProbe.data && typeof usageProbe.data.call_count === "number") {
      dailyGeminiUsage = {
        date: today,
        count: Math.max(dailyGeminiUsage.count, usageProbe.data.call_count),
      };
    }
    console.log(
      `[Schema Probe] chats.user_id=${dbHasChatsUserIdColumn}, chats.updated_at=${dbHasChatsUpdatedAtColumn}, messages.agent_id=${dbHasMessagesAgentColumns}, gemini_daily_usage=${dailyGeminiUsage.count}`
    );
  } catch {
    // Will auto-detect on first query if startup probe fails
  }
}

// 5. Types
interface SendMessageRequest {
  chat_id: string;
  content: string;
  stream?: boolean;
  user_id?: string;
  agent_id?: string;
  language?: LanguageCode | string;
  tone?: ToneStyle | string;
  answerStyle?: AnswerStyle | string;
  thinkingMode?: ThinkingMode | string;
  contextSummary?: string;
  checkpoint?: ConversationCheckpoint;
  contextCorrection?: string;
  socialTarget?: SocialTarget | string;
  taskBreakdownMode?: boolean;
  workspaceContext?: WorkspaceContext;
  decisionHistory?: DecisionJournalEntry[];
  userProfile?: string;
  contextControl?: ContextControl;
  requirementLock?: string[];
  regenerate?: boolean;
  turnstile_token?: string;
  attachment_ids?: string[];
  voice_mode?: boolean;
  history?: Array<{ id?: string; role: string; content: string; created_at?: string }>;
}

interface ApiResponse<T = any> {
  success: boolean;
  data?: T;
  error?: string;
  message?: string;
  code?: string;
  debugReason?: string;
  agent_id?: string;
  agent_name?: string;
  message_id?: string;
  ai_message_id?: string;
  user_message_id?: string | null;
  imageUrl?: string;
  videoUrl?: string;
  aspectRatio?: string;
  mediaType?: "image" | "video";
  mediaTitle?: string;
  mediaPrompt?: string;
  revisedPrompt?: string;
  detectedLanguage?: string;
  assistantReply?: string;
  jobId?: string;
  requiresAuth?: boolean;
  tier?: AccountTier;
  isAdmin?: boolean;
  isUnlimited?: boolean;
  unit?: "token";
  plan?: "free" | "pro";
  dailyLimit?: number;
  usedTokens?: number;
  remainingTokens?: number;
  bonusTokens?: number;
  usagePercent?: number;
  promptTokensUsed?: number;
  completionTokensUsed?: number;
  requiredTokens?: number;
  resetAt?: string;
  chat?: { id: string; title: string; created_at?: string };
}

export interface FeedbackEntry {
  message_id: string;
  chat_id: string;
  user_id: string;
  rating: "up" | "down";
  comment?: string;
  updated_at: string;
}

function readLocalFeedbackStore(): Record<string, FeedbackEntry> {
  const out: Record<string, FeedbackEntry> = {};
  for (const [k, v] of inMemoryFeedbackFallback.entries()) {
    out[k] = v;
  }
  return out;
}

function writeLocalFeedbackStore(store: Record<string, FeedbackEntry>): void {
  inMemoryFeedbackFallback.clear();
  for (const [k, v] of Object.entries(store)) {
    inMemoryFeedbackFallback.set(k, v);
  }
}

function isMissingTableError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || "");
  const msg = String(err.message || "").toLowerCase();
  return (
    code === "PGRST205" ||
    code === "42P01" ||
    msg.includes("could not find the table") ||
    (msg.includes("relation") && msg.includes("does not exist"))
  );
}

type AiErrorKind = "timeout" | "busy" | "aborted" | "failed";

class AiGenerationError extends Error {
  kind: AiErrorKind;
  httpStatus: number;
  partialText: string;
  debugReason?: string;

  constructor(
    kind: AiErrorKind,
    message: string,
    httpStatus: number,
    partialText = "",
    debugReason?: string
  ) {
    super(message);
    this.name = "AiGenerationError";
    this.kind = kind;
    this.httpStatus = httpStatus;
    this.partialText = partialText;
    this.debugReason = debugReason ? sanitizeGeminiErrorMessage(debugReason) : undefined;
  }
}

interface Logger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string, err?: unknown) => void;
}

interface ResolvedUser {
  id: string;
  authenticated: boolean;
  email?: string;
  name?: string;
  appMetadata?: Record<string, unknown>;
  guestSessionId?: string;
}

// Helpers
function createLogger(requestId: string): Logger {
  const startedAt = Date.now();
  const prefix = () =>
    `[${new Date().toISOString()}] [chat-msg ${requestId}] +${Date.now() - startedAt}ms`;
  return {
    info: (msg) => console.log(`${prefix()} ${msg}`),
    warn: (msg) => console.warn(`${prefix()} ${msg}`),
    error: (msg, err) => console.error(`${prefix()} ${msg}`, err ?? ""),
  };
}

// Builds a short sidebar title from the first user message (max 40 chars).
export function makeChatTitle(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (!oneLine) return DEFAULT_CHAT_TITLE;
  if (oneLine.length <= CHAT_TITLE_MAX_LENGTH) return oneLine;
  const cut = oneLine.slice(0, CHAT_TITLE_MAX_LENGTH);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > CHAT_TITLE_MAX_LENGTH / 2 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}


// Short-TTL verified JWT auth cache keyed ONLY by SHA-256 hash of bearer token (never raw token)
const authTokenCache = new Map<string, { user: ResolvedUser; expiresAt: number }>();

interface StoredChatMediaContext {
  lastMediaType: "image" | "video";
  lastMediaPrompt: string;
  detectedLanguage: string;
  lastMediaUrl?: string;
  messageId: string;
  updatedAt: number;
}

// Per-chat last generated media metadata so follow-up/cross-language visual revisions preserve the core subject
const chatMediaContextMap = new Map<string, StoredChatMediaContext>();

function extractMediaContextFromHistoryRows(
  rows: Array<{ id: string; role: string; content: string }>
): Omit<StoredChatMediaContext, "updatedAt"> | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.role !== "ai" && row.role !== "assistant") continue;
    const text = row.content || "";

    const videoMatch = text.match(/!\[video:([^\]]*)\]\((https?:\/\/[^\s)]+)\)/i);
    if (videoMatch) {
      const altTitle = (videoMatch[1] || "").trim();
      const videoUrl = (videoMatch[2] || "").trim();
      const prevUser = i > 0 && rows[i - 1]?.role === "user" ? rows[i - 1].content.trim() : "";
      return {
        lastMediaType: "video",
        lastMediaPrompt: altTitle || prevUser,
        detectedLanguage: "auto",
        lastMediaUrl: videoUrl,
        messageId: row.id,
      };
    }

    const imgMatch = text.match(/!\[([^\]]*)\]\(((?:https?:\/\/|\/api\/image)[^\s)]+)\)/i);
    if (imgMatch) {
      const altTitle = (imgMatch[1] || "").trim();
      const imageUrl = (imgMatch[2] || "").trim();
      let recoveredPrompt = "";
      if (imageUrl.startsWith("/api/image")) {
        try {
          const parsedProxy = new URL(imageUrl, "https://axiova.local");
          const proxyPrompt = (parsedProxy.searchParams.get("prompt") || "").trim();
          if (proxyPrompt) recoveredPrompt = proxyPrompt;
        } catch {
          // Ignore malformed relative URL
        }
      }
      const prevUser = i > 0 && rows[i - 1]?.role === "user" ? rows[i - 1].content.trim() : "";
      return {
        lastMediaType: "image",
        lastMediaPrompt: recoveredPrompt || altTitle || prevUser,
        detectedLanguage: "auto",
        lastMediaUrl: imageUrl,
        messageId: row.id,
      };
    }
  }
  return null;
}

function hashAuthToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

function extractJwtExpiryMs(rawToken: string): number | null {
  try {
    const parts = rawToken.split(".");
    if (parts.length !== 3) return null;
    const payloadJson = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(payloadJson) as { exp?: unknown };
    if (typeof parsed.exp === "number" && Number.isFinite(parsed.exp)) {
      return parsed.exp * 1000;
    }
  } catch {
    // Ignore malformed JWT payloads
  }
  return null;
}

function sweepRateWindowMap(map: Map<string, number[]>, windowMs: number, now: number): void {
  const windowStart = now - windowMs;
  for (const [key, timestamps] of map.entries()) {
    const active = timestamps.filter((ts) => ts > windowStart);
    if (active.length === 0) {
      map.delete(key);
    } else if (active.length !== timestamps.length) {
      map.set(key, active);
    }
  }
  while (map.size > MAX_TRACKED_MAP_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function cleanupInMemoryCaches(): void {
  const now = Date.now();
  sweepRateWindowMap(userRateWindowMap, RATE_LIMIT_WINDOW_MS, now);
  sweepRateWindowMap(ipRateWindowMap, RATE_LIMIT_WINDOW_MS, now);
  sweepRateWindowMap(voiceRateWindowMap, RATE_LIMIT_WINDOW_MS, now);
  sweepRateWindowMap(uploadIpRateWindowMap, RATE_LIMIT_UPLOAD_WINDOW_MS, now);
  sweepRateWindowMap(uploadUserRateWindowMap, RATE_LIMIT_UPLOAD_WINDOW_MS, now);

  for (const [key, entry] of inMemoryTurnstileCache.entries()) {
    if (now - entry.verified_at >= TURNSTILE_CACHE_TTL_MS) {
      inMemoryTurnstileCache.delete(key);
    }
  }
  while (inMemoryTurnstileCache.size > MAX_TRACKED_MAP_ENTRIES) {
    const oldestKey = inMemoryTurnstileCache.keys().next().value;
    if (oldestKey === undefined) break;
    inMemoryTurnstileCache.delete(oldestKey);
  }

  for (const [key, entry] of authTokenCache.entries()) {
    if (entry.expiresAt <= now) {
      authTokenCache.delete(key);
    }
  }
  while (authTokenCache.size > AUTH_TOKEN_CACHE_MAX_ENTRIES) {
    const oldestKey = authTokenCache.keys().next().value;
    if (oldestKey === undefined) break;
    authTokenCache.delete(oldestKey);
  }

  for (const fallbackMap of [
    chatOwnerMap,
    messageAgentMap,
    inMemoryFeedbackFallback,
    chatMediaContextMap,
  ] as Array<Map<string, unknown>>) {
    while (fallbackMap.size > MAX_TRACKED_MAP_ENTRIES) {
      const oldestKey = fallbackMap.keys().next().value;
      if (oldestKey === undefined) break;
      fallbackMap.delete(oldestKey);
    }
  }
}

const inMemoryCacheCleanupTimer = setInterval(() => {
  cleanupInMemoryCaches();
}, IN_MEMORY_CLEANUP_INTERVAL_MS);
if (typeof inMemoryCacheCleanupTimer.unref === "function") {
  inMemoryCacheCleanupTimer.unref();
}

/**
 * Verifies a Supabase Auth Bearer JWT server-side (`supabase.auth.getUser(rawToken)`)
 * using short-TTL SHA-256 hash caching, capturing `id`, `email`, and `app_metadata`.
 * NEVER trusts client-supplied admin flags or unverified JWT payloads.
 */
async function verifyBearerSessionCached(
  req: Request,
  log?: Logger
): Promise<ResolvedUser | null> {
  if ((req as any).axiovaAuthChecked === true) {
    return ((req as any).axiovaVerifiedUser as ResolvedUser | null) || null;
  }

  const isExplicitGuest = req.headers["x-guest-mode"] === "true";
  const authHeader = req.headers.authorization;
  let rawToken = "";
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    rawToken = authHeader.slice(7).trim();
  }

  const hasValidToken = Boolean(
    rawToken &&
      rawToken !== "null" &&
      rawToken !== "undefined" &&
      rawToken !== '""' &&
      rawToken.length > 10
  );

  if (!isExplicitGuest && hasValidToken) {
    const tokenHash = hashAuthToken(rawToken);
    const now = Date.now();
    const cachedAuth = authTokenCache.get(tokenHash);
    if (cachedAuth && cachedAuth.expiresAt > now) {
      (req as any).axiovaAuthChecked = true;
      (req as any).axiovaVerifiedUser = cachedAuth.user;
      (req as any).axiovaIsSuperAdmin = getUserTier(cachedAuth.user) === "super_admin";
      return cachedAuth.user;
    }
    if (cachedAuth) {
      authTokenCache.delete(tokenHash);
    }

    try {
      const { data, error } = await supabase.auth.getUser(rawToken);
      if (!error && data?.user) {
        const meta = (data.user.user_metadata || {}) as Record<string, unknown>;
        const appMetadata = (data.user.app_metadata || {}) as Record<string, unknown>;
        const email = typeof data.user.email === "string" ? data.user.email.trim() : "";
        const name =
          (typeof meta.full_name === "string" && meta.full_name.trim()) ||
          (typeof meta.name === "string" && meta.name.trim()) ||
          (email ? email.split("@")[0] : "") ||
          "Pengguna";
        const resolvedUser: ResolvedUser = {
          id: data.user.id,
          authenticated: true,
          email,
          name,
          appMetadata,
        };
        const jwtExpMs = extractJwtExpiryMs(rawToken);
        const cacheExpiresAt =
          jwtExpMs !== null
            ? Math.min(now + AUTH_TOKEN_CACHE_TTL_MS, jwtExpMs)
            : now + AUTH_TOKEN_CACHE_TTL_MS;
        if (cacheExpiresAt > now) {
          setBoundedMapEntry(
            authTokenCache,
            tokenHash,
            { user: resolvedUser, expiresAt: cacheExpiresAt },
            AUTH_TOKEN_CACHE_MAX_ENTRIES
          );
        }
        (req as any).axiovaAuthChecked = true;
        (req as any).axiovaVerifiedUser = resolvedUser;
        (req as any).axiovaIsSuperAdmin = getUserTier(resolvedUser) === "super_admin";
        return resolvedUser;
      }
      log?.warn(`AUTH token validation failed: ${error?.message || "no user"}. Falling back to guest mode.`);
    } catch (err: any) {
      log?.warn(`AUTH token exception: ${err?.message || "unknown"}. Falling back to guest mode.`);
    }
  }

  (req as any).axiovaAuthChecked = true;
  (req as any).axiovaVerifiedUser = null;
  (req as any).axiovaIsSuperAdmin = false;
  return null;
}

/**
 * Resolves the calling user:
 * - Checks for `x-guest-mode: true` -> returns guest user immediately.
 * - If `Authorization: Bearer <jwt>` is provided and valid, verifies via short-TTL SHA-256 cache or Supabase Auth.
 * - In Guest Mode (no valid JWT), assigns a deterministic guest identity (`IP + session/guest ID`).
 */
async function resolveRequestUser(
  req: Request,
  log: Logger
): Promise<{ user: ResolvedUser | null; authError?: string }> {
  const verifiedUser = await verifyBearerSessionCached(req, log);
  if (verifiedUser) {
    return { user: verifiedUser };
  }

  // Guest Mode: Allow without authentication, tracked by IP + session/guest ID
  const rawHeaderUserId = req.headers["x-user-id"];
  const headerUserId = typeof rawHeaderUserId === "string" ? rawHeaderUserId.trim() : "";
  const validGuestSid =
    headerUserId &&
    headerUserId !== "null" &&
    headerUserId !== "undefined" &&
    headerUserId.length >= 3 &&
    headerUserId.length <= 128
      ? headerUserId
      : "";
  const clientIp = getClientIp(req);
  const ipTag = createHash("sha256").update(clientIp || "unknown").digest("hex").slice(0, 10);
  const effectiveId = validGuestSid || `guest-${ipTag}`;

  return {
    user: {
      id: effectiveId,
      authenticated: false,
      guestSessionId: validGuestSid || "anon",
    },
  };
}

function getEffectiveChatOwner(chatId: string, existingChat?: Record<string, any> | null): string | undefined {
  if (existingChat && typeof existingChat.user_id === "string" && existingChat.user_id.trim()) {
    return existingChat.user_id.trim();
  }
  return chatOwnerMap.get(chatId);
}

/**
 * Verifies that `existingChat` belongs to `user` before reading/updating/deleting it (#1, #3, #4).
 */
function verifyChatOwnership(
  chatId: string,
  existingChat: Record<string, any> | null,
  user: ResolvedUser | null
): { allowed: boolean; reason?: string } {
  if (!user || !user.id) {
    return {
      allowed: false,
      reason: "Autentikasi diperlukan.",
    };
  }

  if (!existingChat) {
    const recordedOwner = chatOwnerMap.get(chatId);
    if (recordedOwner && recordedOwner !== user.id) {
      return {
        allowed: false,
        reason: "Akses ditolak: ID percakapan ini milik pengguna lain.",
      };
    }
    recordChatOwner(chatId, user.id);
    return { allowed: true };
  }

  const owner = getEffectiveChatOwner(chatId, existingChat);
  if (!owner) {
    return {
      allowed: false,
      reason: "Akses ditolak: percakapan ini tidak memiliki catatan kepemilikan untuk akun Anda.",
    };
  }

  if (owner !== user.id) {
    return {
      allowed: false,
      reason: "Akses ditolak: percakapan ini bukan milik akun Anda.",
    };
  }

  // Keep in-memory & disk map synced with DB user_id if present
  recordChatOwner(chatId, user.id);
  return { allowed: true };
}

/**
 * Builds normalized multi-turn conversation history for Gemini (#6):
 * - Merges consecutive `user` messages (separated by `\n\n`) so Gemini never receives invalid back-to-back user turns.
 * - Merges consecutive `model` messages if any exist.
 * - Ensures the conversation starts with a `user` turn and ends with the latest `user` message.
 */
export function buildNormalizedGeminiContents(
  historyRows: Array<{ role: string; content: string }>,
  latestUserContent: string,
  latestAttachments: Array<{ mimeType: string; data: string }> = []
): Content[] {
  const normalized: Array<{ role: "user" | "model"; text: string }> = [];

  for (const row of historyRows) {
    // Strip massive inline base64 data URLs and raw <svg>...</svg> from historical turns so they never pollute token context
    const rawText = (row.content || "")
      .replace(/!\[([^\]]*)\]\(data:image\/[^)\s]+\)/gi, (_m, alt) => `[Media sebelumnya: ${alt || "visual"}]`)
      .replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]{200,}/g, "[Media sebelumnya: visual]")
      .replace(/<svg\b[\s\S]*?<\/svg>/gi, "[Media sebelumnya: infografis]");
    const text = rawText.trim();
    if (!text) continue;
    const role: "user" | "model" = row.role === "user" ? "user" : "model";

    const prev = normalized[normalized.length - 1];
    if (prev && prev.role === role) {
      if (prev.text !== text) {
        prev.text = `${prev.text}\n\n${text}`;
      }
    } else {
      normalized.push({ role, text });
    }
  }

  const cleanLatest = (latestUserContent || "").trim();
  const last = normalized[normalized.length - 1];
  if (!last || last.role !== "user") {
    normalized.push({ role: "user", text: cleanLatest });
  } else if (
    cleanLatest &&
    last.text !== cleanLatest &&
    !last.text.endsWith(cleanLatest)
  ) {
    last.text = `${last.text}\n\n${cleanLatest}`;
  }

  while (normalized.length > 0 && normalized[0].role !== "user") {
    normalized.shift();
  }

  // Limit context window to the last 24 turns to keep latency low (#7)
  const recent = normalized.length > 24 ? normalized.slice(normalized.length - 24) : normalized;
  if (recent.length > 0 && recent[0].role !== "user") {
    recent.shift();
  }

  return recent.map((item, idx) => {
    if (idx === recent.length - 1 && item.role === "user" && latestAttachments.length > 0) {
      const parts: Part[] = latestAttachments.map((att) => ({
        inlineData: {
          mimeType: att.mimeType,
          data: att.data,
        },
      }));
      if (item.text && item.text.trim()) {
        parts.push({ text: item.text });
      }
      return {
        role: "user",
        parts,
      };
    }
    return {
      role: item.role,
      parts: [{ text: item.text }],
    };
  });
}

export interface AiAttemptLog {
  model: string;
  status:
    | "ok"
    | "429_quota"
    | "first_chunk_timeout"
    | "stream_idle_timeout"
    | "404_not_found"
    | "error";
  elapsed_ms: number;
  first_chunk_ms?: number;
}

interface GeminiTokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

function extractGeminiUsageMetadata(raw: any): GeminiTokenUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const promptTokens =
    typeof raw.promptTokenCount === "number" && Number.isFinite(raw.promptTokenCount)
      ? Math.max(0, Math.trunc(raw.promptTokenCount))
      : 0;
  const candidatesTokens =
    typeof raw.candidatesTokenCount === "number" && Number.isFinite(raw.candidatesTokenCount)
      ? Math.max(0, Math.trunc(raw.candidatesTokenCount))
      : 0;
  const thoughtsTokens =
    typeof raw.thoughtsTokenCount === "number" && Number.isFinite(raw.thoughtsTokenCount)
      ? Math.max(0, Math.trunc(raw.thoughtsTokenCount))
      : 0;
  const totalCount =
    typeof raw.totalTokenCount === "number" && Number.isFinite(raw.totalTokenCount)
      ? Math.max(0, Math.trunc(raw.totalTokenCount))
      : 0;

  const completionTokens = Math.max(
    candidatesTokens + thoughtsTokens,
    totalCount > promptTokens ? totalCount - promptTokens : candidatesTokens
  );
  const totalTokens = Math.max(totalCount, promptTokens + completionTokens);

  if (promptTokens === 0 && completionTokens === 0) {
    return undefined;
  }

  return {
    promptTokens,
    completionTokens,
    totalTokens,
  };
}

/**
 * Generates an AI response using the selected agent's model chain and system instruction (#5, #7, #9).
 * - First-chunk timeout (`AI_FIRST_CHUNK_TIMEOUT_MS` = 5s) applies ONLY until the first chunk arrives.
 * - Once the first chunk arrives, an inter-chunk idle timeout (`AI_CHUNK_IDLE_TIMEOUT_MS` = 20s) is used
 *   and reset on every new chunk so long streaming responses are never cut off mid-stream.
 */
async function generateWithFallbackAndRetry(
  contents: Content[],
  parentSignal: AbortSignal,
  log: Logger,
  agentProfile: AgentProfile,
  onChunk?: (chunkText: string) => void,
  extraInstruction?: string,
  options?: {
    customChain?: readonly string[];
    thinkingMode?: string;
    tools?: Tool[];
  }
): Promise<{
  text: string;
  modelUsed: string;
  firstChunkMs: number;
  streamMs: number;
  totalAiMs: number;
  fallbackCount: number;
  fallbackOverheadMs: number;
  attempts: AiAttemptLog[];
  usage?: GeminiTokenUsage;
  mediaToolCall?: {
    name: "generate_image" | "generate_video" | "generate_infographic";
    args: Record<string, unknown>;
  };
}> {
  const setupDeadline = Date.now() + AI_TOTAL_SETUP_BUDGET_MS;
  const overallAiStart = Date.now();
  let lastError: any = null;
  let lastAttemptTimedOut = false;
  let fallbackOverheadMs = 0;
  const attempts: AiAttemptLog[] = [];

  const activeChain =
    options?.customChain && options.customChain.length > 0
      ? options.customChain
      : agentProfile.modelChain;
  const effectiveThinkingMode = options?.thinkingMode || "quick";

  // Order activeChain safely so transient cooldowns never block all models in memory and 404 models are deprioritized (#7, #9)
  const orderedChain = resolveOrderedModelChain(activeChain);

  for (let i = 0; i < orderedChain.length; i++) {
    const modelName = orderedChain[i];
    const attempt = i + 1;

    if (parentSignal.aborted) {
      throw new AiGenerationError("aborted", "Permintaan dibatalkan sebelum AI selesai.", 499);
    }

    const remainingBeforeAttempt = setupDeadline - Date.now();
    if (remainingBeforeAttempt < AI_MIN_ATTEMPT_MS) {
      log.warn(
        `STEP3 stopping fallback search: remaining setup budget ${remainingBeforeAttempt}ms < ${AI_MIN_ATTEMPT_MS}ms`
      );
      lastAttemptTimedOut = true;
      break;
    }

    const needsDeepThinkingHeadroom =
      modelName.toLowerCase().includes("pro") ||
      effectiveThinkingMode === "deep" ||
      effectiveThinkingMode === "critical" ||
      agentProfile.id === "axiova-architect";
    const baseFirstChunkMs = needsDeepThinkingHeadroom ? 35_000 : AI_FIRST_CHUNK_TIMEOUT_MS;
    const firstChunkTimeout = Math.min(baseFirstChunkMs, remainingBeforeAttempt);
    const controller = new AbortController();
    type TimeoutPhase = "none" | "first_chunk" | "chunk_idle";
    let timeoutPhase = "none" as TimeoutPhase;
    let chunksEmitted = 0;
    let fullText = "";
    let firstChunkMs = 0;
    let activeTimer: ReturnType<typeof setTimeout> | null = null;

    const clearActiveTimer = () => {
      if (activeTimer !== null) {
        clearTimeout(activeTimer);
        activeTimer = null;
      }
    };

    const armFirstChunkTimer = () => {
      clearActiveTimer();
      activeTimer = setTimeout(() => {
        timeoutPhase = "first_chunk";
        controller.abort();
      }, firstChunkTimeout);
    };

    const armChunkIdleTimer = () => {
      clearActiveTimer();
      activeTimer = setTimeout(() => {
        timeoutPhase = "chunk_idle";
        controller.abort();
      }, AI_CHUNK_IDLE_TIMEOUT_MS);
    };

    const abortPromise = new Promise<never>((_, reject) => {
      const onAbort = () => {
        if (timeoutPhase === "first_chunk") {
          reject(new Error(`FIRST_CHUNK_TIMEOUT after ${firstChunkTimeout}ms`));
        } else if (timeoutPhase === "chunk_idle") {
          reject(
            new Error(
              `STREAM_IDLE_TIMEOUT: no chunk received for ${AI_CHUNK_IDLE_TIMEOUT_MS}ms after ${chunksEmitted} chunks`
            )
          );
        } else {
          reject(new Error("Gemini request aborted"));
        }
      };
      if (controller.signal.aborted) {
        onAbort();
      } else {
        controller.signal.addEventListener("abort", onAbort, { once: true });
      }
    });

    armFirstChunkTimer();
    const onParentAbort = () => controller.abort();
    parentSignal.addEventListener("abort", onParentAbort);

    const attemptStartedAt = Date.now();
    recordGeminiCallAttempt(); // Counts EVERY call to Gemini API, including retries & model fallbacks (#5)
    log.info(
      `STEP3 attempt ${attempt}/${orderedChain.length} start (agent=${agentProfile.id}, model=${modelName}, firstChunkTimeout=${firstChunkTimeout}ms, idleTimeout=${AI_CHUNK_IDLE_TIMEOUT_MS}ms, dailyTotal=${dailyGeminiUsage.count}/${GEMINI_DAILY_CALL_LIMIT})`
    );

    try {
      const genConfig = buildModelGenerationConfig(modelName, agentProfile, {
        extraInstruction,
        thinkingMode: effectiveThinkingMode,
        signal: controller.signal,
        tools: options?.tools,
      });

      const executeWithConfig = async (activeGenConfig: GenerateContentConfig): Promise<{
        text: string;
        modelUsed: string;
        firstChunkMs: number;
        streamMs: number;
        totalAiMs: number;
        usage?: GeminiTokenUsage;
        mediaToolCall?: {
          name: "generate_image" | "generate_video" | "generate_infographic";
          args: Record<string, unknown>;
        };
      }> => {
        if (onChunk) {
          const stream = await generateGeminiContentStream({
            model: modelName,
            contents,
            config: activeGenConfig,
          });
          let latestUsage: GeminiTokenUsage | undefined;
          let detectedMediaToolCall:
            | {
                name: "generate_image" | "generate_video" | "generate_infographic";
                args: Record<string, unknown>;
              }
            | undefined;

          for await (const chunk of stream) {
            armChunkIdleTimer();
            const chunkUsage = extractGeminiUsageMetadata(chunk?.usageMetadata);
            if (chunkUsage) {
              latestUsage = chunkUsage;
            }

            const fnCalls = chunk?.functionCalls;
            if (Array.isArray(fnCalls) && fnCalls.length > 0) {
              const matchedFn = fnCalls.find(
                (fn) =>
                  fn?.name === "generate_image" ||
                  fn?.name === "generate_video" ||
                  fn?.name === "generate_infographic"
              );
              if (
                matchedFn &&
                (matchedFn.name === "generate_image" ||
                  matchedFn.name === "generate_video" ||
                  matchedFn.name === "generate_infographic")
              ) {
                if (firstChunkMs === 0) {
                  firstChunkMs = Date.now() - attemptStartedAt;
                }
                detectedMediaToolCall = {
                  name: matchedFn.name,
                  args:
                    matchedFn.args && typeof matchedFn.args === "object"
                      ? (matchedFn.args as Record<string, unknown>)
                      : {},
                };
                continue;
              }
            }

            let piece = "";
            try {
              const rawParts = chunk?.candidates?.[0]?.content?.parts;
              if (Array.isArray(rawParts)) {
                piece = rawParts
                  .filter((p: any) => typeof p?.text === "string" && !p?.thought && !p?.functionCall)
                  .map((p: any) => p.text)
                  .join("");
              } else {
                piece = chunk?.text || "";
              }
            } catch (chunkTextErr: any) {
              if (chunksEmitted === 0 && !detectedMediaToolCall) {
                throw chunkTextErr;
              }
              log.warn(
                `STEP3 ignored non-text trailing chunk on ${modelName}: ${
                  chunkTextErr?.message || chunkTextErr
                }`
              );
              continue;
            }
            if (piece) {
              if (chunksEmitted === 0) {
                firstChunkMs = Date.now() - attemptStartedAt;
                log.info(
                  `STEP3 first chunk received from ${modelName} in ${firstChunkMs}ms (switching to ${AI_CHUNK_IDLE_TIMEOUT_MS}ms idle timeout)`
                );
              }
              fullText += piece;
              chunksEmitted++;
              onChunk(piece);
            }
          }
          clearActiveTimer();
          if (!fullText.trim() && !detectedMediaToolCall) {
            throw new Error("Gemini stream returned an empty response.");
          }
          const attemptElapsed = Date.now() - attemptStartedAt;
          return {
            text: fullText,
            modelUsed: modelName,
            firstChunkMs,
            streamMs: Math.max(0, attemptElapsed - firstChunkMs),
            totalAiMs: Date.now() - overallAiStart,
            usage: latestUsage,
            ...(detectedMediaToolCall ? { mediaToolCall: detectedMediaToolCall } : {}),
          };
        } else {
          const result = await generateGeminiContent({
            model: modelName,
            contents,
            config: activeGenConfig,
          });
          clearActiveTimer();
          const fnCalls = result.functionCalls;
          const matchedFn = Array.isArray(fnCalls)
            ? fnCalls.find(
                (fn) =>
                  fn?.name === "generate_image" ||
                  fn?.name === "generate_video" ||
                  fn?.name === "generate_infographic"
              )
            : undefined;
          const detectedMediaToolCall:
            | {
                name: "generate_image" | "generate_video" | "generate_infographic";
                args: Record<string, unknown>;
              }
            | undefined =
            matchedFn &&
            (matchedFn.name === "generate_image" ||
              matchedFn.name === "generate_video" ||
              matchedFn.name === "generate_infographic")
              ? {
                  name: matchedFn.name,
                  args:
                    matchedFn.args && typeof matchedFn.args === "object"
                      ? (matchedFn.args as Record<string, unknown>)
                      : {},
                }
              : undefined;

          const rawParts = result?.candidates?.[0]?.content?.parts;
          const text = detectedMediaToolCall
            ? Array.isArray(rawParts)
              ? rawParts
                  .filter((p: any) => typeof p?.text === "string" && !p?.thought && !p?.functionCall)
                  .map((p: any) => p.text)
                  .join("")
              : ""
            : result.text || "";

          if ((!text || !text.trim()) && !detectedMediaToolCall) {
            throw new Error("Gemini returned an empty response.");
          }
          const usage = extractGeminiUsageMetadata(result.usageMetadata);
          const elapsed = Date.now() - attemptStartedAt;
          return {
            text,
            modelUsed: modelName,
            firstChunkMs: elapsed,
            streamMs: 0,
            totalAiMs: Date.now() - overallAiStart,
            usage,
            ...(detectedMediaToolCall ? { mediaToolCall: detectedMediaToolCall } : {}),
          };
        }
      };

      const runAttempt = async () => {
        try {
          return await executeWithConfig(genConfig);
        } catch (innerErr: any) {
          // If stream iteration itself threw HTTP 400 due to `thinkingConfig` before any chunk was emitted,
          // retry the exact same model immediately WITHOUT `thinkingConfig` before falling back.
          if (chunksEmitted === 0 && isThinkingConfig400Error(innerErr, genConfig)) {
            console.warn(
              `[GeminiConfig] Stream on "${modelName}" failed with 400 on thinkingConfig; retrying "${modelName}" without thinkingConfig...`
            );
            const { thinkingConfig: _omit, ...configWithoutThinking } = genConfig;
            armFirstChunkTimer();
            return await executeWithConfig(configWithoutThinking);
          }
          const innerMsgLower = String(innerErr?.message || "").toLowerCase();
          if (
            chunksEmitted === 0 &&
            genConfig.tools &&
            (innerErr?.status === 400 || innerMsgLower.includes('"code":400') || innerMsgLower.includes('"code": 400')) &&
            (innerMsgLower.includes("tool") || innerMsgLower.includes("function"))
          ) {
            console.warn(
              `[GeminiConfig] Model "${modelName}" rejected function tools (400); retrying without tools...`
            );
            const { tools: _omitTools, thinkingConfig: _omitTc, ...plainConfig } = genConfig;
            armFirstChunkTimer();
            return await executeWithConfig(plainConfig);
          }
          throw innerErr;
        }
      };

      const outcome = await Promise.race([runAttempt(), abortPromise]);
      const attemptElapsed = Date.now() - attemptStartedAt;
      clearModelCooldown(modelName);
      attempts.push({
        model: modelName,
        status: "ok",
        elapsed_ms: attemptElapsed,
        first_chunk_ms: outcome.firstChunkMs,
      });
      log.info(
        `STEP3 attempt ${attempt} (${modelName}) OK in ${attemptElapsed}ms (firstChunk=${outcome.firstChunkMs}ms, stream=${outcome.streamMs}ms, fallbackOverhead=${fallbackOverheadMs}ms, chunks=${chunksEmitted}, chars=${outcome.text.length})`
      );
      return {
        ...outcome,
        fallbackCount: attempts.length - 1,
        fallbackOverheadMs,
        attempts,
      };
    } catch (err: any) {
      clearActiveTimer();
      const attemptElapsed = Date.now() - attemptStartedAt;
      fallbackOverheadMs += attemptElapsed;

      if (parentSignal.aborted) {
        throw new AiGenerationError(
          "aborted",
          "Permintaan dibatalkan sebelum AI selesai.",
          499,
          fullText
        );
      }

      lastError = err;
      const attemptTimedOut = timeoutPhase !== "none";
      lastAttemptTimedOut = attemptTimedOut;
      const errMsgLower = String(err?.message || "").toLowerCase();
      const isZeroQuota = errMsgLower.includes("limit: 0") || errMsgLower.includes("perday");

      const is404NotFound =
        err?.status === 404 ||
        err?.statusCode === 404 ||
        errMsgLower.includes("404") ||
        errMsgLower.includes("not found") ||
        errMsgLower.includes("no longer available") ||
        errMsgLower.includes("deprecated");

      if (is404NotFound) {
        recordModel404Cooldown(modelName);
      } else if (isZeroQuota || isZeroQuotaError(err)) {
        modelCooldownUntil.set(modelName, Date.now() + COOLDOWN_DURATIONS.DAILY_QUOTA_ZERO);
      } else if (timeoutPhase === "first_chunk" || timeoutPhase === "chunk_idle") {
        modelCooldownUntil.set(modelName, Date.now() + COOLDOWN_DURATIONS.TIMEOUT);
      } else if (isQuotaOrRateLimitError(err)) {
        modelCooldownUntil.set(modelName, Date.now() + COOLDOWN_DURATIONS.QUOTA_429);
      } else if (isRetryableGeminiError(err)) {
        modelCooldownUntil.set(modelName, Date.now() + COOLDOWN_DURATIONS.SERVER_ERROR_5XX);
      }

      const statusLabel: AiAttemptLog["status"] =
        is404NotFound
          ? "404_not_found"
          : timeoutPhase === "first_chunk"
          ? "first_chunk_timeout"
          : timeoutPhase === "chunk_idle"
          ? "stream_idle_timeout"
          : isQuotaOrRateLimitError(err)
          ? "429_quota"
          : "error";

      attempts.push({
        model: modelName,
        status: statusLabel,
        elapsed_ms: attemptElapsed,
      });

      const reason =
        timeoutPhase === "first_chunk"
          ? `FIRST_CHUNK_TIMEOUT after ${firstChunkTimeout}ms`
          : timeoutPhase === "chunk_idle"
          ? `STREAM_IDLE_TIMEOUT after ${AI_CHUNK_IDLE_TIMEOUT_MS}ms idle (chunks=${chunksEmitted})`
          : `status=${err?.status ?? err?.statusCode ?? "n/a"}`;

      // Mandatory real error log on server terminal for EVERY model attempt before continuing to fallback
      console.error("[GeminiAttemptError]", {
        modelName,
        status: err?.status ?? err?.statusCode,
        message: sanitizeGeminiErrorMessage(err?.message),
        details: err?.errorDetails,
      });

      log.warn(
        `STEP3 attempt ${attempt} (${modelName}) failed after ${attemptElapsed}ms (${reason}): ${sanitizeGeminiErrorMessage(
          err?.message || err
        ).slice(0, 500)}`
      );

      // If chunks were already streamed and the model dropped mid-stream (e.g. Google 503 / Failed to parse stream),
      // seamlessly continue on the next healthy fallback model before reporting an error to the client.
      if (chunksEmitted > 0) {
        const remainingFallbackModels = orderedChain.slice(i + 1);
        if (onChunk && fullText.trim() && remainingFallbackModels.length > 0 && !parentSignal.aborted) {
          const continuationContents: Content[] = [
            ...contents,
            { role: "model", parts: [{ text: fullText }] },
            {
              role: "user",
              parts: [
                {
                  text: "Lanjutkan tepat dari karakter terakhir jawaban di atas secara mulus tanpa mengulang teks sebelumnya dan tanpa kata pengantar.",
                },
              ],
            },
          ];

          for (const fallbackModel of remainingFallbackModels) {
            if (parentSignal.aborted) break;
            const fbStart = Date.now();
            const fbController = new AbortController();
            const onFbParentAbort = () => fbController.abort();
            parentSignal.addEventListener("abort", onFbParentAbort, { once: true });
            let fbTimer: ReturnType<typeof setTimeout> | null = setTimeout(
              () => fbController.abort(),
              AI_CHUNK_IDLE_TIMEOUT_MS
            );
            const resetFbTimer = () => {
              if (fbTimer) clearTimeout(fbTimer);
              fbTimer = setTimeout(() => fbController.abort(), AI_CHUNK_IDLE_TIMEOUT_MS);
            };

            try {
              log.info(
                `STEP3 mid-stream recovery: continuing ${fullText.length} chars on fallback model "${fallbackModel}"`
              );
              const fbConfig = buildModelGenerationConfig(fallbackModel, agentProfile, {
                extraInstruction,
                thinkingMode: effectiveThinkingMode,
                signal: fbController.signal,
              });
              const fbStream = await generateGeminiContentStream({
                model: fallbackModel,
                contents: continuationContents,
                config: fbConfig,
              });
              let fbUsage: GeminiTokenUsage | undefined;

              let fbChunks = 0;
              for await (const fbChunk of fbStream) {
                resetFbTimer();
                const chunkU = extractGeminiUsageMetadata(fbChunk?.usageMetadata);
                if (chunkU) fbUsage = chunkU;
                let fbPiece = "";
                try {
                  fbPiece = fbChunk?.text || "";
                } catch {
                  continue;
                }
                if (fbPiece) {
                  fullText += fbPiece;
                  fbChunks++;
                  chunksEmitted++;
                  onChunk(fbPiece);
                }
              }

              if (fbTimer) clearTimeout(fbTimer);
              parentSignal.removeEventListener("abort", onFbParentAbort);

              if (fbChunks > 0) {
                const fbElapsed = Date.now() - fbStart;
                modelCooldownUntil.delete(fallbackModel);
                attempts.push({
                  model: fallbackModel,
                  status: "ok",
                  elapsed_ms: fbElapsed,
                });
                log.info(
                  `STEP3 mid-stream recovery succeeded on "${fallbackModel}" (+${fbChunks} chunks, totalChars=${fullText.length}, elapsed=${fbElapsed}ms)`
                );
                return {
                  text: fullText,
                  modelUsed: fallbackModel,
                  firstChunkMs,
                  streamMs: Math.max(0, Date.now() - attemptStartedAt - firstChunkMs),
                  totalAiMs: Date.now() - overallAiStart,
                  fallbackCount: attempts.length - 1,
                  fallbackOverheadMs: fallbackOverheadMs + fbElapsed,
                  attempts,
                  usage: fbUsage,
                };
              }
            } catch (fbErr: any) {
              if (fbTimer) clearTimeout(fbTimer);
              parentSignal.removeEventListener("abort", onFbParentAbort);
              console.error("[SSE_ERROR] mid-stream recovery fallback failed:", {
                fallbackModel,
                status: fbErr?.status,
                message: fbErr?.message || String(fbErr),
              });
              attempts.push({
                model: fallbackModel,
                status: isQuotaOrRateLimitError(fbErr) ? "429_quota" : "error",
                elapsed_ms: Date.now() - fbStart,
              });
            }
          }
        }

        const isStreamParseOrOverload =
          errMsgLower.includes("failed to parse stream") ||
          errMsgLower.includes("503") ||
          errMsgLower.includes("high demand") ||
          errMsgLower.includes("unavailable") ||
          errMsgLower.includes("overloaded");
        const errMessage =
          timeoutPhase === "chunk_idle"
            ? "Streaming AI terhenti karena tidak ada data baru selama 20 detik. Silakan coba lagi."
            : isStreamParseOrOverload
              ? "Server model AI sedang sibuk (503 high demand) saat streaming berlangsung. Silakan coba kirim ulang."
              : `Koneksi streaming AI terputus (${String(err?.message || "gangguan jaringan").slice(0, 120)}). Silakan coba lagi.`;
        throw new AiGenerationError(
          timeoutPhase === "chunk_idle" ? "timeout" : isStreamParseOrOverload ? "busy" : "failed",
          errMessage,
          timeoutPhase === "chunk_idle" ? 504 : isStreamParseOrOverload ? 503 : 502,
          fullText,
          err?.message || String(err)
        );
      }

      if (!attemptTimedOut && !isRetryableGeminiError(err)) {
        const rawStatus = typeof (err?.status ?? err?.statusCode) === "number" ? (err?.status ?? err?.statusCode) : 500;
        log.error(
          `STEP3 non-retryable Gemini error on "${modelName}" (HTTP ${rawStatus}): ${sanitizeGeminiErrorMessage(
            err?.message || String(err)
          )}`
        );
        const userFacingNonRetryable =
          rawStatus === 401
            ? "Konfigurasi autentikasi layanan AI belum valid (401). Periksa GEMINI_API_KEY di server."
            : "Gagal menghasilkan balasan AI karena kesalahan konfigurasi permintaan. Silakan coba lagi beberapa saat.";
        throw new AiGenerationError(
          "failed",
          userFacingNonRetryable,
          rawStatus === 401 ? 502 : 500,
          fullText,
          err?.message || String(err)
        );
      }
      // Switch immediately to the next fallback model without an artificial 2s sleep (#7)
    } finally {
      clearActiveTimer();
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }

  const sanitizedLastMessage = sanitizeGeminiErrorMessage(
    lastError?.message || String(lastError || "unknown")
  );
  console.error("[GeminiChainExhausted] All models in chain failed:", {
    attemptedModels: attempts,
    lastStatus: lastError?.status ?? lastError?.statusCode,
    lastMessage: sanitizedLastMessage,
  });

  if (lastAttemptTimedOut && !(lastError?.status ?? lastError?.statusCode)) {
    throw new AiGenerationError(
      "timeout",
      `Model AI tidak merespons dalam batas waktu ${Math.round(AI_TOTAL_SETUP_BUDGET_MS / 1000)} detik. Silakan coba lagi.`,
      504,
      "",
      sanitizedLastMessage
    );
  }

  throw new AiGenerationError(
    "busy",
    "Semua model AI sedang sibuk (trafik tinggi). Silakan coba kirim pesan kembali dalam beberapa saat.",
    503,
    "",
    sanitizedLastMessage
  );
}

/**
 * Helper to insert an AI message into `public.messages` with a deterministic UUID and store its agent metadata (#4, #15).
 */
async function insertAiMessageRow(
  chatId: string,
  content: string,
  agentProfile: AgentProfile,
  preGeneratedId?: string
): Promise<{ id?: string; error?: any }> {
  const targetId = preGeneratedId && UUID_REGEX.test(preGeneratedId) ? preGeneratedId : randomUUID();

  if (dbHasMessagesAgentColumns !== false) {
    const { data, error } = await supabase
      .from("messages")
      .insert({
        id: targetId,
        chat_id: chatId,
        role: "ai",
        content,
        agent_id: agentProfile.id,
        agent_name: agentProfile.label,
      })
      .select("id")
      .maybeSingle();

    if (!error) {
      dbHasMessagesAgentColumns = true;
      const msgId = data?.id ? String(data.id) : targetId;
      recordMessageAgent(msgId, agentProfile.id, agentProfile.label);
      return { id: msgId };
    }

    if (isMissingColumnError(error)) {
      dbHasMessagesAgentColumns = false;
    } else {
      return { error };
    }
  }

  const { data, error } = await supabase
    .from("messages")
    .insert({
      id: targetId,
      chat_id: chatId,
      role: "ai",
      content,
    })
    .select("id")
    .maybeSingle();

  if (error) return { error };
  const msgId = data?.id ? String(data.id) : targetId;
  recordMessageAgent(msgId, agentProfile.id, agentProfile.label);
  return { id: msgId };
}

// Helper Endpoint: Health Check with live Database connectivity check (#10)
const handleHealthCheck = async (req: Request, res: Response) => {
  const t0 = Date.now();
  try {
    const dbCheckPromise = supabase
      .from("chats")
      .select("id", { head: true, count: "exact" })
      .limit(1);

    const timeoutPromise = new Promise<{ error: { message: string } }>((resolve) => {
      setTimeout(() => resolve({ error: { message: "Database health check timed out (5s)" } }), 5_000);
    });

    const { error } = await Promise.race([dbCheckPromise, timeoutPromise]);
    const dbLatencyMs = Date.now() - t0;

    if (error) {
      reportCentralizedError(new Error(`Health check DB failure: ${error.message}`), {
        route: req.path,
        method: req.method,
        ip: getClientIp(req),
      });
      return res.status(503).json({
        success: false,
        status: "degraded",
        code: "database_unreachable",
        error: "Koneksi ke database bermasalah.",
        service: "Axiova Backend",
        timestamp: new Date().toISOString(),
        uptime_sec: Math.floor(process.uptime()),
        database: {
          status: "disconnected",
          latency_ms: dbLatencyMs,
        },
      });
    }

    const quotaSnapshot = getDailyGeminiUsageSnapshot();
    return res.status(200).json({
      success: true,
      status: "ok",
      service: "Axiova Backend",
      timestamp: new Date().toISOString(),
      uptime_sec: Math.floor(process.uptime()),
      database: {
        status: "connected",
        latency_ms: dbLatencyMs,
      },
      gemini_daily_quota: {
        date: quotaSnapshot.date,
        used: quotaSnapshot.count,
        limit: quotaSnapshot.limit,
      },
    });
  } catch (err: any) {
    reportCentralizedError(err, {
      route: req.path,
      method: req.method,
      ip: getClientIp(req),
    });
    return res.status(503).json({
      success: false,
      status: "degraded",
      code: "health_check_failed",
      error: "Pemeriksaan kesehatan layanan gagal.",
      service: "Axiova Backend",
      timestamp: new Date().toISOString(),
    });
  }
};

// Simple root health check for quick browser/local connectivity verification
app.get("/", (_req: Request, res: Response) => {
  return res.status(200).json({
    status: "ok",
    service: "Axiova API",
    env: IS_PRODUCTION ? "production" : "development",
  });
});

// Lightweight health endpoint for cold-start warmup & uptime probes:
// Returns HTTP 200 immediately without DB queries or LLM calls.
app.get("/health", (_req: Request, res: Response) => {
  return res.status(200).json({
    status: "ok",
    timestamp: new Date().toISOString(),
  });
});

// Deep health check with live database connectivity probe (separated from /health so warmup stays instant)
app.get("/health/deep", handleHealthCheck);

// Lightweight warmup alias kept for backward compatibility (no DB or LLM calls)
app.get("/api/health", (_req: Request, res: Response) => {
  return res.status(200).json({
    status: "ok",
    ok: true,
    timestamp: new Date().toISOString(),
  });
});

// 3-Tier Account & Daily Quota Status Handler: GET /api/me & GET /api/quota
async function handleAccountStatusAndQuota(req: Request, res: Response) {
  const requestId = randomUUID().slice(0, 8);
  const log = createLogger(requestId);

  try {
    const { user, authError } = await resolveRequestUser(req, log);
    if (authError || !user) {
      return res.status(401).json({
        success: false,
        code: "unauthorized",
        error: authError || "Autentikasi diperlukan.",
      });
    }

    const clientIp = getClientIp(req);
    const status = await getAccountTierStatus({
      user,
      clientIp,
      guestSessionId: user.guestSessionId || user.id,
    });

    res.setHeader(
       "X-Axiova-Remaining-Tokens",
      status.isUnlimited ? "unlimited" : String(status.tokens.remaining ?? 0)
    );

    return res.status(200).json({
      success: true,
      authenticated: user.authenticated,
      user: user.authenticated
        ? {
            id: user.id,
            email: user.email || "",
            name: user.name || "Pengguna",
          }
        : null,
      tier: status.tier,
      isAdmin: status.isAdmin,
      isUnlimited: status.isUnlimited,
      tokens: status.tokens,
      images: status.images,
      videos: status.videos,
      ...status.quotaSnapshot,
    });
  } catch (err: any) {
    log.error("GET /api/me | /api/quota error", err);
    return res.status(500).json({
      success: false,
      code: "quota_lookup_failed",
      error: "Gagal memuat informasi akun dan kuota harian.",
    });
  }
}

app.get("/api/me", handleAccountStatusAndQuota);
app.get("/api/quota", handleAccountStatusAndQuota);

// 6a. List User's Chats: GET /api/chats (#2, #3)
app.get("/api/chats", async (req: Request, res: Response) => {
  const requestId = randomUUID().slice(0, 8);
  const log = createLogger(requestId);

  try {
    const { user, authError } = await resolveRequestUser(req, log);
    if (authError || !user) {
      return res.status(401).json({
        success: false,
        code: "unauthorized",
        error: authError || "Autentikasi diperlukan.",
      });
    }

    if (req.headers["x-guest-mode"] === "true" || !user.authenticated) {
      return res.status(200).json({
        success: true,
        data: [],
      });
    }

    const CHATS_LIST_LIMIT = 50;
    let ownedChats: Record<string, any>[] = [];
    let chatsError: any = null;

    if (dbHasChatsUserIdColumn !== false) {
      const useUpdatedAt = dbHasChatsUpdatedAtColumn !== false;
      const selectCols = useUpdatedAt
        ? "id, title, created_at, updated_at, user_id"
        : "id, title, created_at, user_id";
      const orderCol = useUpdatedAt ? "updated_at" : "created_at";

      const primaryRes = await supabase
        .from("chats")
        .select(selectCols)
        .eq("user_id", user.id)
        .order(orderCol, { ascending: false })
        .limit(CHATS_LIST_LIMIT);

      if (!primaryRes.error) {
        dbHasChatsUserIdColumn = true;
        if (useUpdatedAt) dbHasChatsUpdatedAtColumn = true;
        ownedChats = (primaryRes.data || []) as Record<string, any>[];
      } else if (isMissingColumnError(primaryRes.error)) {
        // Retry without optional updated_at column if absent in DB
        if (useUpdatedAt && String(primaryRes.error.message || "").toLowerCase().includes("updated_at")) {
          dbHasChatsUpdatedAtColumn = false;
          const retryNoUpdated = await supabase
            .from("chats")
            .select("id, title, created_at, user_id")
            .eq("user_id", user.id)
            .order("created_at", { ascending: false })
            .limit(CHATS_LIST_LIMIT);
          if (!retryNoUpdated.error) {
            dbHasChatsUserIdColumn = true;
            ownedChats = (retryNoUpdated.data || []) as Record<string, any>[];
          } else if (isMissingColumnError(retryNoUpdated.error)) {
            dbHasChatsUserIdColumn = false;
          } else {
            chatsError = retryNoUpdated.error;
          }
        } else {
          dbHasChatsUserIdColumn = false;
        }
      } else {
        chatsError = primaryRes.error;
      }
    }

    if (dbHasChatsUserIdColumn === false && !chatsError) {
      const fallbackRes = await supabase
        .from("chats")
        .select("id, title, created_at")
        .order("created_at", { ascending: false })
        .limit(200);
      if (fallbackRes.error) {
        chatsError = fallbackRes.error;
      } else {
        ownedChats = ((fallbackRes.data || []) as Record<string, any>[])
          .filter((row) => getEffectiveChatOwner(String(row.id), row) === user.id)
          .slice(0, CHATS_LIST_LIMIT);
      }
    }

    if (chatsError) {
      log.error("GET /api/chats select error", chatsError);
      return res.status(500).json({
        success: false,
        code: "database_error",
        error: `Gagal memuat daftar percakapan: ${chatsError.message}`,
      });
    }

    if (ownedChats.length === 0) {
      return res.status(200).json({
        success: true,
        data: [],
      });
    }

    // Bounded to at most 50 owned chat IDs from SQL filter above
    const ownedIds = ownedChats.map((c: Record<string, any>) => String(c.id));
    const { data: msgTimes } = await supabase
      .from("messages")
      .select("chat_id, created_at")
      .in("chat_id", ownedIds)
      .order("created_at", { ascending: false });

    const latestByChat = new Map<string, string>();
    for (const row of (msgTimes || []) as Array<{ chat_id?: string; created_at?: string }>) {
      if (row.chat_id && row.created_at && !latestByChat.has(row.chat_id)) {
        latestByChat.set(row.chat_id, row.created_at);
      }
    }

    // Exclude empty chats (chats with 0 messages, e.g. pending uploads or abandoned drafts)
    const validChats = ownedChats.filter((chat: Record<string, any>) =>
      latestByChat.has(String(chat.id))
    );

    const result = validChats
      .map((chat: Record<string, any>) => {
        const id = String(chat.id);
        return {
          id,
          title: chat.title || DEFAULT_CHAT_TITLE,
          created_at: chat.created_at,
          updated_at: chat.updated_at,
          last_activity_at: latestByChat.get(id) || chat.updated_at || chat.created_at,
        };
      })
      .sort(
        (a, b) =>
          Date.parse(String(b.last_activity_at || b.created_at || 0)) -
          Date.parse(String(a.last_activity_at || a.created_at || 0))
      );

    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error: any) {
    log.error("GET /api/chats unexpected error", error);
    return res.status(500).json({
      success: false,
      code: "internal_error",
      error: error?.message || "Gagal memuat riwayat percakapan.",
    });
  }
});

// 6b. Get Messages for a Single Chat (with Ownership Verification): GET /api/chats/:id/messages (#2, #11, #15)
app.get("/api/chats/:id/messages", async (req: Request<{ id: string }>, res: Response) => {
  const requestId = randomUUID().slice(0, 8);
  const log = createLogger(requestId);
  const chatId = (req.params.id || "").trim();

  if (!UUID_REGEX.test(chatId)) {
    return res.status(400).json({
      success: false,
      code: "invalid_chat_id",
      error: "Format ID percakapan tidak valid.",
    });
  }

  try {
    const { user, authError } = await resolveRequestUser(req, log);
    if (authError || !user) {
      return res.status(401).json({
        success: false,
        code: "unauthorized",
        error: authError || "Autentikasi diperlukan.",
      });
    }

    if (req.headers["x-guest-mode"] === "true" || !user.authenticated) {
      return res.status(200).json({
        success: true,
        data: { deletedCount: 0 },
      });
    }

    const MESSAGES_PAGE_LIMIT = 100;
    const chatSelectCols =
      dbHasChatsUserIdColumn === false ? "id, title, created_at" : "id, title, created_at, user_id";
    const msgSelectCols =
      dbHasMessagesAgentColumns === false
        ? "id, chat_id, role, content, created_at"
        : "id, chat_id, role, content, created_at, agent_id, agent_name";

    // Run chat lookup, latest 100 messages, and attachments query in parallel
    const [chatRes, msgRes, attRes] = await Promise.all([
      supabase.from("chats").select(chatSelectCols).eq("id", chatId).maybeSingle(),
      supabase
        .from("messages")
        .select(msgSelectCols)
        .eq("chat_id", chatId)
        .order("created_at", { ascending: false })
        .limit(MESSAGES_PAGE_LIMIT),
      supabase
        .from("message_attachments")
        .select(
          "id, message_id, storage_path, original_name, mime_type, size_bytes, width, height, page_count"
        )
        .eq("chat_id", chatId),
    ]);

    let existingChat: Record<string, any> | null = (chatRes.data as Record<string, any> | null) || null;
    let chatError = chatRes.error;
    if (chatError && isMissingColumnError(chatError)) {
      dbHasChatsUserIdColumn = false;
      const retryChat = await supabase
        .from("chats")
        .select("id, title, created_at")
        .eq("id", chatId)
        .maybeSingle();
      existingChat = (retryChat.data as Record<string, any> | null) || null;
      chatError = retryChat.error;
    }

    if (chatError) {
      log.error("GET /api/chats/:id/messages chat error", chatError);
      return res.status(500).json({
        success: false,
        code: "database_error",
        error: `Gagal memeriksa percakapan: ${chatError.message}`,
      });
    }

    if (!existingChat) {
      return res.status(404).json({
        success: false,
        code: "not_found",
        error: "Percakapan tidak ditemukan.",
      });
    }

    const ownership = verifyChatOwnership(chatId, existingChat, user);
    if (!ownership.allowed) {
      log.warn(`GET /api/chats/${chatId}/messages rejected for user=${user.id}`);
      return res.status(403).json({
        success: false,
        code: "forbidden",
        error: ownership.reason || "Akses ditolak.",
      });
    }

    let rawMsgRows: Record<string, any>[] = (msgRes.data || []) as Record<string, any>[];
    let msgError = msgRes.error;
    if (msgError && isMissingColumnError(msgError)) {
      dbHasMessagesAgentColumns = false;
      const retryMsgs = await supabase
        .from("messages")
        .select("id, chat_id, role, content, created_at")
        .eq("chat_id", chatId)
        .order("created_at", { ascending: false })
        .limit(MESSAGES_PAGE_LIMIT);
      rawMsgRows = (retryMsgs.data || []) as Record<string, any>[];
      msgError = retryMsgs.error;
    }

    if (msgError) {
      log.error("GET /api/chats/:id/messages query error", msgError);
      return res.status(500).json({
        success: false,
        code: "database_error",
        error: `Gagal memuat pesan: ${msgError.message}`,
      });
    }

    // Reverse descending latest-100 rows back into ascending chronological order
    const rows = [...rawMsgRows].reverse();

    let attachmentRows: Record<string, any>[] = (attRes.data || []) as Record<string, any>[];
    if (attRes.error && isMissingColumnError(attRes.error)) {
      const retryAtts = await supabase
        .from("message_attachments")
        .select("id, message_id, storage_path, original_name, mime_type, size_bytes, width, height")
        .eq("chat_id", chatId);
      attachmentRows = (retryAtts.data || []) as Record<string, any>[];
    }

    // Batch generate all signed URLs in 1 single Supabase Storage RPC call
    const linkedAttachments = attachmentRows.filter(
      (att) => Boolean(att.message_id) && typeof att.storage_path === "string" && att.storage_path
    );
    const signedUrlByPath = new Map<string, string>();
    if (linkedAttachments.length > 0) {
      const uniquePaths = Array.from(
        new Set(linkedAttachments.map((att) => String(att.storage_path)))
      );
      const { data: batchSigned } = await supabase.storage
        .from("attachments")
        .createSignedUrls(uniquePaths, SIGNED_URL_TTL_SECONDS);

      for (const item of batchSigned || []) {
        if (item?.path && item?.signedUrl) {
          signedUrlByPath.set(item.path, item.signedUrl);
        }
      }
    }

    const attachmentsByMessage = new Map<string, any[]>();
    for (const att of linkedAttachments) {
      const msgKey = String(att.message_id);
      const list = attachmentsByMessage.get(msgKey) || [];
      let signedUrl: string | null = signedUrlByPath.get(String(att.storage_path)) || null;
      if (signedUrl && att.mime_type === "application/pdf" && att.original_name) {
        const sep = signedUrl.includes("?") ? "&" : "?";
        signedUrl = `${signedUrl}${sep}download=${encodeURIComponent(
          sanitizeFilename(String(att.original_name))
        )}`;
      }

      list.push({
        id: att.id,
        original_name: att.original_name,
        mime_type: att.mime_type,
        size_bytes: att.size_bytes,
        width: att.width,
        height: att.height,
        page_count: att.page_count ?? null,
        signed_url: signedUrl,
      });
      attachmentsByMessage.set(msgKey, list);
    }

    const enrichedMessages = rows.map((row: Record<string, any>) => {
      const msgId = String(row.id);
      const fallbackAgent = messageAgentMap.get(msgId);
      const rawAgentId =
        (typeof row.agent_id === "string" && row.agent_id.trim()) || fallbackAgent?.agent_id;
      const profile = rawAgentId ? resolveAgentProfile(rawAgentId) : undefined;
      const agentName =
        (typeof row.agent_name === "string" && row.agent_name.trim()) ||
        fallbackAgent?.agent_name ||
        profile?.label;

      return {
        id: msgId,
        chat_id: String(row.chat_id),
        role: row.role,
        content: row.content,
        created_at: row.created_at,
        agent_id: profile?.id || rawAgentId,
        agent_name: agentName,
        attachments: attachmentsByMessage.get(msgId) || [],
      };
    });

    return res.status(200).json({
      success: true,
      chat: {
        id: String(existingChat.id),
        title: existingChat.title || DEFAULT_CHAT_TITLE,
        created_at: existingChat.created_at,
      },
      data: enrichedMessages,
    });
  } catch (error: any) {
    log.error("GET /api/chats/:id/messages unexpected error", error);
    return res.status(500).json({
      success: false,
      code: "internal_error",
      error: error?.message || "Gagal memuat pesan percakapan.",
    });
  }
});

// ============================================================================
// 6b2. Multimodal Attachments Support (Multer + Storage + Magic Bytes) (#8 - #15)
// ============================================================================
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES, // 10 MB limit per file
    files: MAX_FILES_PER_MESSAGE, // 4 files limit per message
  },
});

const uploadMiddleware = (req: Request, res: Response, next: NextFunction) => {
  upload.array("files", MAX_FILES_PER_MESSAGE)(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({
          success: false,
          code: "file_too_large",
          error: "Ukuran berkas melebihi batas maksimal 10 MB per berkas.",
        });
      }
      if (err.code === "LIMIT_FILE_COUNT") {
        return res.status(400).json({
          success: false,
          code: "too_many_files",
          error: `Jumlah berkas melebihi batas maksimal ${MAX_FILES_PER_MESSAGE} berkas per pesan.`,
        });
      }
      return res.status(400).json({
        success: false,
        code: "upload_error",
        error: `Kesalahan unggah: ${err.message}`,
      });
    } else if (err) {
      return res.status(400).json({
        success: false,
        code: "upload_error",
        error: `Kesalahan unggah: ${err.message}`,
      });
    }
    next();
  });
};

// Upload Attachments Endpoint: POST /api/attachments/upload
app.post(
  "/api/attachments/upload",
  uploadMiddleware,
  async (req: Request, res: Response) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const clientIp = getClientIp(req);

    try {
      // 1. Authenticate user
      const { user, authError } = await resolveRequestUser(req, log);
      if (authError || !user) {
        return res.status(401).json({
          success: false,
          code: "unauthorized",
          error: authError || "Autentikasi diperlukan.",
        });
      }

      // 2. Cloudflare Turnstile anti-bot verification
      const turnstileToken =
        (req.headers["x-turnstile-token"] as string) ||
        (req.headers["cf-turnstile-token"] as string) ||
        (req.body?.turnstile_token as string);
      const turnstileStatus = await verifyTurnstileUser(user.id, clientIp, turnstileToken);
      if (!turnstileStatus.success) {
        const statusCode = turnstileStatus.code === "turnstile_network_error" ? 503 : 403;
        return res.status(statusCode).json({
          success: false,
          code: turnstileStatus.code || "turnstile_failed",
          error: turnstileStatus.error || "Verifikasi keamanan Turnstile gagal.",
        });
      }

      const files = (req.files as Express.Multer.File[]) || [];
      if (!files.length) {
        return res.status(400).json({
          success: false,
          code: "no_files",
          error: "Tidak ada berkas yang diunggah.",
        });
      }

      if (files.length > MAX_FILES_PER_MESSAGE) {
        return res.status(400).json({
          success: false,
          code: "too_many_files",
          error: `Maksimal ${MAX_FILES_PER_MESSAGE} berkas per pesan.`,
        });
      }

      // 3. Rate limiting per IP & User (20 files / 10 minutes) (#8)
      const rateCheck = checkUploadRateLimits(user.id, clientIp, files.length);
      if (!rateCheck.allowed) {
        res.setHeader("Retry-After", String(rateCheck.retryAfterSec));
        return res.status(429).json({
          success: false,
          code: "rate_limited",
          error: `Terlalu banyak unggahan berkas (maksimal 20 berkas per 10 menit). Silakan tunggu ${rateCheck.retryAfterSec} detik.`,
        });
      }

      // 4. Daily user upload quota check (#15)
      const dailyCount = await getDailyUserUploadCount(supabase, user.id);
      if (dailyCount + files.length > DAILY_USER_UPLOAD_LIMIT) {
        return res.status(429).json({
          success: false,
          code: "daily_upload_limit_exceeded",
          error: `Batas harian unggah berkas Anda (${DAILY_USER_UPLOAD_LIMIT} berkas/hari) telah tercapai. Silakan coba lagi besok.`,
        });
      }

      // 5. Concurrency limit acquisition (max 3 concurrent uploads) (#8)
      const releaseConcurrency = await globalUploadLimiter.acquire();

      try {
        const rawChatId = (req.body?.chat_id as string)?.trim();
        const validChatId = UUID_REGEX.test(rawChatId) ? rawChatId : null;

        let effectiveChatId: string | null = null;

        // If client provided a chat_id, check if it already exists in database
        if (validChatId) {
          try {
            const { data: existingChat } = await supabase
              .from("chats")
              .select("id, user_id")
              .eq("id", validChatId)
              .maybeSingle();

            if (existingChat) {
              effectiveChatId = validChatId;
            }
          } catch (preChatErr: any) {
            log.warn(`Chat check warning: ${preChatErr?.message}`);
          }
        }

        const processedAttachments: any[] = [];

        for (const file of files) {
          // A. Validate magic bytes (pure binary check)
          const magic = detectMagicMimeType(file.buffer);
          if (!magic) {
            return res.status(400).json({
              success: false,
              code: "unsupported_file_type",
              error: `Tipe berkas "${file.originalname}" tidak didukung atau isi berkas rusak. Hanya menerima JPG, PNG, WebP, HEIC, dan PDF.`,
            });
          }

          // B. Size check (10 MB)
          if (file.size > MAX_FILE_SIZE_BYTES) {
            return res.status(400).json({
              success: false,
              code: "file_too_large",
              error: `Berkas "${file.originalname}" melebihi batas 10 MB.`,
            });
          }

          // C. PDF page count check (max 30 pages)
          let pageCount: number | null = null;
          if (magic.mime === "application/pdf") {
            try {
              pageCount = await countPdfPages(file.buffer);
              if (pageCount > MAX_PDF_PAGES) {
                return res.status(400).json({
                  success: false,
                  code: "pdf_too_many_pages",
                  error: `Dokumen PDF "${file.originalname}" memiliki ${pageCount} halaman (maksimal ${MAX_PDF_PAGES} halaman).`,
                });
              }
            } catch (e: any) {
              return res.status(400).json({
                success: false,
                code: "invalid_pdf",
                error: e.message || `Dokumen PDF "${file.originalname}" tidak dapat dibaca atau rusak.`,
              });
            }
          }

          // D. Extract image dimensions (if PNG, JPEG, WebP)
          const dimensions = extractImageDimensions(file.buffer, magic.mime);
          const sanitizedName = sanitizeFilename(file.originalname);
          const attachmentId = randomUUID();
          const storagePath = `${user.id}/${validChatId || "unassigned"}/${attachmentId}-${sanitizedName}`;

          // E. Upload to Supabase Storage with explicit verified MIME (#8, #9)
          const { error: uploadError } = await supabase.storage
            .from("attachments")
            .upload(storagePath, file.buffer, {
              contentType: magic.mime,
              upsert: false,
            });

          if (uploadError) {
            log.error(`Failed to upload ${sanitizedName} to Supabase Storage:`, uploadError);
            return res.status(500).json({
              success: false,
              code: "storage_error",
              error: `Gagal menyimpan berkas "${sanitizedName}" ke penyimpanan.`,
            });
          }

          // F. Insert metadata into message_attachments table (chat_id and message_id nullable on upload) (#1, #10)
          const insertPayload: any = {
            id: attachmentId,
            user_id: user.id,
            chat_id: effectiveChatId,
            message_id: null,
            storage_path: storagePath,
            mime_type: magic.mime,
            size_bytes: file.size,
            width: dimensions.width || null,
            height: dimensions.height || null,
            page_count: pageCount,
            original_name: sanitizedName,
          };

          let { error: dbError } = await supabase
            .from("message_attachments")
            .insert(insertPayload);

          if (dbError && isMissingColumnError(dbError)) {
            // Gracefully retry without page_count if column is not in PostgREST schema cache yet
            delete insertPayload.page_count;
            const retry = await supabase
              .from("message_attachments")
              .insert(insertPayload);
            dbError = retry.error;
          }

          // If chat_id NOT NULL constraint (23502) or FK error (23503) is triggered because
          // the database column has not been dropped to nullable yet:
          if (
            dbError &&
            (String(dbError.code) === "23502" || String(dbError.code) === "23503") &&
            !effectiveChatId
          ) {
            log.warn(
              `Fallback: creating placeholder chat because message_attachments.chat_id is NOT NULL in DB`
            );
            const placeholderChatId = validChatId || randomUUID();
            await supabase.from("chats").insert({
              id: placeholderChatId,
              title: DEFAULT_CHAT_TITLE,
              user_id: user.id,
            });
            recordChatOwner(placeholderChatId, user.id);
            effectiveChatId = placeholderChatId;
            insertPayload.chat_id = placeholderChatId;
            const retry = await supabase.from("message_attachments").insert(insertPayload);
            dbError = retry.error;
          }

          if (dbError) {
            log.error(`DB insert error for attachment ${attachmentId}:`, dbError);
            // Clean up file if db record fails
            await supabase.storage.from("attachments").remove([storagePath]);
            return res.status(500).json({
              success: false,
              code: "database_error",
              error: `Gagal mencatat data lampiran: ${dbError.message}`,
            });
          }

          // G. Generate 10-minute signed URL
          const { data: signedData } = await supabase.storage
            .from("attachments")
            .createSignedUrl(storagePath, SIGNED_URL_TTL_SECONDS);

          processedAttachments.push({
            id: attachmentId,
            original_name: sanitizedName,
            mime_type: magic.mime,
            size_bytes: file.size,
            width: dimensions.width || null,
            height: dimensions.height || null,
            page_count: pageCount,
            signed_url: signedData?.signedUrl || null,
          });
        }

        return res.status(200).json({
          success: true,
          data: processedAttachments,
        });
      } finally {
        releaseConcurrency();
      }
    } catch (error: any) {
      log.error("POST /api/attachments/upload unexpected error", error);
      return res.status(500).json({
        success: false,
        code: "internal_error",
        error: "Terjadi kesalahan internal saat memproses unggahan.",
      });
    }
  }
);

// Get Signed URL for an Attachment: GET /api/attachments/:id/signed-url (#11)
app.get(
  "/api/attachments/:id/signed-url",
  async (req: Request<{ id: string }>, res: Response) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const attachmentId = (req.params.id || "").trim();

    if (!UUID_REGEX.test(attachmentId)) {
      return res.status(400).json({
        success: false,
        code: "invalid_id",
        error: "Format ID lampiran tidak valid.",
      });
    }

    try {
      const { user, authError } = await resolveRequestUser(req, log);
      if (authError || !user) {
        return res.status(401).json({
          success: false,
          code: "unauthorized",
          error: authError || "Autentikasi diperlukan.",
        });
      }

      const { data: att, error: selectError } = await supabase
        .from("message_attachments")
        .select("*")
        .eq("id", attachmentId)
        .maybeSingle();

      if (selectError) {
        return res.status(500).json({
          success: false,
          code: "database_error",
          error: `Gagal memeriksa lampiran: ${selectError.message}`,
        });
      }

      if (!att) {
        return res.status(404).json({
          success: false,
          code: "not_found",
          error: "Lampiran tidak ditemukan.",
        });
      }

      if (att.user_id !== user.id) {
        log.warn(`Forbidden signed-url access: attachment=${attachmentId} user=${user.id}`);
        return res.status(403).json({
          success: false,
          code: "forbidden",
          error: "Akses lampiran ditolak.",
        });
      }

      const isPdf = att.mime_type === "application/pdf";
      const { data: signedData, error: signError } = await supabase.storage
        .from("attachments")
        .createSignedUrl(att.storage_path, SIGNED_URL_TTL_SECONDS, {
          download: isPdf ? sanitizeFilename(att.original_name) : undefined,
        });

      if (signError || !signedData?.signedUrl) {
        return res.status(500).json({
          success: false,
          code: "storage_error",
          error: "Gagal membuat tautan akses berkas.",
        });
      }

      return res.status(200).json({
        success: true,
        data: {
          id: att.id,
          signed_url: signedData.signedUrl,
          expires_in: SIGNED_URL_TTL_SECONDS,
        },
      });
    } catch (error: any) {
      log.error("GET signed-url unexpected error", error);
      return res.status(500).json({
        success: false,
        code: "internal_error",
        error: "Terjadi kesalahan internal saat membuat signed URL.",
      });
    }
  }
);

// Voice upload multer instance for audio processing (max 10 MB)
const voiceUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10 MB max audio file
  },
});

const handleVoiceUpload = (req: Request, res: Response, next: NextFunction) => {
  voiceUpload.single("file")(req, res, (err: any) => {
    if (err) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({
          success: false,
          code: "file_too_large",
          error: "Ukuran audio melebihi batas 10 MB.",
        });
      }
      return res.status(400).json({
        success: false,
        code: "invalid_upload",
        error: "Gagal mengunggah berkas audio.",
      });
    }
    next();
  });
};

// voiceRateWindowMap declared & cleaned up alongside sliding-window rate limiters above

function checkVoiceRateLimits(
  userId: string,
  clientIp: string,
  type: "transcribe" | "speak",
  maxPerMinute: number
): {
  allowed: boolean;
  limitedBy?: "user" | "ip";
  limit: number;
  retryAfterSec: number;
} {
  const ipKey = `ip:voice:${type}:${clientIp || "unknown"}`;
  const userKey = `usr:voice:${type}:${userId}`;

  // Pre-check IP window
  const ipCheck = evaluateSlidingWindow(voiceRateWindowMap, ipKey, maxPerMinute, false);
  if (!ipCheck.allowed) {
    return {
      allowed: false,
      limitedBy: "ip",
      limit: maxPerMinute,
      retryAfterSec: ipCheck.retryAfterSec,
    };
  }

  // Check and consume user window
  const userCheck = evaluateSlidingWindow(voiceRateWindowMap, userKey, maxPerMinute, true);
  if (!userCheck.allowed) {
    return {
      allowed: false,
      limitedBy: "user",
      limit: maxPerMinute,
      retryAfterSec: userCheck.retryAfterSec,
    };
  }

  // Consume IP window
  evaluateSlidingWindow(voiceRateWindowMap, ipKey, maxPerMinute, true);

  return {
    allowed: true,
    limit: maxPerMinute,
    retryAfterSec: 0,
  };
}

/**
 * Shared security authentication and Turnstile validation for Voice Endpoints.
 * Mirrors the security standards of /api/chats/message.
 * In development (NODE_ENV !== "production"), testing is supported via header X-Dev-Bypass: true.
 */
async function authenticateVoiceRequest(
  req: Request,
  res: Response,
  log: Logger,
  clientIp: string
): Promise<{ user: ResolvedUser } | null> {
  const isDev = process.env.NODE_ENV !== "production";
  const hasDevBypass =
    isDev &&
    (req.headers["x-dev-bypass"] === "true" ||
      req.headers.authorization === "Bearer dev-bypass");

  if (hasDevBypass) {
    log.info("[Voice Auth] Development bypass enabled via X-Dev-Bypass header");
    return {
      user: {
        id: (req.headers["x-user-id"] as string)?.trim() || "dev-bypass-user",
        authenticated: false,
      },
    };
  }

  // 1. Authenticate user
  const { user, authError } = await resolveRequestUser(req, log);
  if (authError || !user) {
    res.status(401).json({
      success: false,
      code: "unauthorized",
      error: authError || "Autentikasi diperlukan.",
    });
    return null;
  }

  // 2. Cloudflare Turnstile anti-bot verification
  const turnstileToken =
    (req.headers["x-turnstile-token"] as string) ||
    (req.headers["cf-turnstile-token"] as string) ||
    (req.body?.turnstile_token as string);

  const turnstileStatus = await verifyTurnstileUser(
    user.id,
    clientIp,
    turnstileToken
  );
  if (!turnstileStatus.success) {
    const statusCode =
      turnstileStatus.code === "turnstile_network_error" ? 503 : 403;
    res.status(statusCode).json({
      success: false,
      code: turnstileStatus.code || "turnstile_failed",
      error: turnstileStatus.error || "Verifikasi keamanan Turnstile gagal.",
    });
    return null;
  }

  return { user };
}

// Voice Endpoint 1: POST /api/voice/transcribe (Speech-To-Text)
app.post(
  "/api/voice/transcribe",
  chatGeminiLimiter,
  handleVoiceUpload,
  async (req: Request, res: Response) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const clientIp = getClientIp(req);

    // Apply shared authentication & Turnstile middleware
    const auth = await authenticateVoiceRequest(req, res, log, clientIp);
    if (!auth) return;
    const { user } = auth;

    // Sliding-window rate limiting per user ID & client IP (30 req/min)
    const rate = checkVoiceRateLimits(user.id, clientIp, "transcribe", 30);
    if (!rate.allowed) {
      return res.status(429).json({
        success: false,
        code: "rate_limit_exceeded",
        error: `Terlalu banyak permintaan suara (maksimal 30 per menit). Silakan tunggu ${rate.retryAfterSec} detik.`,
      });
    }

    const file = req.file;
    if (!file || !file.buffer || file.buffer.length === 0) {
      return res.status(400).json({
        success: false,
        code: "file_required",
        error: "Berkas audio diperlukan untuk transkripsi.",
      });
    }

    if (file.buffer.length > 10 * 1024 * 1024) {
      return res.status(413).json({
        success: false,
        code: "file_too_large",
        error: "Ukuran audio melebihi batas 10 MB.",
      });
    }

    try {
      const text = await transcribeAudio(
        file.buffer,
        file.mimetype || "audio/webm",
        file.originalname || "recording.webm"
      );
      log.info(`Voice transcription completed (${text.length} chars)`);
      return res.status(200).json({
        success: true,
        text,
      });
    } catch (err: any) {
      log.error("Voice transcription error", err);
      reportCentralizedError(err, {
        route: "/api/voice/transcribe",
        userId: user?.id,
        ip: clientIp,
      });

      const status = typeof err?.status === "number" ? err.status : undefined;
      const msg = String(err?.message || "").toLowerCase();
      const isInvalidAudio =
        status === 400 ||
        status === 422 ||
        msg.includes("invalid") ||
        msg.includes("unsupported") ||
        msg.includes("corrupt") ||
        msg.includes("could not decode");

      if (isInvalidAudio) {
        return res.status(422).json({
          success: false,
          code: "invalid_audio",
          error: "Audio tidak dapat diproses",
        });
      }

      return res.status(502).json({
        success: false,
        code: "transcribe_failed",
        error: "Layanan suara sedang sibuk",
      });
    }
  }
);

// Voice Endpoint 2: POST /api/voice/speak & /api/tts (Text-To-Speech)
app.post(
  ["/api/voice/speak", "/api/tts"],
  express.json({ limit: "100kb" }),
  async (req: Request, res: Response) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const clientIp = getClientIp(req);

    // Apply shared authentication & Turnstile middleware
    const auth = await authenticateVoiceRequest(req, res, log, clientIp);
    if (!auth) return;
    const { user } = auth;

    // Sliding-window rate limiting per user ID & client IP (30 req/min)
    const rate = checkVoiceRateLimits(user.id, clientIp, "speak", 30);
    if (!rate.allowed) {
      return res.status(429).json({
        success: false,
        code: "rate_limit_exceeded",
        error: `Terlalu banyak permintaan sintesis suara (maksimal 30 per menit). Silakan tunggu ${rate.retryAfterSec} detik.`,
      });
    }

    const { text, voice, language } = req.body || {};
    if (!text || typeof text !== "string" || !text.trim()) {
      return res.status(400).json({
        success: false,
        code: "text_required",
        error: "Teks yang akan disuarakan diperlukan.",
      });
    }

    // Enforce max 1000 characters limit for TTS
    if (text.length > 1000) {
      return res.status(400).json({
        success: false,
        code: "text_too_long",
        error: "Teks terlalu panjang (maksimal 1000 karakter).",
      });
    }

    try {
      const audioBuffer = await synthesizeSpeech(text, voice, language);
      if (!audioBuffer || audioBuffer.length === 0) {
        return res.status(400).json({
          success: false,
          code: "empty_audio",
          error: "Teks tidak menghasilkan audio.",
        });
      }

      res.setHeader("Content-Type", "audio/mpeg");
      res.setHeader("Cache-Control", "public, max-age=86400, stale-while-revalidate=3600");
      res.setHeader("Content-Length", String(audioBuffer.length));
      return res.status(200).send(audioBuffer);
    } catch (err: any) {
      log.error("TTS speak error", err);
      reportCentralizedError(err, {
        route: "/api/voice/speak",
        userId: user?.id,
        ip: clientIp,
      });
      return res.status(502).json({
        success: false,
        code: "speak_failed",
        error: "Layanan suara sedang sibuk",
      });
    }
  }
);

function resolvePublicBackendMediaUrl(req: Request, rawUrl: string): string {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed || !trimmed.startsWith("/")) {
    return trimmed;
  }
  const envBase = (process.env.BACKEND_PUBLIC_URL || "").trim().replace(/\/+$/, "");
  if (envBase) {
    return `${envBase}${trimmed}`;
  }
  const forwardedProto = String(req.headers["x-forwarded-proto"] || "")
    .split(",")[0]
    ?.trim();
  const proto =
    forwardedProto === "https" || forwardedProto === "http"
      ? forwardedProto
      : req.protocol || "http";
  const host = (req.get("host") || "").trim();
  if (host) {
    return `${proto}://${host}${trimmed}`;
  }
  return trimmed;
}

// Safe Server-Side Video Proxy Endpoint: GET /api/media/video/:id (Range-capable, zero API key exposure)
app.get("/api/media/video/:id", (req: Request, res: Response) => {
  const videoId = String(req.params.id || "").trim();
  const entry = getTempProxyVideoEntry(videoId);
  if (!entry) {
    return res.status(404).json({
      success: false,
      code: "video_not_found",
      error: "Berkas video sementara tidak ditemukan atau telah kedaluwarsa.",
    });
  }

  const totalSize = entry.sizeBytes;
  const rangeHeader = req.headers.range;
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Content-Type", entry.mimeType || "video/mp4");
  res.setHeader("Cache-Control", "private, max-age=1800");
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (rangeHeader) {
    const parts = rangeHeader.replace(/bytes=/, "").split("-");
    const start = Number.parseInt(parts[0] || "0", 10);
    const end = parts[1] ? Number.parseInt(parts[1], 10) : totalSize - 1;
    if (
      Number.isNaN(start) ||
      Number.isNaN(end) ||
      start < 0 ||
      end >= totalSize ||
      start > end
    ) {
      res.status(416).setHeader("Content-Range", `bytes */${totalSize}`);
      return res.end();
    }
    const chunkSize = end - start + 1;
    res.status(206);
    res.setHeader("Content-Range", `bytes ${start}-${end}/${totalSize}`);
    res.setHeader("Content-Length", String(chunkSize));
    const stream = fs.createReadStream(entry.filePath, { start, end });
    stream.on("error", () => {
      if (!res.headersSent) res.status(500).end();
      else res.end();
    });
    return stream.pipe(res);
  }

  res.status(200);
  res.setHeader("Content-Length", String(totalSize));
  const fullStream = fs.createReadStream(entry.filePath);
  fullStream.on("error", () => {
    if (!res.headersSent) res.status(500).end();
    else res.end();
  });
  return fullStream.pipe(res);
});

// Server-Side Native Gemini Image Endpoint: GET /api/image
app.get("/api/image", async (req: Request, res: Response) => {
  const rawPrompt = typeof req.query.prompt === "string" ? req.query.prompt.trim() : "";
  if (!rawPrompt) {
    return res.status(400).json({
      success: false,
      code: "prompt_required",
      error: "Parameter prompt wajib diisi.",
    });
  }

  const abortController = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) {
      abortController.abort();
    }
  });

  try {
    const aspectRatio =
      typeof req.query.aspectRatio === "string" ? req.query.aspectRatio : undefined;
    const fresh = req.query.fresh === "1";

    const img = await fetchServerSideGeneratedImageBuffer({
      prompt: rawPrompt,
      aspectRatio,
      signal: abortController.signal,
    });

    res.setHeader("Content-Type", img.mimeType || "image/jpeg");
    res.setHeader("Cache-Control", fresh ? "no-store" : "private, max-age=3600");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.status(200).send(img.buffer);
  } catch (err: any) {
    const classified = classifyAndLogGeminiMediaError(
      err,
      "image",
      getActiveImageModelName()
    );
    return res.status(classified.httpStatus).json({
      success: false,
      code: classified.code,
      error: classified.userMessage,
      ...(!IS_PRODUCTION ? { debugReason: classified.debugReason } : {}),
    });
  }
});

// Media Generation Endpoint 1: POST /api/generate/image
app.post(
  "/api/generate/image",
  express.json({ limit: "100kb" }),
  async (req: Request, res: Response) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const clientIp = getClientIp(req);

    const { prompt, aspectRatio } = req.body || {};
    if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
      return res.status(400).json({
        success: false,
        code: "prompt_required",
        error: "Prompt untuk pembuatan gambar diperlukan.",
      });
    }

    const abortController = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) {
        abortController.abort();
      }
    });

    try {
      const { user } = await resolveRequestUser(req, log);
      const userTier = getUserTier(user);
      let mediaPreflight: PreflightUserQuotaState | null = null;

      if (userTier === "super_admin") {
        res.setHeader("X-Axiova-Remaining-Tokens", "unlimited");
      } else {
        const imgQuotaCheck = checkDailyMediaCountQuota({
          tier: userTier,
          userId: user?.id,
          clientIp,
          guestSessionId: user?.guestSessionId || user?.id,
          mediaType: "image",
        });
        if (!imgQuotaCheck.allowed) {
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          return res.status(429).json({
            success: false,
            code: "quota_exceeded",
            ...(imgQuotaCheck.requiresAuth ? { requiresAuth: true } : {}),
            message: imgQuotaCheck.message || GUEST_QUOTA_EXCEEDED_MESSAGE,
            error: imgQuotaCheck.message || GUEST_QUOTA_EXCEEDED_MESSAGE,
          });
        }

        if (userTier === "user" && user?.authenticated) {
          mediaPreflight = await prefetchUserQuotaState(user.id);
          const quotaCheck = checkTokenQuotaPreFlight(mediaPreflight, {
            modelKey: "media",
            requiredTokens: MEDIA_TOKEN_COST,
          });
          res.setHeader("X-Axiova-Remaining-Tokens", String(quotaCheck.remainingTokens));
          if (!quotaCheck.allowed) {
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            return res.status(429).json({
              success: false,
              code: "quota_exceeded",
              message: USER_TOKEN_QUOTA_EXCEEDED_MESSAGE,
              error: USER_TOKEN_QUOTA_EXCEEDED_MESSAGE,
              unit: quotaCheck.unit,
              plan: quotaCheck.plan,
              dailyLimit: quotaCheck.dailyLimit,
              usedTokens: quotaCheck.usedTokens,
              remainingTokens: quotaCheck.remainingTokens,
              bonusTokens: quotaCheck.bonusTokens,
              usagePercent: quotaCheck.usagePercent,
              promptTokensUsed: quotaCheck.promptTokensUsed,
              completionTokensUsed: quotaCheck.completionTokensUsed,
              requiredTokens: quotaCheck.requiredTokens,
              resetAt: quotaCheck.resetAt,
            });
          }
        } else if (userTier === "guest") {
          const guestTokCheck = checkGuestTokenQuotaPreFlight({
            clientIp,
            guestSessionId: user?.guestSessionId || user?.id,
            requiredTokens: MEDIA_TOKEN_COST,
          });
          res.setHeader("X-Axiova-Remaining-Tokens", String(guestTokCheck.remaining));
          if (!guestTokCheck.allowed) {
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            return res.status(429).json({
              success: false,
              code: "quota_exceeded",
              requiresAuth: true,
              message: GUEST_QUOTA_EXCEEDED_MESSAGE,
              error: GUEST_QUOTA_EXCEEDED_MESSAGE,
            });
          }
        }
      }

      log.info(`Generating image (${getActiveImageModelName()}) for prompt: "${prompt.slice(0, 50)}..." from ip=${clientIp}`);
      const routerOut = await runUnifiedMultilingualMediaRouter({
        userMessage: prompt,
        recentMessages: Array.isArray(req.body?.recentMessages) ? req.body.recentMessages : undefined,
        lastMediaPrompt:
          typeof req.body?.lastMediaPrompt === "string" ? req.body.lastMediaPrompt : undefined,
        lastMediaType:
          req.body?.lastMediaType === "image" || req.body?.lastMediaType === "video"
            ? req.body.lastMediaType
            : undefined,
        forcedMediaType: "image",
        signal: abortController.signal,
      });
      if (routerOut.mediaType === "none") {
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        return res.status(200).json({
          success: true,
          mediaType: "none",
          needsClarification: Boolean(routerOut.needsClarification),
          detectedLanguage: routerOut.detectedLanguage,
          assistantReply: routerOut.assistantReply,
          data: routerOut.assistantReply,
        });
      }

      const rawRatio =
        typeof req.body?.aspect_ratio === "string"
          ? req.body.aspect_ratio
          : typeof aspectRatio === "string"
          ? aspectRatio
          : undefined;
      const result = await generateMediaImage(routerOut.mediaPrompt, {
        originalPrompt: prompt,
        aspectRatio: rawRatio,
        signal: abortController.signal,
      });

      recordDailyMediaCountUsage({
        tier: userTier,
        userId: user?.id,
        clientIp,
        guestSessionId: user?.guestSessionId || user?.id,
        mediaType: "image",
      });

      let tokenSummary: TokenUsageSummary | null = null;
      if (userTier === "user" && user?.authenticated) {
        const promptEst = Math.min(MEDIA_TOKEN_COST, estimateTokenCountFromChars(prompt.length));
        tokenSummary = recordTokenUsage(user.id, {
          modelKey: "media",
          promptTokens: promptEst,
          completionTokens: Math.max(0, MEDIA_TOKEN_COST - promptEst),
          fixedTotalTokens: MEDIA_TOKEN_COST,
          source: "fixed_media",
          preflight: mediaPreflight,
        });
        res.setHeader("X-Axiova-Remaining-Tokens", String(tokenSummary.remainingTokens));
      } else if (userTier === "guest") {
        const promptEst = Math.min(MEDIA_TOKEN_COST, estimateTokenCountFromChars(prompt.length));
        const gOut = recordGuestTokenUsage({
          clientIp,
          guestSessionId: user?.guestSessionId || user?.id,
          promptTokens: promptEst,
          completionTokens: Math.max(0, MEDIA_TOKEN_COST - promptEst),
          totalTokens: MEDIA_TOKEN_COST,
        });
        res.setHeader("X-Axiova-Remaining-Tokens", String(gOut.remaining));
      }

      res.setHeader("Content-Type", "application/json; charset=utf-8");
      return res.status(200).json({
        success: true,
        url: result.url,
        imageUrl: result.url,
        aspectRatio: result.aspectRatio,
        mediaType: "image",
        mediaTitle: routerOut.mediaTitle,
        source: result.source,
        seed: result.seed,
        detectedLanguage: routerOut.detectedLanguage,
        assistantReply: routerOut.assistantReply,
        mediaPrompt: result.mediaPrompt,
        revisedPrompt: result.revisedPrompt,
        enhanced_prompt: result.enhancedPrompt,
        original_prompt: result.originalPrompt,
        ...(tokenSummary
          ? {
              unit: tokenSummary.unit,
              plan: tokenSummary.plan,
              dailyLimit: tokenSummary.dailyLimit,
              usedTokens: tokenSummary.usedTokens,
              remainingTokens: tokenSummary.remainingTokens,
              bonusTokens: tokenSummary.bonusTokens,
              usagePercent: tokenSummary.usagePercent,
              promptTokensUsed: tokenSummary.promptTokensUsed,
              completionTokensUsed: tokenSummary.completionTokensUsed,
              resetAt: tokenSummary.resetAt,
            }
          : {}),
      });
    } catch (err: any) {
      const classified = classifyAndLogGeminiMediaError(
        err,
        "image",
        getActiveImageModelName()
      );
      log.error("Image generation failed", classified.debugReason);
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      return res.status(classified.httpStatus).json({
        success: false,
        code: classified.code,
        error: classified.userMessage,
        ...(!IS_PRODUCTION ? { debugReason: classified.debugReason } : {}),
      });
    }
  }
);

// Media Generation Endpoint 2: POST /api/generate/video
app.post(
  "/api/generate/video",
  express.json({ limit: "100kb" }),
  async (req: Request, res: Response) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const clientIp = getClientIp(req);

    const { prompt, aspectRatio } = req.body || {};
    if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
      return res.status(400).json({
        success: false,
        code: "prompt_required",
        error: "Prompt untuk pembuatan video diperlukan.",
      });
    }

    const abortController = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) {
        abortController.abort();
      }
    });

    try {
      const { user } = await resolveRequestUser(req, log);
      const userTier = getUserTier(user);

      if (!canExecuteVideoGeneration(userTier)) {
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        return res.status(200).json({
          success: true,
          mediaType: "none",
          videoDisabled: true,
          assistantReply: VIDEO_DISABLED_USER_MESSAGE,
          data: VIDEO_DISABLED_USER_MESSAGE,
          message: VIDEO_DISABLED_USER_MESSAGE,
        });
      }

      let mediaPreflight: PreflightUserQuotaState | null = null;
      if (userTier === "super_admin") {
        res.setHeader("X-Axiova-Remaining-Tokens", "unlimited");
      } else {
        const vidQuotaCheck = checkDailyMediaCountQuota({
          tier: userTier,
          userId: user?.id,
          clientIp,
          guestSessionId: user?.guestSessionId || user?.id,
          mediaType: "video",
        });
        if (!vidQuotaCheck.allowed) {
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          return res.status(429).json({
            success: false,
            code: "quota_exceeded",
            ...(vidQuotaCheck.requiresAuth ? { requiresAuth: true } : {}),
            message: vidQuotaCheck.message || GUEST_QUOTA_EXCEEDED_MESSAGE,
            error: vidQuotaCheck.message || GUEST_QUOTA_EXCEEDED_MESSAGE,
          });
        }

        if (userTier === "user" && user?.authenticated) {
          mediaPreflight = await prefetchUserQuotaState(user.id);
          const quotaCheck = checkTokenQuotaPreFlight(mediaPreflight, {
            modelKey: "media",
            requiredTokens: MEDIA_TOKEN_COST,
          });
          res.setHeader("X-Axiova-Remaining-Tokens", String(quotaCheck.remainingTokens));
          if (!quotaCheck.allowed) {
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            return res.status(429).json({
              success: false,
              code: "quota_exceeded",
              message: USER_TOKEN_QUOTA_EXCEEDED_MESSAGE,
              error: USER_TOKEN_QUOTA_EXCEEDED_MESSAGE,
              unit: quotaCheck.unit,
              plan: quotaCheck.plan,
              dailyLimit: quotaCheck.dailyLimit,
              usedTokens: quotaCheck.usedTokens,
              remainingTokens: quotaCheck.remainingTokens,
              bonusTokens: quotaCheck.bonusTokens,
              usagePercent: quotaCheck.usagePercent,
              promptTokensUsed: quotaCheck.promptTokensUsed,
              completionTokensUsed: quotaCheck.completionTokensUsed,
              requiredTokens: quotaCheck.requiredTokens,
              resetAt: quotaCheck.resetAt,
            });
          }
        }
      }

      log.info(
        `Generating video (provider=${resolveActiveVideoProvider()}, model=${getActiveVideoModelName()}) for prompt: "${prompt.slice(
          0,
          50
        )}..." from ip=${clientIp}`
      );
      const routerOut = await runUnifiedMultilingualMediaRouter({
        userMessage: prompt,
        recentMessages: Array.isArray(req.body?.recentMessages) ? req.body.recentMessages : undefined,
        lastMediaPrompt:
          typeof req.body?.lastMediaPrompt === "string" ? req.body.lastMediaPrompt : undefined,
        lastMediaType:
          req.body?.lastMediaType === "image" || req.body?.lastMediaType === "video"
            ? req.body.lastMediaType
            : undefined,
        forcedMediaType: "video",
        signal: abortController.signal,
      });
      if (routerOut.mediaType === "none") {
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        return res.status(200).json({
          success: true,
          mediaType: "none",
          needsClarification: Boolean(routerOut.needsClarification),
          detectedLanguage: routerOut.detectedLanguage,
          assistantReply: routerOut.assistantReply,
          data: routerOut.assistantReply,
        });
      }

      const boundJobId =
        (typeof req.body?.job_id === "string" && req.body.job_id.trim()) ||
        (typeof req.body?.message_id === "string" && req.body.message_id.trim()) ||
        randomUUID();
      const rawRatio =
        typeof req.body?.aspect_ratio === "string"
          ? req.body.aspect_ratio
          : typeof aspectRatio === "string"
          ? aspectRatio
          : undefined;
      const manualDurationRaw = Number(
        (req.body as any)?.duration_seconds ?? (req.body as any)?.durationSeconds
      );
      const result = await generateMediaVideo(routerOut.mediaPrompt, {
        originalPrompt: prompt,
        aspectRatio: rawRatio,
        durationSeconds: extractRequestedDuration(
          prompt,
          Number.isFinite(manualDurationRaw) ? manualDurationRaw : undefined
        ),
        jobId: boundJobId,
        messageId:
          (typeof req.body?.message_id === "string" && req.body.message_id.trim()) || boundJobId,
        userId: user?.id,
        signal: abortController.signal,
      });

      recordDailyMediaCountUsage({
        tier: userTier,
        userId: user?.id,
        clientIp,
        guestSessionId: user?.guestSessionId || user?.id,
        mediaType: "video",
      });

      let tokenSummary: TokenUsageSummary | null = null;
      if (userTier === "user" && user?.authenticated) {
        const promptEst = Math.min(MEDIA_TOKEN_COST, estimateTokenCountFromChars(prompt.length));
        tokenSummary = recordTokenUsage(user.id, {
          modelKey: "media",
          promptTokens: promptEst,
          completionTokens: Math.max(0, MEDIA_TOKEN_COST - promptEst),
          fixedTotalTokens: MEDIA_TOKEN_COST,
          source: "fixed_media",
          preflight: mediaPreflight,
        });
        res.setHeader("X-Axiova-Remaining-Tokens", String(tokenSummary.remainingTokens));
      }
      const publicVideoUrl = resolvePublicBackendMediaUrl(req, result.videoUrl);
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      return res.status(200).json({
        success: true,
        status: result.status,
        jobId: result.jobId,
        message_id: result.messageId,
        video_url: publicVideoUrl,
        videoUrl: publicVideoUrl,
        aspectRatio: result.aspectRatio,
        mediaType: "video",
        mediaTitle: routerOut.mediaTitle,
        detectedLanguage: routerOut.detectedLanguage,
        assistantReply: routerOut.assistantReply,
        mediaPrompt: result.mediaPrompt,
        revisedPrompt: result.revisedPrompt,
        enhanced_prompt: result.enhancedPrompt,
        original_prompt: result.originalPrompt,
        provider: result.provider,
        message: result.message,
        ...(tokenSummary
          ? {
              unit: tokenSummary.unit,
              plan: tokenSummary.plan,
              dailyLimit: tokenSummary.dailyLimit,
              usedTokens: tokenSummary.usedTokens,
              remainingTokens: tokenSummary.remainingTokens,
              bonusTokens: tokenSummary.bonusTokens,
              usagePercent: tokenSummary.usagePercent,
              promptTokensUsed: tokenSummary.promptTokensUsed,
              completionTokensUsed: tokenSummary.completionTokensUsed,
              resetAt: tokenSummary.resetAt,
            }
          : {}),
      });
    } catch (err: any) {
      const classified = classifyAndLogGeminiMediaError(
        err,
        "video",
        getActiveGeminiVideoModel()
      );
      log.error("Video generation failed", classified.debugReason);
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      return res.status(classified.httpStatus).json({
        success: false,
        code: classified.code,
        error: classified.userMessage,
        ...(!IS_PRODUCTION ? { debugReason: classified.debugReason } : {}),
      });
    }
  }
);

// Track in-flight streaming requests per chat so DELETE /api/chats/:id can abort background streams immediately (#2)
const activeChatStreams = new Map<string, AbortController>();

// 6b. Context & Checkpoint Summary Endpoint: POST /api/chat/checkpoint (and alias /api/chats/checkpoint)
app.post(
  ["/api/chat/checkpoint", "/api/chats/checkpoint"],
  chatGeminiLimiter,
  express.json({ limit: "256kb" }),
  async (req: Request, res: Response) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const startMs = Date.now();

    const rawMessages = req.body?.messages;
    if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
      return res.status(400).json({
        success: false,
        code: "messages_required",
        error: "Field 'messages' harus berupa array percakapan yang tidak kosong.",
      });
    }

    const validMessages = rawMessages
      .filter(
        (m: any) =>
          m &&
          typeof m === "object" &&
          typeof m.content === "string" &&
          m.content.trim().length > 0
      )
      .map((m: any) => ({
        role: typeof m.role === "string" ? m.role : "user",
        content: m.content.trim(),
      }))
      .slice(-12);

    if (validMessages.length === 0) {
      return res.status(400).json({
        success: false,
        code: "messages_empty",
        error: "Tidak ada pesan teks valid untuk diringkas menjadi checkpoint.",
      });
    }

    if (!canConsumeDailyGeminiQuota(req)) {
      return res.status(503).json({
        success: false,
        code: "daily_quota_exceeded",
        error: "Kuota AI hari ini sudah habis. Tersedia lagi pukul 07.00 WIB.",
      });
    }

    try {
      const prompt = buildCheckpointPrompt(validMessages);
      const { result: rawText, modelUsed } = await callGeminiWithFallback(
        async (modelName, signal) => {
          recordGeminiCallAttempt();
          const thinkingConfig = resolveThinkingConfig(modelName, { thinkingMode: "quick" });
          const resp = await generateGeminiContent({
            model: modelName,
            contents: prompt,
            config: {
              temperature: 0.2,
              responseMimeType: "application/json",
              abortSignal: signal,
              ...(thinkingConfig ? { thinkingConfig } : {}),
            },
          });
          return resp.text || "";
        },
        {
          customChain: getOmniModelChain(),
          purpose: "chat_checkpoint",
          timeoutMs: 15_000,
        }
      );

      const checkpoint = parseCheckpointJson(rawText);
      const latencyMs = Date.now() - startMs;
      log.info(
        `[CHECKPOINT_METRICS] ${JSON.stringify({
          messagesUsed: validMessages.length,
          modelUsed,
          latencyMs,
        })}`
      );

      return res.status(200).json({
        success: true,
        ...checkpoint,
        data: checkpoint,
      });
    } catch (err: any) {
      log.error("POST /api/chat/checkpoint failed", err);
      reportCentralizedError(err, {
        route: "/api/chat/checkpoint",
        method: "POST",
        ip: getClientIp(req),
      });
      return res.status(502).json({
        success: false,
        code: "checkpoint_failed",
        error: "Gagal membuat ringkasan checkpoint percakapan. Silakan coba lagi.",
      });
    }
  }
);

// 6b-2. Decision Journal Extraction Endpoint: POST /api/chat/decision (and alias /api/chats/decision)
app.post(
  ["/api/chat/decision", "/api/chats/decision"],
  chatGeminiLimiter,
  express.json({ limit: "256kb" }),
  async (req: Request, res: Response) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const startMs = Date.now();

    const rawMessages = req.body?.messages;
    if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
      return res.status(400).json({
        success: false,
        code: "messages_required",
        error: "Field 'messages' harus berupa array percakapan yang tidak kosong.",
      });
    }

    const validMessages = rawMessages
      .filter(
        (m: any) =>
          m &&
          typeof m === "object" &&
          typeof m.content === "string" &&
          m.content.trim().length > 0
      )
      .map((m: any) => ({
        role: typeof m.role === "string" ? m.role : "user",
        content: m.content.trim(),
      }))
      .slice(-8);

    if (validMessages.length === 0) {
      return res.status(400).json({
        success: false,
        code: "messages_empty",
        error: "Tidak ada pesan teks valid untuk diekstrak menjadi catatan keputusan.",
      });
    }

    if (!canConsumeDailyGeminiQuota(req)) {
      return res.status(503).json({
        success: false,
        code: "daily_quota_exceeded",
        error: "Kuota AI hari ini sudah habis. Tersedia lagi pukul 07.00 WIB.",
      });
    }

    try {
      const prompt = buildDecisionExtractionPrompt(validMessages);
      const { result: rawText, modelUsed } = await callGeminiWithFallback(
        async (modelName, signal) => {
          recordGeminiCallAttempt();
          const thinkingConfig = resolveThinkingConfig(modelName, { thinkingMode: "quick" });
          const resp = await generateGeminiContent({
            model: modelName,
            contents: prompt,
            config: {
              temperature: 0.2,
              responseMimeType: "application/json",
              abortSignal: signal,
              ...(thinkingConfig ? { thinkingConfig } : {}),
            },
          });
          return resp.text || "";
        },
        {
          customChain: getOmniModelChain(),
          purpose: "chat_decision",
          timeoutMs: 15_000,
        }
      );

      const extracted = parseDecisionJson(rawText);
      const latencyMs = Date.now() - startMs;
      log.info(
        `[DECISION_METRICS] ${JSON.stringify({
          messagesUsed: validMessages.length,
          modelUsed,
          latencyMs,
        })}`
      );

      return res.status(200).json({
        success: true,
        ...extracted,
        data: extracted,
      });
    } catch (err: any) {
      log.error("POST /api/chat/decision failed", err);
      reportCentralizedError(err, {
        route: "/api/chat/decision",
        method: "POST",
        ip: getClientIp(req),
      });
      return res.status(502).json({
        success: false,
        code: "decision_extract_failed",
        error: "Gagal mengekstrak keputusan dari percakapan. Silakan coba lagi.",
      });
    }
  }
);

// 6b-5. Prompt Enhancement Endpoint: POST /api/chat/enhance-prompt (and alias /api/chats/enhance-prompt)
app.post(
  ["/api/chat/enhance-prompt", "/api/chats/enhance-prompt"],
  chatGeminiLimiter,
  express.json({ limit: "64kb" }),
  async (req: Request, res: Response) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const startMs = Date.now();

    const rawDraft = typeof req.body?.draft === "string" ? req.body.draft.trim() : "";
    if (!rawDraft) {
      return res.status(400).json({
        success: false,
        code: "draft_required",
        error: "Field 'draft' wajib diisi untuk merapikan prompt.",
      });
    }

    if (rawDraft.length > 4000) {
      return res.status(400).json({
        success: false,
        code: "draft_too_long",
        error: "Panjang 'draft' maksimal 4.000 karakter.",
      });
    }

    if (!canConsumeDailyGeminiQuota(req)) {
      return res.status(503).json({
        success: false,
        code: "daily_quota_exceeded",
        error: "Kuota AI hari ini sudah habis. Tersedia lagi pukul 07.00 WIB.",
      });
    }

    const language = resolveLanguageCode(req.body?.language);

    try {
      const prompt = buildPromptEnhancementPrompt(rawDraft, language);
      const { result: rawText, modelUsed } = await callGeminiWithFallback(
        async (modelName, signal) => {
          recordGeminiCallAttempt();
          const thinkingConfig = resolveThinkingConfig(modelName, { thinkingMode: "quick" });
          const resp = await generateGeminiContent({
            model: modelName,
            contents: prompt,
            config: {
              temperature: 0.3,
              responseMimeType: "application/json",
              abortSignal: signal,
              ...(thinkingConfig ? { thinkingConfig } : {}),
            },
          });
          return resp.text || "";
        },
        {
          customChain: getOmniModelChain(),
          purpose: "chat_enhance_prompt",
          timeoutMs: 15_000,
        }
      );

      const { enhancedPrompt } = parseEnhancedPromptJson(rawText, rawDraft);
      const latencyMs = Date.now() - startMs;

      log.info(
        `[ENHANCE_PROMPT_METRICS] ${JSON.stringify({
          language,
          draftLength: rawDraft.length,
          enhancedLength: enhancedPrompt.length,
          modelUsed,
          latencyMs,
        })}`
      );

      return res.status(200).json({
        success: true,
        enhancedPrompt,
        data: { enhancedPrompt },
      });
    } catch (err: any) {
      log.error("POST /api/chat/enhance-prompt failed", err);
      reportCentralizedError(err, {
        route: "/api/chat/enhance-prompt",
        method: "POST",
        ip: getClientIp(req),
      });
      return res.status(502).json({
        success: false,
        code: "enhance_prompt_failed",
        error: "Gagal merapikan prompt. Silakan coba lagi.",
      });
    }
  }
);

// 6b-6. Structured Response Feedback Endpoint: POST /api/chat/feedback (and alias /api/chats/feedback)
// Persists directly into Supabase `public.message_feedback` (no blocking local disk writes).
app.post(
  ["/api/chat/feedback", "/api/chats/feedback"],
  express.json({ limit: "64kb" }),
  async (req: Request, res: Response) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);

    const { chatId, messageId, rating, reason, note } = req.body || {};
    if (rating !== "up" && rating !== "down") {
      return res.status(400).json({
        success: false,
        code: "invalid_rating",
        error: "Field 'rating' wajib bernilai 'up' atau 'down'.",
      });
    }

    const cleanChatId = typeof chatId === "string" ? chatId.trim() : "";
    const cleanMessageId = typeof messageId === "string" ? messageId.trim() : "";
    const cleanReason = typeof reason === "string" ? reason.trim().slice(0, 200) : "";
    const cleanNote = typeof note === "string" ? note.trim().slice(0, 1000) : "";
    const combinedComment = [cleanReason, cleanNote].filter(Boolean).join(" — ").slice(0, 1000) || null;

    try {
      const { user } = await resolveRequestUser(req, log);
      const effectiveUserId = user?.id || `anon-${requestId}`;
      const updatedAt = new Date().toISOString();

      if (UUID_REGEX.test(cleanMessageId)) {
        const { error: dbError } = await supabase.from("message_feedback").upsert(
          {
            message_id: cleanMessageId,
            chat_id: UUID_REGEX.test(cleanChatId) ? cleanChatId : null,
            user_id: effectiveUserId,
            rating,
            comment: combinedComment,
            updated_at: updatedAt,
          },
          { onConflict: "message_id" }
        );

        if (dbError) {
          log.error(`POST /api/chat/feedback Supabase upsert error: ${dbError.message}`);
          return res.status(500).json({
            success: false,
            code: "feedback_save_failed",
            error: "Gagal menyimpan masukan balasan ke database.",
          });
        }
      }

      log.info(
        `[STRUCTURED_FEEDBACK] messageId=${cleanMessageId || "n/a"} rating=${rating} reason=${cleanReason || "none"}`
      );

      return res.status(200).json({
        status: "ok",
        success: true,
      });
    } catch (err: any) {
      log.error("POST /api/chat/feedback unexpected error", err);
      return res.status(500).json({
        success: false,
        code: "feedback_save_failed",
        error: "Terjadi kendala saat menyimpan masukan balasan.",
      });
    }
  }
);

// 6b-6b. General App Feedback Endpoint (Setelan -> Kirim Masukan): POST /api/feedback
app.post(
  "/api/feedback",
  express.json({ limit: "32kb" }),
  async (req: Request, res: Response) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const clientIp = getClientIp(req);

    const body = (req.body || {}) as Record<string, unknown>;
    const cleanCategory =
      typeof body.category === "string" && body.category.trim()
        ? body.category.trim().slice(0, 60)
        : "Lainnya";
    const cleanMessage =
      typeof body.message === "string" ? body.message.trim().slice(0, 4000) : "";
    const cleanEmail =
      typeof body.userEmail === "string" && body.userEmail.trim()
        ? body.userEmail.trim().slice(0, 160)
        : null;
    const cleanName =
      typeof body.userName === "string" && body.userName.trim()
        ? body.userName.trim().slice(0, 80)
        : "Mode Tamu";
    const cleanDevice =
      typeof body.deviceInfo === "string" && body.deviceInfo.trim()
        ? body.deviceInfo.trim().slice(0, 300)
        : null;

    if (!cleanMessage || cleanMessage.length < 3) {
      return res.status(400).json({
        success: false,
        code: "message_too_short",
        error: "Pesan masukan tidak boleh kosong (minimal 3 karakter).",
      });
    }

    try {
      const { user } = await resolveRequestUser(req, log);
      const { data: inserted, error: insertError } = await supabase
        .from("app_feedback")
        .insert({
          user_id: user?.authenticated ? user.id : null,
          category: cleanCategory,
          message: cleanMessage,
          user_name: cleanName,
          user_email: cleanEmail,
          device_info: cleanDevice,
          client_ip: clientIp && clientIp !== "unknown" ? clientIp : null,
        })
        .select("id, created_at")
        .maybeSingle();

      if (insertError) {
        log.error(`POST /api/feedback Supabase insert error: ${insertError.message}`);
        return res.status(500).json({
          success: false,
          code: "feedback_save_failed",
          error: "Gagal menyimpan masukan ke database. Silakan coba lagi nanti.",
        });
      }

      log.info(
        `[APP_FEEDBACK] saved id=${inserted?.id || "ok"} category=${cleanCategory} user=${
          user?.authenticated ? user.id : "guest"
        }`
      );

      return res.status(201).json({
        success: true,
        id: inserted?.id || null,
        created_at: inserted?.created_at || new Date().toISOString(),
        message: "Terima kasih! Masukan Anda telah diterima.",
      });
    } catch (err: any) {
      log.error("POST /api/feedback unexpected error", err);
      return res.status(500).json({
        success: false,
        code: "feedback_save_failed",
        error: "Terjadi kendala saat menyimpan masukan. Silakan coba lagi.",
      });
    }
  }
);

// 6b-7. Axiova Lens (2-Sided Critical Analysis): POST /api/chat/lens (and alias /api/chats/lens)
app.post(
  ["/api/chat/lens", "/api/chats/lens"],
  chatGeminiLimiter,
  express.json({ limit: "128kb" }),
  async (req: Request, res: Response) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const startMs = Date.now();

    const rawTopic = typeof req.body?.topic === "string" ? req.body.topic.trim() : "";
    if (!rawTopic) {
      return res.status(400).json({
        success: false,
        code: "topic_required",
        error: "Field 'topic' wajib diisi untuk analisis Axiova Lens.",
      });
    }

    if (rawTopic.length > 2000) {
      return res.status(400).json({
        success: false,
        code: "topic_too_long",
        error: "Panjang 'topic' maksimal 2.000 karakter.",
      });
    }

    if (!canConsumeDailyGeminiQuota(req)) {
      return res.status(503).json({
        success: false,
        code: "daily_quota_exceeded",
        error: "Kuota AI hari ini sudah habis. Tersedia lagi pukul 07.00 WIB.",
      });
    }

    const contextSummary =
      typeof req.body?.contextSummary === "string" ? req.body.contextSummary.trim() : undefined;
    const language =
      typeof req.body?.language === "string" ? req.body.language.trim() : undefined;

    try {
      const prompt = buildLensPrompt({ topic: rawTopic, contextSummary, language });
      const { result: rawText, modelUsed } = await callGeminiWithFallback(
        async (modelName, signal) => {
          recordGeminiCallAttempt();
          const thinkingConfig = resolveThinkingConfig(modelName, { thinkingMode: "deep" });
          const resp = await generateGeminiContent({
            model: modelName,
            contents: prompt,
            config: {
              temperature: 0.4,
              responseMimeType: "application/json",
              abortSignal: signal,
              ...(thinkingConfig ? { thinkingConfig } : {}),
            },
          });
          return resp.text || "";
        },
        {
          customChain: getProModelChain(),
          purpose: "chat_lens",
          timeoutMs: 25_000,
        }
      );

      const lens = parseLensJson(rawText, rawTopic);
      const latencyMs = Date.now() - startMs;

      log.info(
        `[LENS_METRICS] ${JSON.stringify({
          language: language || "auto",
          prosCount: lens.pros.length,
          consCount: lens.cons.length,
          blindspotsCount: lens.blindspots.length,
          modelUsed,
          latencyMs,
        })}`
      );

      return res.status(200).json({
        success: true,
        ...lens,
        data: lens,
      });
    } catch (err: any) {
      log.error("POST /api/chat/lens failed", err);
      reportCentralizedError(err, {
        route: "/api/chat/lens",
        method: "POST",
        ip: getClientIp(req),
      });
      return res.status(502).json({
        success: false,
        code: "lens_failed",
        error: "Gagal menganalisis topik dengan Axiova Lens. Silakan coba lagi.",
      });
    }
  }
);

// 6b-8. Highlight-to-Edit (Partial Text Revision): POST /api/chat/edit-selection (and alias /api/chats/edit-selection)
app.post(
  ["/api/chat/edit-selection", "/api/chats/edit-selection"],
  chatGeminiLimiter,
  express.json({ limit: "128kb" }),
  async (req: Request, res: Response) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const startMs = Date.now();

    const rawSelected =
      typeof req.body?.selectedText === "string" ? req.body.selectedText.trim() : "";
    const rawAction = req.body?.action;

    if (!rawSelected) {
      return res.status(400).json({
        success: false,
        code: "selected_text_required",
        error: "Field 'selectedText' wajib diisi.",
      });
    }

    if (rawSelected.length > 3000) {
      return res.status(400).json({
        success: false,
        code: "selected_text_too_long",
        error: "Panjang 'selectedText' maksimal 3.000 karakter.",
      });
    }

    if (!isValidEditSelectionAction(rawAction)) {
      return res.status(400).json({
        success: false,
        code: "invalid_action",
        error:
          "Field 'action' harus salah satu dari: shorten, soften, formal, assertive, translate_en, translate_id.",
      });
    }

    if (!canConsumeDailyGeminiQuota(req)) {
      return res.status(503).json({
        success: false,
        code: "daily_quota_exceeded",
        error: "Kuota AI hari ini sudah habis. Tersedia lagi pukul 07.00 WIB.",
      });
    }

    const fullContext =
      typeof req.body?.fullContext === "string" ? req.body.fullContext.trim() : undefined;

    try {
      const prompt = buildEditSelectionPrompt({
        selectedText: rawSelected,
        action: rawAction,
        fullContext,
      });

      const { result: rawText, modelUsed } = await callGeminiWithFallback(
        async (modelName, signal) => {
          recordGeminiCallAttempt();
          const thinkingConfig = resolveThinkingConfig(modelName, { thinkingMode: "quick" });
          const resp = await generateGeminiContent({
            model: modelName,
            contents: prompt,
            config: {
              temperature: 0.35,
              responseMimeType: "application/json",
              abortSignal: signal,
              ...(thinkingConfig ? { thinkingConfig } : {}),
            },
          });
          return resp.text || "";
        },
        {
          customChain: getOmniModelChain(),
          purpose: "chat_edit_selection",
          timeoutMs: 15_000,
        }
      );

      const { revisedText } = parseEditSelectionJson(rawText, rawSelected);
      const latencyMs = Date.now() - startMs;

      log.info(
        `[EDIT_SELECTION_METRICS] ${JSON.stringify({
          action: rawAction,
          inputLength: rawSelected.length,
          outputLength: revisedText.length,
          modelUsed,
          latencyMs,
        })}`
      );

      return res.status(200).json({
        success: true,
        revisedText,
        data: { revisedText },
      });
    } catch (err: any) {
      log.error("POST /api/chat/edit-selection failed", err);
      reportCentralizedError(err, {
        route: "/api/chat/edit-selection",
        method: "POST",
        ip: getClientIp(req),
      });
      return res.status(502).json({
        success: false,
        code: "edit_selection_failed",
        error: "Gagal merevisi teks terpilih. Silakan coba lagi.",
      });
    }
  }
);

// 6b-10. Internal Cost Guardian & Observability Metrics Endpoint: GET /api/internal/metrics
app.get("/api/internal/metrics", (req: Request, res: Response) => {
  const internalKey = (process.env.INTERNAL_METRICS_KEY || "").trim();
  const providedKey = String(req.headers["x-internal-key"] || "").trim();
  const isAllowed =
    !IS_PRODUCTION || (Boolean(internalKey) && providedKey === internalKey);

  if (!isAllowed) {
    return res.status(403).json({
      success: false,
      code: "forbidden",
      error: "Akses metrik internal tidak diizinkan.",
    });
  }

  return res.status(200).json({
    success: true,
    ...getMetricsSummary(),
  });
});

// 6b-11. Multimodal Vision Endpoint (Notes / Table / Quiz / Screenshot-to-Task): POST /api/chat/vision
const VISION_ALLOWED_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);
const VISION_ALLOWED_MODES = new Set(["notes", "table", "quiz", "tasks"]);
const VISION_MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5MB

app.post(
  ["/api/chat/vision", "/api/chats/vision"],
  chatGeminiLimiter,
  express.json({ limit: "8mb" }),
  axiovaRateLimiter("heavy"),
  async (req: Request, res: Response) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const startMs = Date.now();

    const rawBase64Input =
      typeof req.body?.imageBase64 === "string" ? req.body.imageBase64.trim() : "";
    const rawMime =
      typeof req.body?.mimeType === "string" ? req.body.mimeType.trim().toLowerCase() : "";
    const rawMode =
      typeof req.body?.mode === "string" ? req.body.mode.trim().toLowerCase() : "";
    const instruction =
      typeof req.body?.instruction === "string" ? req.body.instruction.trim().slice(0, 500) : "";
    const language = resolveLanguageCode(req.body?.language);

    if (!rawBase64Input) {
      return res.status(400).json({
        success: false,
        code: "image_required",
        error: "Field 'imageBase64' wajib diisi.",
      });
    }

    if (!VISION_ALLOWED_MIMES.has(rawMime)) {
      return res.status(400).json({
        success: false,
        code: "unsupported_mime_type",
        error: "Tipe gambar harus salah satu dari: image/jpeg, image/png, atau image/webp.",
      });
    }

    if (!VISION_ALLOWED_MODES.has(rawMode)) {
      return res.status(400).json({
        success: false,
        code: "invalid_vision_mode",
        error: "Field 'mode' harus salah satu dari: notes, table, quiz, atau tasks.",
      });
    }

    // Strip optional data URL prefix (e.g. data:image/png;base64,...)
    const cleanBase64 = rawBase64Input.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "").trim();
    const estimatedBytes = Math.floor((cleanBase64.length * 3) / 4);
    if (estimatedBytes > VISION_MAX_IMAGE_BYTES) {
      return res.status(400).json({
        success: false,
        code: "image_too_large",
        error: "Ukuran gambar maksimal 5 MB.",
      });
    }

    if (!canConsumeDailyGeminiQuota(req)) {
      return res.status(503).json({
        success: false,
        code: "daily_quota_exceeded",
        error: "Kuota AI hari ini sudah habis. Tersedia lagi pukul 07.00 WIB.",
      });
    }

    const modePrompts: Record<string, string> = {
      notes:
        "Ubah foto papan tulis, slide, atau catatan tangan ini menjadi ringkasan poin Markdown yang rapi, terstruktur dengan heading singkat, dan mudah dipelajari.",
      table:
        "Ekstrak seluruh data pada gambar ini (misalnya struk belanja, jadwal, atau daftar harga) menjadi tabel Markdown yang rapi. Jika ada angka/nominal, sertakan baris total atau ringkasan singkat di bawah tabel.",
      quiz:
        "Buat TEPAT 5 soal latihan (pilihan ganda atau isian singkat) berdasarkan materi pada gambar ini. Cantumkan bagian 'Kunci Jawaban' secara terpisah di bagian paling bawah.",
      tasks:
        "Ekstrak seluruh jadwal, tenggat waktu, dan daftar aksi dari tangkapan layar percakapan/catatan ini menjadi checklist Markdown berurutan (`- [ ] ...`) yang konkret dan siap dieksekusi.",
    };

    const langDirective =
      language === "auto"
        ? "Gunakan bahasa yang SAMA dengan instruksi pengguna (atau ikuti bahasa dominan pada gambar bila tidak ada instruksi teks)."
        : `Gunakan kode bahasa: ${language}.`;

    const visionPrompt = [
      "Kamu adalah Axiova Vision, asisten analisis visual presisi.",
      modePrompts[rawMode],
      langDirective,
      instruction ? `INSTRUKSI TAMBAHAN PENGGUNA: ${instruction}` : "",
      "Jangan mengarang teks yang tidak terbaca; tandai dengan [tidak terbaca] jika ada bagian buram.",
    ]
      .filter(Boolean)
      .join("\n\n");

    let modelUsed = "gemini-vision";
    try {
      const { result: visionOutcome, fallbackUsed } = await executeWithRecovery(
        async () => {
          return await callGeminiWithFallback(
            async (modelName, signal) => {
              recordGeminiCallAttempt();
              const thinkingConfig = resolveThinkingConfig(modelName, { thinkingMode: "quick" });
              const resp = await generateGeminiContent({
                model: modelName,
                contents: [
                  {
                    role: "user",
                    parts: [
                      { text: visionPrompt },
                      {
                        inlineData: {
                          mimeType: rawMime,
                          data: cleanBase64,
                        },
                      },
                    ],
                  },
                ],
                config: {
                  abortSignal: signal,
                  ...(thinkingConfig ? { thinkingConfig } : {}),
                },
              });
              return resp.text || "";
            },
            {
              customChain: getOmniModelChain(),
              purpose: `vision_${rawMode}`,
              timeoutMs: 25_000,
            }
          );
        },
        undefined,
        {
          timeoutMs: 28_000,
          recoveryMessage:
            "Layanan analisis gambar sedang sibuk. Silakan coba kirim ulang gambar Anda.",
        }
      );

      modelUsed = visionOutcome.modelUsed;
      const resultText = (visionOutcome.result || "").trim();
      const latencyMs = Date.now() - startMs;

      recordFeatureMetric({
        feature: `vision_${rawMode}`,
        model: modelUsed,
        latencyMs,
        inputChars: visionPrompt.length + 1000,
        outputChars: resultText.length,
        fallbackUsed,
      });

      log.info(
        `[VISION_METRICS] ${JSON.stringify({
          mode: rawMode,
          mimeType: rawMime,
          imageBytes: estimatedBytes,
          modelUsed,
          latencyMs,
          outputChars: resultText.length,
        })}`
      );

      return res.status(200).json({
        success: true,
        result: resultText,
        mode: rawMode,
        data: {
          result: resultText,
          mode: rawMode,
        },
      });
    } catch (err: any) {
      const latencyMs = Date.now() - startMs;
      recordFeatureMetric({
        feature: `vision_${rawMode}`,
        model: modelUsed,
        latencyMs,
        inputChars: visionPrompt.length,
        outputChars: 0,
        error: true,
      });

      if (err instanceof AiRecoveryError) {
        return res.status(503).json({
          success: false,
          ...err.toPayload(),
          error: err.message,
        });
      }

      log.error("POST /api/chat/vision failed", err);
      reportCentralizedError(err, {
        route: "/api/chat/vision",
        method: "POST",
        ip: getClientIp(req),
      });
      return res.status(502).json({
        success: false,
        code: "AI_RECOVERY_NEEDED",
        message: "Gagal menganalisis gambar. Silakan coba lagi.",
        error: "Gagal menganalisis gambar. Silakan coba lagi.",
        retryable: true,
      });
    }
  }
);

// 6b-12. Bedah PDF Pintar Endpoint: POST /api/chat/analyze-pdf (and alias /api/chats/analyze-pdf)
app.post(
  ["/api/chat/analyze-pdf", "/api/chats/analyze-pdf"],
  chatGeminiLimiter,
  express.json({ limit: "12mb" }),
  axiovaRateLimiter("heavy"),
  async (req: Request, res: Response) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const startMs = Date.now();

    const pdfValidation = validatePdfBase64Payload(req.body?.pdfBase64);
    if (!pdfValidation.valid || !pdfValidation.cleanBase64) {
      return res.status(400).json({
        success: false,
        code: pdfValidation.code || "invalid_pdf",
        error: pdfValidation.error || "Dokumen PDF tidak valid.",
      });
    }

    const rawMode =
      typeof req.body?.mode === "string" ? req.body.mode.trim().toLowerCase() : "";
    if (!isValidPdfAnalysisMode(rawMode)) {
      return res.status(400).json({
        success: false,
        code: "invalid_pdf_mode",
        error:
          "Field 'mode' harus salah satu dari: summary, glossary, critical_questions, atau ask.",
      });
    }

    const question =
      typeof req.body?.question === "string" ? req.body.question.trim() : "";
    if (rawMode === "ask" && !question) {
      return res.status(400).json({
        success: false,
        code: "question_required",
        error: "Field 'question' wajib diisi untuk mode 'ask'.",
      });
    }

    const fileName =
      typeof req.body?.fileName === "string" && req.body.fileName.trim()
        ? req.body.fileName.trim().slice(0, 140)
        : undefined;
    const language =
      typeof req.body?.language === "string" ? req.body.language.trim() : undefined;

    if (!canConsumeDailyGeminiQuota(req)) {
      return res.status(503).json({
        success: false,
        code: "daily_quota_exceeded",
        error: "Kuota AI hari ini sudah habis. Tersedia lagi pukul 07.00 WIB.",
      });
    }

    const prompt = buildPdfAnalysisPrompt({
      mode: rawMode,
      fileName,
      question: question || undefined,
      language,
    });

    let modelUsed = "gemini-pdf";
    try {
      const { result: pdfOutcome, fallbackUsed } = await executeWithRecovery(
        async () => {
          return await callGeminiWithFallback(
            async (modelName, signal) => {
              recordGeminiCallAttempt();
              const thinkingConfig = resolveThinkingConfig(modelName, { thinkingMode: "deep" });
              const resp = await generateGeminiContent({
                model: modelName,
                contents: [
                  {
                    role: "user",
                    parts: [
                      { text: prompt },
                      {
                        inlineData: {
                          mimeType: "application/pdf",
                          data: pdfValidation.cleanBase64!,
                        },
                      },
                    ],
                  },
                ],
                config: {
                  abortSignal: signal,
                  ...(thinkingConfig ? { thinkingConfig } : {}),
                },
              });
              return resp.text || "";
            },
            {
              customChain: getProModelChain(),
              purpose: `pdf_${rawMode}`,
              timeoutMs: 35_000,
            }
          );
        },
        undefined,
        {
          timeoutMs: 38_000,
          recoveryMessage:
            "Layanan analisis PDF sedang sibuk. Silakan coba unggah ulang dokumen Anda.",
        }
      );

      modelUsed = pdfOutcome.modelUsed;
      const resultText = (pdfOutcome.result || "").trim();
      const latencyMs = Date.now() - startMs;

      recordFeatureMetric({
        feature: `pdf_${rawMode}`,
        model: modelUsed,
        latencyMs,
        inputChars: prompt.length + 2000,
        outputChars: resultText.length,
        fallbackUsed,
      });

      log.info(
        `[PDF_ANALYSIS_METRICS] ${JSON.stringify({
          mode: rawMode,
          fileName: fileName || "unnamed.pdf",
          pdfBytes: pdfValidation.byteLength || 0,
          modelUsed,
          latencyMs,
          outputChars: resultText.length,
        })}`
      );

      return res.status(200).json({
        success: true,
        result: resultText,
        mode: rawMode,
        fileName,
        data: {
          result: resultText,
          mode: rawMode,
          fileName,
        },
      });
    } catch (err: any) {
      const latencyMs = Date.now() - startMs;
      recordFeatureMetric({
        feature: `pdf_${rawMode}`,
        model: modelUsed,
        latencyMs,
        inputChars: prompt.length,
        outputChars: 0,
        error: true,
      });

      if (err instanceof AiRecoveryError) {
        return res.status(503).json({
          success: false,
          ...err.toPayload(),
          error: err.message,
        });
      }

      log.error("POST /api/chat/analyze-pdf failed", err);
      reportCentralizedError(err, {
        route: "/api/chat/analyze-pdf",
        method: "POST",
        ip: getClientIp(req),
      });
      return res.status(502).json({
        success: false,
        code: "AI_RECOVERY_NEEDED",
        message: "Gagal menganalisis dokumen PDF. Silakan coba lagi.",
        error: "Gagal menganalisis dokumen PDF. Silakan coba lagi.",
        retryable: true,
      });
    }
  }
);

// 6b-13. Simulasi Roleplay Turn Endpoint: POST /api/chat/roleplay/turn
app.post(
  ["/api/chat/roleplay/turn", "/api/chats/roleplay/turn"],
  chatGeminiLimiter,
  express.json({ limit: "256kb" }),
  axiovaRateLimiter("chat"),
  async (req: Request, res: Response) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const startMs = Date.now();

    const persona = resolveRoleplayPersona(req.body?.persona);
    const scenario =
      typeof req.body?.scenario === "string" ? req.body.scenario.trim() : "";
    const message =
      typeof req.body?.message === "string" ? req.body.message.trim() : "";
    const language =
      typeof req.body?.language === "string" ? req.body.language.trim() : undefined;

    if (!scenario) {
      return res.status(400).json({
        success: false,
        code: "scenario_required",
        error: "Field 'scenario' wajib diisi untuk memulai simulasi roleplay.",
      });
    }

    if (!message) {
      return res.status(400).json({
        success: false,
        code: "message_required",
        error: "Field 'message' wajib diisi.",
      });
    }

    if (!canConsumeDailyGeminiQuota(req)) {
      return res.status(503).json({
        success: false,
        code: "daily_quota_exceeded",
        error: "Kuota AI hari ini sudah habis. Tersedia lagi pukul 07.00 WIB.",
      });
    }

    const history = sanitizeRoleplayHistory(req.body?.history);
    const systemInstruction = buildRoleplayTurnSystemInstruction({
      persona,
      scenario,
      language,
    });

    // Normalize alternating turns for Gemini
    const contents: Content[] = [];
    for (const turn of history) {
      const prev = contents[contents.length - 1];
      if (prev && prev.role === turn.role) {
        const existingText = (prev.parts?.[0] as any)?.text || "";
        prev.parts = [{ text: `${existingText}\n\n${turn.text}` }];
      } else {
        contents.push({ role: turn.role, parts: [{ text: turn.text }] });
      }
    }
    const lastTurn = contents[contents.length - 1];
    if (lastTurn && lastTurn.role === "user") {
      const existingText = (lastTurn.parts?.[0] as any)?.text || "";
      if (existingText !== message) {
        lastTurn.parts = [{ text: `${existingText}\n\n${message}` }];
      }
    } else {
      contents.push({ role: "user", parts: [{ text: message }] });
    }
    while (contents.length > 0 && contents[0].role !== "user") {
      contents.shift();
    }

    let modelUsed = "gemini-roleplay";
    try {
      const { result: turnOutcome, fallbackUsed } = await executeWithRecovery(
        async () => {
          return await callGeminiWithFallback(
            async (modelName, signal) => {
              recordGeminiCallAttempt();
              const thinkingConfig = resolveThinkingConfig(modelName, { thinkingMode: "quick" });
              const resp = await generateGeminiContent({
                model: modelName,
                contents,
                config: {
                  systemInstruction,
                  temperature: 0.7,
                  abortSignal: signal,
                  ...(thinkingConfig ? { thinkingConfig } : {}),
                },
              });
              return resp.text || "";
            },
            {
              customChain: getOmniModelChain(),
              purpose: "roleplay_turn",
              timeoutMs: 20_000,
            }
          );
        },
        undefined,
        {
          timeoutMs: 24_000,
          recoveryMessage: "Layanan roleplay sedang sibuk. Silakan kirim ulang pesan Anda.",
        }
      );

      modelUsed = turnOutcome.modelUsed;
      const reply = (turnOutcome.result || "").trim();
      const latencyMs = Date.now() - startMs;

      recordFeatureMetric({
        feature: "roleplay_turn",
        model: modelUsed,
        latencyMs,
        inputChars: systemInstruction.length + message.length,
        outputChars: reply.length,
        fallbackUsed,
      });

      log.info(
        `[ROLEPLAY_METRICS] ${JSON.stringify({
          action: "turn",
          persona,
          historyTurns: history.length,
          modelUsed,
          latencyMs,
        })}`
      );

      return res.status(200).json({
        success: true,
        reply,
        data: { reply },
      });
    } catch (err: any) {
      const latencyMs = Date.now() - startMs;
      recordFeatureMetric({
        feature: "roleplay_turn",
        model: modelUsed,
        latencyMs,
        inputChars: message.length,
        outputChars: 0,
        error: true,
      });

      if (err instanceof AiRecoveryError) {
        return res.status(503).json({
          success: false,
          ...err.toPayload(),
          error: err.message,
        });
      }

      log.error("POST /api/chat/roleplay/turn failed", err);
      reportCentralizedError(err, {
        route: "/api/chat/roleplay/turn",
        method: "POST",
        ip: getClientIp(req),
      });
      return res.status(502).json({
        success: false,
        code: "AI_RECOVERY_NEEDED",
        message: "Gagal melanjutkan simulasi roleplay. Silakan coba lagi.",
        error: "Gagal melanjutkan simulasi roleplay. Silakan coba lagi.",
        retryable: true,
      });
    }
  }
);

// 6b-14. Simulasi Roleplay Final Report Endpoint: POST /api/chat/roleplay/report
app.post(
  ["/api/chat/roleplay/report", "/api/chats/roleplay/report"],
  chatGeminiLimiter,
  express.json({ limit: "256kb" }),
  axiovaRateLimiter("chat"),
  async (req: Request, res: Response) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const startMs = Date.now();

    const persona =
      typeof req.body?.persona === "string" && req.body.persona.trim()
        ? req.body.persona.trim().slice(0, 60)
        : "hrd";
    const scenario =
      typeof req.body?.scenario === "string" ? req.body.scenario.trim() : "";
    const history = sanitizeRoleplayHistory(req.body?.history);
    const language =
      typeof req.body?.language === "string" ? req.body.language.trim() : undefined;

    if (history.length === 0) {
      return res.status(400).json({
        success: false,
        code: "history_required",
        error: "Minimal 1 percakapan diperlukan untuk membuat rapor evaluasi roleplay.",
      });
    }

    if (!canConsumeDailyGeminiQuota(req)) {
      return res.status(503).json({
        success: false,
        code: "daily_quota_exceeded",
        error: "Kuota AI hari ini sudah habis. Tersedia lagi pukul 07.00 WIB.",
      });
    }

    const prompt = buildRoleplayReportPrompt({
      persona,
      scenario: scenario || "Simulasi latihan komunikasi",
      history,
      language,
    });

    let modelUsed = "gemini-roleplay-report";
    try {
      const { result: reportOutcome, fallbackUsed } = await executeWithRecovery(
        async () => {
          return await callGeminiWithFallback(
            async (modelName, signal) => {
              recordGeminiCallAttempt();
              const thinkingConfig = resolveThinkingConfig(modelName, { thinkingMode: "deep" });
              const resp = await generateGeminiContent({
                model: modelName,
                contents: prompt,
                config: {
                  temperature: 0.35,
                  responseMimeType: "application/json",
                  abortSignal: signal,
                  ...(thinkingConfig ? { thinkingConfig } : {}),
                },
              });
              return resp.text || "";
            },
            {
              customChain: getProModelChain(),
              purpose: "roleplay_report",
              timeoutMs: 25_000,
            }
          );
        },
        undefined,
        {
          timeoutMs: 28_000,
          recoveryMessage: "Gagal menyusun rapor evaluasi roleplay. Silakan coba lagi.",
        }
      );

      modelUsed = reportOutcome.modelUsed;
      const report = parseRoleplayReportJson(reportOutcome.result);
      const latencyMs = Date.now() - startMs;

      recordFeatureMetric({
        feature: "roleplay_report",
        model: modelUsed,
        latencyMs,
        inputChars: prompt.length,
        outputChars: reportOutcome.result.length,
        fallbackUsed,
      });

      log.info(
        `[ROLEPLAY_METRICS] ${JSON.stringify({
          action: "report",
          persona,
          historyTurns: history.length,
          overallScore: report.overallScore,
          grade: report.grade,
          modelUsed,
          latencyMs,
        })}`
      );

      return res.status(200).json({
        success: true,
        ...report,
        data: report,
      });
    } catch (err: any) {
      const latencyMs = Date.now() - startMs;
      recordFeatureMetric({
        feature: "roleplay_report",
        model: modelUsed,
        latencyMs,
        inputChars: prompt.length,
        outputChars: 0,
        error: true,
      });

      if (err instanceof AiRecoveryError) {
        return res.status(503).json({
          success: false,
          ...err.toPayload(),
          error: err.message,
        });
      }

      log.error("POST /api/chat/roleplay/report failed", err);
      reportCentralizedError(err, {
        route: "/api/chat/roleplay/report",
        method: "POST",
        ip: getClientIp(req),
      });
      return res.status(502).json({
        success: false,
        code: "AI_RECOVERY_NEEDED",
        message: "Gagal menyusun rapor evaluasi roleplay. Silakan coba lagi.",
        error: "Gagal menyusun rapor evaluasi roleplay. Silakan coba lagi.",
        retryable: true,
      });
    }
  }
);

// 6c. Main Endpoint: POST /api/chats/message
app.post(
  "/api/chats/message",
  chatGeminiLimiter,
  axiovaRateLimiter("chat"),
  async (req: Request<{}, {}, SendMessageRequest>, res: Response<ApiResponse<string>>) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const reqStartMs = Date.now();
    const stageTimings: Record<string, any> = {};

    const requestController = new AbortController();
    const signal = requestController.signal;

    const wantsStream =
      Boolean(req.body?.stream) ||
      String(req.headers.accept || "")
        .toLowerCase()
        .includes("text/event-stream");

    let sseStarted = false;
    let clientDisconnected = false;
    let activeRegisteredChatId: string | null = null;
    let isNewlyCreatedChat = false;
    let insertedUserMessageId: string | null = null;
    let effectiveChatId: string | null = null;

    const flushSseSocket = () => {
      try {
        (res as any).flush?.();
      } catch {
        // Ignore if underlying transport has no compression flush method
      }
    };

    let heartbeatTimer: NodeJS.Timeout | null = null;
    const startHeartbeat = () => {
      if (heartbeatTimer !== null) return;
      heartbeatTimer = setInterval(() => {
        if (sseStarted && !res.writableEnded && !clientDisconnected) {
          try {
            res.write(": ping\n\n");
            flushSseSocket();
          } catch {
            // Client closed stream connection safely
          }
        }
      }, 15_000);
    };

    const stopHeartbeat = () => {
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    };

    const writeSseEvent = (payload: Record<string, unknown>): boolean => {
      if (!sseStarted || res.writableEnded || clientDisconnected) {
        return false;
      }
      try {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
        flushSseSocket();
        return true;
      } catch (writeErr: any) {
        log.warn(`SSE write warning: ${writeErr?.message || writeErr}`);
        return false;
      }
    };

    const sendJson = (status: number, body: ApiResponse<string>) => {
      stopHeartbeat();
      const safeDebugReason =
        !IS_PRODUCTION && body.debugReason
          ? sanitizeGeminiErrorMessage(body.debugReason)
          : undefined;
      if (res.headersSent) {
        if (sseStarted && !res.writableEnded) {
          try {
            const errText = body.message || body.error || "Terjadi kesalahan.";
            res.write(
              `data: ${JSON.stringify({
                type: "error",
                code: body.code || "error",
                ...(body.requiresAuth ? { requiresAuth: true } : {}),
                error: errText,
                message: errText,
                ...(safeDebugReason ? { debugReason: safeDebugReason } : {}),
              })}\n\n`
            );
            res.end();
          } catch {
            // Stream already closed by client
          }
        }
        return;
      }
      log.info(
        `RESPONSE status=${status} success=${body.success}${
          body.agent_id ? ` agent=${body.agent_id}` : ""
        }${body.error ? ` error="${body.error}"` : ""}`
      );
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.status(status).json(
        safeDebugReason ? { ...body, debugReason: safeDebugReason } : body
      );
    };

    const sendQuotaExceededError = (params: {
      requiresAuth?: boolean;
      message: string;
      extra?: Record<string, unknown>;
    }) => {
      stopHeartbeat();
      if (wantsStream && !res.headersSent) {
        sseStarted = true;
        req.socket?.setNoDelay?.(true);
        res.socket?.setNoDelay?.(true);
        res.status(200);
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-Accel-Buffering", "no");
        res.setHeader("Content-Encoding", "identity");
        res.flushHeaders?.();
        res.write(`: ${" ".repeat(2048)}\n\n`);
        flushSseSocket();
      }
      if (sseStarted && !res.writableEnded) {
        try {
          res.write(
            `data: ${JSON.stringify({
              type: "error",
              code: "quota_exceeded",
              ...(params.requiresAuth ? { requiresAuth: true } : {}),
              message: params.message,
              error: params.message,
              ...(params.extra || {}),
            })}\n\n`
          );
          res.end();
        } catch {
          // Client already closed socket
        }
        return;
      }
      if (!res.headersSent) {
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.status(429).json({
          success: false,
          code: "quota_exceeded",
          ...(params.requiresAuth ? { requiresAuth: true } : {}),
          message: params.message,
          error: params.message,
          ...(params.extra || {}),
        } as any);
      }
    };

    let watchdog: ReturnType<typeof setTimeout> | null = null;
    const resetWatchdog = (ms = REQUEST_WATCHDOG_MS) => {
      if (watchdog !== null) clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        log.error(`WATCHDOG: no activity after ${ms}ms, aborting request`);
        sendJson(504, {
          success: false,
          code: "timeout",
          error: "Server tidak merespons tepat waktu. Silakan coba lagi.",
        });
        requestController.abort();
      }, ms);
    };
    resetWatchdog(REQUEST_WATCHDOG_MS);

    res.on("close", () => {
      if (watchdog !== null) clearTimeout(watchdog);
      stopHeartbeat();
      if (!res.writableFinished) {
        clientDisconnected = true;
        log.warn("client disconnected before response finished, aborting pending work");
        requestController.abort();
      }
    });

    try {
      // 1. Authenticate user first (#1)
      const tAuthStart = Date.now();
      const { user, authError } = await resolveRequestUser(req, log);
      stageTimings.auth_ms = Date.now() - tAuthStart;

      if (authError || !user) {
        return sendJson(401, {
          success: false,
          code: "unauthorized",
          error: authError || "Autentikasi diperlukan.",
        });
      }

      const userTier = getUserTier(user);
      const clientIp = getClientIp(req);

      // 2. Enforce BOTH per-user AND per-IP sliding-window rate limits (bypassed 100% for Super Admin)
      if (userTier !== "super_admin") {
        const rateStatus = checkMessageRateLimits(user.id, clientIp);
        res.setHeader("X-RateLimit-Limit", String(rateStatus.limit));
        res.setHeader("X-RateLimit-Remaining", String(rateStatus.remaining));

        if (!rateStatus.allowed) {
          res.setHeader("Retry-After", String(rateStatus.retryAfterSec));
          log.warn(
            `RATE_LIMIT exceeded (${rateStatus.limitedBy}) user=${user.id} ip=${clientIp} (retryAfter=${rateStatus.retryAfterSec}s)`
          );
          const reasonText =
            rateStatus.limitedBy === "ip"
              ? `Terlalu banyak permintaan dari alamat jaringan Anda (maksimal ${rateStatus.limit} pesan per menit).`
              : `Terlalu banyak pesan dikirim (maksimal ${rateStatus.limit} pesan per menit).`;
          return sendJson(429, {
            success: false,
            code: "rate_limited",
            error: `${reasonText} Silakan tunggu ${rateStatus.retryAfterSec} detik lalu coba lagi.`,
          });
        }
      } else {
        res.setHeader("X-Axiova-Remaining-Tokens", "unlimited");
      }

      // 2b. Extract Cloudflare Turnstile token (verified in parallel with quota & chat history below) (#9)
      const turnstileToken =
        (req.body?.turnstile_token as string) ||
        (req.headers["x-turnstile-token"] as string) ||
        (req.headers["cf-turnstile-token"] as string);

      const {
        chat_id,
        content,
        agent_id,
        language: rawLanguage,
        tone: rawTone,
        answerStyle: rawAnswerStyle,
        thinkingMode: rawThinkingMode,
        contextSummary: rawContextSummary,
        checkpoint: rawCheckpoint,
        contextCorrection: rawContextCorrection,
        socialTarget: rawSocialTarget,
        taskBreakdownMode: rawTaskBreakdownMode,
        workspaceContext: rawWorkspaceContext,
        decisionHistory: rawDecisionHistory,
        userProfile: rawUserProfile,
        contextControl: rawContextControl,
        requirementLock: rawRequirementLock,
        regenerate,
        attachment_ids,
      } = req.body || ({} as SendMessageRequest);
      const agentProfile = resolveAgentProfile(agent_id);
      const language = resolveLanguageCode(rawLanguage);
      const tone = resolveToneStyle(rawTone);
      const answerStyle = resolveAnswerStyle(rawAnswerStyle);
      const thinkingMode = resolveThinkingMode(rawThinkingMode);
      const socialTarget = resolveSocialTarget(rawSocialTarget);
      const taskBreakdownMode = Boolean(rawTaskBreakdownMode);
      const cleanContextSummary =
        typeof rawContextSummary === "string" && rawContextSummary.trim()
          ? rawContextSummary.trim()
          : undefined;
      const cleanCheckpoint = sanitizeCheckpoint(rawCheckpoint);
      const cleanContextCorrection =
        typeof rawContextCorrection === "string" && rawContextCorrection.trim()
          ? rawContextCorrection.trim()
          : undefined;
      const cleanWorkspaceContext = sanitizeWorkspaceContext(rawWorkspaceContext);
      const cleanDecisionHistory = sanitizeDecisionHistory(rawDecisionHistory);
      const cleanUserProfile = sanitizeUserProfile(rawUserProfile);
      const resolvedContextControl = sanitizeContextControl(rawContextControl);
      const cleanRequirementLock = sanitizeRequirementLock(rawRequirementLock);
      const rawMessageText = typeof content === "string" ? content : "";
      const detectedIntent = detectIntent(rawMessageText);
      const selfReviewActive = shouldActivateSelfReview(thinkingMode, detectedIntent);
      const effectiveTaskBreakdown = shouldActivateTaskBreakdown(rawMessageText, taskBreakdownMode);
      const hasCheckpoint = Boolean(cleanContextSummary || hasUsableCheckpoint(cleanCheckpoint));
      const hasCorrection = Boolean(cleanContextCorrection);
      const hasWorkspace = Boolean(cleanWorkspaceContext);
      const hasUserProfile = Boolean(cleanUserProfile);
      const decisionCount = cleanDecisionHistory.length;
      const requirementLockCount = cleanRequirementLock.length;
      const dynamicSystemInstruction = buildIntelligenceInstruction({
        message: rawMessageText,
        language,
        tone,
        answerStyle,
        thinkingMode,
        detectedIntent,
        contextSummary: cleanContextSummary,
        checkpoint: cleanCheckpoint,
        contextCorrection: cleanContextCorrection,
        socialTarget,
        taskBreakdownMode: effectiveTaskBreakdown,
        workspaceContext: cleanWorkspaceContext,
        decisionHistory: cleanDecisionHistory,
        userProfile: cleanUserProfile,
        contextControl: resolvedContextControl,
        requirementLock: cleanRequirementLock,
      });

      const hasContent = typeof content === "string" && Boolean(content.trim());
      const rawAttachmentIds = Array.isArray(attachment_ids)
        ? attachment_ids.filter((id): id is string => typeof id === "string" && UUID_REGEX.test(id.trim()))
        : [];

      log.info(
        `START user=${user.id} ip=${clientIp} chat_id=${chat_id} agent=${agentProfile.id} intent=${detectedIntent} language=${language} tone=${tone} answerStyle=${answerStyle} thinkingMode=${thinkingMode} socialTarget=${socialTarget} taskBreakdownMode=${effectiveTaskBreakdown} hasWorkspace=${hasWorkspace} hasUserProfile=${hasUserProfile} contextControl=${JSON.stringify(
          resolvedContextControl
        )} decisionCount=${decisionCount} hasCheckpoint=${hasCheckpoint} hasCorrection=${hasCorrection} selfReviewActive=${selfReviewActive} regenerate=${Boolean(
          regenerate
        )} stream=${wantsStream} content_length=${
          typeof content === "string" ? content.length : "n/a"
        } attachments_count=${rawAttachmentIds.length}`
      );

      if (!chat_id || typeof chat_id !== "string" || (!hasContent && rawAttachmentIds.length === 0)) {
        return sendJson(400, {
          success: false,
          code: "invalid_request",
          error: "Permintaan tidak valid. 'chat_id' harus diisi, dan pesan harus memiliki teks atau lampiran.",
        });
      }

      if (hasContent && content.length > MAX_MESSAGE_CONTENT_LENGTH) {
        return sendJson(400, {
          success: false,
          code: "content_too_long",
          error: `Pesan terlalu panjang (${content.length} karakter). Maksimal ${MAX_MESSAGE_CONTENT_LENGTH.toLocaleString("id-ID")} karakter.`,
        });
      }

      const trimmedChatId = chat_id.trim();
      if (!UUID_REGEX.test(trimmedChatId)) {
        return sendJson(400, {
          success: false,
          code: "invalid_chat_id",
          error: "Format 'chat_id' tidak valid (harus berupa UUID).",
        });
      }
      effectiveChatId = trimmedChatId;

      // Register active stream controller for this chat (#2)
      activeRegisteredChatId = trimmedChatId;
      activeChatStreams.set(trimmedChatId, requestController);

      // 3. Enforce Global Daily Gemini Call Limit before DB/AI execution (#3)
      if (!canConsumeDailyGeminiQuota(req)) {
        const quotaSnap = getDailyGeminiUsageSnapshot();
        log.warn(
          `DAILY_GEMINI_LIMIT reached (${quotaSnap.count}/${quotaSnap.limit}) on ${quotaSnap.date}`
        );
        return sendJson(503, {
          success: false,
          code: "daily_quota_exceeded",
          error:
            "Kuota AI hari ini sudah habis. Tersedia lagi pukul 07.00 WIB.",
        });
      }

      const isGuestMode = req.headers["x-guest-mode"] === "true" || !user.authenticated;
      const userContent = content.trim();

      let existingChat: any = null;
      let chatTitle = DEFAULT_CHAT_TITLE;
      let needsTitleUpdate = false;
      let historyRows: Array<{
        id: string;
        role: string;
        content: string;
        created_at: string;
      }> = [];
      let activeQuotaModelKey: QuotaModelKey = resolveQuotaModelKey({
        agentId: agentProfile.id,
        engineMode: (req.body as any)?.engine_mode,
        isMedia: false,
      });
      let aiMeasuredTokenUsage: GeminiTokenUsage | undefined;
      let tokenQuotaSummary: TokenUsageSummary | null = null;

      // Run Turnstile verification, quota prefetch, chat ownership lookup, and latest 24-message history in parallel
      log.info("STEP1 parallel preflight: Turnstile + quota + chat + recent history");
      const tDbVerifyStart = Date.now();
      const chatSelectCols =
        dbHasChatsUserIdColumn === false
          ? "id, title, created_at"
          : "id, title, created_at, user_id";

      const [turnstileStatus, preflightQuota, chatResult, historyResult] = await Promise.all([
        userTier === "super_admin"
          ? Promise.resolve<{ success: boolean; code?: string; error?: string }>({ success: true })
          : verifyTurnstileUser(user.id, clientIp, turnstileToken),
        userTier === "user" && !isGuestMode && user.authenticated
          ? prefetchUserQuotaState(user.id)
          : Promise.resolve<PreflightUserQuotaState | null>(null),
        !isGuestMode
          ? supabase
              .from("chats")
              .select(chatSelectCols)
              .eq("id", trimmedChatId)
              .abortSignal(signal)
              .maybeSingle()
          : Promise.resolve({ data: null, error: null }),
        !isGuestMode
          ? supabase
              .from("messages")
              .select("id, role, content, created_at")
              .eq("chat_id", trimmedChatId)
              .order("created_at", { ascending: false })
              .limit(24)
              .abortSignal(signal)
          : Promise.resolve({ data: null, error: null }),
      ]);
      stageTimings.db_verify_and_history_ms = Date.now() - tDbVerifyStart;

      if (!turnstileStatus.success) {
        const statusCode = turnstileStatus.code === "turnstile_network_error" ? 503 : 403;
        return sendJson(statusCode, {
          success: false,
          code: turnstileStatus.code || "turnstile_failed",
          error: turnstileStatus.error || "Verifikasi keamanan Turnstile gagal.",
        });
      }

      if (!isGuestMode) {
        let resolvedChatData = chatResult.data as Record<string, any> | null;
        let resolvedChatError = chatResult.error;
        if (resolvedChatError && isMissingColumnError(resolvedChatError)) {
          dbHasChatsUserIdColumn = false;
          const retryChat = await supabase
            .from("chats")
            .select("id, title, created_at")
            .eq("id", trimmedChatId)
            .abortSignal(signal)
            .maybeSingle();
          resolvedChatData = retryChat.data as Record<string, any> | null;
          resolvedChatError = retryChat.error;
        }

        if (resolvedChatError) {
          log.error("STEP1 Supabase chat select error", resolvedChatError);
          return sendJson(500, {
            success: false,
            code: "database_error",
            error: `Gagal memeriksa data percakapan: ${resolvedChatError.message}`,
          });
        }

        existingChat = resolvedChatData;
        // Reverse descending latest-24 rows back into ascending chronological order
        historyRows = [
          ...((historyResult.data || []) as Array<{
            id: string;
            role: string;
            content: string;
            created_at: string;
          }>),
        ].reverse();

        const ownership = verifyChatOwnership(trimmedChatId, existingChat, user);
        if (!ownership.allowed) {
          log.warn(`STEP1 ownership check rejected for chat_id=${trimmedChatId} user=${user.id}`);
          return sendJson(403, {
            success: false,
            code: "forbidden",
            error: ownership.reason || "Akses ditolak.",
          });
        }

        // 3b. Pre-check per-user daily token quota before streaming starts (bypassed 100% for Super Admin)
        if (userTier === "user" && user.authenticated && preflightQuota) {
          const preExplicitMediaMode = (req.body as any)?.media_mode;
          const preMediaIntent =
            preExplicitMediaMode === "image" || preExplicitMediaMode === "video"
              ? ({ type: preExplicitMediaMode } as const)
              : detectDirectMediaIntent(userContent, rawAttachmentIds.length > 0);
          const isDirectMediaPrecheck = Boolean(preMediaIntent && userContent);
          activeQuotaModelKey = resolveQuotaModelKey({
            agentId: agentProfile.id,
            engineMode: (req.body as any)?.engine_mode,
            isMedia: isDirectMediaPrecheck,
          });
          const requiredTokens = isDirectMediaPrecheck ? MEDIA_TOKEN_COST : MIN_TOKENS_TO_START;
          const quotaCheck = checkTokenQuotaPreFlight(preflightQuota, {
            modelKey: activeQuotaModelKey,
            requiredTokens,
          });
          res.setHeader("X-Axiova-Remaining-Tokens", String(quotaCheck.remainingTokens));
          if (!quotaCheck.allowed) {
            return sendQuotaExceededError({
              requiresAuth: false,
              message: USER_TOKEN_QUOTA_EXCEEDED_MESSAGE,
              extra: {
                unit: quotaCheck.unit,
                plan: quotaCheck.plan,
                dailyLimit: quotaCheck.dailyLimit,
                usedTokens: quotaCheck.usedTokens,
                remainingTokens: quotaCheck.remainingTokens,
                bonusTokens: quotaCheck.bonusTokens,
                usagePercent: quotaCheck.usagePercent,
                promptTokensUsed: quotaCheck.promptTokensUsed,
                completionTokensUsed: quotaCheck.completionTokensUsed,
                requiredTokens: quotaCheck.requiredTokens,
                resetAt: quotaCheck.resetAt,
              },
            });
          }
        }

        chatTitle = existingChat?.title || DEFAULT_CHAT_TITLE;
        needsTitleUpdate =
          !existingChat || !existingChat.title || existingChat.title === DEFAULT_CHAT_TITLE;

        if (!existingChat) {
          chatTitle = hasContent ? makeChatTitle(userContent) : "Analisis Dokumen / Gambar";
          const tCreateChatStart = Date.now();
          let chatInsertError: any = null;

          if (dbHasChatsUserIdColumn !== false) {
            const { error } = await supabase
              .from("chats")
              .insert({ id: trimmedChatId, title: chatTitle, user_id: user.id })
              .abortSignal(signal);
            if (!error) {
              dbHasChatsUserIdColumn = true;
            } else if (isMissingColumnError(error)) {
              dbHasChatsUserIdColumn = false;
            } else {
              chatInsertError = error;
            }
          }

          if (dbHasChatsUserIdColumn === false) {
            const { error } = await supabase
              .from("chats")
              .insert({ id: trimmedChatId, title: chatTitle })
              .abortSignal(signal);
            chatInsertError = error;
          }

          stageTimings.db_create_chat_ms = Date.now() - tCreateChatStart;

          if (chatInsertError && chatInsertError.code !== "23505") {
            log.error("STEP1 Supabase chat insert error", chatInsertError);
            return sendJson(500, {
              success: false,
              code: "database_error",
              error: `Gagal membuat percakapan baru: ${chatInsertError.message}`,
            });
          }
          recordChatOwner(trimmedChatId, user.id);
          isNewlyCreatedChat = true;
          log.info(`STEP1 created new chat row title_length=${chatTitle.length}`);
        }
      } else {
        // GUEST MODE: pre-check daily guest token quota (`GUEST_DAILY_TOKENS`) & bypass DB persistence
        const guestTokPre = checkGuestTokenQuotaPreFlight({
          clientIp,
          guestSessionId: user.guestSessionId || user.id,
          requiredTokens: 50,
        });
        res.setHeader("X-Axiova-Remaining-Tokens", String(guestTokPre.remaining));
        if (!guestTokPre.allowed) {
          return sendQuotaExceededError({
            requiresAuth: true,
            message: GUEST_QUOTA_EXCEEDED_MESSAGE,
          });
        }

        log.info(`STEP1 Guest mode: bypassing database for chat_id=${trimmedChatId}`);
        chatTitle = hasContent ? makeChatTitle(userContent) : DEFAULT_CHAT_TITLE;
        historyRows = Array.isArray(req.body?.history)
          ? req.body.history.map((m: any) => ({
              id: typeof m.id === "string" ? m.id : randomUUID(),
              role:
                m.role === "assistant" || m.role === "ai" || m.role === "model"
                  ? "ai"
                  : "user",
              content: typeof m.content === "string" ? m.content : "",
              created_at: typeof m.created_at === "string" ? m.created_at : new Date().toISOString(),
            }))
          : [];
      }

      // Step 2: Handle user message persistence & avoid consecutive orphaned user messages (#4, #6)
      log.info("STEP2 prepare user message & normalize history");
      const tStep2Start = Date.now();
      let isRetryOfLastMessage = false;

      if (isGuestMode) {
        insertedUserMessageId = randomUUID();
      } else {
        if (existingChat && historyRows.length > 0) {
          if (regenerate) {
            const topMsg = historyRows[historyRows.length - 1];
            if (topMsg.role === "ai" || topMsg.role === "assistant") {
              await supabase
                .from("messages")
                .delete()
                .eq("id", topMsg.id)
                .abortSignal(signal);
              historyRows.pop();
              log.info(`STEP2 regenerate: deleted previous AI message id=${topMsg.id}`);
            }
            const newTop = historyRows[historyRows.length - 1];
            if (newTop?.role === "user" && newTop.content.trim() === userContent) {
              isRetryOfLastMessage = true;
              insertedUserMessageId = String(newTop.id);
            }
          } else {
            const lastMsg = historyRows[historyRows.length - 1];
            if (lastMsg.role === "user" && lastMsg.content.trim() === userContent) {
              isRetryOfLastMessage = true;
              insertedUserMessageId = String(lastMsg.id);
            }
          }
        }

        if (isRetryOfLastMessage) {
          log.info(
            `STEP2 skipped user insert: identical user message is already the latest (id=${insertedUserMessageId})`
          );
        } else {
          const preGeneratedUserMsgId = randomUUID();
          const { data: insertedUserRow, error: userInsertError } = await supabase
            .from("messages")
            .insert({
              id: preGeneratedUserMsgId,
              chat_id: trimmedChatId,
              role: "user",
              content: userContent || "(Lampiran)",
            })
            .select("id")
            .abortSignal(signal)
            .maybeSingle();

          if (userInsertError) {
            log.error("STEP2 Supabase user message insert error", userInsertError);
            if (isNewlyCreatedChat && effectiveChatId) {
              log.warn(`Rolling back newly created empty chat row id=${effectiveChatId} due to user message insert failure`);
              try {
                await supabase.from("chats").delete().eq("id", effectiveChatId);
              } catch {}
              removeChatOwner(effectiveChatId);
            }
            return sendJson(500, {
              success: false,
              code: "database_error",
              error: `Gagal menyimpan pesan pengguna: ${userInsertError.message}`,
            });
          }
          insertedUserMessageId = insertedUserRow?.id
            ? String(insertedUserRow.id)
            : preGeneratedUserMsgId;
        }
      }
      stageTimings.db_user_msg_ms = Date.now() - tStep2Start;

      // Link uploaded attachments to this chat & message (#1, #10)
      if (!isGuestMode && rawAttachmentIds.length > 0 && insertedUserMessageId) {
        const { error: linkErr } = await supabase
          .from("message_attachments")
          .update({
            chat_id: trimmedChatId,
            message_id: insertedUserMessageId,
          })
          .in("id", rawAttachmentIds)
          .eq("user_id", user.id);

        if (linkErr) {
          log.warn(`Failed to link attachments to message ${insertedUserMessageId}: ${linkErr.message}`);
        }
      }

      // Update chat title non-blockingly if existing chat still had "New Chat" (#7)
      if (!isGuestMode && existingChat && needsTitleUpdate) {
        chatTitle = hasContent ? makeChatTitle(userContent) : "Analisis Dokumen / Gambar";
        void supabase
          .from("chats")
          .update({ title: chatTitle })
          .eq("id", trimmedChatId)
          .then(({ error }) => {
            if (error) {
              log.warn(`STEP2 background title update warning: ${error.message}`);
            }
          });
      }

      // Prepare attachments for Gemini prompt (including regenerate support) (#12, #13)
      let latestAttachmentParts: Array<{ mimeType: string; data: string }> = [];
      let effectiveAttachmentIds = rawAttachmentIds;

      if (regenerate && effectiveAttachmentIds.length === 0 && historyRows.length > 0) {
        const lastUserRow = [...historyRows].reverse().find((r) => r.role === "user");
        if (lastUserRow && lastUserRow.id) {
          const { data: regenAtts } = await supabase
            .from("message_attachments")
            .select("id")
            .eq("message_id", lastUserRow.id);
          if (regenAtts && regenAtts.length > 0) {
            effectiveAttachmentIds = regenAtts.map((r) => r.id);
          }
        }
      }

      if (effectiveAttachmentIds.length > 0) {
        const { data: attachmentRows, error: attSelectError } = await supabase
          .from("message_attachments")
          .select("id, storage_path, original_name, mime_type, size_bytes")
          .in("id", effectiveAttachmentIds)
          .eq("user_id", user.id);

        if (attSelectError) {
          log.error("Failed to fetch attachment rows:", attSelectError);
        } else if (attachmentRows && attachmentRows.length > 0) {
          const totalSize = attachmentRows.reduce((sum, a) => sum + (a.size_bytes || 0), 0);
          if (totalSize > MAX_TOTAL_ATTACHMENT_SIZE_BYTES) {
            return sendJson(400, {
              success: false,
              code: "total_attachment_too_large",
              error: `Total ukuran lampiran (${(totalSize / (1024 * 1024)).toFixed(1)} MB) melebihi batas 15 MB.`,
            });
          }

          // Download attachments in parallel via Promise.all
          latestAttachmentParts = await Promise.all(
            attachmentRows.map(async (att) => {
              const { data: blob, error: downloadError } = await supabase.storage
                .from("attachments")
                .download(att.storage_path);

              if (downloadError || !blob) {
                log.error(`Failed to download attachment ${att.id}:`, downloadError);
                throw new Error(`Gagal mengunduh lampiran "${att.original_name}" dari penyimpanan.`);
              }

              const arrayBuffer = await blob.arrayBuffer();
              return {
                mimeType: att.mime_type,
                data: Buffer.from(arrayBuffer).toString("base64"),
              };
            })
          );
        }
      }

      // Build normalized multi-turn Gemini contents (merges consecutive user messages) (#6, #12)
      // Context Control: if useHistory === false, send ONLY the latest user message (clean conversation mode).
      // Otherwise, when history > 10 messages and contextSummary is available, pass summary + latest 8 messages.
      const effectiveSummaryForTrimming = cleanContextSummary || cleanCheckpoint?.summary;
      const effectiveHistoryRows = !resolvedContextControl.useHistory
        ? []
        : historyRows.length > 10 && effectiveSummaryForTrimming
        ? historyRows.slice(-8)
        : historyRows;
      const promptText = userContent || "Analisis dan jelaskan isi berkas yang dilampirkan oleh pengguna.";
      const geminiContents = buildNormalizedGeminiContents(effectiveHistoryRows, promptText, latestAttachmentParts);

      // Step 3: Route model chain BEFORE AI execution via `selectModel()` & generate response with pre-assigned UUID
      const routedModel = selectModel({
        agentId: agentProfile.id,
        thinkingMode,
        intent: detectedIntent,
        language,
        messageLength: rawMessageText.length,
      });
      const preGeneratedAiMsgId = randomUUID();
      let aiResponseText = "";
      let streamedTextSoFar = "";
      let modelUsed: string = routedModel.selectedModel;

      // Check for Direct, Follow-up Revision, or Manual Media Generation Intent via Unified Multilingual Media Router
      const hasAttachment = latestAttachmentParts.length > 0 || effectiveAttachmentIds.length > 0;
      const explicitMediaMode = (req.body as any)?.media_mode;
      const forcedMediaType: "image" | "video" | undefined =
        explicitMediaMode === "image" || explicitMediaMode === "video"
          ? explicitMediaMode
          : undefined;

      // Resolve prior media context for follow-up/revision requests (when history context is enabled)
      const rawBodyMediaCtx =
        resolvedContextControl.useHistory &&
        (req.body as any)?.lastMediaContext &&
        typeof (req.body as any).lastMediaContext === "object"
          ? (req.body as any).lastMediaContext
          : null;

      const clientPriorMediaCtx =
        rawBodyMediaCtx &&
        (rawBodyMediaCtx.lastMediaType === "image" || rawBodyMediaCtx.lastMediaType === "video") &&
        typeof rawBodyMediaCtx.lastMediaPrompt === "string" &&
        rawBodyMediaCtx.lastMediaPrompt.trim()
          ? {
              lastMediaType: rawBodyMediaCtx.lastMediaType as "image" | "video",
              lastMediaPrompt: rawBodyMediaCtx.lastMediaPrompt.trim().slice(0, 900),
              detectedLanguage:
                typeof rawBodyMediaCtx.detectedLanguage === "string"
                  ? rawBodyMediaCtx.detectedLanguage.trim().slice(0, 24)
                  : "auto",
              lastMediaUrl:
                typeof rawBodyMediaCtx.lastMediaUrl === "string"
                  ? rawBodyMediaCtx.lastMediaUrl.trim().slice(0, 1200)
                  : undefined,
            }
          : null;

      const memoryPriorMediaCtx = resolvedContextControl.useHistory
        ? chatMediaContextMap.get(trimmedChatId) || null
        : null;

      const historyFallbackMediaCtx =
        resolvedContextControl.useHistory && !clientPriorMediaCtx && !memoryPriorMediaCtx
          ? extractMediaContextFromHistoryRows(effectiveHistoryRows)
          : null;

      const priorMediaCtx = clientPriorMediaCtx || memoryPriorMediaCtx || historyFallbackMediaCtx;

      const rawRecentMediaTurns = Array.isArray((req.body as any)?.recentMediaTurns)
        ? ((req.body as any).recentMediaTurns as any[])
        : null;

      const recentMediaTurns: MediaRouterHistoryTurn[] = !resolvedContextControl.useHistory
        ? []
        : rawRecentMediaTurns && rawRecentMediaTurns.length > 0
        ? rawRecentMediaTurns
            .slice(-6)
            .map((t: any): MediaRouterHistoryTurn => ({
              role: t?.role === "user" ? "user" : "ai",
              content: typeof t?.content === "string" ? t.content.slice(0, 800) : "",
              ...(t?.mediaType === "image" || t?.mediaType === "video"
                ? { mediaType: t.mediaType }
                : {}),
              ...(typeof t?.mediaPrompt === "string" && t.mediaPrompt.trim()
                ? { mediaPrompt: t.mediaPrompt.trim().slice(0, 600) }
                : {}),
              ...(typeof t?.detectedLanguage === "string" && t.detectedLanguage.trim()
                ? { detectedLanguage: t.detectedLanguage.trim().slice(0, 24) }
                : {}),
            }))
            .filter((t) => Boolean(t.content.trim()))
        : effectiveHistoryRows.slice(-6).map((r) => ({
            role: r.role === "user" ? "user" : "ai",
            content: (r.content || "").slice(0, 800),
          }));

      let mediaPromptClean: string | undefined;
      let mediaRevisedPrompt: string | undefined;
      let mediaDetectedLanguage: string | undefined;
      let mediaAssistantReply: string | undefined;
      let mediaVideoJobId: string | undefined;
      let mediaImageUrl: string | undefined;
      let mediaVideoUrl: string | undefined;
      let mediaAspectRatio: string | undefined;
      let mediaResultType: "image" | "video" | undefined;
      let mediaResultTitle: string | undefined;
      let finalAiMessageId: string = preGeneratedAiMsgId;
      let aiMessagePersistedEarly = false;

      const persistAiMessageBeforeMediaEmit = async (contentToSave: string): Promise<boolean> => {
        if (isGuestMode || aiMessagePersistedEarly) {
          return true;
        }
        const tStep4Early = Date.now();
        const { id: insertedMessageId, error: aiInsertError } = await insertAiMessageRow(
          trimmedChatId,
          contentToSave,
          agentProfile,
          preGeneratedAiMsgId
        );
        stageTimings.db_ai_msg_ms = Date.now() - tStep4Early;
        if (aiInsertError) {
          const isFkChatDeleted =
            String(aiInsertError.code) === "23503" ||
            String(aiInsertError.message || "").toLowerCase().includes("foreign key");
          if (signal.aborted || isFkChatDeleted) {
            log.info(`Chat ${trimmedChatId} deleted during media stream; skipping AI message insert cleanly`);
            stopHeartbeat();
            if (sseStarted && !res.writableEnded) {
              res.end();
            }
            return false;
          }
          log.error("Early Supabase AI media message insert error", aiInsertError);
          sendJson(500, {
            success: false,
            code: "database_error",
            error: `Gagal menyimpan balasan AI: ${aiInsertError.message}`,
          });
          return false;
        }
        finalAiMessageId = insertedMessageId || preGeneratedAiMsgId;
        aiMessagePersistedEarly = true;
        touchChatUpdatedAt(trimmedChatId);
        return true;
      };

      const ensureSseStreamStarted = () => {
        if (sseStarted || res.headersSent) return;
        sseStarted = true;
        req.socket?.setNoDelay?.(true);
        res.socket?.setNoDelay?.(true);
        res.status(200);
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-Accel-Buffering", "no");
        res.setHeader("Content-Encoding", "identity");
        res.flushHeaders?.();
        // Send a 2 KB SSE comment preamble so reverse proxies (Cloudflare / Nginx / Render / mobile carriers)
        // immediately flush their initial response buffer instead of holding short streams until res.end().
        res.write(`: ${" ".repeat(2048)}\n\n`);
        flushSseSocket();
        writeSseEvent({
          type: "meta",
          user_message_id: insertedUserMessageId,
          ai_message_id: preGeneratedAiMsgId,
          message_id: preGeneratedAiMsgId,
          agent_id: agentProfile.id,
          agent_name: agentProfile.label,
          chat: { id: trimmedChatId, title: chatTitle },
        });
        startHeartbeat();
      };

      const deterministicIntent =
        userContent && !hasAttachment && !req.body?.voice_mode
          ? resolveRequestIntent(userContent)
          : "text";

      const shouldRouteMedia = Boolean(
        userContent &&
          (deterministicIntent !== "text" ||
            shouldInvokeMultilingualMediaRouter({
              userMessage: userContent,
              recentMessages: recentMediaTurns,
              lastMediaPrompt: priorMediaCtx?.lastMediaPrompt,
              lastMediaType: priorMediaCtx?.lastMediaType,
              forcedMediaType,
              hasAttachment: hasAttachment || Boolean(req.body?.voice_mode),
              signal,
            }))
      );

      let routedMediaDecision: Awaited<ReturnType<typeof runUnifiedMultilingualMediaRouter>> | null =
        null;
      if (shouldRouteMedia) {
        resetWatchdog(REQUEST_WATCHDOG_MS);
        routedMediaDecision = await runUnifiedMultilingualMediaRouter({
          userMessage: userContent,
          recentMessages: recentMediaTurns,
          lastMediaPrompt: priorMediaCtx?.lastMediaPrompt,
          lastMediaType: priorMediaCtx?.lastMediaType,
          forcedMediaType,
          hasAttachment: hasAttachment || Boolean(req.body?.voice_mode),
          signal,
        });
      }

      // Deterministic guardrail (anti salah kamar):
      // Infographics MUST ALWAYS go to `generate_infographic` and NEVER to Cloudflare FLUX (`generate_image`).
      const routerPromptIndicatesInfographic =
        routedMediaDecision?.mediaType === "image" &&
        (INFOGRAPHIC_INTENT_REGEX.test(routedMediaDecision.mediaPrompt || "") ||
          INFOGRAPHIC_INTENT_REGEX.test(routedMediaDecision.mediaTitle || ""));
      if ((deterministicIntent === "infographic" || routerPromptIndicatesInfographic) && userContent) {
        const detectedLang =
          routedMediaDecision?.detectedLanguage || detectHeuristicLanguageCode(userContent);
        const cleanTitle =
          routedMediaDecision?.mediaTitle?.trim() ||
          userContent
            .replace(/^(hai|halo|tolong|mohon|bisa|coba|buatkan|buatin|bikinin|aku|saya|dong|ya|yuk|infografis|infographic|tentang|mengenai|soal)\s+/gi, "")
            .trim()
            .slice(0, 55) ||
          "Infografis";
        routedMediaDecision = {
          detectedLanguage: detectedLang,
          mediaType: "infographic",
          needsClarification: false,
          mediaTitle: cleanTitle,
          mediaPrompt: routedMediaDecision?.mediaPrompt?.trim() || userContent,
          searchKeywords: routedMediaDecision?.searchKeywords || cleanTitle,
          assistantReply:
            routedMediaDecision?.assistantReply?.trim() ||
            buildLocalizedMediaFallbackReply(detectedLang, "infographic", "ok"),
          infographicLayout: routedMediaDecision?.infographicLayout || "vertical",
        };
      } else if (
        deterministicIntent === "text" &&
        !forcedMediaType &&
        !priorMediaCtx &&
        routedMediaDecision &&
        routedMediaDecision.mediaType !== "none"
      ) {
        // Explicit text/table/script/code prompts must stay text
        if (
          /\b(tabel|naskah|artikel|kode|script|skrip|html|svg\s+code|mermaid|react|terjemahkan|translate)\b/i.test(
            userContent
          )
        ) {
          routedMediaDecision = { ...routedMediaDecision, mediaType: "none" };
        }
      }

      const isInfographicRequest = routedMediaDecision?.mediaType === "infographic";
      const isImageRequest = !isInfographicRequest && routedMediaDecision?.mediaType === "image";
      const isVideoRequest = !isInfographicRequest && routedMediaDecision?.mediaType === "video";

      // Ensure full MEDIA_TOKEN_COST quota is available when router detects a multilingual or follow-up media request
      if (
        (isImageRequest ||
          isInfographicRequest ||
          (isVideoRequest && canExecuteVideoGeneration(userTier))) &&
        userTier === "user" &&
        !isGuestMode &&
        user.authenticated &&
        preflightQuota
      ) {
        activeQuotaModelKey = "media";
        const mediaQuotaCheck = checkTokenQuotaPreFlight(preflightQuota, {
          modelKey: "media",
          requiredTokens: MEDIA_TOKEN_COST,
        });
        if (!res.headersSent) {
          res.setHeader("X-Axiova-Remaining-Tokens", String(mediaQuotaCheck.remainingTokens));
        }
        if (!mediaQuotaCheck.allowed) {
          return sendQuotaExceededError({
            requiresAuth: false,
            message: USER_TOKEN_QUOTA_EXCEEDED_MESSAGE,
            extra: {
              unit: mediaQuotaCheck.unit,
              plan: mediaQuotaCheck.plan,
              dailyLimit: mediaQuotaCheck.dailyLimit,
              usedTokens: mediaQuotaCheck.usedTokens,
              remainingTokens: mediaQuotaCheck.remainingTokens,
              bonusTokens: mediaQuotaCheck.bonusTokens,
              usagePercent: mediaQuotaCheck.usagePercent,
              promptTokensUsed: mediaQuotaCheck.promptTokensUsed,
              completionTokensUsed: mediaQuotaCheck.completionTokensUsed,
              requiredTokens: mediaQuotaCheck.requiredTokens,
              resetAt: mediaQuotaCheck.resetAt,
            },
          });
        }
      }

      const isMediaClarification = Boolean(
        routedMediaDecision?.mediaType === "none" &&
          routedMediaDecision.needsClarification &&
          routedMediaDecision.assistantReply
      );

      if (isMediaClarification && routedMediaDecision) {
        log.info(
          `STEP3 Media Router: subjectless media request -> returning clarifying question (lang=${routedMediaDecision.detectedLanguage})`
        );
        aiResponseText = routedMediaDecision.assistantReply;
        mediaDetectedLanguage = routedMediaDecision.detectedLanguage;
        if (wantsStream) {
          ensureSseStreamStarted();
          streamedTextSoFar = aiResponseText;
          writeSseEvent({
            type: "chunk",
            text: aiResponseText,
            detectedLanguage: mediaDetectedLanguage,
            ai_message_id: preGeneratedAiMsgId,
          });
        }
      } else {
        const executeChatImageGeneration = async (params: {
          cleanPrompt: string;
          aspectRatio?: string;
          mediaTitle?: string;
          detectedLang?: string;
          assistantReply?: string;
        }): Promise<boolean> => {
          const lang = params.detectedLang || "id";
          const imgQuotaCheck = checkDailyMediaCountQuota({
            tier: userTier,
            userId: user.id,
            clientIp,
            guestSessionId: user.guestSessionId || user.id,
            mediaType: "image",
          });
          if (!imgQuotaCheck.allowed) {
            sendQuotaExceededError({
              requiresAuth: imgQuotaCheck.requiresAuth,
              message: imgQuotaCheck.message || GUEST_QUOTA_EXCEEDED_MESSAGE,
            });
            return false;
          }

          const resolvedRatio = normalizeImageAspectRatio(params.aspectRatio, params.cleanPrompt);
          const activeImgModel = getActiveImageModelName();
          log.info(
            `STEP3 IMAGE generation (tier=${userTier}, lang=${lang}, model=${activeImgModel}, ratio=${resolvedRatio}) title="${
              params.mediaTitle || ""
            }" prompt="${params.cleanPrompt.slice(0, 70)}..."`
          );
          modelUsed = activeImgModel;

          if (wantsStream) {
            ensureSseStreamStarted();
            writeSseEvent({
              type: "media_status",
              mediaType: "image",
              status: "generating",
              aspectRatio: resolvedRatio,
              prompt: params.cleanPrompt,
              stage: "Merender visual beresolusi tinggi...",
              text: "Merender visual beresolusi tinggi...",
            });
          }

          resetWatchdog(REQUEST_WATCHDOG_MS);
          try {
            const imgOut = await generateActiveImage(params.cleanPrompt, resolvedRatio, {
              signal,
            });
            recordDailyMediaCountUsage({
              tier: userTier,
              userId: user.id,
              clientIp,
              guestSessionId: user.guestSessionId || user.id,
              mediaType: "image",
            });

            mediaPromptClean = params.cleanPrompt;
            mediaRevisedPrompt = params.cleanPrompt;
            mediaDetectedLanguage = lang;
            mediaAssistantReply =
              params.assistantReply || buildLocalizedMediaFallbackReply(lang, "image", "ok");
            mediaImageUrl = imgOut.url;
            mediaAspectRatio = imgOut.aspectRatio;
            mediaResultType = "image";

            const cleanedSubj =
              (params.mediaTitle || "Visual")
                .replace(/[\r\n\[\]]+/g, " ")
                .trim()
                .slice(0, 80) || "Visual";
            mediaResultTitle = cleanedSubj;

            aiResponseText = `${mediaAssistantReply}\n\n![${cleanedSubj}](${imgOut.url})`;

            chatMediaContextMap.set(trimmedChatId, {
              lastMediaType: "image",
              lastMediaPrompt: mediaPromptClean,
              detectedLanguage: mediaDetectedLanguage,
              lastMediaUrl: imgOut.url.startsWith("data:") ? undefined : imgOut.url,
              messageId: preGeneratedAiMsgId,
              updatedAt: Date.now(),
            });

            // Persist to Supabase BEFORE emitting SSE `media` event
            const savedOk = await persistAiMessageBeforeMediaEmit(aiResponseText);
            if (!savedOk) return false;

            if (wantsStream) {
              writeSseEvent({
                type: "media",
                mediaType: "image",
                url: imgOut.url,
                imageUrl: imgOut.url,
                prompt: mediaPromptClean,
                aspectRatio: imgOut.aspectRatio,
                mediaTitle: cleanedSubj,
                mediaPrompt: mediaPromptClean,
                revisedPrompt: mediaRevisedPrompt,
                detectedLanguage: mediaDetectedLanguage,
                assistantReply: mediaAssistantReply,
                ai_message_id: finalAiMessageId,
                message_id: finalAiMessageId,
              });
              writeSseEvent({
                type: "chunk",
                text: imgOut.url.startsWith("data:") ? mediaAssistantReply : aiResponseText,
                imageUrl: imgOut.url,
                aspectRatio: imgOut.aspectRatio,
                mediaType: "image",
                mediaTitle: cleanedSubj,
                mediaPrompt: mediaPromptClean,
                revisedPrompt: mediaRevisedPrompt,
                detectedLanguage: mediaDetectedLanguage,
                assistantReply: mediaAssistantReply,
                ai_message_id: finalAiMessageId,
              });
            }
            return true;
          } catch (mediaErr: any) {
            const classified = classifyAndLogGeminiMediaError(
              mediaErr,
              "image",
              activeImgModel
            );
            log.error("STEP3 IMAGE generation failed", classified.debugReason);
            sendJson(classified.httpStatus, {
              success: false,
              code: classified.code,
              error: classified.userMessage,
              ...(!IS_PRODUCTION ? { debugReason: classified.debugReason } : {}),
            });
            return false;
          }
        };

        const executeChatVideoGeneration = async (params: {
          cleanPrompt: string;
          aspectRatio?: string;
          durationSeconds?: number;
          mediaTitle?: string;
          detectedLang?: string;
          assistantReply?: string;
        }): Promise<boolean> => {
          const lang = params.detectedLang || "id";

          if (!canExecuteVideoGeneration(userTier)) {
            log.info(
              `STEP3 Video generation disabled for tier=${userTier} (VIDEO_GENERATION_ENABLED !== true); returning friendly notice`
            );
            activeQuotaModelKey = resolveQuotaModelKey({
              agentId: agentProfile.id,
              engineMode: (req.body as any)?.engine_mode,
              isMedia: false,
            });
            aiResponseText = VIDEO_DISABLED_USER_MESSAGE;
            mediaDetectedLanguage = lang;
            if (wantsStream) {
              ensureSseStreamStarted();
              streamedTextSoFar = aiResponseText;
              writeSseEvent({
                type: "chunk",
                text: aiResponseText,
                detectedLanguage: mediaDetectedLanguage,
                ai_message_id: preGeneratedAiMsgId,
              });
            }
            return true;
          }

          const vidQuotaCheck = checkDailyMediaCountQuota({
            tier: userTier,
            userId: user.id,
            clientIp,
            guestSessionId: user.guestSessionId || user.id,
            mediaType: "video",
          });
          if (!vidQuotaCheck.allowed) {
            sendQuotaExceededError({
              requiresAuth: vidQuotaCheck.requiresAuth,
              message: vidQuotaCheck.message || GUEST_QUOTA_EXCEEDED_MESSAGE,
            });
            return false;
          }

          const resolvedRatio = normalizeVideoAspectRatio(params.aspectRatio, params.cleanPrompt);
          const activeVideoProvider = resolveActiveVideoProvider();
          const activeVideoModel = getActiveVideoModelName();
          // Dynamic duration: Function Calling arg first, then regex on the user's message, clamped to 5–60s
          const requestedDurationSeconds = extractRequestedDuration(
            userContent,
            params.durationSeconds
          );
          log.info(
            `STEP3 VIDEO generation (provider=${activeVideoProvider}, tier=${userTier}, lang=${lang}, model=${activeVideoModel}, ratio=${resolvedRatio}, duration=${requestedDurationSeconds}s) prompt="${params.cleanPrompt.slice(
              0,
              70
            )}..."`
          );
          modelUsed = activeVideoModel;
          mediaVideoJobId = preGeneratedAiMsgId;

          if (wantsStream) {
            ensureSseStreamStarted();
            writeSseEvent({
              type: "media_status",
              mediaType: "video",
              status: "generating",
              progress: 10,
              stage: "Memulai perenderan adegan video...",
              text: "Memulai perenderan adegan video...",
              aspectRatio: resolvedRatio,
              prompt: params.cleanPrompt,
            });
          }

          // Allow up to 3.5 minutes watchdog headroom for video rendering, with SSE keep-alive heartbeat
          resetWatchdog(210_000);
          let videoHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
          const clearVideoHeartbeat = () => {
            if (videoHeartbeatTimer !== null) {
              clearInterval(videoHeartbeatTimer);
              videoHeartbeatTimer = null;
            }
          };
          if (wantsStream) {
            videoHeartbeatTimer = setInterval(() => {
              if (res.writableEnded || clientDisconnected || signal.aborted) {
                clearVideoHeartbeat();
                return;
              }
              try {
                res.write(": video-render-heartbeat\n\n");
                flushSseSocket();
              } catch {
                clearVideoHeartbeat();
              }
            }, 5_000);
          }
          req.once("close", clearVideoHeartbeat);

          try {
            const videoOut = await generateActiveVideo(
              params.cleanPrompt,
              resolvedRatio,
              (progressInfo) => {
                resetWatchdog(STREAM_WATCHDOG_EXTENSION_MS);
                if (wantsStream && sseStarted && !res.writableEnded && !clientDisconnected) {
                  try {
                    res.write(": video-progress-heartbeat\n\n");
                    flushSseSocket();
                  } catch {}
                  writeSseEvent({
                    type: "media_status",
                    mediaType: "video",
                    status: "generating",
                    progress: progressInfo.percent,
                    stage: progressInfo.message,
                    text: progressInfo.message,
                    aspectRatio: resolvedRatio,
                    prompt: params.cleanPrompt,
                  });
                }
              },
              { signal, durationSeconds: requestedDurationSeconds }
            );

            clearVideoHeartbeat();

            recordDailyMediaCountUsage({
              tier: userTier,
              userId: user.id,
              clientIp,
              guestSessionId: user.guestSessionId || user.id,
              mediaType: "video",
            });

            const videoUrl = resolvePublicBackendMediaUrl(req, videoOut.url.trim());
            mediaPromptClean = params.cleanPrompt;
            mediaRevisedPrompt = params.cleanPrompt;
            mediaDetectedLanguage = lang;
            mediaVideoUrl = videoUrl;
            mediaAspectRatio = videoOut.aspectRatio;
            mediaResultType = "video";

            const cleanedSubj =
              (params.mediaTitle || "Video")
                .replace(/[\r\n\[\]]+/g, " ")
                .trim()
                .slice(0, 80) || "Video";
            mediaResultTitle = cleanedSubj;
            mediaAssistantReply =
              params.assistantReply || buildLocalizedMediaFallbackReply(lang, "video", "ok");
            // Veo renders a single 5–8s clip: never claim a longer duration than the active model can deliver
            if (activeVideoProvider === "gemini" && requestedDurationSeconds > 8) {
              const isIndonesian = (lang || "id").toLowerCase().startsWith("id");
              mediaAssistantReply += isIndonesian
                ? "\n\n_Catatan: durasi disesuaikan menjadi maksimal 8 detik sesuai batas model video yang aktif._"
                : "\n\n_Note: the duration was adjusted to a maximum of 8 seconds, the limit of the active video model._";
            }
            aiResponseText = `${mediaAssistantReply}\n\n![video:${cleanedSubj}](${videoUrl})`;

            chatMediaContextMap.set(trimmedChatId, {
              lastMediaType: "video",
              lastMediaPrompt: mediaPromptClean,
              detectedLanguage: mediaDetectedLanguage,
              lastMediaUrl: videoUrl,
              messageId: preGeneratedAiMsgId,
              updatedAt: Date.now(),
            });

            const savedOk = await persistAiMessageBeforeMediaEmit(aiResponseText);
            if (!savedOk) return false;

            if (wantsStream) {
              writeSseEvent({
                type: "media",
                mediaType: "video",
                url: videoUrl,
                videoUrl,
                jobId: mediaVideoJobId,
                prompt: mediaPromptClean,
                aspectRatio: videoOut.aspectRatio,
                mediaTitle: cleanedSubj,
                mediaPrompt: mediaPromptClean,
                revisedPrompt: mediaRevisedPrompt,
                detectedLanguage: mediaDetectedLanguage,
                assistantReply: mediaAssistantReply,
                ai_message_id: finalAiMessageId,
                message_id: finalAiMessageId,
              });
              writeSseEvent({
                type: "chunk",
                text: aiResponseText,
                videoUrl,
                aspectRatio: videoOut.aspectRatio,
                jobId: mediaVideoJobId,
                mediaType: "video",
                mediaTitle: cleanedSubj,
                mediaPrompt: mediaPromptClean,
                revisedPrompt: mediaRevisedPrompt,
                detectedLanguage: mediaDetectedLanguage,
                assistantReply: mediaAssistantReply,
                ai_message_id: finalAiMessageId,
              });
            }
            return true;
          } catch (mediaErr: any) {
            const classified = classifyAndLogGeminiMediaError(
              mediaErr,
              "video",
              activeVideoModel
            );
            log.error("STEP3 VIDEO generation failed", classified.debugReason);
            sendJson(classified.httpStatus, {
              success: false,
              code: classified.code,
              error: classified.userMessage,
              ...(!IS_PRODUCTION ? { debugReason: classified.debugReason } : {}),
            });
            return false;
          } finally {
            clearVideoHeartbeat();
            req.off("close", clearVideoHeartbeat);
          }
        };

      if (isImageRequest && routedMediaDecision && userContent) {
        const ok = await executeChatImageGeneration({
          cleanPrompt: routedMediaDecision.mediaPrompt,
          mediaTitle: routedMediaDecision.mediaTitle,
          detectedLang: routedMediaDecision.detectedLanguage,
          assistantReply: routedMediaDecision.assistantReply,
        });
        if (!ok) return;
      } else if (isInfographicRequest && routedMediaDecision && userContent) {
        const infLang = routedMediaDecision.detectedLanguage || "id";
        const infTitle = routedMediaDecision.mediaTitle || "Infografis";
        const infTopic = routedMediaDecision.mediaPrompt || userContent;
        // Build conversation context for grounding (last 12k chars of text-only history)
        const infConvContext = historyRows
          .slice(-16)
          .map((r) =>
            (r.content || "")
              .replace(/data:image\/[^;]+;base64,[^\s"']+/g, "[media]")
              .replace(/<svg[\s\S]*?<\/svg>/gi, "[infografis]")
              .replace(/!\[.*?\]\(.*?\)/g, "[media]")
              .trim()
          )
          .filter((t) => t.length > 5)
          .join("\n")
          .slice(-12000);
        const infQuotaCheck = checkDailyMediaCountQuota({
          tier: userTier,
          userId: user.id,
          clientIp,
          guestSessionId: user.guestSessionId || user.id,
          mediaType: "image",
        });
        if (!infQuotaCheck.allowed) {
          sendQuotaExceededError({
            requiresAuth: infQuotaCheck.requiresAuth,
            message: infQuotaCheck.message || GUEST_QUOTA_EXCEEDED_MESSAGE,
          });
          return;
        }
        if (wantsStream) {
          ensureSseStreamStarted();
          writeSseEvent({
            type: "media_status",
            mediaType: "infographic",
            status: "generating",
            prompt: infTitle,
            stage: "Menyusun infografis vektor beresolusi tinggi...",
            text: "Menyusun infografis vektor beresolusi tinggi...",
          });
        }
        resetWatchdog(REQUEST_WATCHDOG_MS);
        try {
          const infoOut = await generateInfographicSvg({
            title: infTitle,
            topic: infTopic,
            language: infLang,
            layout: routedMediaDecision.infographicLayout,
            signal,
            rawUserMessage: userContent,
            conversationContext: infConvContext,
          });
          recordDailyMediaCountUsage({
            tier: userTier,
            userId: user.id,
            clientIp,
            guestSessionId: user.guestSessionId || user.id,
            mediaType: "image",
          });
          modelUsed = infoOut.modelUsed;
          mediaPromptClean = infoOut.topic;
          mediaRevisedPrompt = infoOut.topic;
          mediaDetectedLanguage = infLang;
          mediaImageUrl = infoOut.url;
          mediaAspectRatio = infoOut.aspectRatio;
          mediaResultType = "image";
          mediaResultTitle = infoOut.title;
          mediaAssistantReply =
            routedMediaDecision.assistantReply ||
            buildLocalizedMediaFallbackReply(infLang, "infographic", "ok");
          aiResponseText = `${mediaAssistantReply}\n\n![infographic:${infoOut.title}](${infoOut.url})`;

          const savedOk = await persistAiMessageBeforeMediaEmit(aiResponseText);
          if (!savedOk) return;

          if (wantsStream) {
            writeSseEvent({
              type: "media",
              mediaType: "infographic",
              svg: infoOut.svg,
              url: infoOut.publicUrl || null,
              title: infoOut.title,
              prompt: infoOut.topic,
              layout: infoOut.layout,
              aspectRatio: infoOut.aspectRatio,
              mediaTitle: infoOut.title,
              detectedLanguage: infLang,
              assistantReply: mediaAssistantReply,
              ai_message_id: finalAiMessageId,
              message_id: finalAiMessageId,
            });
            writeSseEvent({
              type: "chunk",
              text: aiResponseText,
              mediaType: "infographic",
              svg: infoOut.svg,
              url: infoOut.publicUrl || infoOut.url,
              title: infoOut.title,
              aspectRatio: infoOut.aspectRatio,
              mediaTitle: infoOut.title,
              detectedLanguage: infLang,
              assistantReply: mediaAssistantReply,
              ai_message_id: finalAiMessageId,
            });
          }
        } catch (infErr: any) {
          const classified = classifyAndLogGeminiMediaError(infErr, "image", getActiveImageModelName());
          logAxiovaFatal({
            feature: "infographic_direct",
            provider: "gemini",
            model: modelUsed,
            status: classified.httpStatus,
            message: classified.debugReason,
          });
          log.error("STEP3 INFOGRAPHIC generation failed", classified.debugReason);
          sendJson(classified.httpStatus, {
            success: false,
            code: classified.code,
            error: classified.userMessage,
            ...(!IS_PRODUCTION ? { debugReason: classified.debugReason } : {}),
          });
          return;
        }
      } else if (isVideoRequest && routedMediaDecision && userContent) {
        const ok = await executeChatVideoGeneration({
          cleanPrompt: routedMediaDecision.mediaPrompt,
          mediaTitle: routedMediaDecision.mediaTitle,
          detectedLang: routedMediaDecision.detectedLanguage,
          assistantReply: routedMediaDecision.assistantReply,
        });
        if (!ok) return;
      } else {
        try {
          const voiceInstruction = req.body?.voice_mode
            ? "MODE PERCAKAPAN SUARA (VOICE MODE — AXIOVA): Nama resmi Anda adalah Axiova. Anda sedang berbicara secara lisan langsung dengan pengguna dalam percakapan suara dua arah. Jawab dengan gaya bahasa lisan yang natural sesuai ATURAN BAHASA dan ATURAN GAYA BICARA (TONE) yang berlaku, hangat, langsung ke inti, dan ringkas (2–4 kalimat per giliran). DILARANG KERAS menggunakan format markdown (seperti *, **, #, `), poin angka/bullet, emotikon berlebihan, blok kode panjang, URL, atau tabel, karena jawaban ini akan langsung disuarakan dengan Text-To-Speech."
            : undefined;
          const priorMediaHint =
            priorMediaCtx && !hasAttachment && !req.body?.voice_mode
              ? `\n\nKONTEKS MEDIA SEBELUMNYA: Jenis="${priorMediaCtx.lastMediaType}", Prompt="${priorMediaCtx.lastMediaPrompt}". Jika pengguna meminta variasi, perubahan gaya, atau perubahan latar dari media ini, panggil tool \`${
                  priorMediaCtx.lastMediaType === "video" ? "generate_video" : "generate_image"
                }\` dengan menggabungkan subjek utama tersebut dan revisi baru pengguna.`
              : "";
          const combinedSystemInstruction = `${
            voiceInstruction
              ? `${dynamicSystemInstruction}\n\n${voiceInstruction}`
              : dynamicSystemInstruction
          }${priorMediaHint}`;
          const chatTools =
            !hasAttachment && !req.body?.voice_mode ? GEMINI_MEDIA_TOOLS : undefined;

          let result;
          if (wantsStream) {
            // Send anti-buffering SSE headers, 2 KB proxy preamble, & meta event immediately (#1)
            ensureSseStreamStarted();

            result = await generateWithFallbackAndRetry(
              geminiContents,
              signal,
              log,
              agentProfile,
              (chunkText) => {
                streamedTextSoFar += chunkText;
                // Extend request watchdog on every streamed chunk so active streams never time out (#5)
                resetWatchdog(STREAM_WATCHDOG_EXTENSION_MS);

                writeSseEvent({ type: "chunk", text: chunkText });
              },
              combinedSystemInstruction,
              {
                customChain: routedModel.modelChain,
                thinkingMode,
                tools: chatTools,
              }
            );
          } else {
            result = await generateWithFallbackAndRetry(
              geminiContents,
              signal,
              log,
              agentProfile,
              undefined,
              combinedSystemInstruction,
              {
                customChain: routedModel.modelChain,
                thinkingMode,
                tools: chatTools,
              }
            );
          }

          // Auto-trigger via Gemini Function Calling (`generate_image`, `generate_infographic`, or `generate_video`)
          if (result.mediaToolCall) {
            // Deterministic anti-misrouting guardrail: if user or tool prompt asks for an infographic/diagram/pathway, NEVER route to FLUX `generate_image`
            const rawToolPromptForCheck =
              typeof result.mediaToolCall.args?.prompt === "string"
                ? result.mediaToolCall.args.prompt
                : "";
            const effectiveToolName =
              result.mediaToolCall.name === "generate_image" &&
              (resolveRequestIntent(userContent) === "infographic" ||
                INFOGRAPHIC_INTENT_REGEX.test(rawToolPromptForCheck))
                ? "generate_infographic"
                : result.mediaToolCall.name;
            const toolArgs = result.mediaToolCall.args || {};
            const toolPrompt =
              typeof toolArgs.prompt === "string" && toolArgs.prompt.trim()
                ? toolArgs.prompt.trim()
                : userContent;
            const rawAspectArg = toolArgs.aspect_ratio ?? toolArgs.aspectRatio;
            const toolAspectRatio =
              typeof rawAspectArg === "string" && rawAspectArg.trim()
                ? rawAspectArg.trim()
                : undefined;
            const rawDurationArg = toolArgs.duration_seconds ?? toolArgs.durationSeconds;
            const toolDurationSeconds =
              typeof rawDurationArg === "number" && Number.isFinite(rawDurationArg)
                ? rawDurationArg
                : undefined;
            const toolTitle =
              typeof toolArgs.mediaTitle === "string" ? toolArgs.mediaTitle.trim() : undefined;
            const toolReply =
              typeof toolArgs.assistantReply === "string"
                ? toolArgs.assistantReply.trim()
                : result.text.trim() || undefined;

            const willRunMedia =
              effectiveToolName === "generate_image" ||
              effectiveToolName === "generate_infographic" ||
              (effectiveToolName === "generate_video" &&
                canExecuteVideoGeneration(userTier));

            if (willRunMedia && userTier === "user" && !isGuestMode && user.authenticated && preflightQuota) {
              activeQuotaModelKey = "media";
              const fnQuotaCheck = checkTokenQuotaPreFlight(preflightQuota, {
                modelKey: "media",
                requiredTokens: MEDIA_TOKEN_COST,
              });
              if (!fnQuotaCheck.allowed) {
                sendQuotaExceededError({
                  requiresAuth: false,
                  message: USER_TOKEN_QUOTA_EXCEEDED_MESSAGE,
                });
                return;
              }
            }

            if (effectiveToolName === "generate_image") {
              const ok = await executeChatImageGeneration({
                cleanPrompt: toolPrompt,
                aspectRatio: toolAspectRatio,
                mediaTitle: toolTitle,
                detectedLang: language === "auto" ? "id" : language,
                assistantReply: toolReply,
              });
              if (!ok) return;
            } else if (effectiveToolName === "generate_infographic") {
              const infTitle =
                (typeof toolArgs.title === "string" && toolArgs.title.trim()) ||
                toolTitle ||
                "Infografis";
              const infTopic =
                (typeof toolArgs.topic === "string" && toolArgs.topic.trim()) ||
                toolPrompt ||
                userContent;
              const infLang =
                (typeof toolArgs.language === "string" && toolArgs.language.trim()) ||
                (language === "auto" ? "id" : language);
              const infLayout =
                typeof toolArgs.layout === "string" ? toolArgs.layout.trim() : undefined;
              // Build conversation context for grounding (last 12k chars of text-only history)
              const infConvContextFn = historyRows
                .slice(-16)
                .map((r) =>
                  (r.content || "")
                    .replace(/data:image\/[^;]+;base64,[^\s"']+/g, "[media]")
                    .replace(/<svg[\s\S]*?<\/svg>/gi, "[infografis]")
                    .replace(/!\[.*?\]\(.*?\)/g, "[media]")
                    .trim()
                )
                .filter((t) => t.length > 5)
                .join("\n")
                .slice(-12000);

              const infQuotaCheck = checkDailyMediaCountQuota({
                tier: userTier,
                userId: user.id,
                clientIp,
                guestSessionId: user.guestSessionId || user.id,
                mediaType: "image",
              });
              if (!infQuotaCheck.allowed) {
                sendQuotaExceededError({
                  requiresAuth: infQuotaCheck.requiresAuth,
                  message: infQuotaCheck.message || GUEST_QUOTA_EXCEEDED_MESSAGE,
                });
                return;
              }
              if (wantsStream) {
                ensureSseStreamStarted();
                writeSseEvent({
                  type: "media_status",
                  mediaType: "infographic",
                  status: "generating",
                  prompt: infTitle,
                  stage: "Menyusun infografis vektor beresolusi tinggi...",
                  text: "Menyusun infografis vektor beresolusi tinggi...",
                });
              }
              resetWatchdog(REQUEST_WATCHDOG_MS);
              try {
                const infoOut = await generateInfographicSvg({
                  title: infTitle,
                  topic: infTopic,
                  language: infLang,
                  layout: infLayout,
                  signal,
                  rawUserMessage: userContent,
                  conversationContext: infConvContextFn,
                });
                recordDailyMediaCountUsage({
                  tier: userTier,
                  userId: user.id,
                  clientIp,
                  guestSessionId: user.guestSessionId || user.id,
                  mediaType: "image",
                });
                modelUsed = infoOut.modelUsed;
                mediaPromptClean = infoOut.topic;
                mediaRevisedPrompt = infoOut.topic;
                mediaDetectedLanguage = infLang;
                mediaImageUrl = infoOut.url;
                mediaAspectRatio = infoOut.aspectRatio;
                mediaResultType = "image";
                mediaResultTitle = infoOut.title;
                mediaAssistantReply =
                  toolReply || buildLocalizedMediaFallbackReply(infLang, "infographic", "ok");
                aiResponseText = `${mediaAssistantReply}\n\n![infographic:${infoOut.title}](${infoOut.url})`;

                const savedOk = await persistAiMessageBeforeMediaEmit(aiResponseText);
                if (!savedOk) return;

                if (wantsStream) {
                  writeSseEvent({
                    type: "media",
                    mediaType: "infographic",
                    svg: infoOut.svg,
                    url: infoOut.publicUrl || null,
                    title: infoOut.title,
                    prompt: infoOut.topic,
                    layout: infoOut.layout,
                    aspectRatio: infoOut.aspectRatio,
                    mediaTitle: infoOut.title,
                    detectedLanguage: infLang,
                    assistantReply: mediaAssistantReply,
                    ai_message_id: finalAiMessageId,
                    message_id: finalAiMessageId,
                  });
                  writeSseEvent({
                    type: "chunk",
                    text: aiResponseText,
                    mediaType: "infographic",
                    svg: infoOut.svg,
                    url: infoOut.publicUrl || infoOut.url,
                    title: infoOut.title,
                    aspectRatio: infoOut.aspectRatio,
                    mediaTitle: infoOut.title,
                    detectedLanguage: infLang,
                    assistantReply: mediaAssistantReply,
                    ai_message_id: finalAiMessageId,
                  });
                }
              } catch (infErr: any) {
                const classified = classifyAndLogGeminiMediaError(
                  infErr,
                  "image",
                  getActiveImageModelName()
                );
                logAxiovaFatal({
                  feature: "infographic_tool",
                  provider: "gemini",
                  model: modelUsed,
                  status: classified.httpStatus,
                  message: classified.debugReason,
                });
                log.error("STEP3 INFOGRAPHIC tool generation failed", classified.debugReason);
                sendJson(classified.httpStatus, {
                  success: false,
                  code: classified.code,
                  error: classified.userMessage,
                  ...(!IS_PRODUCTION ? { debugReason: classified.debugReason } : {}),
                });
                return;
              }
            } else if (effectiveToolName === "generate_video") {
              const ok = await executeChatVideoGeneration({
                cleanPrompt: toolPrompt,
                aspectRatio: toolAspectRatio,
                durationSeconds: toolDurationSeconds,
                mediaTitle: toolTitle,
                detectedLang: language === "auto" ? "id" : language,
                assistantReply: toolReply,
              });
              if (!ok) return;
            }
          } else {
            aiResponseText = result.text;
            modelUsed = result.modelUsed;
            aiMeasuredTokenUsage = result.usage;
          }

          stageTimings.ai_model_used = modelUsed;
          stageTimings.ai_fallback_count = result.fallbackCount;
          stageTimings.ai_fallback_overhead_ms = result.fallbackOverheadMs;
          stageTimings.ai_first_chunk_ms = result.firstChunkMs;
          stageTimings.ai_stream_ms = result.streamMs;
          stageTimings.ai_total_ms = result.totalAiMs;
          stageTimings.ai_attempts = result.attempts;
        } catch (aiError: any) {
          console.error("[SSE_ERROR]", aiError);
          const partial = (
            (aiError instanceof AiGenerationError ? aiError.partialText : "") || streamedTextSoFar
          ).trim();

          // Fair fallback token accounting when stream is aborted/interrupted after emitting partial text (never deduct Super Admin)
          if (userTier === "user" && user.authenticated && !isGuestMode && partial.length > 0) {
            const partialInputChars =
              dynamicSystemInstruction.length +
              userContent.length +
              effectiveHistoryRows.reduce((acc, r) => acc + (r.content ? r.content.length : 0), 0);
            recordTokenUsage(user.id, {
              modelKey: activeQuotaModelKey,
              promptTokens: Math.max(1, estimateTokenCountFromChars(partialInputChars)),
              completionTokens: Math.max(1, estimateTokenCountFromChars(partial.length)),
              source: "estimated",
              preflight: preflightQuota,
            });
          } else if (userTier === "guest" && partial.length > 0) {
            const partialInputChars =
              dynamicSystemInstruction.length +
              userContent.length +
              effectiveHistoryRows.reduce((acc, r) => acc + (r.content ? r.content.length : 0), 0);
            const pEst = Math.max(1, estimateTokenCountFromChars(partialInputChars));
            const cEst = Math.max(1, estimateTokenCountFromChars(partial.length));
            recordGuestTokenUsage({
              clientIp,
              guestSessionId: user.guestSessionId || user.id,
              promptTokens: pEst,
              completionTokens: cEst,
              totalTokens: pEst + cEst,
            });
          }

          // #6 & #8: Keep user + AI messages consistent on stream failure or user stop:
          // - If partial text was generated OR client explicitly stopped generation, save the AI message
          //   with `preGeneratedAiMsgId` and `_[Respons dihentikan]_` so immediate UI and reload match 100%.
          if ((partial.length > 0 || clientDisconnected) && !isGuestMode && !aiMessagePersistedEarly) {
            let savedPartial: string;
            if (clientDisconnected) {
              savedPartial =
                partial.length > 0
                  ? partial.includes("[Respons dihentikan]")
                    ? partial
                    : `${partial}\n\n_[Respons dihentikan]_`
                  : "_[Respons dihentikan]_";
            } else {
              savedPartial = partial.endsWith("_")
                ? partial
                : `${partial}\n\n_[Respons terhenti karena gangguan koneksi]_`;
            }
            const { id: partialMsgId } = await insertAiMessageRow(
              trimmedChatId,
              savedPartial,
              agentProfile,
              preGeneratedAiMsgId
            );
            log.info(
              `STEP3 saved partial/stopped AI response (${savedPartial.length} chars, id=${
                partialMsgId || preGeneratedAiMsgId
              }) after stream interruption`
            );
          }

          if (aiError instanceof AiGenerationError) {
            log.error(
              `STEP3 Gemini failed (${aiError.kind}, status=${aiError.httpStatus}): ${aiError.message}${
                aiError.debugReason ? ` [cause: ${aiError.debugReason}]` : ""
              }`
            );
            return sendJson(aiError.httpStatus, {
              success: false,
              code: aiError.kind,
              error: aiError.message,
              ...(!IS_PRODUCTION && aiError.debugReason
                ? { debugReason: aiError.debugReason }
                : {}),
            });
          }
          throw aiError;
        }
        }
      }

      // Step 4: Insert generated AI response into Supabase 'messages' table using `preGeneratedAiMsgId` (#4)
      if (!isGuestMode && !aiMessagePersistedEarly) {
        log.info("STEP4 insert AI message");
        const tStep4Start = Date.now();
        const { id: insertedMessageId, error: aiInsertError } = await insertAiMessageRow(
          trimmedChatId,
          aiResponseText,
          agentProfile,
          preGeneratedAiMsgId
        );
        stageTimings.db_ai_msg_ms = Date.now() - tStep4Start;
        stageTimings.total_ms = Date.now() - reqStartMs;

        if (aiInsertError) {
          // If chat was deleted by the user while the response was generating, do NOT return 500 error (#2)
          const isFkChatDeleted =
            String(aiInsertError.code) === "23503" ||
            String(aiInsertError.message || "").toLowerCase().includes("foreign key");
          if (signal.aborted || isFkChatDeleted) {
            log.info(`Chat ${trimmedChatId} was deleted during/after stream; skipping AI message insert cleanly`);
            stopHeartbeat();
            if (sseStarted && !res.writableEnded) {
              res.end();
            }
            return;
          }
          log.error("STEP4 Supabase AI message insert error", aiInsertError);
          return sendJson(500, {
            success: false,
            code: "database_error",
            error: `Gagal menyimpan balasan AI: ${aiInsertError.message}`,
          });
        }
        finalAiMessageId = insertedMessageId || preGeneratedAiMsgId;
        touchChatUpdatedAt(trimmedChatId);
      } else {
        stageTimings.total_ms = Date.now() - reqStartMs;
      }

      const latencyMs = Date.now() - reqStartMs;
      stageTimings.total_ms = latencyMs;
      stageTimings.intent = detectedIntent;
      stageTimings.thinkingMode = thinkingMode;
      stageTimings.answerStyle = answerStyle;
      const estimatedInputChars =
        dynamicSystemInstruction.length +
        userContent.length +
        effectiveHistoryRows.reduce((acc, r) => acc + (r.content ? r.content.length : 0), 0);
      stageTimings.hasCheckpoint = hasCheckpoint;
      stageTimings.hasCorrection = hasCorrection;
      stageTimings.selfReviewActive = selfReviewActive;
      stageTimings.socialTarget = socialTarget;
      stageTimings.taskBreakdownMode = effectiveTaskBreakdown;
      stageTimings.hasWorkspace = hasWorkspace;
      stageTimings.hasUserProfile = hasUserProfile;
      stageTimings.contextControl = resolvedContextControl;
      stageTimings.requirementLockCount = requirementLockCount;
      stageTimings.decisionCount = decisionCount;
      stageTimings.estimatedInputChars = estimatedInputChars;
      log.info(`TIMINGS ${JSON.stringify(stageTimings)}`);
      log.info(
        `[CHAT_DURATION] total_ms=${latencyMs} first_llm_ms=${stageTimings.ai_first_chunk_ms ?? "n/a"} model=${modelUsed || routedModel.selectedModel}`
      );
      recordFeatureMetric({
        feature: "chat_message",
        model: modelUsed || routedModel.selectedModel,
        latencyMs,
        inputChars: estimatedInputChars,
        outputChars: aiResponseText.length,
        fallbackUsed: Boolean(stageTimings.ai_fallback_count && stageTimings.ai_fallback_count > 0),
      });
      log.info(
        `[INTELLIGENCE_METRICS] ${JSON.stringify({
          intent: detectedIntent,
          thinkingMode,
          answerStyle,
          language,
          tone,
          socialTarget,
          taskBreakdownMode: effectiveTaskBreakdown,
          hasWorkspace,
          hasUserProfile,
          contextControl: resolvedContextControl,
          requirementLockCount,
          decisionCount,
          hasCheckpoint,
          hasCorrection,
          selfReviewActive,
          routedModel: routedModel.selectedModel,
          routedTier: routedModel.tier,
          historyCount: historyRows.length,
          sentHistoryCount: effectiveHistoryRows.length,
          estimatedInputChars,
          latencyMs,
        })}`
      );

      // Step 4b: Record real (or fallback-estimated) token usage for User & Guest (NEVER deduct Super Admin)
      const usedDirectMedia = Boolean(
        mediaResultType && (mediaImageUrl || mediaVideoUrl || mediaVideoJobId)
      );
      let guestRemainingAfter: number | undefined;
      if (userTier === "user" && user.authenticated && !isGuestMode) {
        if (usedDirectMedia) {
          const mediaPromptEst = Math.min(
            MEDIA_TOKEN_COST,
            estimateTokenCountFromChars(userContent.length)
          );
          tokenQuotaSummary = recordTokenUsage(user.id, {
            modelKey: "media",
            promptTokens: mediaPromptEst,
            completionTokens: Math.max(0, MEDIA_TOKEN_COST - mediaPromptEst),
            fixedTotalTokens: MEDIA_TOKEN_COST,
            source: "fixed_media",
            preflight: preflightQuota,
          });
        } else if (
          aiMeasuredTokenUsage &&
          (aiMeasuredTokenUsage.promptTokens > 0 || aiMeasuredTokenUsage.completionTokens > 0)
        ) {
          tokenQuotaSummary = recordTokenUsage(user.id, {
            modelKey: activeQuotaModelKey,
            promptTokens: aiMeasuredTokenUsage.promptTokens,
            completionTokens: aiMeasuredTokenUsage.completionTokens,
            fixedTotalTokens: aiMeasuredTokenUsage.totalTokens,
            source: "gemini",
            preflight: preflightQuota,
          });
        } else {
          const pEst = Math.max(1, estimateTokenCountFromChars(estimatedInputChars));
          const cEst = Math.max(1, estimateTokenCountFromChars(aiResponseText.length));
          tokenQuotaSummary = recordTokenUsage(user.id, {
            modelKey: activeQuotaModelKey,
            promptTokens: pEst,
            completionTokens: cEst,
            source: "estimated",
            preflight: preflightQuota,
          });
        }
        if (!sseStarted && !res.headersSent) {
          res.setHeader("X-Axiova-Remaining-Tokens", String(tokenQuotaSummary.remainingTokens));
        }
      } else if (userTier === "guest") {
        if (usedDirectMedia) {
          const pEst = Math.min(MEDIA_TOKEN_COST, estimateTokenCountFromChars(userContent.length));
          const gSummary = recordGuestTokenUsage({
            clientIp,
            guestSessionId: user.guestSessionId || user.id,
            promptTokens: pEst,
            completionTokens: Math.max(0, MEDIA_TOKEN_COST - pEst),
            totalTokens: MEDIA_TOKEN_COST,
          });
          guestRemainingAfter = gSummary.remaining;
        } else if (aiMeasuredTokenUsage && aiMeasuredTokenUsage.totalTokens > 0) {
          const gSummary = recordGuestTokenUsage({
            clientIp,
            guestSessionId: user.guestSessionId || user.id,
            promptTokens: aiMeasuredTokenUsage.promptTokens,
            completionTokens: aiMeasuredTokenUsage.completionTokens,
            totalTokens: aiMeasuredTokenUsage.totalTokens,
          });
          guestRemainingAfter = gSummary.remaining;
        } else {
          const pEst = Math.max(1, estimateTokenCountFromChars(estimatedInputChars));
          const cEst = Math.max(1, estimateTokenCountFromChars(aiResponseText.length));
          const gSummary = recordGuestTokenUsage({
            clientIp,
            guestSessionId: user.guestSessionId || user.id,
            promptTokens: pEst,
            completionTokens: cEst,
            totalTokens: pEst + cEst,
          });
          guestRemainingAfter = gSummary.remaining;
        }
        if (!sseStarted && !res.headersSent && guestRemainingAfter !== undefined) {
          res.setHeader("X-Axiova-Remaining-Tokens", String(guestRemainingAfter));
        }
      }

      // Step 5: Finish response (modelUsed is logged on backend only, never sent to frontend)
      const mediaMetaFields = {
        ...(mediaImageUrl ? { imageUrl: mediaImageUrl } : {}),
        ...(mediaVideoUrl ? { videoUrl: mediaVideoUrl } : {}),
        ...(mediaAspectRatio ? { aspectRatio: mediaAspectRatio } : {}),
        ...(mediaVideoJobId ? { jobId: mediaVideoJobId } : {}),
        ...(mediaResultType ? { mediaType: mediaResultType } : {}),
        ...(mediaResultTitle ? { mediaTitle: mediaResultTitle } : {}),
        ...(mediaPromptClean ? { mediaPrompt: mediaPromptClean } : {}),
        ...(mediaRevisedPrompt ? { revisedPrompt: mediaRevisedPrompt } : {}),
        ...(mediaDetectedLanguage ? { detectedLanguage: mediaDetectedLanguage } : {}),
        ...(mediaAssistantReply ? { assistantReply: mediaAssistantReply } : {}),
        tier: userTier,
        isAdmin: userTier === "super_admin",
        isUnlimited: userTier === "super_admin",
        ...(guestRemainingAfter !== undefined ? { remainingTokens: guestRemainingAfter } : {}),
        ...(tokenQuotaSummary
          ? {
              unit: tokenQuotaSummary.unit,
              plan: tokenQuotaSummary.plan,
              dailyLimit: tokenQuotaSummary.dailyLimit,
              usedTokens: tokenQuotaSummary.usedTokens,
              remainingTokens: tokenQuotaSummary.remainingTokens,
              bonusTokens: tokenQuotaSummary.bonusTokens,
              usagePercent: tokenQuotaSummary.usagePercent,
              promptTokensUsed: tokenQuotaSummary.promptTokensUsed,
              completionTokensUsed: tokenQuotaSummary.completionTokensUsed,
              resetAt: tokenQuotaSummary.resetAt,
            }
          : {}),
      };

      if (sseStarted) {
        stopHeartbeat();
        log.info(
          `RESPONSE SSE stream completed (agent=${agentProfile.id}, model=${modelUsed}, user_message_id=${
            insertedUserMessageId || "n/a"
          }, ai_message_id=${finalAiMessageId})`
        );
        if (!res.writableEnded) {
          writeSseEvent({
            type: "done",
            success: true,
            data: aiResponseText,
            agent_id: agentProfile.id,
            agent_name: agentProfile.label,
            message_id: finalAiMessageId,
            ai_message_id: finalAiMessageId,
            user_message_id: insertedUserMessageId,
            ...mediaMetaFields,
            chat: { id: trimmedChatId, title: chatTitle },
          });
          try {
            res.end();
          } catch {
            // Stream already closed cleanly
          }
        }
        return;
      }

      log.info(
        `RESPONSE JSON completed (agent=${agentProfile.id}, model=${modelUsed}, user_message_id=${
          insertedUserMessageId || "n/a"
        }, ai_message_id=${finalAiMessageId})`
      );
      return sendJson(200, {
        success: true,
        data: aiResponseText,
        agent_id: agentProfile.id,
        agent_name: agentProfile.label,
        message_id: finalAiMessageId,
        ai_message_id: finalAiMessageId,
        user_message_id: insertedUserMessageId,
        ...mediaMetaFields,
        chat: { id: trimmedChatId, title: chatTitle },
      });
    } catch (error: any) {
      console.error("[SSE_ERROR]", error);
      log.error("UNEXPECTED error processing chat message", error);
      if (isNewlyCreatedChat && !insertedUserMessageId && effectiveChatId) {
        log.warn(
          `Rolling back newly created empty chat row id=${effectiveChatId} due to unexpected error before user message saved`
        );
        try {
          await supabase.from("chats").delete().eq("id", effectiveChatId);
        } catch {}
        removeChatOwner(effectiveChatId);
      }
      return sendJson(500, {
        success: false,
        code: "internal_error",
        error: error?.message || "Terjadi kesalahan internal saat memproses pesan.",
      });
    } finally {
      if (watchdog !== null) clearTimeout(watchdog);
      stopHeartbeat();
      if (activeRegisteredChatId && activeChatStreams.get(activeRegisteredChatId) === requestController) {
        activeChatStreams.delete(activeRegisteredChatId);
      }
      if (isNewlyCreatedChat && !insertedUserMessageId && effectiveChatId) {
        log.warn(
          `Rolling back newly created empty chat row id=${effectiveChatId} in finally (no user message persisted)`
        );
        try {
          await supabase.from("chats").delete().eq("id", effectiveChatId);
        } catch {}
        removeChatOwner(effectiveChatId);
      }
      log.info("END");
    }
  }
);

// 7. Rename Chat Endpoint: PATCH /api/chats/:id
app.patch(
  "/api/chats/:id",
  async (
    req: Request<{ id: string }, {}, { title?: string; user_id?: string }>,
    res: Response<ApiResponse<string>>
  ) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const chatId = (req.params.id || "").trim();
    const rawTitle = typeof req.body?.title === "string" ? req.body.title.trim() : "";

    log.info(`PATCH /api/chats/${chatId} title_length=${rawTitle.length}`);

    try {
      const { user, authError } = await resolveRequestUser(req, log);
      if (authError || !user) {
        return res.status(401).json({
          success: false,
          code: "unauthorized",
          error: authError || "Autentikasi diperlukan.",
        });
      }

      if (!UUID_REGEX.test(chatId)) {
        return res.status(400).json({
          success: false,
          code: "invalid_chat_id",
          error: "Format ID percakapan tidak valid.",
        });
      }

      if (!rawTitle) {
        return res.status(400).json({
          success: false,
          code: "invalid_title",
          error: "Judul percakapan tidak boleh kosong.",
        });
      }

      const newTitle = rawTitle.replace(/\s+/g, " ").slice(0, 120);

      const { data: existingChat, error: selectError } = await supabase
        .from("chats")
        .select("*")
        .eq("id", chatId)
        .maybeSingle();

      if (selectError) {
        log.error("PATCH chat select error", selectError);
        return res.status(500).json({
          success: false,
          code: "database_error",
          error: `Gagal memeriksa percakapan: ${selectError.message}`,
        });
      }

      if (!existingChat) {
        return res.status(404).json({
          success: false,
          code: "not_found",
          error: "Percakapan tidak ditemukan.",
        });
      }

      const ownership = verifyChatOwnership(chatId, existingChat, user);
      if (!ownership.allowed) {
        log.warn(`PATCH ownership rejected for chat_id=${chatId} user=${user.id}`);
        return res.status(403).json({
          success: false,
          code: "forbidden",
          error: ownership.reason || "Akses ditolak.",
        });
      }

      const { error: updateError } = await supabase
        .from("chats")
        .update({ title: newTitle })
        .eq("id", chatId);

      if (updateError) {
        log.error("PATCH chat update error", updateError);
        return res.status(500).json({
          success: false,
          code: "database_error",
          error: `Gagal memperbarui judul percakapan: ${updateError.message}`,
        });
      }

      log.info(`PATCH chat ${chatId} updated title_length=${newTitle.length}`);
      return res.status(200).json({
        success: true,
        data: newTitle,
        chat: { id: chatId, title: newTitle },
      });
    } catch (error: any) {
      log.error("PATCH unexpected error", error);
      return res.status(500).json({
        success: false,
        code: "internal_error",
        error: error?.message || "Terjadi kesalahan saat mengganti nama percakapan.",
      });
    }
  }
);

// 7b. Edit User Message & Truncate Subsequent Messages: PATCH /api/chats/:chatId/messages/:messageId
app.patch(
  "/api/chats/:chatId/messages/:messageId",
  async (
    req: Request<{ chatId: string; messageId: string }, {}, { content?: string }>,
    res: Response<ApiResponse<{ id: string; content: string; deletedCount: number }>>
  ) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const chatId = (req.params.chatId || "").trim();
    const messageId = (req.params.messageId || "").trim();
    const rawContent = req.body?.content;

    log.info(`PATCH /api/chats/${chatId}/messages/${messageId} (edit message)`);

    try {
      const { user, authError } = await resolveRequestUser(req, log);
      if (authError || !user) {
        return res.status(401).json({
          success: false,
          code: "unauthorized",
          error: authError || "Autentikasi diperlukan.",
        });
      }

      if (!UUID_REGEX.test(chatId) || !UUID_REGEX.test(messageId)) {
        return res.status(400).json({
          success: false,
          code: "invalid_id",
          error: "Format ID percakapan atau pesan tidak valid.",
        });
      }

      if (typeof rawContent !== "string" || !rawContent.trim()) {
        return res.status(400).json({
          success: false,
          code: "invalid_content",
          error: "Konten pesan yang diedit tidak boleh kosong.",
        });
      }

      if (rawContent.length > MAX_MESSAGE_CONTENT_LENGTH) {
        return res.status(400).json({
          success: false,
          code: "content_too_long",
          error: `Pesan terlalu panjang (${rawContent.length} karakter). Maksimal ${MAX_MESSAGE_CONTENT_LENGTH.toLocaleString("id-ID")} karakter.`,
        });
      }

      const { data: existingChat, error: chatError } = await supabase
        .from("chats")
        .select("*")
        .eq("id", chatId)
        .maybeSingle();

      if (chatError) {
        log.error("PATCH message check chat error", chatError);
        return res.status(500).json({
          success: false,
          code: "database_error",
          error: `Gagal memeriksa percakapan: ${chatError.message}`,
        });
      }

      if (!existingChat) {
        return res.status(404).json({
          success: false,
          code: "not_found",
          error: "Percakapan tidak ditemukan.",
        });
      }

      const ownership = verifyChatOwnership(chatId, existingChat, user);
      if (!ownership.allowed) {
        log.warn(`PATCH message ownership rejected for chat_id=${chatId} user=${user.id}`);
        return res.status(403).json({
          success: false,
          code: "forbidden",
          error: ownership.reason || "Akses ditolak.",
        });
      }

      // Fetch all messages in chronological order
      const { data: messages, error: msgsError } = await supabase
        .from("messages")
        .select("id, role, created_at")
        .eq("chat_id", chatId)
        .order("created_at", { ascending: true });

      if (msgsError) {
        log.error("PATCH message fetch messages error", msgsError);
        return res.status(500).json({
          success: false,
          code: "database_error",
          error: `Gagal memuat pesan percakapan: ${msgsError.message}`,
        });
      }

      const targetIdx = (messages || []).findIndex((m) => String(m.id) === messageId);
      if (targetIdx === -1) {
        return res.status(404).json({
          success: false,
          code: "message_not_found",
          error: "Pesan yang ingin diedit tidak ditemukan dalam percakapan ini.",
        });
      }

      const targetMsg = messages![targetIdx];
      if (targetMsg.role !== "user") {
        return res.status(400).json({
          success: false,
          code: "invalid_role",
          error: "Hanya pesan dari pengguna yang dapat diedit.",
        });
      }

      // Identify subsequent messages to delete
      const subsequentIds = messages!.slice(targetIdx + 1).map((m) => String(m.id));
      if (subsequentIds.length > 0) {
        // Remove physical storage files before deleting message records to prevent orphaned storage objects (#2)
        try {
          const { data: attRows } = await supabase
            .from("message_attachments")
            .select("storage_path")
            .in("message_id", subsequentIds);
          if (attRows && attRows.length > 0) {
            const paths = attRows.map((r: any) => r.storage_path).filter(Boolean);
            if (paths.length > 0) {
              const { error: removeStorageError } = await supabase.storage.from("attachments").remove(paths);
              if (removeStorageError) {
                log.warn(`Warning deleting attachments from storage on edit truncation: ${removeStorageError.message}`);
              } else {
                log.info(`Deleted ${paths.length} storage attachment file(s) for truncated subsequent messages`);
              }
            }
          }
        } catch (attErr: any) {
          log.warn(`Exception querying/deleting attachments on edit truncation: ${attErr?.message}`);
        }

        const { error: delSubError } = await supabase
          .from("messages")
          .delete()
          .in("id", subsequentIds);

        if (delSubError) {
          log.error("PATCH message delete subsequent messages error", delSubError);
          return res.status(500).json({
            success: false,
            code: "database_error",
            error: `Gagal menghapus pesan lanjutan: ${delSubError.message}`,
          });
        }

        // Also clean up feedback for deleted messages
        try {
          await supabase
            .from("message_feedback")
            .delete()
            .in("message_id", subsequentIds);
        } catch (err: any) {
          log.warn(`Failed to clean feedback for deleted messages: ${err?.message}`);
        }
      }

      // Update target message content
      const trimmedContent = rawContent.trim();
      const { error: updateError } = await supabase
        .from("messages")
        .update({ content: trimmedContent })
        .eq("id", messageId);

      if (updateError) {
        log.error("PATCH message update error", updateError);
        return res.status(500).json({
          success: false,
          code: "database_error",
          error: `Gagal memperbarui pesan: ${updateError.message}`,
        });
      }

      log.info(
        `PATCH message succeeded: messageId=${messageId} edited, deletedSubsequentCount=${subsequentIds.length}`
      );

      return res.status(200).json({
        success: true,
        data: {
          id: messageId,
          content: trimmedContent,
          deletedCount: subsequentIds.length,
        },
      });
    } catch (error: any) {
      log.error("PATCH message unexpected error", error);
      return res.status(500).json({
        success: false,
        code: "internal_error",
        error: error?.message || "Terjadi kesalahan saat mengedit pesan.",
      });
    }
  }
);

// 8. Delete Chat Endpoint: DELETE /api/chats/:id
app.delete(
  "/api/chats/:id",
  async (req: Request<{ id: string }>, res: Response<ApiResponse<string>>) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const chatId = (req.params.id || "").trim();

    log.info(`DELETE /api/chats/${chatId}`);

    try {
      const { user, authError } = await resolveRequestUser(req, log);
      if (authError || !user) {
        return res.status(401).json({
          success: false,
          code: "unauthorized",
          error: authError || "Autentikasi diperlukan.",
        });
      }

      if (!UUID_REGEX.test(chatId)) {
        return res.status(400).json({
          success: false,
          code: "invalid_chat_id",
          error: "Format ID percakapan tidak valid.",
        });
      }

      const { data: existingChat, error: selectError } = await supabase
        .from("chats")
        .select("*")
        .eq("id", chatId)
        .maybeSingle();

      if (selectError) {
        log.error("DELETE chat select error", selectError);
        return res.status(500).json({
          success: false,
          code: "database_error",
          error: `Gagal memeriksa percakapan: ${selectError.message}`,
        });
      }

      if (!existingChat) {
        return res.status(404).json({
          success: false,
          code: "not_found",
          error: "Percakapan tidak ditemukan.",
        });
      }

      const ownership = verifyChatOwnership(chatId, existingChat, user);
      if (!ownership.allowed) {
        log.warn(`DELETE ownership rejected for chat_id=${chatId} user=${user.id}`);
        return res.status(403).json({
          success: false,
          code: "forbidden",
          error: ownership.reason || "Akses ditolak.",
        });
      }

      // 1. Abort any active streaming generation for this chat immediately (#2)
      const runningStream = activeChatStreams.get(chatId);
      if (runningStream) {
        log.info(`Aborting in-flight message stream for chat ${chatId} prior to deletion`);
        try {
          runningStream.abort();
        } catch {
          // ignore abort error
        }
        activeChatStreams.delete(chatId);
      }

      // 2. Clean up physical storage attachments before deleting database records (#2)
      try {
        const { data: chatAtts } = await supabase
          .from("message_attachments")
          .select("storage_path")
          .eq("chat_id", chatId);
        if (chatAtts && chatAtts.length > 0) {
          const paths = chatAtts.map((r: any) => r.storage_path).filter(Boolean);
          if (paths.length > 0) {
            const { error: removeStorageError } = await supabase.storage.from("attachments").remove(paths);
            if (removeStorageError) {
              log.warn(`Warning deleting attachments from storage for chat ${chatId}: ${removeStorageError.message}`);
            } else {
              log.info(`Deleted ${paths.length} storage attachment file(s) for chat ${chatId}`);
            }
          }
        }
      } catch (attErr: any) {
        log.warn(`Exception deleting attachments for chat ${chatId}: ${attErr?.message}`);
      }

      // 3. Clean up message feedback rows first to prevent foreign key errors and orphan data (#2)
      const { error: deleteFbError } = await supabase
        .from("message_feedback")
        .delete()
        .eq("chat_id", chatId);
      if (deleteFbError && !isMissingTableError(deleteFbError)) {
        log.warn(`DELETE /api/chats/${chatId} feedback cleanup warning: ${deleteFbError.message}`);
      }

      // 4. Delete chat messages
      const { error: deleteMessagesError } = await supabase
        .from("messages")
        .delete()
        .eq("chat_id", chatId);

      if (deleteMessagesError) {
        log.error("DELETE messages error", deleteMessagesError);
        // Retry message deletion after feedback cleanup
        await supabase.from("message_feedback").delete().eq("chat_id", chatId);
        await supabase.from("messages").delete().eq("chat_id", chatId);
      }

      // 4. Delete the chat row itself
      let { error: deleteChatError } = await supabase
        .from("chats")
        .delete()
        .eq("id", chatId);

      // If a message was inserted concurrently right before chat delete (foreign key violation 23503),
      // re-clean and retry deletion so the chat is completely deleted without 500 errors (#2)
      if (
        deleteChatError &&
        (String(deleteChatError.code) === "23503" ||
          String(deleteChatError.message || "").toLowerCase().includes("foreign key"))
      ) {
        log.warn(`Concurrent insert detected during DELETE chat ${chatId}; re-cleaning messages and retrying...`);
        await supabase.from("message_feedback").delete().eq("chat_id", chatId);
        await supabase.from("messages").delete().eq("chat_id", chatId);
        const retry = await supabase.from("chats").delete().eq("id", chatId);
        deleteChatError = retry.error;
      }

      if (deleteChatError) {
        log.error("DELETE chat error", deleteChatError);
        return res.status(500).json({
          success: false,
          code: "database_error",
          error: `Gagal menghapus percakapan: ${deleteChatError.message}`,
        });
      }

      removeChatOwner(chatId);

      // Clean up local fallback feedback store
      const localStore = readLocalFeedbackStore();
      let localChanged = false;
      for (const [msgId, entry] of Object.entries(localStore)) {
        if (entry.chat_id === chatId) {
          delete localStore[msgId];
          localChanged = true;
        }
      }
      if (localChanged) {
        writeLocalFeedbackStore(localStore);
      }

      log.info(`DELETE chat ${chatId} and its messages succeeded`);

      return res.status(200).json({
        success: true,
        data: chatId,
      });
    } catch (error: any) {
      log.error("DELETE unexpected error", error);
      return res.status(500).json({
        success: false,
        code: "internal_error",
        error: error?.message || "Terjadi kesalahan saat menghapus percakapan.",
      });
    }
  }
);

// 9. Delete All Chats Endpoint: DELETE /api/chats (#1, #3)
app.delete("/api/chats", async (req: Request, res: Response<ApiResponse<{ deletedCount: number }>>) => {
  const requestId = randomUUID().slice(0, 8);
  const log = createLogger(requestId);
  log.info("DELETE /api/chats (delete all chats for user)");

  try {
    const { user, authError } = await resolveRequestUser(req, log);
    if (authError || !user) {
      return res.status(401).json({
        success: false,
        code: "unauthorized",
        error: authError || "Autentikasi diperlukan.",
      });
    }

    if (req.headers["x-guest-mode"] === "true" || !user.authenticated) {
      return res.status(200).json({
        success: true,
        data: { deletedCount: 0 },
      });
    }

    const { data: allChats, error: chatsError } = await supabase.from("chats").select("*");
    if (chatsError) {
      log.error("DELETE /api/chats select error", chatsError);
      return res.status(500).json({
        success: false,
        code: "database_error",
        error: `Gagal membaca daftar percakapan: ${chatsError.message}`,
      });
    }

    // Strictly delete ONLY chats explicitly owned by `user.id` (#3)
    const targetChatIds = (allChats || [])
      .filter((row: Record<string, any>) => getEffectiveChatOwner(String(row.id), row) === user.id)
      .map((row: Record<string, any>) => String(row.id));

    if (targetChatIds.length === 0) {
      return res.status(200).json({
        success: true,
        data: { deletedCount: 0 },
      });
    }

    // Clean up physical attachments from storage for all target chats (#2)
    try {
      const { data: allAtts } = await supabase
        .from("message_attachments")
        .select("storage_path")
        .in("chat_id", targetChatIds);
      if (allAtts && allAtts.length > 0) {
        const paths = allAtts.map((r: any) => r.storage_path).filter(Boolean);
        if (paths.length > 0) {
          const { error: removeStorageError } = await supabase.storage.from("attachments").remove(paths);
          if (removeStorageError) {
            log.warn(`Warning deleting attachments from storage on delete all chats: ${removeStorageError.message}`);
          } else {
            log.info(`Deleted ${paths.length} storage attachment file(s) across deleted chats`);
          }
        }
      }
    } catch (attErr: any) {
      log.warn(`Exception deleting attachments for all chats: ${attErr?.message}`);
    }

    // Attempt to remove feedback from DB if table exists
    const { error: fbDeleteErr } = await supabase
      .from("message_feedback")
      .delete()
      .in("chat_id", targetChatIds);
    if (fbDeleteErr && !isMissingTableError(fbDeleteErr)) {
      log.warn(`DELETE /api/chats feedback cleanup warning: ${fbDeleteErr.message}`);
    }

    // Clean up local fallback feedback store
    const localStore = readLocalFeedbackStore();
    let localChanged = false;
    for (const [msgId, entry] of Object.entries(localStore)) {
      if (targetChatIds.includes(entry.chat_id)) {
        delete localStore[msgId];
        localChanged = true;
      }
    }
    if (localChanged) {
      writeLocalFeedbackStore(localStore);
    }

    const { error: msgDeleteError } = await supabase
      .from("messages")
      .delete()
      .in("chat_id", targetChatIds);

    if (msgDeleteError) {
      log.error("DELETE /api/chats messages delete error", msgDeleteError);
      return res.status(500).json({
        success: false,
        code: "database_error",
        error: `Gagal menghapus pesan: ${msgDeleteError.message}`,
      });
    }

    const { error: chatDeleteError } = await supabase
      .from("chats")
      .delete()
      .in("id", targetChatIds);

    if (chatDeleteError) {
      log.error("DELETE /api/chats chats delete error", chatDeleteError);
      return res.status(500).json({
        success: false,
        code: "database_error",
        error: `Gagal menghapus daftar percakapan: ${chatDeleteError.message}`,
      });
    }

    for (const id of targetChatIds) {
      removeChatOwner(id);
    }

    log.info(`DELETE /api/chats deleted ${targetChatIds.length} chats owned by user=${user.id}`);
    return res.status(200).json({
      success: true,
      data: { deletedCount: targetChatIds.length },
    });
  } catch (error: any) {
    log.error("DELETE /api/chats unexpected error", error);
    return res.status(500).json({
      success: false,
      code: "internal_error",
      error: error?.message || "Terjadi kesalahan saat menghapus semua percakapan.",
    });
  }
});

// 10. Get Feedback for a Chat: GET /api/chats/:id/feedback (#1, #4)
app.get(
  "/api/chats/:id/feedback",
  async (
    req: Request<{ id: string }>,
    res: Response<ApiResponse<Record<string, { rating: "up" | "down"; comment?: string }>>>
  ) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const chatId = (req.params.id || "").trim();

    try {
      const { user, authError } = await resolveRequestUser(req, log);
      if (authError || !user) {
        return res.status(401).json({
          success: false,
          code: "unauthorized",
          error: authError || "Autentikasi diperlukan.",
        });
      }

      if (!UUID_REGEX.test(chatId)) {
        return res.status(400).json({
          success: false,
          code: "invalid_chat_id",
          error: "Format ID percakapan tidak valid.",
        });
      }

      const { data: existingChat, error: selectError } = await supabase
        .from("chats")
        .select("*")
        .eq("id", chatId)
        .maybeSingle();

      if (selectError) {
        log.error("GET feedback chat select error", selectError);
        return res.status(500).json({
          success: false,
          code: "database_error",
          error: `Gagal memeriksa percakapan: ${selectError.message}`,
        });
      }

      if (!existingChat) {
        return res.status(404).json({
          success: false,
          code: "not_found",
          error: "Percakapan tidak ditemukan.",
        });
      }

      const ownership = verifyChatOwnership(chatId, existingChat, user);
      if (!ownership.allowed) {
        log.warn(`GET feedback ownership rejected for chat_id=${chatId} user=${user.id}`);
        return res.status(403).json({
          success: false,
          code: "forbidden",
          error: ownership.reason || "Akses ditolak.",
        });
      }

      const resultMap: Record<string, { rating: "up" | "down"; comment?: string }> = {};

      // Read from local fallback first so any pre-migration entries are available
      const localStore = readLocalFeedbackStore();
      for (const entry of Object.values(localStore)) {
        if (entry.chat_id === chatId && entry.user_id === user.id) {
          resultMap[entry.message_id] = {
            rating: entry.rating,
            comment: entry.comment,
          };
        }
      }

      // Query Supabase `message_feedback` table if it exists
      const { data, error } = await supabase
        .from("message_feedback")
        .select("message_id, rating, comment, user_id")
        .eq("chat_id", chatId)
        .eq("user_id", user.id);

      if (error) {
        if (!isMissingTableError(error)) {
          log.warn(`GET feedback Supabase query warning: ${error.message}`);
        }
      } else if (Array.isArray(data)) {
        for (const row of data) {
          if (row.message_id && (row.rating === "up" || row.rating === "down")) {
            resultMap[String(row.message_id)] = {
              rating: row.rating,
              comment: row.comment || undefined,
            };
          }
        }
      }

      return res.status(200).json({
        success: true,
        data: resultMap,
      });
    } catch (error: any) {
      log.error("GET feedback unexpected error", error);
      return res.status(500).json({
        success: false,
        code: "internal_error",
        error: error?.message || "Gagal memuat feedback pesan.",
      });
    }
  }
);

// 11. Save / Update Message Feedback: POST /api/messages/:id/feedback (#1, #4)
app.post(
  "/api/messages/:id/feedback",
  async (
    req: Request<
      { id: string },
      {},
      { chat_id?: string; rating?: "up" | "down"; comment?: string; user_id?: string }
    >,
    res: Response<ApiResponse<FeedbackEntry>>
  ) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const messageId = (req.params.id || "").trim();
    const { chat_id, rating, comment } = req.body || {};

    try {
      const { user, authError } = await resolveRequestUser(req, log);
      if (authError || !user) {
        return res.status(401).json({
          success: false,
          code: "unauthorized",
          error: authError || "Autentikasi diperlukan.",
        });
      }

      if (!UUID_REGEX.test(messageId)) {
        return res.status(400).json({
          success: false,
          code: "invalid_message_id",
          error: "Format ID pesan tidak valid (harus berupa UUID).",
        });
      }

      if (rating !== "up" && rating !== "down") {
        return res.status(400).json({
          success: false,
          code: "invalid_rating",
          error: "Rating harus bernilai 'up' atau 'down'.",
        });
      }

      // Look up the message in `messages` to find its authoritative `chat_id`
      const { data: msgRow } = await supabase
        .from("messages")
        .select("id, chat_id")
        .eq("id", messageId)
        .maybeSingle();

      const resolvedChatId =
        (msgRow?.chat_id ? String(msgRow.chat_id) : "") ||
        (typeof chat_id === "string" ? chat_id.trim() : "");

      if (!resolvedChatId || !UUID_REGEX.test(resolvedChatId)) {
        return res.status(400).json({
          success: false,
          code: "invalid_chat_id",
          error: "Format ID percakapan tidak valid (harus berupa UUID).",
        });
      }

      const { data: existingChat } = await supabase
        .from("chats")
        .select("*")
        .eq("id", resolvedChatId)
        .maybeSingle();

      if (!existingChat) {
        return res.status(404).json({
          success: false,
          code: "not_found",
          error: "Percakapan untuk pesan ini tidak ditemukan.",
        });
      }

      const ownership = verifyChatOwnership(resolvedChatId, existingChat, user);
      if (!ownership.allowed) {
        return res.status(403).json({
          success: false,
          code: "forbidden",
          error: ownership.reason || "Akses ditolak.",
        });
      }

      if (typeof comment === "string" && comment.length > 1000) {
        return res.status(400).json({
          success: false,
          code: "comment_too_long",
          error: "Komentar masukan maksimal 1.000 karakter.",
        });
      }

      const trimmedComment =
        typeof comment === "string" && comment.trim()
          ? comment.trim()
          : undefined;

      const entry: FeedbackEntry = {
        message_id: messageId,
        chat_id: resolvedChatId,
        user_id: user.id,
        rating,
        comment: trimmedComment,
        updated_at: new Date().toISOString(),
      };

      const { error: dbError } = await supabase.from("message_feedback").upsert(
        {
          message_id: messageId,
          chat_id: resolvedChatId,
          user_id: user.id,
          rating,
          comment: trimmedComment || null,
          updated_at: entry.updated_at,
        },
        { onConflict: "message_id" }
      );

      if (dbError && !isMissingTableError(dbError)) {
        log.warn(`POST feedback Supabase upsert warning (using local store): ${dbError.message}`);
      }

      const localStore = readLocalFeedbackStore();
      localStore[messageId] = entry;
      writeLocalFeedbackStore(localStore);

      log.info(
        `POST /api/messages/${messageId}/feedback saved rating=${rating} user=${user.id}`
      );

      return res.status(200).json({
        success: true,
        data: entry,
      });
    } catch (error: any) {
      log.error("POST feedback unexpected error", error);
      return res.status(500).json({
        success: false,
        code: "internal_error",
        error: error?.message || "Gagal menyimpan feedback pesan.",
      });
    }
  }
);

// 12. Remove Message Feedback: DELETE /api/messages/:id/feedback (#1, #4)
app.delete(
  "/api/messages/:id/feedback",
  async (req: Request<{ id: string }>, res: Response<ApiResponse<string>>) => {
    const requestId = randomUUID().slice(0, 8);
    const log = createLogger(requestId);
    const messageId = (req.params.id || "").trim();

    try {
      const { user, authError } = await resolveRequestUser(req, log);
      if (authError || !user) {
        return res.status(401).json({
          success: false,
          code: "unauthorized",
          error: authError || "Autentikasi diperlukan.",
        });
      }

      if (!UUID_REGEX.test(messageId)) {
        return res.status(400).json({
          success: false,
          code: "invalid_message_id",
          error: "Format ID pesan tidak valid (harus berupa UUID).",
        });
      }

      const localStore = readLocalFeedbackStore();
      const localEntry = localStore[messageId];

      const { data: msgRow } = await supabase
        .from("messages")
        .select("id, chat_id")
        .eq("id", messageId)
        .maybeSingle();

      const resolvedChatId = msgRow?.chat_id
        ? String(msgRow.chat_id)
        : localEntry?.chat_id || "";

      if (resolvedChatId) {
        const { data: existingChat } = await supabase
          .from("chats")
          .select("*")
          .eq("id", resolvedChatId)
          .maybeSingle();

        const ownership = verifyChatOwnership(resolvedChatId, existingChat, user);
        if (!ownership.allowed) {
          return res.status(403).json({
            success: false,
            code: "forbidden",
            error: ownership.reason || "Akses ditolak.",
          });
        }
      } else if (localEntry && localEntry.user_id !== user.id) {
        return res.status(403).json({
          success: false,
          code: "forbidden",
          error: "Akses ditolak: feedback ini bukan milik Anda.",
        });
      }

      const { error: dbError } = await supabase
        .from("message_feedback")
        .delete()
        .eq("message_id", messageId)
        .eq("user_id", user.id);

      if (dbError && !isMissingTableError(dbError)) {
        log.warn(`DELETE feedback Supabase warning: ${dbError.message}`);
      }

      if (messageId in localStore) {
        delete localStore[messageId];
        writeLocalFeedbackStore(localStore);
      }

      log.info(`DELETE /api/messages/${messageId}/feedback removed by user=${user.id}`);
      return res.status(200).json({
        success: true,
        data: messageId,
      });
    } catch (error: any) {
      log.error("DELETE feedback unexpected error", error);
      return res.status(500).json({
        success: false,
        code: "internal_error",
        error: error?.message || "Gagal menghapus feedback pesan.",
      });
    }
  }
);

// Catch-all 404 Handler (Replaces Express default HTML "Cannot GET ..." with JSON) (#6)
app.use((req: Request, res: Response) => {
  res.status(404).json({
    success: false,
    code: "not_found",
    error: "Endpoint tidak ditemukan.",
  });
});

// Global Error Handler with Centralized Error Reporting (#10)
app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
  reportCentralizedError(err, {
    route: req.originalUrl || req.url,
    method: req.method,
    ip: getClientIp(req),
  });
  if (res.headersSent) {
    return next(err);
  }
  res.status(500).json({
    success: false,
    code: "internal_error",
    error: "Terjadi kesalahan internal pada server.",
  });
});

// Process-level crash guards (#6):
// - unhandledRejection: log error terpusat tanpa mematikan server.
// - uncaughtException: log error terpusat, beri waktu maksimal 2 detik untuk flush Sentry, lalu process.exit(1)
//   agar orchestrator hosting (Railway, Docker, PM2, systemd, Kubernetes) me-restart pod dalam keadaan bersih.
process.on("unhandledRejection", (reason: unknown) => {
  reportCentralizedError(reason, {
    extra: { context: "process.unhandledRejection" },
  });
});

let isShuttingDownFromUncaught = false;
process.on("uncaughtException", (error: Error) => {
  if (isShuttingDownFromUncaught) return;
  isShuttingDownFromUncaught = true;

  console.error("[FATAL] Uncaught exception detected. Reporting and exiting cleanly...");
  reportCentralizedError(error, {
    extra: { context: "process.uncaughtException", willExit: true },
  });

  // Beri jeda 2 detik agar transport fetch Sentry sempat terkirim, lalu keluar dengan exit code 1
  const exitTimer = setTimeout(() => {
    process.exit(1);
  }, 2000);

  // Unref timer agar tidak menahan proses jika seluruh handle I/O sudah selesai
  exitTimer.unref();
});

// Orphan Attachment Cleaner Routine (#2)
// Removes attachments uploaded over 24 hours ago that were never attached to a sent message.
async function cleanupOrphanAttachments(log: ReturnType<typeof createLogger>) {
  try {
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { data: orphans, error } = await supabase
      .from("message_attachments")
      .select("id, storage_path")
      .is("message_id", null)
      .lt("created_at", oneDayAgo);

    if (error) {
      if (!isMissingTableError(error)) {
        log.warn(`Orphan attachments query error: ${error.message}`);
      }
      return;
    }

    if (orphans && orphans.length > 0) {
      const paths = orphans.map((o: any) => o.storage_path).filter(Boolean);
      const ids = orphans.map((o: any) => o.id);
      log.info(`Found ${orphans.length} orphan attachment(s) older than 24h. Cleaning up...`);
      if (paths.length > 0) {
        await supabase.storage.from("attachments").remove(paths);
      }
      await supabase.from("message_attachments").delete().in("id", ids);
      log.info(`Cleaned up ${orphans.length} orphan attachment(s) from storage and database.`);
    }
  } catch (err: any) {
    log.warn(`cleanupOrphanAttachments exception: ${err?.message}`);
  }
}

export { app, cleanupOrphanAttachments };

if (process.env.NODE_ENV !== "test") {
  const startupLogger = createLogger("startup");
  // Run orphan cleaner 30 seconds after server startup, then every 6 hours
  setTimeout(() => {
    cleanupOrphanAttachments(startupLogger);
    const orphanInterval = setInterval(() => {
      cleanupOrphanAttachments(startupLogger);
    }, 6 * 60 * 60 * 1000);
    orphanInterval.unref();
  }, 30000).unref();

  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`[Axiova Backend] Server listening on 0.0.0.0:${PORT}`);
    // Run schema probe non-blocking after the port is open so cold-start /health responds immediately
    void probeDatabaseSchema();
  });

  // Render reverse-proxy keep-alive timeouts to prevent intermittent 502/503 disconnects
  server.keepAliveTimeout = 120000;
  server.headersTimeout = 125000;
}
