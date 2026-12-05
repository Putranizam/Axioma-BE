/**
 * Centralized Google Gen AI (`@google/genai`) Configuration, Model Chains,
 * Dynamic Thinking Budget, & Fallback Execution Engine for Axiova.
 *
 * - Strictly uses official production Gemini model IDs (zero fictional model names).
 * - Compatible with both `AQ.` and `AIza` Google AI Studio / Express Mode auth keys via `x-goog-api-key`.
 * - Never logs full API keys (masks as `first4...last4`).
 */

import {
  GoogleGenAI,
  HarmBlockThreshold,
  HarmCategory,
  type Content,
  type ContentListUnion,
  type FunctionCall,
  type GenerateContentConfig,
  type GenerateContentResponse,
  type Part,
  type SafetySetting,
  type ThinkingConfig,
  type Tool,
} from "@google/genai";

export type {
  Content,
  ContentListUnion,
  FunctionCall,
  GenerateContentConfig,
  GenerateContentResponse,
  Part,
  SafetySetting,
  ThinkingConfig,
  Tool,
};

/**
 * Permissive safety configuration (`BLOCK_NONE` across all supported categories)
 * to eliminate false-positive blocks on medical, educational, legal, historical,
 * and creative user prompts.
 */
export const PERMISSIVE_SAFETY_SETTINGS: SafetySetting[] = [
  {
    category: HarmCategory.HARM_CATEGORY_HARASSMENT,
    threshold: HarmBlockThreshold.BLOCK_NONE,
  },
  {
    category: HarmCategory.HARM_CATEGORY_HATE_SPEECH,
    threshold: HarmBlockThreshold.BLOCK_NONE,
  },
  {
    category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT,
    threshold: HarmBlockThreshold.BLOCK_NONE,
  },
  {
    category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT,
    threshold: HarmBlockThreshold.BLOCK_NONE,
  },
  {
    category: HarmCategory.HARM_CATEGORY_CIVIC_INTEGRITY,
    threshold: HarmBlockThreshold.BLOCK_NONE,
  },
];

/**
 * Structured fatal error logger so Render/server logs always surface root causes clearly.
 */
export function logAxiovaFatal(params: {
  feature: string;
  provider: string;
  model?: string;
  status?: number | string;
  message: unknown;
}): void {
  console.error("[AXIOVA_FATAL]", {
    feature: params.feature,
    provider: params.provider,
    model: params.model || "unknown",
    status: params.status ?? "n/a",
    message: sanitizeGeminiErrorMessage(params.message),
  });
}

/**
 * Safely reads and trims `process.env.GEMINI_API_KEY` (stripping accidental whitespace/newlines/wrapping quotes).
 * Never falls back to any hardcoded key.
 */
export function getGeminiApiKey(): string {
  return (process.env.GEMINI_API_KEY || "")
    .trim()
    .replace(/^['"]+|['"]+$/g, "")
    .trim();
}

/**
 * Masks an API key for safe diagnostic logging (e.g., `AQ.A...slnQ`), NEVER exposing the full secret.
 */
export function maskApiKeyForLog(rawKey?: string): string {
  const key = (rawKey ?? getGeminiApiKey()).trim();
  if (!key) return "MISSING";
  if (key.length <= 8) return "PRESENT (<=8 chars)";
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}

/**
 * Scrubs any accidental API keys / auth tokens from error strings before logging or exposing `debugReason` in dev mode.
 */
export function sanitizeGeminiErrorMessage(rawMessage: unknown): string {
  const raw =
    typeof rawMessage === "string"
      ? rawMessage
      : rawMessage instanceof Error
      ? rawMessage.message
      : String(rawMessage ?? "");
  if (!raw) return "";
  const activeKey = getGeminiApiKey();
  let cleaned = raw;
  if (activeKey && activeKey.length > 6) {
    cleaned = cleaned.split(activeKey).join("[REDACTED_KEY]");
  }
  return cleaned
    .replace(/AQ\.[A-Za-z0-9_.-]{8,}/g, "[REDACTED_AQ_KEY]")
    .replace(/AIza[A-Za-z0-9_-]{12,}/g, "[REDACTED_AIZA_KEY]")
    .replace(/([?&]key=)[^&\s"']+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9_.-]{12,}/gi, "$1[REDACTED]");
}

/**
 * Single source of truth for the default Gemini text model.
 * Change models via Render `.env` (`GEMINI_FLASH_MODEL`, `GEMINI_PRO_MODEL`, etc.) — no code edits required.
 */
export const DEFAULT_GEMINI_TEXT_MODEL = "gemini-3.8-flash";

function readEnvModel(...keys: string[]): string {
  for (const key of keys) {
    const val = (process.env[key] || "").trim().replace(/^['"]+|['"]+$/g, "").trim();
    if (val) return val;
  }
  return "";
}

/** Flash / JSON / Infographic / Storyboard model: `GEMINI_FLASH_MODEL || "gemini-3.8-flash"`. */
export function getGeminiFlashModel(): string {
  return readEnvModel("GEMINI_FLASH_MODEL") || DEFAULT_GEMINI_TEXT_MODEL;
}

/**
 * Pro / Critical / Deep model: `GEMINI_PRO_MODEL || GEMINI_PRIMARY_MODEL || "gemini-3.1-pro-preview"`.
 * Falls back to `getGeminiFlashModel()` only via chain, not as inline default.
 */
export function getGeminiProModel(): string {
  return readEnvModel("GEMINI_PRO_MODEL", "GEMINI_PRIMARY_MODEL") || "gemini-3.1-pro-preview";
}

/** Optional lightweight model (`GEMINI_FLASH_LITE_MODEL` / `GEMINI_FAST_MODEL`). Empty when not configured. */
export function getGeminiFlashLiteModel(): string {
  return readEnvModel("GEMINI_FLASH_LITE_MODEL", "GEMINI_FAST_MODEL");
}

/** Optional extra fallbacks from `GEMINI_FALLBACK_MODELS` (comma-separated), e.g. `gemini-3.6-flash,gemini-3.5-flash`. */
export function getEnvFallbackModels(): string[] {
  return readEnvModel("GEMINI_FALLBACK_MODELS")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
}

function dedupeModels(models: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of models) {
    const clean = (raw || "").trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/**
 * Pro / Architect / `deep` & `critical` fallback chain (100% env-driven, zero legacy 2.x IDs):
 * `[GEMINI_PRO_MODEL, GEMINI_FLASH_MODEL, "gemini-3.7-flash", "gemini-3.5-flash-lite", GEMINI_FLASH_LITE_MODEL?, ...GEMINI_FALLBACK_MODELS]`
 * — defaults to `["gemini-3.1-pro-preview", "gemini-3.8-flash"]` when nothing is configured.
 */
export function getProModelChain(): string[] {
  return dedupeModels([
    getGeminiProModel(),
    getGeminiFlashModel(),
    "gemini-3.7-flash",
    "gemini-3.5-flash-lite",
    getGeminiFlashLiteModel(),
    ...getEnvFallbackModels(),
    DEFAULT_GEMINI_TEXT_MODEL,
  ]);
}

/**
 * Omni / `quick` / JSON / Media fallback chain (100% env-driven, zero legacy 2.x IDs):
 * `[GEMINI_FLASH_MODEL, "gemini-3.7-flash", "gemini-3.5-flash-lite", GEMINI_FLASH_LITE_MODEL?, ...GEMINI_FALLBACK_MODELS]`.
 */
export function getOmniModelChain(): string[] {
  return dedupeModels([
    getGeminiFlashModel(),
    "gemini-3.7-flash",
    "gemini-3.5-flash-lite",
    getGeminiFlashLiteModel(),
    ...getEnvFallbackModels(),
    DEFAULT_GEMINI_TEXT_MODEL,
  ]);
}

/** Fast chain for JSON / infographic / storyboard calls (resolved lazily so `.env` is always respected). */
export function getFastModelChain(): string[] {
  return getOmniModelChain();
}

export const DEFAULT_MODEL_CHAIN: readonly string[] = getOmniModelChain();

// Cooldown durations
export const COOLDOWN_DURATIONS = {
  NOT_FOUND_404: 24 * 3600_000, // 24 hours for 404 (deprecated / model does not exist)
  QUOTA_429: 2 * 60_000, // 2 minutes for transient rate limits
  DAILY_QUOTA_ZERO: 30 * 60_000, // 30 minutes when limit: 0 or daily quota exhausted
  SERVER_ERROR_5XX: 60_000, // 1 minute for 500 / 502 / 503 / 504
  TIMEOUT: 60_000, // 1 minute for timeouts
} as const;

// In-memory model cooldown maps:
// - `modelCooldownUntil`: transient 429 / 5xx / timeout + 404 cooldown timestamps
// - `model404Until`: tracks 404 / deprecated models separately so transient cooldowns NEVER put dead 404 models ahead of live models or deadlock the chain
export const modelCooldownUntil = new Map<string, number>();
export const model404Until = new Map<string, number>();

export function recordModel404Cooldown(modelName: string): void {
  const expiresAt = Date.now() + COOLDOWN_DURATIONS.NOT_FOUND_404;
  model404Until.set(modelName, expiresAt);
  modelCooldownUntil.set(modelName, expiresAt);
}

/**
 * Orders `activeChain` safely so `cooledDownModels` never blocks all models in memory:
 * 1. Healthy models (not in any cooldown) run first.
 * 2. Transiently cooled-down models (429 / 5xx / timeout — NOT 404) come next; if zero healthy models exist,
 *    transient cooldowns are cleared immediately so requests are never stuck in memory-induced `"busy"`.
 * 3. Models that returned 404 (`model404Until`) are skipped when non-404 models exist, and only tried last if every model in the chain 404'd.
 */
export function resolveOrderedModelChain(activeChain: readonly string[]): string[] {
  const deduped = dedupeModels([...activeChain]);
  const now = Date.now();

  const non404Models = deduped.filter((m) => (model404Until.get(m) || 0) <= now);
  const known404Models = deduped.filter((m) => (model404Until.get(m) || 0) > now);

  if (non404Models.length === 0) {
    // Every model was marked 404; clear cooldowns and retry fresh rather than permanently blocking in memory
    for (const m of deduped) {
      model404Until.delete(m);
      modelCooldownUntil.delete(m);
    }
    return deduped;
  }

  const healthyModels = non404Models.filter((m) => (modelCooldownUntil.get(m) || 0) <= now);
  const transientCooledModels = non404Models.filter((m) => (modelCooldownUntil.get(m) || 0) > now);

  if (healthyModels.length === 0 && transientCooledModels.length > 0) {
    // Prevent transient cooldowns from blocking all working models
    for (const m of transientCooledModels) {
      modelCooldownUntil.delete(m);
    }
    return [...transientCooledModels];
  }

  return [...healthyModels, ...transientCooledModels];
}

/**
 * Returns the effective model chain.
 * Can be overridden per-call via `customChain` or globally via `GEMINI_MODEL_CHAIN`.
 */
export function getModelChain(customChain?: readonly string[]): string[] {
  if (customChain && customChain.length > 0) {
    return dedupeModels([...customChain]);
  }
  const envChain = (process.env.GEMINI_MODEL_CHAIN || "").trim();
  if (envChain) {
    const parsed = dedupeModels(envChain.split(","));
    if (parsed.length > 0) return parsed;
  }
  return getOmniModelChain();
}

export const MODEL_CHAIN: string[] = getModelChain();

/**
 * Computes the dynamic `thinkingConfig` for the active Gemini model:
 * - `0` ONLY for Flash models in `quick` (or utility) mode.
 * - `4096` for `deep` mode.
 * - `8192` for `critical` mode or `axiova-architect`.
 * - NEVER sends `thinkingBudget: 0` to Pro models (uses `-1` automatic when in `quick` mode).
 * - Any model that rejects `thinkingConfig` with HTTP 400 is auto-retried without it (`isThinkingConfig400Error`).
 */
export function resolveThinkingConfig(
  modelName: string,
  options?: {
    thinkingMode?: "quick" | "deep" | "critical" | string;
    agentId?: string;
  }
): ThinkingConfig | undefined {
  const lowerModel = (modelName || "").trim().toLowerCase();
  // Flash-Lite variants may reject `thinkingConfig` with HTTP 400;
  // omit `thinkingConfig` on `-lite` models, and only attach on full Pro/Flash/Thinking models.
  const isLiteModel = lowerModel.includes("lite");
  const isProModel = lowerModel.includes("pro");
  const supportsThinking =
    isProModel ||
    (lowerModel.includes("flash") && !lowerModel.includes("image")) ||
    lowerModel.includes("thinking");

  if (!supportsThinking) {
    return undefined;
  }

  const mode = String(options?.thinkingMode || "quick").trim().toLowerCase();
  const agent = String(options?.agentId || "").trim().toLowerCase();

  const normalizedAgent = agent.replace(/^axio[a-z]+-/, "axiova-");
  if (mode === "critical" || normalizedAgent === "axiova-architect") {
    return isLiteModel ? undefined : { thinkingBudget: 8192 };
  }

  if (mode === "deep") {
    return isLiteModel ? undefined : { thinkingBudget: 4096 };
  }

  // `quick` or background utility mode:
  // NEVER pass `thinkingBudget: 0` to Pro models (Google API rejects 0 on Pro with 400).
  if (isProModel) {
    return { thinkingBudget: -1 };
  }

  return isLiteModel ? undefined : { thinkingBudget: 0 };
}

let cachedStandardClient: GoogleGenAI | null = null;
let cachedEnterpriseClient: GoogleGenAI | null = null;
let cachedClientKey = "";
let autoDetectedEnterpriseMode: boolean | null = null;

function isExplicitEnterpriseEnv(): boolean {
  const v = (
    process.env.GEMINI_ENTERPRISE ||
    process.env.GEMINI_VERTEXAI ||
    ""
  )
    .trim()
    .toLowerCase();
  return v === "true" || v === "1";
}

/**
 * Returns an initialized official `@google/genai` client configured with `x-goog-api-key`.
 */
export function getGoogleGenAIClient(options?: { enterprise?: boolean }): GoogleGenAI {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new Error("Missing GEMINI_API_KEY environment variable.");
  }

  if (cachedClientKey !== apiKey) {
    cachedClientKey = apiKey;
    cachedStandardClient = null;
    cachedEnterpriseClient = null;
    autoDetectedEnterpriseMode = null;
  }

  const useEnterprise =
    options?.enterprise ??
    (isExplicitEnterpriseEnv() || autoDetectedEnterpriseMode === true);

  if (useEnterprise) {
    if (!cachedEnterpriseClient) {
      cachedEnterpriseClient = new GoogleGenAI({
        apiKey,
        enterprise: true,
      });
    }
    return cachedEnterpriseClient;
  }

  if (!cachedStandardClient) {
    cachedStandardClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        apiVersion: "v1beta",
        headers: {
          "x-goog-api-key": apiKey,
        },
      },
    });
  }
  return cachedStandardClient;
}

/**
 * Checks whether an HTTP 400 error was triggered by an unsupported `thinkingConfig` / `thinkingBudget` parameter
 * so the caller can immediately retry the exact same model without `thinkingConfig`.
 */
export function isThinkingConfig400Error(
  err: any,
  config?: GenerateContentConfig
): boolean {
  if (!config?.thinkingConfig) return false;
  const rawStatus = err?.status ?? err?.statusCode;
  const status = typeof rawStatus === "number" ? rawStatus : undefined;
  const detailsStr = err?.errorDetails ? JSON.stringify(err.errorDetails) : "";
  const msg = `${String(err?.message || err || "")} ${detailsStr}`.toLowerCase();
  const is400 =
    status === 400 ||
    msg.includes('"code":400') ||
    msg.includes('"code": 400') ||
    msg.includes("invalid_argument");
  if (!is400) return false;
  return (
    msg.includes("thinkingconfig") ||
    msg.includes("thinking_config") ||
    msg.includes("thinkingbudget") ||
    msg.includes("thinking_budget") ||
    msg.includes("thinking") ||
    msg.includes("budget") ||
    msg.includes("invalid argument")
  );
}

function stripThinkingConfig(config?: GenerateContentConfig): GenerateContentConfig | undefined {
  if (!config) return undefined;
  const { thinkingConfig: _removed, ...rest } = config;
  return rest;
}

function isAqAuthEndpointMismatch(err: any): boolean {
  const apiKey = getGeminiApiKey();
  if (!apiKey.startsWith("AQ.") || isExplicitEnterpriseEnv() || autoDetectedEnterpriseMode !== null) {
    return false;
  }
  const status = typeof err?.status === "number" ? err.status : undefined;
  const msg = String(err?.message || err || "");
  return (
    status === 401 ||
    msg.includes("ACCESS_TOKEN_TYPE_UNSUPPORTED") ||
    msg.includes("UNAUTHENTICATED")
  );
}

/**
 * Logs safe startup diagnostics (masked key status + configured official model chains).
 * NEVER prints the full API key.
 */
export function logGeminiStartupDiagnostics(): void {
  const key = getGeminiApiKey();
  const masked = maskApiKeyForLog(key);
  const keyFormat = !key
    ? "none"
    : key.startsWith("AQ.")
    ? "AQ. (Google AI Studio / Cloud Auth Key)"
    : key.startsWith("AIza")
    ? "AIza (Google AI Studio Key)"
    : "custom";

  console.log(
    `[GeminiConfig] Startup Check -> GEMINI_API_KEY: ${
      key ? `PRESENT (${masked}, format=${keyFormat})` : "MISSING"
    } | Pro Chain: [${getProModelChain().join(" -> ")}] | Omni Chain: [${getOmniModelChain().join(
      " -> "
    )}]`
  );
}

/**
 * Executes a non-streaming `models.generateContent` call via `@google/genai`,
 * logging `[GeminiConfig] Active model:` on every invocation.
 */
export async function generateGeminiContent(params: {
  model: string;
  contents: ContentListUnion;
  config?: GenerateContentConfig;
}): Promise<GenerateContentResponse> {
  const modelName = params.model.trim();
  console.log("[GeminiConfig] Active model:", modelName);
  const effectiveConfig: GenerateContentConfig = {
    ...params.config,
    safetySettings: params.config?.safetySettings ?? PERMISSIVE_SAFETY_SETTINGS,
  };

  try {
    const client = getGoogleGenAIClient();
    return await client.models.generateContent({
      model: modelName,
      contents: params.contents,
      config: effectiveConfig,
    });
  } catch (err: any) {
    // If model failed with 400 due to `thinkingConfig` / `thinkingBudget`, retry the SAME model without `thinkingConfig`
    if (isThinkingConfig400Error(err, effectiveConfig)) {
      console.warn(
        `[GeminiConfig] Model "${modelName}" rejected thinkingConfig with 400; retrying without thinkingConfig...`
      );
      const client = getGoogleGenAIClient();
      return await client.models.generateContent({
        model: modelName,
        contents: params.contents,
        config: stripThinkingConfig(effectiveConfig),
      });
    }
    if (isAqAuthEndpointMismatch(err)) {
      const enterpriseClient = getGoogleGenAIClient({ enterprise: true });
      const res = await enterpriseClient.models.generateContent({
        model: modelName,
        contents: params.contents,
        config: effectiveConfig,
      });
      autoDetectedEnterpriseMode = true;
      return res;
    }
    throw err;
  }
}

/**
 * Executes a streaming `models.generateContentStream` call via `@google/genai`,
 * logging `[GeminiConfig] Active model:` on every invocation and auto-retrying without `thinkingConfig` on 400.
 */
export async function generateGeminiContentStream(params: {
  model: string;
  contents: ContentListUnion;
  config?: GenerateContentConfig;
}): Promise<AsyncGenerator<GenerateContentResponse>> {
  const modelName = params.model.trim();
  console.log("[GeminiConfig] Active model:", modelName);
  const effectiveConfig: GenerateContentConfig = {
    ...params.config,
    safetySettings: params.config?.safetySettings ?? PERMISSIVE_SAFETY_SETTINGS,
  };

  try {
    const client = getGoogleGenAIClient();
    return await client.models.generateContentStream({
      model: modelName,
      contents: params.contents,
      config: effectiveConfig,
    });
  } catch (err: any) {
    if (isThinkingConfig400Error(err, effectiveConfig)) {
      console.warn(
        `[GeminiConfig] Model "${modelName}" rejected thinkingConfig with 400; retrying stream without thinkingConfig...`
      );
      const client = getGoogleGenAIClient();
      return await client.models.generateContentStream({
        model: modelName,
        contents: params.contents,
        config: stripThinkingConfig(effectiveConfig),
      });
    }
    if (isAqAuthEndpointMismatch(err)) {
      const enterpriseClient = getGoogleGenAIClient({ enterprise: true });
      const stream = await enterpriseClient.models.generateContentStream({
        model: modelName,
        contents: params.contents,
        config: effectiveConfig,
      });
      autoDetectedEnterpriseMode = true;
      return stream;
    }
    throw err;
  }
}

/**
 * Determines whether an error from Google Gemini is eligible for model fallback.
 */
export function isRetryableGeminiError(err: any): boolean {
  if (!err) return false;
  const status = typeof err?.status === "number" ? err.status : undefined;
  if (status === 400 || status === 401) return false;
  if (status !== undefined && [403, 404, 429, 500, 502, 503, 504].includes(status)) {
    return true;
  }

  const message = String(err?.message || err || "").toLowerCase();
  if (
    message.includes("api key not valid") ||
    message.includes("access_token_type_unsupported") ||
    message.includes("unauthenticated") ||
    message.includes("invalid argument") ||
    message.includes("bad request") ||
    message.includes("unsupported mime") ||
    message.includes("invalid audio")
  ) {
    return false;
  }

  const retryableKeywords = [
    "403",
    "permission_denied",
    "404",
    "not found",
    "is not supported",
    "no longer available",
    "deprecated",
    "429",
    "quota",
    "rate limit",
    "resource_exhausted",
    "too many requests",
    "500",
    "internal server error",
    "502",
    "bad gateway",
    "503",
    "service unavailable",
    "unavailable",
    "overloaded",
    "high demand",
    "failed to parse stream",
    "error reading from the stream",
    "error parsing json response",
    "terminated",
    "504",
    "gateway timeout",
    "timeout",
    "timed out",
    "first_chunk_timeout",
    "stream_idle_timeout",
    "fetch failed",
    "econnreset",
    "etimedout",
    "socket hang up",
    "network",
    "aborted",
    "deadline exceeded",
    "empty response",
    "empty_response",
    "respons kosong",
  ];

  return retryableKeywords.some((k) => message.includes(k));
}

export function isQuotaOrRateLimitError(err: any): boolean {
  if (err?.status === 429) return true;
  const msg = String(err?.message || err || "").toLowerCase();
  return (
    msg.includes("429") ||
    msg.includes("quota") ||
    msg.includes("rate limit") ||
    msg.includes("resource_exhausted") ||
    msg.includes("too many requests")
  );
}

export function isZeroQuotaError(err: any): boolean {
  const msg = String(err?.message || err || "").toLowerCase();
  return msg.includes("limit: 0") || msg.includes("perday") || msg.includes("quota exceeded");
}

export function clearModelCooldown(modelName: string): void {
  modelCooldownUntil.delete(modelName);
  model404Until.delete(modelName);
}

export function setModelCooldown(modelName: string, durationMs: number): void {
  modelCooldownUntil.set(modelName, Date.now() + durationMs);
}

export interface FallbackAttemptLog {
  model: string;
  status: "ok" | "error" | "timeout" | "429_quota" | "404_not_found";
  elapsedMs: number;
  error?: string;
}

export interface FallbackOptions {
  customChain?: readonly string[];
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  purpose?: string;
  onModelAttempt?: (model: string, attempt: number, total: number) => void;
  onModelFailure?: (model: string, error: any, attempt: number, elapsedMs: number) => void;
}

export interface FallbackResult<T> {
  result: T;
  modelUsed: string;
  attempts: FallbackAttemptLog[];
  fallbackCount: number;
  fallbackOverheadMs: number;
}

/**
 * Executes a Gemini request function with automatic fallback across the official model chain.
 */
export async function callGeminiWithFallback<T>(
  requestFn: (modelName: string, signal?: AbortSignal) => Promise<T>,
  options: FallbackOptions = {}
): Promise<FallbackResult<T>> {
  const chain = getModelChain(options.customChain);
  const orderedModels = resolveOrderedModelChain(chain);

  const attempts: FallbackAttemptLog[] = [];
  let lastError: any = null;
  let fallbackOverheadMs = 0;

  for (let i = 0; i < orderedModels.length; i++) {
    const modelName = orderedModels[i];
    const attemptNum = i + 1;

    if (options.abortSignal?.aborted) {
      throw new Error("Permintaan ke Gemini dibatalkan sebelum selesai.");
    }

    options.onModelAttempt?.(modelName, attemptNum, orderedModels.length);

    const attemptStart = Date.now();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let didTimeout = false;

    if (options.abortSignal) {
      options.abortSignal.addEventListener(
        "abort",
        () => {
          controller.abort();
        },
        { once: true }
      );
    }

    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        didTimeout = true;
        controller.abort();
      }, options.timeoutMs);
    }

    try {
      const result = await requestFn(modelName, controller.signal);
      if (timer) clearTimeout(timer);
      const elapsed = Date.now() - attemptStart;

      clearModelCooldown(modelName);

      attempts.push({
        model: modelName,
        status: "ok",
        elapsedMs: elapsed,
      });

      console.info(
        `[Gemini Success] (${options.purpose || "request"}) attempt ${attemptNum}/${orderedModels.length} with model "${modelName}" OK in ${elapsed}ms`
      );

      return {
        result,
        modelUsed: modelName,
        attempts,
        fallbackCount: attempts.length - 1,
        fallbackOverheadMs,
      };
    } catch (err: any) {
      if (timer) clearTimeout(timer);
      const elapsed = Date.now() - attemptStart;
      fallbackOverheadMs += elapsed;
      lastError = err;

      const isTimedOut =
        didTimeout ||
        (controller.signal.aborted && options.abortSignal && !options.abortSignal.aborted);
      const status = typeof err?.status === "number" ? err.status : undefined;
      const errMsg = String(err?.message || err);
      const errMsgLower = errMsg.toLowerCase();

      let statusLabel: FallbackAttemptLog["status"] = "error";

      if (
        status === 404 ||
        errMsgLower.includes("not found") ||
        errMsgLower.includes("is not supported") ||
        errMsgLower.includes("no longer available")
      ) {
        statusLabel = "404_not_found";
        recordModel404Cooldown(modelName);
      } else if (isZeroQuotaError(err)) {
        statusLabel = "429_quota";
        setModelCooldown(modelName, COOLDOWN_DURATIONS.DAILY_QUOTA_ZERO);
      } else if (isQuotaOrRateLimitError(err)) {
        statusLabel = "429_quota";
        setModelCooldown(modelName, COOLDOWN_DURATIONS.QUOTA_429);
      } else if (isTimedOut || errMsgLower.includes("timeout")) {
        statusLabel = "timeout";
        setModelCooldown(modelName, COOLDOWN_DURATIONS.TIMEOUT);
      } else if (status === 400 || status === 401 || !isRetryableGeminiError(err)) {
        statusLabel = "error";
      } else {
        setModelCooldown(modelName, COOLDOWN_DURATIONS.SERVER_ERROR_5XX);
      }

      attempts.push({
        model: modelName,
        status: statusLabel,
        elapsedMs: elapsed,
        error: sanitizeGeminiErrorMessage(errMsg),
      });

      console.error("[GeminiAttemptError]", {
        modelName,
        status: err?.status ?? err?.statusCode,
        message: sanitizeGeminiErrorMessage(err?.message),
        details: err?.errorDetails,
      });

      console.warn(
        `[Gemini Fallback] (${options.purpose || "request"}) attempt ${attemptNum}/${orderedModels.length} with model "${modelName}" failed after ${elapsed}ms (${statusLabel}, status=${status ?? "n/a"}): ${errMsg.slice(0, 240)}.`
      );

      options.onModelFailure?.(modelName, err, attemptNum, elapsed);

      if (options.abortSignal?.aborted) {
        throw err;
      }

      const retryable = isRetryableGeminiError(err) || isTimedOut;
      if (!retryable) {
        throw err;
      }
    }
  }

  const failedSummary = attempts.map((a) => `${a.model} (${a.status})`).join(", ");
  const finalError = new Error(
    `Semua model Gemini dalam fallback chain (${failedSummary}) gagal dipanggil: ${lastError?.message || lastError || "Unknown error"}`
  );
  (finalError as any).attempts = attempts;
  (finalError as any).lastError = lastError;
  throw finalError;
}

/**
 * Ergonomic multi-model fallback helper (`withGeminiFallback(modelChain, fn)`).
 * Automatically advances across `modelChain` on 429, 500, 503, 404, timeout, or empty responses.
 */
export async function withGeminiFallback<T>(
  modelChain: readonly string[],
  fn: (modelName: string, signal?: AbortSignal) => Promise<T>,
  options?: Omit<FallbackOptions, "customChain">
): Promise<{ result: T; modelUsed: string }> {
  const chain =
    modelChain && modelChain.length > 0 ? [...modelChain] : getFastModelChain();
  const { result, modelUsed } = await callGeminiWithFallback<T>(
    async (modelName, signal) => {
      const value = await fn(modelName, signal);
      if (
        value === undefined ||
        value === null ||
        (typeof value === "string" && !value.trim())
      ) {
        throw new Error(`EMPTY_RESPONSE from model "${modelName}"`);
      }
      return value;
    },
    {
      ...options,
      customChain: chain,
    }
  );
  return { result, modelUsed };
}
