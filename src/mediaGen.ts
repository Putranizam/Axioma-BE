import { spawn } from "child_process";
import { randomInt, randomUUID } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import ffmpegStaticPath from "ffmpeg-static";
import type { SupabaseClient } from "@supabase/supabase-js";
import { Type, type FunctionDeclaration, type Tool } from "@google/genai";
import {
  PERMISSIVE_SAFETY_SETTINGS,
  getFastModelChain,
  getGeminiApiKey,
  getGoogleGenAIClient,
  logAxiomaFatal,
  sanitizeGeminiErrorMessage,
  withGeminiFallback,
} from "./geminiModels";
import {
  normalizeInfographicData,
  renderInfographicSvg,
  sanitizeInfographicText,
  type InfographicData,
} from "./services/infographicRenderer";
import { detectDirectMediaIntent } from "./utils/mediaIntentDetector";
import {
  buildStrictVisualPrompt,
  stripVisualCommandPrefix,
} from "./utils/strictVisualPrompt";

export const IMAGE_MODEL = (
  process.env.GEMINI_IMAGE_MODEL || "gemini-2.5-flash-image"
).trim();

export const VIDEO_MODEL = (
  process.env.GEMINI_VIDEO_MODEL || "veo-2.0-generate-001"
).trim();

export const NEUTRAL_MEDIA_ERROR_MESSAGE =
  "Layanan pembuatan media sedang tidak tersedia sementara. Silakan coba lagi beberapa saat nanti.";

export const VIDEO_DISABLED_USER_MESSAGE =
  "Fitur pembuatan video sedang dalam tahap pengembangan terbatas dan akan segera tersedia. Saat ini kamu sudah bisa membuat gambar otomatis langsung dari chat.";

export function getActiveGeminiImageModel(): string {
  return (process.env.GEMINI_IMAGE_MODEL || IMAGE_MODEL || "gemini-2.5-flash-image").trim();
}

export function getActiveCloudflareImageModel(): string {
  return (
    process.env.CLOUDFLARE_IMAGE_MODEL || "@cf/black-forest-labs/flux-1-schnell"
  ).trim();
}

export function resolveActiveImageProvider(): "cloudflare" | "gemini" {
  const explicit = (process.env.IMAGE_PROVIDER || "").trim().toLowerCase();
  if (explicit === "gemini") return "gemini";
  if (explicit === "cloudflare") return "cloudflare";
  const hasCfCreds = Boolean(
    (process.env.CLOUDFLARE_ACCOUNT_ID || "").trim() &&
      (process.env.CLOUDFLARE_API_TOKEN || "").trim()
  );
  return hasCfCreds ? "cloudflare" : "gemini";
}

export function getActiveImageModelName(): string {
  return resolveActiveImageProvider() === "cloudflare"
    ? getActiveCloudflareImageModel()
    : getActiveGeminiImageModel();
}

import type { AccountTier } from "./config/quotaConfig";

export type VideoProviderId = "slideshow" | "gemini";

export function isVideoGenerationEnabled(): boolean {
  const raw = (process.env.VIDEO_GENERATION_ENABLED ?? "").trim().toLowerCase();
  if (!raw) return true;
  return raw === "true" || raw === "1" || raw === "yes";
}

export function resolveActiveVideoProvider(): VideoProviderId {
  const raw = (process.env.VIDEO_PROVIDER || "").trim().toLowerCase();
  if (raw === "gemini" || raw === "veo") return "gemini";
  return "slideshow";
}

export function getActiveVideoModelName(): string {
  return resolveActiveVideoProvider() === "gemini"
    ? getActiveGeminiVideoModel()
    : "slideshow-flux-ffmpeg";
}

export function isAdminVideoTestingAllowed(): boolean {
  return (process.env.ADMIN_ALLOW_VIDEO_TESTING || "").trim().toLowerCase() === "true";
}

/**
 * Determines whether video generation is permitted for `tier`:
 * - `true` when `VIDEO_GENERATION_ENABLED` is `"true"` (or unset, since `"true"` is the default)
 * - `true` when `tier === "super_admin"` AND `ADMIN_ALLOW_VIDEO_TESTING === "true"`
 * - `false` only when `VIDEO_GENERATION_ENABLED` is explicitly set to `"false"`.
 */
export function canExecuteVideoGeneration(tier: AccountTier = "guest"): boolean {
  if (isVideoGenerationEnabled()) {
    return true;
  }
  if (tier === "super_admin" && isAdminVideoTestingAllowed()) {
    return true;
  }
  return false;
}

export function getGuestImageDailyLimit(): number {
  const parsed = Number.parseInt((process.env.GUEST_IMAGE_DAILY_LIMIT || "").trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 5;
}

const guestDailyImageUsageMap = new Map<string, number>();

function currentUtcDateKey(): string {
  return new Date().toISOString().slice(0, 10);
}

export function checkGuestDailyImageQuota(guestIdOrIp: string): {
  allowed: boolean;
  limit: number;
  used: number;
} {
  const limit = getGuestImageDailyLimit();
  const dateKey = currentUtcDateKey();
  for (const key of guestDailyImageUsageMap.keys()) {
    if (!key.startsWith(`${dateKey}::`)) {
      guestDailyImageUsageMap.delete(key);
    }
  }
  const compositeKey = `${dateKey}::${(guestIdOrIp || "guest").trim()}`;
  const used = guestDailyImageUsageMap.get(compositeKey) || 0;
  return {
    allowed: used < limit,
    limit,
    used,
  };
}

export function recordGuestDailyImageUsage(guestIdOrIp: string): void {
  const dateKey = currentUtcDateKey();
  const compositeKey = `${dateKey}::${(guestIdOrIp || "guest").trim()}`;
  const prev = guestDailyImageUsageMap.get(compositeKey) || 0;
  guestDailyImageUsageMap.set(compositeKey, prev + 1);
}

export function sanitizeMediaSecretString(rawMessage: unknown): string {
  let cleaned = sanitizeGeminiErrorMessage(rawMessage);
  const cfToken = (process.env.CLOUDFLARE_API_TOKEN || "").trim();
  if (cfToken && cfToken.length > 6) {
    cleaned = cleaned.split(cfToken).join("[REDACTED_CF_TOKEN]");
  }
  return cleaned.replace(/cfut_[A-Za-z0-9_-]{8,}/g, "[REDACTED_CF_TOKEN]");
}

export function getActiveGeminiVideoModel(): string {
  return (process.env.GEMINI_VIDEO_MODEL || VIDEO_MODEL || "veo-2.0-generate-001").trim();
}

export function getSupabaseMediaBucket(): string {
  return (process.env.SUPABASE_MEDIA_BUCKET || "axioma-media").trim();
}

export type ImageAspectRatio = "1:1" | "16:9" | "9:16" | "4:3" | "3:4";
export type VideoAspectRatio = "16:9" | "9:16" | "1:1";

const VALID_IMAGE_RATIOS = new Set<string>(["1:1", "16:9", "9:16", "4:3", "3:4"]);
const VALID_VIDEO_RATIOS = new Set<string>(["16:9", "9:16", "1:1"]);

export function normalizeImageAspectRatio(
  rawRatio?: string,
  promptHint?: string
): ImageAspectRatio {
  const cleaned = (rawRatio || "").trim();
  if (VALID_IMAGE_RATIOS.has(cleaned)) {
    return cleaned as ImageAspectRatio;
  }
  const lower = `${cleaned} ${promptHint || ""}`.toLowerCase();
  if (/\b(16\s*:\s*9|widescreen|landscape|horizontal|desktop\s+wallpaper|youtube\s+thumbnail)\b/.test(lower)) {
    return "16:9";
  }
  if (/\b(9\s*:\s*16|portrait|vertical|story|reels|tiktok|phone\s+wallpaper)\b/.test(lower)) {
    return "9:16";
  }
  if (/\b4\s*:\s*3\b/.test(lower)) {
    return "4:3";
  }
  if (/\b3\s*:\s*4\b/.test(lower)) {
    return "3:4";
  }
  return "1:1";
}

export function normalizeVideoAspectRatio(
  rawRatio?: string,
  promptHint?: string
): VideoAspectRatio {
  const cleaned = (rawRatio || "").trim();
  if (VALID_VIDEO_RATIOS.has(cleaned)) {
    return cleaned as VideoAspectRatio;
  }
  const lower = `${cleaned} ${promptHint || ""}`.toLowerCase();
  if (/\b(9\s*:\s*16|portrait|vertical|story|reels|tiktok|shorts)\b/.test(lower)) {
    return "9:16";
  }
  if (/\b(1\s*:\s*1|square|kotak|persegi)\b/.test(lower)) {
    return "1:1";
  }
  return "16:9";
}

/**
 * Official Gemini Function Calling tool declarations (`generate_image` & `generate_video`)
 * for automatic visual & video synthesis directly inside normal chat conversations.
 */
export const GENERATE_IMAGE_DECLARATION: FunctionDeclaration = {
  name: "generate_image",
  description:
    "Generate a new visual image, photo, illustration, character, symbol logo, or wallpaper using Axioma's raster image engine. ONLY call this tool when the user explicitly wants an artistic illustration, photo, character, symbol logo, or wallpaper (NEVER call when the user asks for text, scripts, tutorials, or code, and NEVER ask for dense paragraphs or tiny scientific labels inside the image). For infographics, diagrams, charts, flowcharts, mindmaps, visual tables, or text-heavy educational posters, ALWAYS call `generate_infographic` instead.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      prompt: {
        type: Type.STRING,
        description:
          "Detailed single-line English visual description strictly faithful to the user's request. NEVER change the user's main subject and NEVER drop specific details (objects, counts, colors, clothing, pose, setting, style, lighting, cultural details). Do NOT ask for dense paragraphs or tiny text inside the image.",
      },
      aspect_ratio: {
        type: Type.STRING,
        enum: ["1:1", "16:9", "9:16", "4:3", "3:4"],
        description: 'Aspect ratio of the generated image. Defaults to "1:1".',
      },
      mediaTitle: {
        type: Type.STRING,
        description:
          "Concise 2 to 5 word descriptive title in the user's exact language summarizing the visual subject.",
      },
      assistantReply: {
        type: Type.STRING,
        description:
          "Short 1-sentence natural introduction in the user's exact language and tone.",
      },
    },
    required: ["prompt"],
  },
};

export const GENERATE_INFOGRAPHIC_DECLARATION: FunctionDeclaration = {
  name: "generate_infographic",
  description:
    "Generate a crisp, legible, vector SVG infographic, diagram, chart, flowchart, mindmap, visual comparison table, or text-dense educational poster with accurate terminology. ONLY call this tool when the user genuinely asks for a visual infographic, diagram, bagan, flowchart, alur proses, mindmap, tabel visual, struktur/jalur biokimia/ilmiah, atau poster edukasi berteks padat. NEVER call when the user asks for raw HTML/SVG/Mermaid code, text-only bullet explanations, or tutorials. NEVER use `generate_image` for text-heavy educational diagrams or infographics.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      title: {
        type: Type.STRING,
        description:
          "Clear, accurate infographic title in the exact language requested by the user.",
      },
      topic: {
        type: Type.STRING,
        description:
          "Complete topic description preserving EVERY specific subject, term, step, formula, comparison, and constraint requested by the user without altering the main subject or dropping key points.",
      },
      language: {
        type: Type.STRING,
        description:
          'Language of the text inside the infographic (e.g., "id" for Indonesian or "en" for English). Defaults to "id".',
      },
      layout: {
        type: Type.STRING,
        enum: ["vertical", "landscape", "comparison", "flowchart"],
        description:
          'Visual layout style: "vertical" (default poster/summary), "landscape" (wide multi-column), "comparison" (side-by-side), or "flowchart" (process/pathway arrows).',
      },
      assistantReply: {
        type: Type.STRING,
        description:
          "Short 1-sentence natural introduction in the user's exact language and tone.",
      },
    },
    required: ["title", "topic"],
  },
};

export const GENERATE_VIDEO_DECLARATION: FunctionDeclaration = {
  name: "generate_video",
  description:
    "Render a new short cinematic MP4 video clip or animation using Axioma's video engine. ONLY call this tool when the user genuinely asks to create, render, or animate a video/clip AND specifies a concrete visual scene. NEVER call this tool when the user asks for video scripts, text storyboards, code, or ideas, and NEVER call it if no scene is specified.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      prompt: {
        type: Type.STRING,
        description:
          "Detailed single-line English cinematic description strictly faithful to the user's request (subject, action/motion, camera movement, environment, lighting). NEVER change the user's main subject or omit specific details requested by the user.",
      },
      aspect_ratio: {
        type: Type.STRING,
        enum: ["16:9", "9:16", "1:1"],
        description: 'Aspect ratio of the generated video. Defaults to "16:9".',
      },
      duration_seconds: {
        type: Type.NUMBER,
        description:
          "Requested video duration in seconds (5 to 60, default 10). ALWAYS fill this exactly according to the user's request, converting units: '15 detik' -> 15, '30 seconds' -> 30, '1 menit' / '1 minute' -> 60, '45 detik' -> 45. If the user does not mention a duration, use 10.",
      },
      mediaTitle: {
        type: Type.STRING,
        description:
          "Concise 2 to 5 word descriptive title in the user's exact language summarizing the video scene.",
      },
      assistantReply: {
        type: Type.STRING,
        description:
          "Short 1-sentence natural introduction in the user's exact language and tone.",
      },
    },
    required: ["prompt"],
  },
};

export const GEMINI_MEDIA_TOOLS: Tool[] = [
  {
    functionDeclarations: [
      GENERATE_IMAGE_DECLARATION,
      GENERATE_INFOGRAPHIC_DECLARATION,
      GENERATE_VIDEO_DECLARATION,
    ],
  },
];

// ============================================================================
// Structured Billing / Quota / Media Error Handling
// ============================================================================

export type GeminiMediaErrorCode =
  | "media_billing_or_quota"
  | "media_safety_blocked"
  | "media_timeout"
  | "media_aborted"
  | "media_gen_failed";

export class GeminiMediaError extends Error {
  readonly code: GeminiMediaErrorCode;
  readonly httpStatus: number;
  readonly mediaType: "image" | "video";
  readonly userMessage: string;
  readonly debugReason: string;

  constructor(params: {
    code: GeminiMediaErrorCode;
    httpStatus: number;
    mediaType: "image" | "video";
    userMessage: string;
    debugReason: string;
  }) {
    super(params.userMessage);
    this.name = "GeminiMediaError";
    this.code = params.code;
    this.httpStatus = params.httpStatus;
    this.mediaType = params.mediaType;
    this.userMessage = params.userMessage;
    this.debugReason = sanitizeMediaSecretString(params.debugReason);
  }
}

export function classifyAndLogGeminiMediaError(
  err: any,
  mediaType: "image" | "video",
  modelName: string
): GeminiMediaError {
  if (err instanceof GeminiMediaError) {
    return err;
  }

  const rawStatus = err?.status ?? err?.statusCode;
  const status = typeof rawStatus === "number" ? rawStatus : undefined;
  const sanitizedMsg = sanitizeMediaSecretString(err?.message || String(err || "Unknown error"));
  const detailsStr = err?.errorDetails
    ? sanitizeMediaSecretString(JSON.stringify(err.errorDetails))
    : undefined;

  console.error("[GeminiMediaError]", {
    mediaType,
    model: modelName,
    status,
    message: sanitizedMsg,
    ...(detailsStr ? { details: detailsStr } : {}),
  });

  const combinedLower = `${sanitizedMsg} ${detailsStr || ""}`.toLowerCase();
  const labelId = mediaType === "video" ? "video" : "gambar";

  if (
    combinedLower.includes("aborted") ||
    combinedLower.includes("permintaan dibatalkan") ||
    err?.name === "AbortError"
  ) {
    return new GeminiMediaError({
      code: "media_aborted",
      httpStatus: 499,
      mediaType,
      userMessage: `Pembuatan ${labelId} dibatalkan.`,
      debugReason: sanitizedMsg,
    });
  }

  if (combinedLower.includes("timeout") || status === 504) {
    return new GeminiMediaError({
      code: "media_timeout",
      httpStatus: 504,
      mediaType,
      userMessage: `Pembuatan ${labelId} melewati batas waktu tunggu maksimal. Silakan coba lagi dengan deskripsi yang lebih ringkas.`,
      debugReason: sanitizedMsg,
    });
  }

  if (
    combinedLower.includes("safety") ||
    combinedLower.includes("rai") ||
    combinedLower.includes("blocked") ||
    combinedLower.includes("prohibited") ||
    combinedLower.includes("policy")
  ) {
    return new GeminiMediaError({
      code: "media_safety_blocked",
      httpStatus: 400,
      mediaType,
      userMessage: `Permintaan ${labelId} tidak dapat diproses karena kebijakan keamanan konten. Coba gunakan deskripsi objek lain.`,
      debugReason: sanitizedMsg,
    });
  }

  const isUnavailableOrQuota =
    status === 429 ||
    status === 403 ||
    status === 402 ||
    status === 404 ||
    combinedLower.includes("quota") ||
    combinedLower.includes("billing") ||
    combinedLower.includes("billed") ||
    combinedLower.includes("resource_exhausted") ||
    combinedLower.includes("rate limit") ||
    combinedLower.includes("limit: 0") ||
    combinedLower.includes("permission_denied") ||
    combinedLower.includes("paid") ||
    combinedLower.includes("plan and billing") ||
    combinedLower.includes("only supported by the gemini enterprise") ||
    combinedLower.includes("is not found for api version") ||
    combinedLower.includes("is not supported for predictlongrunning") ||
    combinedLower.includes("not available") ||
    combinedLower.includes("allowlist");

  return new GeminiMediaError({
    code: isUnavailableOrQuota ? "media_billing_or_quota" : "media_gen_failed",
    httpStatus: status === 429 ? 429 : status && status >= 400 && status < 600 ? status : 502,
    mediaType,
    userMessage: NEUTRAL_MEDIA_ERROR_MESSAGE,
    debugReason: sanitizedMsg,
  });
}

// ============================================================================
// Supabase Storage Media Upload + Safe Local Video Proxy Store
// ============================================================================

let mediaSupabaseClient: SupabaseClient | null = null;
let verifiedBuckets = new Map<string, { exists: boolean; isPublic: boolean }>();

export function bindMediaSupabaseClient(client: SupabaseClient): void {
  mediaSupabaseClient = client;
  verifiedBuckets.clear();
}

async function ensureSupabaseMediaBucket(
  client: SupabaseClient,
  bucketName: string
): Promise<{ ok: boolean; isPublic: boolean }> {
  const cached = verifiedBuckets.get(bucketName);
  if (cached?.exists) {
    return { ok: true, isPublic: cached.isPublic };
  }

  try {
    const { data: bucketInfo, error: getErr } = await client.storage.getBucket(bucketName);
    if (!getErr && bucketInfo) {
      const isPublic = Boolean(bucketInfo.public);
      verifiedBuckets.set(bucketName, { exists: true, isPublic });
      return { ok: true, isPublic };
    }

    // Attempt one-time automatic bucket creation via service_role key
    const { error: createErr } = await client.storage.createBucket(bucketName, {
      public: true,
    });
    if (!createErr) {
      verifiedBuckets.set(bucketName, { exists: true, isPublic: true });
      return { ok: true, isPublic: true };
    }

    console.warn(
      `[GeminiMediaStorage] Bucket "${bucketName}" unavailable (${createErr.message}); using safe fallback.`
    );
    return { ok: false, isPublic: false };
  } catch (err: any) {
    console.warn(
      `[GeminiMediaStorage] Failed checking bucket "${bucketName}": ${err?.message || err}`
    );
    return { ok: false, isPublic: false };
  }
}

async function uploadBufferToSupabaseMedia(params: {
  buffer: Buffer;
  storagePath: string;
  contentType: string;
}): Promise<string | null> {
  if (!mediaSupabaseClient) {
    console.warn("[GeminiMediaStorage] Supabase client not bound; skipping storage upload.");
    return null;
  }

  const bucket = getSupabaseMediaBucket();
  const bucketStatus = await ensureSupabaseMediaBucket(mediaSupabaseClient, bucket);
  if (!bucketStatus.ok) {
    return null;
  }

  try {
    const { error: uploadErr } = await mediaSupabaseClient.storage
      .from(bucket)
      .upload(params.storagePath, params.buffer, {
        contentType: params.contentType,
        upsert: true,
        cacheControl: "3600",
      });

    if (uploadErr) {
      console.warn(
        `[GeminiMediaStorage] Upload to "${bucket}/${params.storagePath}" failed: ${uploadErr.message}`
      );
      return null;
    }

    if (bucketStatus.isPublic) {
      const { data } = mediaSupabaseClient.storage.from(bucket).getPublicUrl(params.storagePath);
      if (data?.publicUrl) {
        return data.publicUrl;
      }
    }

    const { data: signedData, error: signedErr } = await mediaSupabaseClient.storage
      .from(bucket)
      .createSignedUrl(params.storagePath, 7 * 24 * 3600);

    if (signedErr || !signedData?.signedUrl) {
      console.warn(
        `[GeminiMediaStorage] Failed creating signed URL for "${params.storagePath}": ${
          signedErr?.message || "no signedUrl"
        }`
      );
      return null;
    }

    return signedData.signedUrl;
  } catch (err: any) {
    console.warn(
      `[GeminiMediaStorage] Unexpected storage exception for "${params.storagePath}": ${
        err?.message || err
      }`
    );
    return null;
  }
}

// Temporary local disk/memory store for MP4 video proxy `/api/media/video/:id` when Supabase bucket upload fails
interface TempProxyVideoEntry {
  id: string;
  filePath: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: number;
}

const MAX_TEMP_VIDEOS = 20;
const TEMP_VIDEO_TTL_MS = 30 * 60 * 1000; // 30 minutes
const tempVideoProxyMap = new Map<string, TempProxyVideoEntry>();
const TEMP_VIDEO_DIR = path.join(os.tmpdir(), "axioma-gemini-videos");

function cleanupExpiredTempVideos(): void {
  const now = Date.now();
  for (const [id, entry] of tempVideoProxyMap.entries()) {
    if (now - entry.createdAt > TEMP_VIDEO_TTL_MS) {
      tempVideoProxyMap.delete(id);
      fs.promises.unlink(entry.filePath).catch(() => {});
    }
  }
  while (tempVideoProxyMap.size >= MAX_TEMP_VIDEOS) {
    const oldestKey = tempVideoProxyMap.keys().next().value;
    if (!oldestKey) break;
    const oldEntry = tempVideoProxyMap.get(oldestKey);
    tempVideoProxyMap.delete(oldestKey);
    if (oldEntry) {
      fs.promises.unlink(oldEntry.filePath).catch(() => {});
    }
  }
}

async function storeTempVideoForProxy(buffer: Buffer, mimeType = "video/mp4"): Promise<string> {
  cleanupExpiredTempVideos();
  await fs.promises.mkdir(TEMP_VIDEO_DIR, { recursive: true });
  const id = `${Date.now()}-${randomUUID()}`;
  const filePath = path.join(TEMP_VIDEO_DIR, `${id}.mp4`);
  await fs.promises.writeFile(filePath, buffer);
  tempVideoProxyMap.set(id, {
    id,
    filePath,
    mimeType,
    sizeBytes: buffer.byteLength,
    createdAt: Date.now(),
  });
  const backendBase = (process.env.BACKEND_PUBLIC_URL || "").trim().replace(/\/+$/, "");
  return backendBase ? `${backendBase}/api/media/video/${id}` : `/api/media/video/${id}`;
}

export function getTempProxyVideoEntry(id: string): TempProxyVideoEntry | null {
  const cleanId = (id || "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
  if (!cleanId) return null;
  const entry = tempVideoProxyMap.get(cleanId);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > TEMP_VIDEO_TTL_MS) {
    tempVideoProxyMap.delete(cleanId);
    fs.promises.unlink(entry.filePath).catch(() => {});
    return null;
  }
  if (!fs.existsSync(entry.filePath)) {
    tempVideoProxyMap.delete(cleanId);
    return null;
  }
  return entry;
}

// ============================================================================
// Prompt Normalization Helpers
// ============================================================================

export function detectImageGenerationIntent(prompt: string, hasAttachment = false): boolean {
  return detectDirectMediaIntent(prompt, hasAttachment)?.type === "image";
}

export function detectVideoGenerationIntent(prompt: string, hasAttachment = false): boolean {
  return detectDirectMediaIntent(prompt, hasAttachment)?.type === "video";
}

export function cleanUserPrompt(rawPrompt: string): string {
  return stripVisualCommandPrefix(rawPrompt)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export async function enhancePrompt(
  rawPrompt: string,
  mediaType: "image" | "video" = "image"
): Promise<string> {
  return buildStrictVisualPrompt(rawPrompt, mediaType);
}

export function sanitizeCleanMediaPrompt(rawMediaPrompt: string): string {
  return (rawMediaPrompt || "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ============================================================================
// 1. Native Gemini Image Generation (`generateImageWithGemini`)
// ============================================================================

export interface NativeGeminiImageOutput {
  url: string;
  mimeType: string;
  base64: string;
  buffer: Buffer;
  modelUsed: string;
  aspectRatio: ImageAspectRatio;
  storage: "supabase" | "data-url";
}

/**
 * Generates an image 100% natively via `@google/genai` (`IMAGE_MODEL`):
 * - Branch A (`imagen*`): `ai.models.generateImages({ model, prompt, config: { numberOfImages: 1, aspectRatio, outputMimeType: "image/jpeg" } })`
 *   (with `v1beta` `:predict` fallback if SDK v3.6.1 gates `generateImages` on `vertexai: false`).
 * - Branch B (`gemini*`): `ai.models.generateContent({ model, contents: prompt, config: { responseModalities: ["IMAGE", "TEXT"], imageConfig: { aspectRatio } } })`
 *   (auto-retries without `imageConfig` if rejected with 400).
 * - Uploads buffer to Supabase Storage (`images/<timestamp>-<uuid>.jpg`) and falls back to `data:${mimeType};base64,${base64}` if storage is unavailable.
 */
export async function generateImageWithGemini(
  prompt: string,
  aspectRatio?: string,
  options?: { signal?: AbortSignal }
): Promise<NativeGeminiImageOutput> {
  const cleanPrompt = sanitizeCleanMediaPrompt(prompt);
  if (!cleanPrompt) {
    throw new GeminiMediaError({
      code: "media_gen_failed",
      httpStatus: 400,
      mediaType: "image",
      userMessage: "Deskripsi objek gambar tidak boleh kosong.",
      debugReason: "Empty image prompt",
    });
  }

  const activeModel = getActiveGeminiImageModel();
  const normalizedModelLower = activeModel.replace(/^models\//i, "").toLowerCase();
  const resolvedRatio = normalizeImageAspectRatio(aspectRatio, cleanPrompt);
  const apiKey = getGeminiApiKey();

  try {
    const ai = getGoogleGenAIClient();
    let rawBase64 = "";
    let mimeType = "image/jpeg";

    if (normalizedModelLower.startsWith("imagen")) {
      // Path A: Imagen (`ai.models.generateImages`)
      try {
        const response = await ai.models.generateImages({
          model: activeModel,
          prompt: cleanPrompt,
          config: {
            numberOfImages: 1,
            aspectRatio: resolvedRatio,
            outputMimeType: "image/jpeg",
            ...(options?.signal ? { abortSignal: options.signal } : {}),
          },
        });
        rawBase64 = String(response.generatedImages?.[0]?.image?.imageBytes || "").trim();
        mimeType = response.generatedImages?.[0]?.image?.mimeType || "image/jpeg";
      } catch (sdkErr: any) {
        const sdkMsg = String(sdkErr?.message || "");
        if (sdkMsg.includes("only supported by the Gemini Enterprise Agent Platform") && apiKey) {
          // Direct official Gemini API v1beta `:predict` call for AI Studio keys in SDK v3.6+
          const modelIdClean = activeModel.replace(/^models\//i, "");
          const predictRes = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
              modelIdClean
            )}:predict`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "x-goog-api-key": apiKey,
              },
              body: JSON.stringify({
                instances: [{ prompt: cleanPrompt }],
                parameters: {
                  sampleCount: 1,
                  aspectRatio: resolvedRatio,
                  outputMimeType: "image/jpeg",
                },
              }),
              signal: options?.signal,
            }
          );
          if (!predictRes.ok) {
            const errBody = await predictRes.text().catch(() => "");
            const httpErr: any = new Error(
              errBody || `Imagen predict HTTP ${predictRes.status}`
            );
            httpErr.status = predictRes.status;
            throw httpErr;
          }
          const predictJson = (await predictRes.json()) as any;
          rawBase64 = String(
            predictJson?.predictions?.[0]?.bytesBase64Encoded ||
              predictJson?.generatedImages?.[0]?.image?.imageBytes ||
              ""
          ).trim();
          mimeType = predictJson?.predictions?.[0]?.mimeType || "image/jpeg";
        } else {
          throw sdkErr;
        }
      }
    } else {
      // Path B: Gemini Multimodal Image Generation (`ai.models.generateContent`)
      let response;
      try {
        response = await ai.models.generateContent({
          model: activeModel,
          contents: cleanPrompt,
          config: {
            responseModalities: ["IMAGE", "TEXT"],
            imageConfig: {
              aspectRatio: resolvedRatio,
            },
            safetySettings: PERMISSIVE_SAFETY_SETTINGS,
            ...(options?.signal ? { abortSignal: options.signal } : {}),
          },
        });
      } catch (firstErr: any) {
        const status = firstErr?.status ?? firstErr?.statusCode;
        const msgLower = String(firstErr?.message || firstErr || "").toLowerCase();
        const isImageConfigRejected =
          status === 400 &&
          (msgLower.includes("imageconfig") ||
            msgLower.includes("image_config") ||
            msgLower.includes("aspectratio") ||
            msgLower.includes("aspect_ratio") ||
            msgLower.includes("invalid argument") ||
            msgLower.includes("unknown name"));

        if (isImageConfigRejected) {
          console.warn(
            `[GeminiImage] Model "${activeModel}" rejected imageConfig (400); retrying without imageConfig...`
          );
          response = await ai.models.generateContent({
            model: activeModel,
            contents: cleanPrompt,
            config: {
              responseModalities: ["IMAGE", "TEXT"],
              safetySettings: PERMISSIVE_SAFETY_SETTINGS,
              ...(options?.signal ? { abortSignal: options.signal } : {}),
            },
          });
        } else {
          throw firstErr;
        }
      }

      const parts = response?.candidates?.[0]?.content?.parts || [];
      const inlinePart = parts.find((p: any) => Boolean(p?.inlineData?.data));
      rawBase64 = String(inlinePart?.inlineData?.data || "").trim();
      mimeType = String(inlinePart?.inlineData?.mimeType || "image/jpeg").trim() || "image/jpeg";

      if (!rawBase64) {
        const finishReason = response?.candidates?.[0]?.finishReason;
        if (finishReason && String(finishReason).toUpperCase().includes("SAFETY")) {
          const safetyErr: any = new Error(`Blocked by safety policy (${finishReason})`);
          safetyErr.status = 400;
          throw safetyErr;
        }
      }
    }

    const cleanBase64 = rawBase64.includes(",") ? rawBase64.split(",")[1] || "" : rawBase64;
    if (!cleanBase64 || cleanBase64.length < 64) {
      throw new Error(`Model "${activeModel}" returned empty image bytes.`);
    }

    const imageBuffer = Buffer.from(cleanBase64, "base64");
    const storagePath = `images/${Date.now()}-${randomUUID()}.jpg`;
    const uploadedUrl = await uploadBufferToSupabaseMedia({
      buffer: imageBuffer,
      storagePath,
      contentType: mimeType,
    });

    if (uploadedUrl) {
      return {
        url: uploadedUrl,
        mimeType,
        base64: cleanBase64,
        buffer: imageBuffer,
        modelUsed: activeModel,
        aspectRatio: resolvedRatio,
        storage: "supabase",
      };
    }

    console.warn(
      `[GeminiMediaStorage] Falling back to inline base64 data URL for generated image (${imageBuffer.byteLength} bytes).`
    );
    return {
      url: `data:${mimeType};base64,${cleanBase64}`,
      mimeType,
      base64: cleanBase64,
      buffer: imageBuffer,
      modelUsed: activeModel,
      aspectRatio: resolvedRatio,
      storage: "data-url",
    };
  } catch (err: any) {
    throw classifyAndLogGeminiMediaError(err, "image", activeModel);
  }
}

// ============================================================================
// 2. Native Gemini Video Generation / Veo (`generateVideoWithGemini`)
// ============================================================================

export interface VideoProgressUpdate {
  elapsedMs: number;
  pollCount: number;
  percent: number;
  message: string;
}

export interface NativeGeminiVideoOutput {
  url: string;
  mimeType: string;
  modelUsed: string;
  aspectRatio: VideoAspectRatio;
  storage: "supabase" | "backend-proxy";
}

const VIDEO_POLL_INTERVAL_MS = 7_000; // 7 seconds (within 6–8s window)
const VIDEO_MAX_TIMEOUT_MS = 180_000; // Max 3 minutes safe timeout

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      return reject(new Error("Permintaan dibatalkan sebelum video selesai."));
    }
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timer = null;
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      reject(new Error("Permintaan dibatalkan sebelum video selesai."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Generates a video 100% natively via `@google/genai` Veo (`VIDEO_MODEL`):
 * 1. Starts job via `ai.models.generateVideos({ model: VIDEO_MODEL, prompt, config: { aspectRatio, numberOfVideos: 1 } })`
 * 2. Polls `ai.operations.getVideosOperation({ operation })` every 7s up to 3 minutes, calling `onProgress` on every tick
 * 3. Reads `operation.response?.generatedVideos?.[0]?.video?.uri`
 * 4. Downloads MP4 server-side with `headers: { "x-goog-api-key": apiKey }` (NEVER exposing Google URI or API key to frontend)
 * 5. Uploads MP4 to Supabase Storage (`videos/<timestamp>-<uuid>.mp4`), falling back to `/api/media/video/:id` proxy if storage fails.
 */
export async function generateVideoWithGemini(
  prompt: string,
  aspectRatio?: string,
  onProgress?: (update: VideoProgressUpdate) => void | Promise<void>,
  options?: { signal?: AbortSignal; durationSeconds?: number }
): Promise<NativeGeminiVideoOutput> {
  const cleanPrompt = sanitizeCleanMediaPrompt(prompt);
  if (!cleanPrompt) {
    throw new GeminiMediaError({
      code: "media_gen_failed",
      httpStatus: 400,
      mediaType: "video",
      userMessage: "Deskripsi adegan video tidak boleh kosong.",
      debugReason: "Empty video prompt",
    });
  }

  const activeVideoModel = getActiveGeminiVideoModel();
  const resolvedRatio = normalizeVideoAspectRatio(aspectRatio, cleanPrompt);
  const veoSupportedRatio: "16:9" | "9:16" = resolvedRatio === "9:16" ? "9:16" : "16:9";
  const clampedDuration =
    typeof options?.durationSeconds === "number" && Number.isFinite(options.durationSeconds)
      ? Math.min(8, Math.max(5, Math.round(options.durationSeconds)))
      : 5;
  const apiKey = getGeminiApiKey();
  const signal = options?.signal;
  const startedAt = Date.now();
  let downloadTimeoutId: ReturnType<typeof setTimeout> | null = null;

  try {
    if (!apiKey) {
      throw new Error("Missing GEMINI_API_KEY environment variable.");
    }

    const ai = getGoogleGenAIClient();
    let useRestOperationPolling = false;
    let restOperationName = "";
    let operation: any = null;

    await onProgress?.({
      elapsedMs: 0,
      pollCount: 0,
      percent: 10,
      message: "Memulai perenderan adegan video...",
    });

    try {
      operation = await ai.models.generateVideos({
        model: activeVideoModel,
        prompt: cleanPrompt,
        config: {
          aspectRatio: veoSupportedRatio,
          numberOfVideos: 1,
          durationSeconds: clampedDuration,
          ...(signal ? { abortSignal: signal } : {}),
        },
      });
    } catch (sdkVideoErr: any) {
      const sdkMsg = String(sdkVideoErr?.message || "");
      const sdkMsgLower = sdkMsg.toLowerCase();
      if (
        (sdkVideoErr?.status === 400 || sdkMsgLower.includes("400")) &&
        sdkMsgLower.includes("duration")
      ) {
        operation = await ai.models.generateVideos({
          model: activeVideoModel,
          prompt: cleanPrompt,
          config: {
            aspectRatio: veoSupportedRatio,
            numberOfVideos: 1,
            ...(signal ? { abortSignal: signal } : {}),
          },
        });
      } else if (sdkMsg.includes("only supported by the Gemini Enterprise Agent Platform")) {
        // Fallback to official Gemini API v1beta `:predictLongRunning` for AI Studio keys in SDK v3.6+
        const modelIdClean = activeVideoModel.replace(/^models\//i, "");
        const startRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
            modelIdClean
          )}:predictLongRunning`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "x-goog-api-key": apiKey,
            },
            body: JSON.stringify({
              instances: [{ prompt: cleanPrompt }],
              parameters: {
                aspectRatio: veoSupportedRatio,
                sampleCount: 1,
                durationSeconds: clampedDuration,
              },
            }),
            signal,
          }
        );

        if (!startRes.ok) {
          const errText = await startRes.text().catch(() => "");
          const httpErr: any = new Error(
            errText || `Veo predictLongRunning HTTP ${startRes.status}`
          );
          httpErr.status = startRes.status;
          throw httpErr;
        }

        const opData = (await startRes.json()) as any;
        if (opData?.done) {
          operation = opData;
        } else if (typeof opData?.name === "string" && opData.name.trim()) {
          useRestOperationPolling = true;
          restOperationName = opData.name.trim().replace(/^\/+/, "");
          operation = opData;
        } else {
          throw new Error("Veo operation did not return a valid operation name.");
        }
      } else {
        throw sdkVideoErr;
      }
    }

    let pollCount = 0;
    while (!operation?.done) {
      if (signal?.aborted) {
        throw new Error("Permintaan dibatalkan sebelum video selesai.");
      }

      const elapsedBeforeSleep = Date.now() - startedAt;
      if (elapsedBeforeSleep >= VIDEO_MAX_TIMEOUT_MS) {
        const timeoutErr: any = new Error(
          `Veo video polling timed out after ${Math.round(elapsedBeforeSleep / 1000)}s`
        );
        timeoutErr.status = 504;
        throw timeoutErr;
      }

      await sleepWithAbort(VIDEO_POLL_INTERVAL_MS, signal);
      pollCount += 1;

      if (useRestOperationPolling) {
        const pollRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/${restOperationName}`,
          {
            headers: {
              "x-goog-api-key": apiKey,
            },
            signal,
          }
        );
        if (!pollRes.ok) {
          const pollErrText = await pollRes.text().catch(() => "");
          const pollHttpErr: any = new Error(
            pollErrText || `Veo poll HTTP ${pollRes.status}`
          );
          pollHttpErr.status = pollRes.status;
          throw pollHttpErr;
        }
        operation = await pollRes.json();
      } else {
        operation = await ai.operations.getVideosOperation({
          operation,
          config: signal ? { abortSignal: signal } : undefined,
        });
      }

      const elapsedMs = Date.now() - startedAt;
      // Stepped & smooth milestones (30% -> 55% -> 80% -> 90%) while Veo renders frames
      const milestonePercent =
        pollCount === 1
          ? 30
          : pollCount === 2
          ? 55
          : pollCount === 3
          ? 80
          : Math.min(90, 80 + Math.min(10, (pollCount - 3) * 3));
      const stageText =
        milestonePercent <= 35
          ? "Menyusun komposisi & gerakan kamera..."
          : milestonePercent <= 60
          ? "Merender frame sinematik..."
          : "Memoles pencahayaan & detail gerakan...";

      await onProgress?.({
        elapsedMs,
        pollCount,
        percent: milestonePercent,
        message: stageText,
      });
    }

    if (operation?.error) {
      const opErr: any = new Error(
        typeof operation.error?.message === "string"
          ? operation.error.message
          : JSON.stringify(operation.error)
      );
      if (typeof operation.error?.code === "number") {
        opErr.status = operation.error.code;
      }
      throw opErr;
    }

    const generatedVideoObj =
      operation?.response?.generatedVideos?.[0]?.video ||
      operation?.response?.generateVideoResponse?.generatedSamples?.[0]?.video ||
      operation?.response?.videos?.[0];

    const videoUri =
      typeof generatedVideoObj?.uri === "string" ? generatedVideoObj.uri.trim() : "";
    const inlineVideoBytes =
      typeof generatedVideoObj?.videoBytes === "string"
        ? generatedVideoObj.videoBytes.trim()
        : "";

    let mp4Buffer: Buffer;

    if (inlineVideoBytes) {
      const cleanB64 = inlineVideoBytes.includes(",")
        ? inlineVideoBytes.split(",")[1] || ""
        : inlineVideoBytes;
      mp4Buffer = Buffer.from(cleanB64, "base64");
    } else if (videoUri) {
      await onProgress?.({
        elapsedMs: Date.now() - startedAt,
        pollCount,
        percent: 94,
        message: "Mengunduh & menyimpan video...",
      });

      const downloadController = new AbortController();
      const onParentAbort = () => downloadController.abort();
      signal?.addEventListener("abort", onParentAbort, { once: true });
      downloadTimeoutId = setTimeout(() => downloadController.abort(), 45_000);

      try {
        const downloadRes = await fetch(videoUri, {
          headers: {
            "x-goog-api-key": apiKey,
          },
          redirect: "follow",
          signal: downloadController.signal,
        });

        if (!downloadRes.ok) {
          const dlErrText = await downloadRes.text().catch(() => "");
          const dlErr: any = new Error(
            dlErrText || `Failed downloading generated video (HTTP ${downloadRes.status})`
          );
          dlErr.status = downloadRes.status;
          throw dlErr;
        }

        mp4Buffer = Buffer.from(await downloadRes.arrayBuffer());
      } finally {
        if (downloadTimeoutId !== null) {
          clearTimeout(downloadTimeoutId);
          downloadTimeoutId = null;
        }
        signal?.removeEventListener("abort", onParentAbort);
      }
    } else {
      throw new Error(`Model "${activeVideoModel}" finished without returning a video URI.`);
    }

    if (!mp4Buffer || mp4Buffer.byteLength < 512) {
      throw new Error("Downloaded video buffer is empty or corrupted.");
    }

    const storagePath = `videos/${Date.now()}-${randomUUID()}.mp4`;
    const uploadedVideoUrl = await uploadBufferToSupabaseMedia({
      buffer: mp4Buffer,
      storagePath,
      contentType: "video/mp4",
    });

    if (uploadedVideoUrl) {
      return {
        url: uploadedVideoUrl,
        mimeType: "video/mp4",
        modelUsed: activeVideoModel,
        aspectRatio: resolvedRatio,
        storage: "supabase",
      };
    }

    const proxyUrl = await storeTempVideoForProxy(mp4Buffer, "video/mp4");
    console.warn(
      `[GeminiMediaStorage] Supabase video upload unavailable; serving clean proxy URL ${proxyUrl}`
    );

    return {
      url: proxyUrl,
      mimeType: "video/mp4",
      modelUsed: activeVideoModel,
      aspectRatio: resolvedRatio,
      storage: "backend-proxy",
    };
  } catch (err: any) {
    throw classifyAndLogGeminiMediaError(err, "video", activeVideoModel);
  } finally {
    if (downloadTimeoutId !== null) {
      clearTimeout(downloadTimeoutId);
      downloadTimeoutId = null;
    }
  }
}

// ============================================================================
// 1b. Cloudflare Workers AI Image Generation (`generateImageWithCloudflare`)
// ============================================================================

/**
 * Generates a watermark-free image via Cloudflare Workers AI (`@cf/black-forest-labs/flux-1-schnell` by default):
 * - Reads `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, and `CLOUDFLARE_IMAGE_MODEL` strictly from `process.env` with `.trim()`.
 * - Supports both `application/json` (`data.result.image` base64) and binary `image/*` responses.
 * - Uploads image buffer to Supabase Storage (`images/<timestamp>-<uuid>.jpg`) and falls back to `data:${mimeType};base64,${base64}` if storage fails.
 */
const CLOUDFLARE_IMAGE_FALLBACK_MODELS: readonly string[] = [
  "@cf/black-forest-labs/flux-1-schnell",
  "@cf/bytedance/stable-diffusion-xl-lightning",
  "@cf/stabilityai/stable-diffusion-xl-base-1.0",
];

function resolveCloudflareImageModelChain(): string[] {
  const primary = getActiveCloudflareImageModel();
  const chain: string[] = [primary];
  for (const fb of CLOUDFLARE_IMAGE_FALLBACK_MODELS) {
    if (!chain.includes(fb)) {
      chain.push(fb);
    }
  }
  return chain;
}

export async function generateImageWithCloudflare(
  prompt: string,
  aspectRatio?: string,
  options?: { signal?: AbortSignal; skipStorageUpload?: boolean }
): Promise<NativeGeminiImageOutput> {
  const cleanPrompt = sanitizeCleanMediaPrompt(prompt);
  if (!cleanPrompt) {
    throw new GeminiMediaError({
      code: "media_gen_failed",
      httpStatus: 400,
      mediaType: "image",
      userMessage: "Deskripsi objek gambar tidak boleh kosong.",
      debugReason: "Empty image prompt",
    });
  }

  const accountId = (process.env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const apiToken = (process.env.CLOUDFLARE_API_TOKEN || "").trim();
  const modelChain = resolveCloudflareImageModelChain();
  const resolvedRatio = normalizeImageAspectRatio(aspectRatio, cleanPrompt);

  if (!accountId || !apiToken) {
    logAxiomaFatal({
      feature: "image_generation",
      provider: "cloudflare",
      model: modelChain[0],
      status: 500,
      message: "Missing CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_API_TOKEN in environment.",
    });
    throw new GeminiMediaError({
      code: "media_gen_failed",
      httpStatus: 503,
      mediaType: "image",
      userMessage: NEUTRAL_MEDIA_ERROR_MESSAGE,
      debugReason: "Missing CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_API_TOKEN",
    });
  }

  const dims: { width: number; height: number } =
    resolvedRatio === "16:9"
      ? { width: 1024, height: 576 }
      : resolvedRatio === "9:16"
      ? { width: 576, height: 1024 }
      : resolvedRatio === "4:3"
      ? { width: 1024, height: 768 }
      : resolvedRatio === "3:4"
      ? { width: 768, height: 1024 }
      : { width: 1024, height: 1024 };

  let lastErr: any = null;
  let lastModel = modelChain[0]!;

  for (const model of modelChain) {
    lastModel = model;
    if (options?.signal?.aborted) {
      throw new GeminiMediaError({
        code: "media_aborted",
        httpStatus: 499,
        mediaType: "image",
        userMessage: "Pembuatan gambar dibatalkan.",
        debugReason: "Aborted before Cloudflare model attempt",
      });
    }

    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`;
    const isFluxModel = model.toLowerCase().includes("flux");
    const primaryRequestBody = isFluxModel
      ? resolvedRatio === "1:1"
        ? { prompt: cleanPrompt, steps: 8 }
        : { prompt: cleanPrompt, steps: 8, width: dims.width, height: dims.height }
      : resolvedRatio === "1:1"
        ? { prompt: cleanPrompt }
        : { prompt: cleanPrompt, width: dims.width, height: dims.height };

    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    options?.signal?.addEventListener("abort", onParentAbort, { once: true });
    const timeoutId = setTimeout(() => controller.abort(), 35_000);

    try {
      let res = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(primaryRequestBody),
        signal: controller.signal,
      });

      // If model schema rejects custom width/height with 400, immediately retry clean default body
      if (!res.ok && res.status === 400 && resolvedRatio !== "1:1") {
        res = await fetch(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(
            isFluxModel ? { prompt: cleanPrompt, steps: 8 } : { prompt: cleanPrompt }
          ),
          signal: controller.signal,
        });
      }

      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        const safeErrDetails = sanitizeMediaSecretString(errBody).slice(0, 600);
        console.warn("[CloudflareImageFallback]", {
          model,
          status: res.status,
          details: safeErrDetails,
        });
        lastErr = new GeminiMediaError({
          code:
            res.status === 429 || res.status === 403
              ? "media_billing_or_quota"
              : "media_gen_failed",
          httpStatus: res.status >= 400 && res.status < 600 ? res.status : 502,
          mediaType: "image",
          userMessage: NEUTRAL_MEDIA_ERROR_MESSAGE,
          debugReason: `Cloudflare HTTP ${res.status} (${model}): ${safeErrDetails}`,
        });
        continue;
      }

      const contentType = (res.headers.get("content-type") || "").toLowerCase();
      let imageBuffer: Buffer;
      let mimeType = "image/jpeg";

      if (contentType.includes("application/json")) {
        const data = (await res.json()) as any;
        if (data?.success === false) {
          const cfErrors = sanitizeMediaSecretString(JSON.stringify(data?.errors || data)).slice(
            0,
            500
          );
          console.warn("[CloudflareImageFallback]", { model, details: cfErrors });
          lastErr = new GeminiMediaError({
            code: "media_gen_failed",
            httpStatus: 502,
            mediaType: "image",
            userMessage: NEUTRAL_MEDIA_ERROR_MESSAGE,
            debugReason: `Cloudflare JSON error (${model}): ${cfErrors}`,
          });
          continue;
        }

        const rawB64 = typeof data?.result?.image === "string" ? data.result.image.trim() : "";
        const cleanBase64 = rawB64.includes(",") ? rawB64.split(",")[1] || "" : rawB64;
        if (!cleanBase64 || cleanBase64.length < 64) {
          lastErr = new GeminiMediaError({
            code: "media_gen_failed",
            httpStatus: 502,
            mediaType: "image",
            userMessage: NEUTRAL_MEDIA_ERROR_MESSAGE,
            debugReason: `Empty data.result.image from Cloudflare (${model})`,
          });
          continue;
        }

        imageBuffer = Buffer.from(cleanBase64, "base64");
        mimeType = "image/jpeg";
      } else if (contentType.startsWith("image/")) {
        const arrayBuf = await res.arrayBuffer();
        imageBuffer = Buffer.from(arrayBuf);
        mimeType = contentType.split(";")[0]?.trim() || "image/jpeg";
      } else {
        const arrayBuf = await res.arrayBuffer();
        imageBuffer = Buffer.from(arrayBuf);
        mimeType = "image/jpeg";
      }

      if (!imageBuffer || imageBuffer.byteLength < 256) {
        lastErr = new GeminiMediaError({
          code: "media_gen_failed",
          httpStatus: 502,
          mediaType: "image",
          userMessage: NEUTRAL_MEDIA_ERROR_MESSAGE,
          debugReason: `Cloudflare returned empty binary image buffer (${model})`,
        });
        continue;
      }

      const base64 = imageBuffer.toString("base64");
      if (!options?.skipStorageUpload) {
        try {
          const storagePath = `images/${Date.now()}-${randomUUID()}.jpg`;
          const uploadedUrl = await uploadBufferToSupabaseMedia({
            buffer: imageBuffer,
            storagePath,
            contentType: mimeType,
          });

          if (uploadedUrl) {
            return {
              url: uploadedUrl,
              mimeType,
              base64,
              buffer: imageBuffer,
              modelUsed: model,
              aspectRatio: resolvedRatio,
              storage: "supabase",
            };
          }
        } catch (storageErr) {
          console.warn("[IMAGE_STORAGE_SKIP]", sanitizeMediaSecretString(storageErr));
        }

        console.warn(
          `[GeminiMediaStorage] Supabase upload unavailable; using inline base64 fallback for Cloudflare image (${imageBuffer.byteLength} bytes).`
        );
      }

      return {
        url: `data:${mimeType};base64,${base64}`,
        mimeType,
        base64,
        buffer: imageBuffer,
        modelUsed: model,
        aspectRatio: resolvedRatio,
        storage: "data-url",
      };
    } catch (err: any) {
      if (options?.signal?.aborted) {
        throw new GeminiMediaError({
          code: "media_aborted",
          httpStatus: 499,
          mediaType: "image",
          userMessage: "Pembuatan gambar dibatalkan.",
          debugReason: sanitizeMediaSecretString(err?.message || err),
        });
      }
      const safeMsg = sanitizeMediaSecretString(err?.message || err);
      console.warn("[CloudflareImageFallback]", { model, message: safeMsg });
      lastErr =
        err instanceof GeminiMediaError
          ? err
          : new GeminiMediaError({
              code: "media_gen_failed",
              httpStatus: 502,
              mediaType: "image",
              userMessage: NEUTRAL_MEDIA_ERROR_MESSAGE,
              debugReason: `${model}: ${safeMsg}`,
            });
    } finally {
      clearTimeout(timeoutId);
      options?.signal?.removeEventListener("abort", onParentAbort);
    }
  }

  logAxiomaFatal({
    feature: "image_generation",
    provider: "cloudflare",
    model: lastModel,
    status: lastErr?.httpStatus ?? 502,
    message: lastErr?.debugReason || lastErr?.message || "All Cloudflare image models failed",
  });
  throw (
    lastErr ||
    new GeminiMediaError({
      code: "media_gen_failed",
      httpStatus: 502,
      mediaType: "image",
      userMessage: NEUTRAL_MEDIA_ERROR_MESSAGE,
      debugReason: "All Cloudflare image fallback models failed",
    })
  );
}

/**
 * Dispatches image generation to `generateImageWithCloudflare` when `IMAGE_PROVIDER === "cloudflare"`
 * (or by default whenever Cloudflare credentials are configured), while keeping `generateImageWithGemini`
 * ready for `IMAGE_PROVIDER === "gemini"`.
 */
export async function generateActiveImage(
  prompt: string,
  aspectRatio?: string,
  options?: { signal?: AbortSignal; skipStorageUpload?: boolean }
): Promise<NativeGeminiImageOutput> {
  const provider = resolveActiveImageProvider();
  if (provider === "cloudflare") {
    return generateImageWithCloudflare(prompt, aspectRatio, options);
  }
  return generateImageWithGemini(prompt, aspectRatio, options);
}

// ============================================================================
// 2b. Free Cinematic Slideshow Video Engine (`generateVideoWithSlideshow`)
// ============================================================================

export const MIN_VIDEO_DURATION_SECONDS = 5;
export const MAX_VIDEO_DURATION_SECONDS = 60;
export const DEFAULT_VIDEO_DURATION_SECONDS = 10;
const SLIDESHOW_FPS = 16;

function clampVideoDuration(value: number): number {
  return Math.min(
    Math.max(Math.round(value), MIN_VIDEO_DURATION_SECONDS),
    MAX_VIDEO_DURATION_SECONDS
  );
}

/**
 * Resolves the requested video duration (seconds):
 * 1. Uses `toolDurationSeconds` (from Gemini Function Calling) when it is a valid number.
 * 2. Otherwise parses the user's text (e.g. "15 detik", "30 sec", "1 menit", "1 menit 30 detik", "2 minutes").
 * 3. Falls back to `DEFAULT_VIDEO_DURATION_SECONDS` (10s).
 * The result is always clamped to the safe range 5–60 seconds.
 */
export function extractRequestedDuration(
  userText?: string,
  toolDurationSeconds?: number | null
): number {
  if (
    typeof toolDurationSeconds === "number" &&
    Number.isFinite(toolDurationSeconds) &&
    toolDurationSeconds > 0
  ) {
    return clampVideoDuration(toolDurationSeconds);
  }

  const text = String(userText || "");
  let totalSeconds = 0;
  let matched = false;

  const minuteRegex = /(\d+(?:[.,]\d+)?)\s*(menit|mnt|minutes?|mins?|分钟|分鐘|分|분)/gi;
  const secondRegex = /(\d+(?:[.,]\d+)?)\s*(detik|dtk|seconds?|secs?|sec|秒|초)/gi;

  let m: RegExpExecArray | null;
  while ((m = minuteRegex.exec(text)) !== null) {
    const n = Number.parseFloat((m[1] || "").replace(",", "."));
    if (Number.isFinite(n)) {
      totalSeconds += n * 60;
      matched = true;
    }
  }
  while ((m = secondRegex.exec(text)) !== null) {
    const n = Number.parseFloat((m[1] || "").replace(",", "."));
    if (Number.isFinite(n)) {
      totalSeconds += n;
      matched = true;
    }
  }

  if (matched && totalSeconds > 0) {
    return clampVideoDuration(totalSeconds);
  }
  return DEFAULT_VIDEO_DURATION_SECONDS;
}

/** `<=15s → 3 scenes`, `<=30s → 5`, `<=45s → 6`, `>45s (up to 60s) → 8`. */
export function computeSlideshowSceneCount(durationSeconds: number): number {
  if (durationSeconds <= 15) return 3;
  if (durationSeconds <= 30) return 5;
  if (durationSeconds <= 45) return 6;
  return 8;
}

const FALLBACK_SHOT_TEMPLATES: readonly string[] = [
  "Wide cinematic establishing shot of {p}, rich atmospheric lighting, ultra-detailed film photography",
  "Dynamic medium tracking shot of {p}, natural motion and depth of field, cohesive colors",
  "Low-angle dramatic perspective of {p}, strong depth, cinematic color grading",
  "Detailed side-angle shot of {p}, soft volumetric light, crisp textures",
  "Aerial sweeping view of {p}, expansive composition, golden-hour tones",
  "Intimate over-the-shoulder shot of {p}, shallow depth of field, warm highlights",
  "Slow push-in shot of {p}, moody atmosphere, subtle haze and light rays",
  "Dramatic close-up finale shot of {p}, warm rim lighting, sharp focus, photorealistic cinematic finish",
];

function buildFallbackSlideshowScenes(cleanPrompt: string, sceneCount: number): string[] {
  const scenes: string[] = [];
  for (let i = 0; i < sceneCount; i++) {
    // First = establishing shot, last = closing close-up, middle scenes cycle through variations.
    const template =
      i === 0
        ? FALLBACK_SHOT_TEMPLATES[0]!
        : i === sceneCount - 1
          ? FALLBACK_SHOT_TEMPLATES[FALLBACK_SHOT_TEMPLATES.length - 1]!
          : FALLBACK_SHOT_TEMPLATES[1 + ((i - 1) % (FALLBACK_SHOT_TEMPLATES.length - 2))]!;
    scenes.push(`${template.replace("{p}", cleanPrompt)}, no text, no watermark`);
  }
  return scenes;
}

async function planSlideshowStoryboard(
  cleanPrompt: string,
  sceneCount: number,
  durationSeconds: number,
  signal?: AbortSignal
): Promise<string[]> {
  const fallbackScenes = buildFallbackSlideshowScenes(cleanPrompt, sceneCount);
  if (!getGeminiApiKey()) {
    return fallbackScenes;
  }

  const storyboardInstruction = [
    `Break the following video concept into a JSON array of EXACTLY ${sceneCount} sequential, visually coherent English cinematic scene descriptions for an AI image generator.`,
    "Rules:",
    `1. Output ONLY a raw JSON array of ${sceneCount} strings.`,
    `2. Keep the same main subject, environment, time of day, and visual style across all ${sceneCount} scenes so they flow as one continuous ${durationSeconds}-second video.`,
    "3. Progress the story in order: opening/establishing -> core action/development -> closing/finale.",
    "4. Each scene string must be 18–45 words, purely visual English, with NO watermarks or random text.",
    "",
    `Video concept: ${cleanPrompt}`,
  ].join("\n");

  try {
    const ai = getGoogleGenAIClient();
    const { result: rawModelText } = await withGeminiFallback(
      getFastModelChain(),
      async (modelName, stepSignal) => {
        const response = await ai.models.generateContent({
          model: modelName,
          contents: storyboardInstruction,
          config: {
            responseMimeType: "application/json",
            temperature: 0.5,
            safetySettings: PERMISSIVE_SAFETY_SETTINGS,
            ...(stepSignal ? { abortSignal: stepSignal } : {}),
          },
        });
        return String(response?.text || "");
      },
      {
        abortSignal: signal,
        timeoutMs: 25_000,
        purpose: "slideshow_storyboard",
      }
    );

    const rawText = rawModelText
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();

    if (!rawText) {
      return fallbackScenes;
    }

    const parsed = JSON.parse(rawText);
    const candidateArray = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.scenes)
        ? parsed.scenes
        : null;

    if (!candidateArray) {
      return fallbackScenes;
    }

    const cleaned: string[] = candidateArray
      .map((item: unknown) => (typeof item === "string" ? sanitizeCleanMediaPrompt(item) : ""))
      .filter((s: string) => s.length >= 10);

    if (cleaned.length === 0) {
      return fallbackScenes;
    }

    // Too many → trim; too few → pad the remainder with deterministic fallback shots.
    const result = cleaned.slice(0, sceneCount);
    for (let i = result.length; i < sceneCount; i++) {
      result.push(fallbackScenes[i]!);
    }
    return result;
  } catch (err: any) {
    if (signal?.aborted) {
      throw err;
    }
    console.warn(
      `[SlideshowStoryboard] Falling back to ${sceneCount} deterministic shot variations: ${sanitizeMediaSecretString(
        err?.message || err
      )}`
    );
    return fallbackScenes;
  }
}

function getSlideshowVideoGeometry(aspectRatio: VideoAspectRatio): {
  outW: number;
  outH: number;
  overscanW: number;
  overscanH: number;
} {
  if (aspectRatio === "9:16") {
    return { outW: 406, outH: 720, overscanW: 488, overscanH: 864 };
  }
  if (aspectRatio === "1:1") {
    return { outW: 576, outH: 576, overscanW: 692, overscanH: 692 };
  }
  return { outW: 720, outH: 406, overscanW: 864, overscanH: 488 };
}

/**
 * Builds the FFmpeg arguments for an N-scene slideshow.
 * Duration formula:
 *   secondsPerScene = durationSeconds / sceneCount
 *   framesPerScene  = ceil(secondsPerScene * fps)      (zoompan d=framesPerScene:fps=fps)
 *   total frames    = sceneCount * framesPerScene >= durationSeconds * fps
 *   output `-t durationSeconds` trims the tail so the file is exactly the requested length.
 */
export function buildSlideshowFfmpegArgs(params: {
  scenePaths: string[];
  outputPath: string;
  aspectRatio: VideoAspectRatio;
  durationSeconds: number;
  fps?: number;
}): string[] {
  const { scenePaths, outputPath, aspectRatio, durationSeconds } = params;
  const fps = params.fps ?? SLIDESHOW_FPS;
  const sceneCount = scenePaths.length;
  const { outW, outH, overscanW, overscanH } = getSlideshowVideoGeometry(aspectRatio);

  const secondsPerScene = Number((durationSeconds / sceneCount).toFixed(2));
  const framesPerScene = Math.max(1, Math.ceil(secondsPerScene * fps));
  const fadeDur = Math.min(0.25, secondsPerScene / 4);
  const fadeOutStart = Math.max(0, secondsPerScene - fadeDur).toFixed(2);
  const zoomStep = (0.12 / framesPerScene).toFixed(6);

  const filterParts: string[] = [];
  for (let i = 0; i < sceneCount; i++) {
    const zoomExpr =
      i % 2 === 0
        ? `min(zoom+${zoomStep},1.12)`
        : `if(eq(on,1),1.12,max(1.0,zoom-${zoomStep}))`;
    filterParts.push(
      `[${i}:v]scale=${overscanW}:${overscanH}:force_original_aspect_ratio=increase,crop=${overscanW}:${overscanH},setsar=1,zoompan=z='${zoomExpr}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${framesPerScene}:s=${outW}x${outH}:fps=${fps},fade=t=in:st=0:d=${fadeDur.toFixed(
        2
      )},fade=t=out:st=${fadeOutStart}:d=${fadeDur.toFixed(2)}[v${i}]`
    );
  }
  const concatInputs = Array.from({ length: sceneCount }, (_, i) => `[v${i}]`).join("");
  filterParts.push(`${concatInputs}concat=n=${sceneCount}:v=1:a=0,format=yuv420p[outv]`);

  const args: string[] = ["-y", "-hide_banner", "-loglevel", "error"];
  for (const p of scenePaths) {
    args.push("-i", p);
  }
  args.push(
    "-filter_complex",
    filterParts.join(";"),
    "-map",
    "[outv]",
    "-an",
    "-r",
    String(fps),
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-crf",
    "28",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    "-threads",
    "1",
    "-t",
    String(durationSeconds),
    outputPath
  );
  return args;
}

function runFfmpegSlideshowRender(params: {
  ffmpegBin: string;
  scenePaths: string[];
  outputPath: string;
  aspectRatio: VideoAspectRatio;
  durationSeconds: number;
  signal?: AbortSignal;
}): Promise<void> {
  const { ffmpegBin, scenePaths, outputPath, aspectRatio, durationSeconds, signal } = params;
  const ffmpegArgs = buildSlideshowFfmpegArgs({
    scenePaths,
    outputPath,
    aspectRatio,
    durationSeconds,
  });
  // Longer videos need more encoding time on a single thread: 90s minimum, ~4s per output second, 10 min cap.
  const renderTimeoutMs = Math.min(600_000, Math.max(90_000, durationSeconds * 4_000));

  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      return reject(new Error("Permintaan dibatalkan sebelum perakitan video selesai."));
    }

    let settled = false;
    let stderrTail = "";
    const proc = spawn(ffmpegBin, ffmpegArgs, {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });

    const killChildSafely = () => {
      try {
        if (!proc.killed) {
          proc.kill("SIGKILL");
        }
      } catch {}
    };

    const onAbort = () => {
      killChildSafely();
      if (!settled) {
        settled = true;
        clearTimeout(timeoutId);
        reject(new Error("Permintaan dibatalkan saat merender video."));
      }
    };

    const timeoutId = setTimeout(() => {
      killChildSafely();
      if (!settled) {
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        const timeoutErr: any = new Error(
          `FFmpeg video rendering timed out after ${Math.round(renderTimeoutMs / 1000)}s.`
        );
        timeoutErr.status = 504;
        reject(timeoutErr);
      }
    }, renderTimeoutMs);

    signal?.addEventListener("abort", onAbort, { once: true });

    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1200);
    });

    proc.on("error", (spawnErr) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      signal?.removeEventListener("abort", onAbort);
      reject(spawnErr);
    });

    proc.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      signal?.removeEventListener("abort", onAbort);
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            `FFmpeg exited with code ${code}${stderrTail ? `: ${stderrTail.trim()}` : ""}`
          )
        );
      }
    });
  });
}

/**
 * Generates a real H.264 `.mp4` video (5–60 seconds) 100% free without paid video billing:
 * 1. Plans `sceneCount` coherent English cinematic scenes with Gemini Flash (`15%`).
 * 2. Renders each scene frame via `generateImageWithCloudflare` (progress `15% → 70%`).
 * 3. Assembles the `.mp4` via `ffmpeg-static` (`fps=16`, `framesPerScene = ceil(secondsPerScene * fps)`, output `-t durationSeconds`),
 *    emitting a progress heartbeat every 5s while FFmpeg runs.
 * 4. Uploads to Supabase Storage (`videos/<timestamp>-<uuid>.mp4`) or the Range-enabled `/api/media/video/:id` proxy, and cleans all temp files in `finally`.
 */
export async function generateVideoWithSlideshow(
  prompt: string,
  aspectRatio?: string,
  durationSeconds: number = DEFAULT_VIDEO_DURATION_SECONDS,
  onProgress?: (update: VideoProgressUpdate) => void | Promise<void>,
  options?: { signal?: AbortSignal }
): Promise<NativeGeminiVideoOutput> {
  const cleanPrompt = sanitizeCleanMediaPrompt(prompt);
  if (!cleanPrompt) {
    throw new GeminiMediaError({
      code: "media_gen_failed",
      httpStatus: 400,
      mediaType: "video",
      userMessage: "Deskripsi adegan video tidak boleh kosong.",
      debugReason: "Empty slideshow video prompt",
    });
  }

  const ffmpegBin = typeof ffmpegStaticPath === "string" ? ffmpegStaticPath.trim() : "";
  if (!ffmpegBin || !fs.existsSync(ffmpegBin)) {
    throw new GeminiMediaError({
      code: "media_gen_failed",
      httpStatus: 503,
      mediaType: "video",
      userMessage: NEUTRAL_MEDIA_ERROR_MESSAGE,
      debugReason: "ffmpeg-static binary path is missing or inaccessible",
    });
  }

  const resolvedRatio = normalizeVideoAspectRatio(aspectRatio, cleanPrompt);
  const targetDuration = clampVideoDuration(
    Number.isFinite(durationSeconds) ? durationSeconds : DEFAULT_VIDEO_DURATION_SECONDS
  );
  const sceneCount = computeSlideshowSceneCount(targetDuration);
  const signal = options?.signal;
  const startedAt = Date.now();
  const tempJobDir = path.join(os.tmpdir(), `axioma-slideshow-${Date.now()}-${randomUUID()}`);
  const hasCloudflareCreds = Boolean(
    (process.env.CLOUDFLARE_ACCOUNT_ID || "").trim() &&
      (process.env.CLOUDFLARE_API_TOKEN || "").trim()
  );
  let assemblyHeartbeat: ReturnType<typeof setInterval> | null = null;
  const stopAssemblyHeartbeat = () => {
    if (assemblyHeartbeat !== null) {
      clearInterval(assemblyHeartbeat);
      assemblyHeartbeat = null;
    }
  };

  try {
    await onProgress?.({
      elapsedMs: Date.now() - startedAt,
      pollCount: 1,
      percent: 15,
      message: "Menyusun storyboard adegan...",
    });

    const scenes = await planSlideshowStoryboard(cleanPrompt, sceneCount, targetDuration, signal);
    await fs.promises.mkdir(tempJobDir, { recursive: true });

    const scenePaths: string[] = [];
    for (let i = 0; i < sceneCount; i++) {
      if (signal?.aborted) {
        throw new Error("Permintaan dibatalkan sebelum video selesai.");
      }
      // Linear progress from 15% (start) to 70% (all scenes rendered)
      const percent = Math.round(15 + (55 * (i + 1)) / sceneCount);
      await onProgress?.({
        elapsedMs: Date.now() - startedAt,
        pollCount: i + 2,
        percent,
        message: `Merender adegan ${i + 1}/${sceneCount}...`,
      });

      const sceneImg = hasCloudflareCreds
        ? await generateImageWithCloudflare(scenes[i]!, resolvedRatio, {
            signal,
            skipStorageUpload: true,
          })
        : await generateActiveImage(scenes[i]!, resolvedRatio, {
            signal,
            skipStorageUpload: true,
          });

      const sceneFile = path.join(tempJobDir, `scene-${i}.jpg`);
      await fs.promises.writeFile(sceneFile, sceneImg.buffer);
      scenePaths.push(sceneFile);
    }

    // Heartbeat every 5s while FFmpeg runs so proxies (Render) never drop the SSE stream.
    let assemblyTick = 0;
    await onProgress?.({
      elapsedMs: Date.now() - startedAt,
      pollCount: sceneCount + 2,
      percent: 72,
      message: `Merakit video ${targetDuration} detik...`,
    });
    assemblyHeartbeat = setInterval(() => {
      assemblyTick += 1;
      void onProgress?.({
        elapsedMs: Date.now() - startedAt,
        pollCount: sceneCount + 2 + assemblyTick,
        percent: Math.min(84, 72 + assemblyTick * 2),
        message: `Merakit video ${targetDuration} detik...`,
      });
    }, 5_000);

    const outputMp4Path = path.join(tempJobDir, "rendered.mp4");
    await runFfmpegSlideshowRender({
      ffmpegBin,
      scenePaths,
      outputPath: outputMp4Path,
      aspectRatio: resolvedRatio,
      durationSeconds: targetDuration,
      signal,
    });
    stopAssemblyHeartbeat();

    await onProgress?.({
      elapsedMs: Date.now() - startedAt,
      pollCount: sceneCount + 20,
      percent: 88,
      message: "Menyelesaikan file video...",
    });

    const mp4Buffer = await fs.promises.readFile(outputMp4Path);
    if (!mp4Buffer || mp4Buffer.byteLength < 512) {
      throw new Error("Rendered slideshow MP4 buffer is empty or corrupted.");
    }

    const storagePath = `videos/${Date.now()}-${randomUUID()}.mp4`;
    const uploadedVideoUrl = await uploadBufferToSupabaseMedia({
      buffer: mp4Buffer,
      storagePath,
      contentType: "video/mp4",
    });

    if (uploadedVideoUrl) {
      return {
        url: uploadedVideoUrl,
        mimeType: "video/mp4",
        modelUsed: "slideshow-flux-ffmpeg",
        aspectRatio: resolvedRatio,
        storage: "supabase",
      };
    }

    const proxyUrl = await storeTempVideoForProxy(mp4Buffer, "video/mp4");
    console.warn(
      `[GeminiMediaStorage] Supabase video upload unavailable; serving clean proxy URL ${proxyUrl}`
    );

    return {
      url: proxyUrl,
      mimeType: "video/mp4",
      modelUsed: "slideshow-flux-ffmpeg",
      aspectRatio: resolvedRatio,
      storage: "backend-proxy",
    };
  } catch (err: any) {
    throw classifyAndLogGeminiMediaError(err, "video", "slideshow-flux-ffmpeg");
  } finally {
    stopAssemblyHeartbeat();
    await fs.promises.rm(tempJobDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Dispatches video generation according to `VIDEO_PROVIDER`:
 * - `"slideshow"` (default): free Storyboard + Cloudflare Flux + `ffmpeg-static` MP4 synthesis (5–60s)
 * - `"gemini"`: Native Google Veo (single clip, model limit 5–8s)
 */
export async function generateActiveVideo(
  prompt: string,
  aspectRatio?: string,
  onProgress?: (update: VideoProgressUpdate) => void | Promise<void>,
  options?: { signal?: AbortSignal; durationSeconds?: number }
): Promise<NativeGeminiVideoOutput> {
  if (resolveActiveVideoProvider() === "gemini") {
    return generateVideoWithGemini(prompt, aspectRatio, onProgress, options);
  }
  return generateVideoWithSlideshow(
    prompt,
    aspectRatio,
    options?.durationSeconds ?? DEFAULT_VIDEO_DURATION_SECONDS,
    onProgress,
    { signal: options?.signal }
  );
}


// ============================================================================
// High-Level Wrappers Used by Manual Endpoints & Chat Media Pipeline
// ============================================================================

export interface GeneratedImageResult {
  url: string;
  source: "cloudflare-workers-ai" | "gemini-native";
  modelUsed: string;
  aspectRatio: ImageAspectRatio;
  seed: number;
  mediaPrompt: string;
  enhancedPrompt: string;
  revisedPrompt: string;
  originalPrompt: string;
}

export interface GenerateImageOptions {
  originalPrompt?: string;
  aspectRatio?: string;
  seed?: number;
  signal?: AbortSignal;
}

export async function fetchServerSideGeneratedImageBuffer(params: {
  prompt: string;
  aspectRatio?: string;
  signal?: AbortSignal;
}): Promise<{ buffer: Buffer; mimeType: string }> {
  const generated = await generateActiveImage(params.prompt, params.aspectRatio, {
    signal: params.signal,
  });
  return {
    buffer: generated.buffer,
    mimeType: generated.mimeType,
  };
}

export async function generateMediaImage(
  mediaPromptInput: string,
  optionsOrLegacyStrict?: string | GenerateImageOptions
): Promise<GeneratedImageResult> {
  const opts: GenerateImageOptions =
    typeof optionsOrLegacyStrict === "string"
      ? { originalPrompt: mediaPromptInput }
      : optionsOrLegacyStrict || {};

  const rawCandidate =
    typeof optionsOrLegacyStrict === "string" && optionsOrLegacyStrict.trim()
      ? optionsOrLegacyStrict
      : mediaPromptInput;

  const cleanMediaPrompt =
    sanitizeCleanMediaPrompt(rawCandidate) ||
    (await buildStrictVisualPrompt(opts.originalPrompt || mediaPromptInput, "image"));

  const originalPrompt = opts.originalPrompt || mediaPromptInput;
  const seed =
    typeof opts.seed === "number" && Number.isFinite(opts.seed) && opts.seed > 0
      ? Math.trunc(opts.seed)
      : randomInt(100_000, 999_999_999);

  const activeProvider = resolveActiveImageProvider();
  const generated = await generateActiveImage(
    cleanMediaPrompt,
    opts.aspectRatio || normalizeImageAspectRatio(undefined, `${originalPrompt} ${cleanMediaPrompt}`),
    { signal: opts.signal }
  );

  return {
    url: generated.url,
    source: activeProvider === "cloudflare" ? "cloudflare-workers-ai" : "gemini-native",
    modelUsed: generated.modelUsed,
    aspectRatio: generated.aspectRatio,
    seed,
    mediaPrompt: cleanMediaPrompt,
    enhancedPrompt: cleanMediaPrompt,
    revisedPrompt: cleanMediaPrompt,
    originalPrompt,
  };
}

export interface GeneratedVideoResult {
  status: "completed";
  jobId: string;
  messageId?: string;
  videoUrl: string;
  modelUsed: string;
  aspectRatio: VideoAspectRatio;
  mediaPrompt: string;
  enhancedPrompt: string;
  revisedPrompt: string;
  originalPrompt: string;
  provider: "slideshow" | "gemini-veo";
  message: string;
}

export interface GenerateVideoOptions {
  originalPrompt?: string;
  aspectRatio?: string;
  jobId?: string;
  messageId?: string;
  chatId?: string;
  userId?: string;
  durationSeconds?: number;
  signal?: AbortSignal;
  onProgress?: (update: VideoProgressUpdate) => void | Promise<void>;
}

export async function generateMediaVideo(
  mediaPromptInput: string,
  optionsOrLegacyStrict?: string | GenerateVideoOptions
): Promise<GeneratedVideoResult> {
  const opts: GenerateVideoOptions =
    typeof optionsOrLegacyStrict === "string"
      ? { originalPrompt: mediaPromptInput }
      : optionsOrLegacyStrict || {};

  const rawCandidate =
    typeof optionsOrLegacyStrict === "string" && optionsOrLegacyStrict.trim()
      ? optionsOrLegacyStrict
      : mediaPromptInput;

  const cleanMediaPrompt =
    sanitizeCleanMediaPrompt(rawCandidate) ||
    (await buildStrictVisualPrompt(opts.originalPrompt || mediaPromptInput, "video"));

  const originalPrompt = opts.originalPrompt || mediaPromptInput;
  const jobId = (opts.jobId || opts.messageId || randomUUID()).trim();
  const messageId = (opts.messageId || jobId).trim();
  const activeVideoProvider = resolveActiveVideoProvider();

  const generated = await generateActiveVideo(
    cleanMediaPrompt,
    opts.aspectRatio || normalizeVideoAspectRatio(undefined, `${originalPrompt} ${cleanMediaPrompt}`),
    opts.onProgress,
    {
      signal: opts.signal,
      durationSeconds: extractRequestedDuration(originalPrompt, opts.durationSeconds),
    }
  );

  return {
    status: "completed",
    jobId,
    messageId,
    videoUrl: generated.url,
    modelUsed: generated.modelUsed,
    aspectRatio: generated.aspectRatio,
    mediaPrompt: cleanMediaPrompt,
    enhancedPrompt: cleanMediaPrompt,
    revisedPrompt: cleanMediaPrompt,
    originalPrompt,
    provider: activeVideoProvider === "gemini" ? "gemini-veo" : "slideshow",
    message: "Video berhasil dirender.",
  };
}

// ============================================================================
// 3. Vector SVG Infographic Generator (`generateInfographicSvg`) & XSS Sanitizer
// ============================================================================

export type InfographicLayout = "vertical" | "landscape" | "comparison" | "flowchart";

export function normalizeInfographicLayout(
  rawLayout?: string,
  promptHint?: string
): InfographicLayout {
  const cleaned = (rawLayout || "").trim().toLowerCase();
  if (
    cleaned === "vertical" ||
    cleaned === "landscape" ||
    cleaned === "comparison" ||
    cleaned === "flowchart"
  ) {
    return cleaned;
  }
  const lower = `${cleaned} ${promptHint || ""}`.toLowerCase();
  if (/\b(flowchart|alur|proses|pathway|siklus|cycle|tahapan|diagram\s+alir)\b/.test(lower)) {
    return "flowchart";
  }
  if (/\b(perbandingan|bandingkan|comparison|vs|versus|tabel|perbedaan)\b/.test(lower)) {
    return "comparison";
  }
  if (/\b(landscape|horizontal|16\s*:\s*9|widescreen|slide)\b/.test(lower)) {
    return "landscape";
  }
  return "vertical";
}

/**
 * Strictly sanitizes generated SVG markup to prevent XSS / external resource injection:
 * - Extracts only the `<svg ...>...</svg>` document.
 * - Strips `<script>`, `<foreignObject>`, `<iframe>`, `<object>`, `<embed>`, `<link>`, `<meta>`, `<base>`, `<image>`.
 * - Strips `<style>` blocks containing `@import` or `url(`.
 * - Strips all inline `on*` event handler attributes and `javascript:` / `vbscript:` / `data:text/html` / external `http(s):` URI values.
 */
export function sanitizeSvg(rawSvg: string): string {
  const source = String(rawSvg || "")
    .replace(/```(?:svg|xml|html)?/gi, "")
    .replace(/```/g, "")
    .trim();

  const svgMatch = source.match(/<svg\b[\s\S]*?<\/svg>/i);
  if (!svgMatch) {
    return "";
  }

  let svg = svgMatch[0];

  // Remove dangerous paired & self-closing tags
  const dangerousTags = [
    "script",
    "foreignObject",
    "iframe",
    "object",
    "embed",
    "link",
    "meta",
    "base",
    "image",
  ];
  for (const tag of dangerousTags) {
    const pairedRe = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "gi");
    const selfRe = new RegExp(`<${tag}\\b[^>]*\\/?>`, "gi");
    svg = svg.replace(pairedRe, "").replace(selfRe, "");
  }

  // Strip <style> blocks containing @import or url(
  svg = svg.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (full, cssContent: string) => {
    if (/@import|url\s*\(|expression\s*\(/i.test(cssContent || "")) {
      return "";
    }
    return full;
  });

  // Strip XML/HTML comments that could hide payloads
  svg = svg.replace(/<!--[\s\S]*?-->/g, "");

  // Remove all inline event handler attributes (onload=, onclick=, onerror=, etc.)
  svg = svg.replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");

  // Remove javascript:, vbscript:, data:text/html, and external http(s):// references in attributes
  svg = svg.replace(
    /\s+(?:xlink:)?(?:href|src|action|formaction|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    (full, dQuoted, sQuoted, unquoted) => {
      const val = String(dQuoted ?? sQuoted ?? unquoted ?? "").trim();
      const lowerVal = val.toLowerCase().replace(/[\u0000-\u0020]+/g, "");
      if (
        lowerVal.startsWith("javascript:") ||
        lowerVal.startsWith("vbscript:") ||
        lowerVal.startsWith("data:text/html") ||
        lowerVal.startsWith("http://") ||
        lowerVal.startsWith("https://")
      ) {
        return "";
      }
      return full;
    }
  );

  // Strip url(...) or expression(...) inside inline style attributes
  svg = svg.replace(/\s+style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi, (full, dQuoted, sQuoted) => {
    const val = String(dQuoted ?? sQuoted ?? "");
    if (/url\s*\(|expression\s*\(|@import|javascript:/i.test(val)) {
      return "";
    }
    return full;
  });

  // Ensure xmlns="http://www.w3.org/2000/svg" is present on root <svg>
  if (!/<svg\b[^>]*\bxmlns\s*=/i.test(svg)) {
    svg = svg.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }

  return svg.trim();
}

export interface GeneratedInfographicResult {
  svg: string;
  url: string;
  publicUrl: string | null;
  title: string;
  topic: string;
  language: string;
  layout: InfographicLayout;
  aspectRatio: "16:9" | "4:3" | "3:4";
  modelUsed: string;
  storage: "supabase" | "data-url";
}

function tryParseInfographicJson(rawText: string): {
  data: Record<string, unknown> | null;
  error?: string;
} {
  const cleaned = String(rawText || "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  if (!cleaned) return { data: null, error: "Empty response text" };

  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { data: parsed as Record<string, unknown> };
    }
    return { data: null, error: "Parsed JSON is not an object" };
  } catch (err: any) {
    // Try extracting the outermost JSON object
    const firstBrace = cleaned.indexOf("{");
    const lastBrace = cleaned.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        const sliced = cleaned.slice(firstBrace, lastBrace + 1);
        const parsed = JSON.parse(sliced);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return { data: parsed as Record<string, unknown> };
        }
      } catch (sliceErr: any) {
        return {
          data: null,
          error: String(sliceErr?.message || err?.message || "Invalid JSON syntax"),
        };
      }
    }
    return {
      data: null,
      error: String(err?.message || "Invalid JSON syntax"),
    };
  }
}

function buildFallbackInfographicFromText(
  rawText: string,
  title: string,
  topic: string,
  language: string,
  conversationContext = ""
): InfographicData {
  const sourceText = String(rawText || "").trim() || String(conversationContext || "").trim();
  const lines = sourceText
    .replace(/```[\s\S]*?```/g, "")
    .split(/[\r\n;]+/)
    .map((l) => l.replace(/^[-*•\d.)\s]+/, "").trim())
    .filter((l) => l.length >= 10 && l.length <= 130 && !l.startsWith("{") && !l.startsWith("}"));

  const summaryCandidate = lines[0] || "";
  const bulletPool = lines.slice(1, 13);
  const sections =
    bulletPool.length >= 4
      ? [
          {
            icon: "info" as const,
            heading: language.startsWith("en") ? "Overview" : "Ringkasan Topik",
            points: bulletPool.slice(0, 3),
          },
          {
            icon: "alert" as const,
            heading: language.startsWith("en") ? "Key Points" : "Poin Utama",
            points: bulletPool.slice(3, 6).length > 0 ? bulletPool.slice(3, 6) : bulletPool.slice(0, 3),
          },
          {
            icon: "shield" as const,
            heading: language.startsWith("en") ? "Core Details" : "Rincian Penting",
            points: bulletPool.slice(6, 9).length > 0 ? bulletPool.slice(6, 9) : bulletPool.slice(0, 3),
          },
          {
            icon: "check" as const,
            heading: language.startsWith("en") ? "Next Actions" : "Tindak Lanjut",
            points: bulletPool.slice(9, 12).length > 0 ? bulletPool.slice(9, 12) : bulletPool.slice(0, 3),
          },
        ]
      : undefined;

  return normalizeInfographicData(
    {
      title,
      subtitle: summaryCandidate || topic,
      ...(summaryCandidate ? { summary: summaryCandidate } : {}),
      ...(sections ? { sections } : {}),
    },
    title,
    topic,
    language
  );
}

/**
 * Generates a 100% accurate, layout-safe vector SVG infographic:
 * 1. Requests strict structured JSON (`InfographicData`) from Gemini via `withGeminiFallback`
 *    with `responseMimeType: "application/json"`, `temperature: 0.25`, and `PERMISSIVE_SAFETY_SETTINGS`.
 * 2. Defensively parses JSON (with 1x auto-repair retry, then text-derived fallback if needed).
 * 3. Deterministically renders SVG via `renderInfographicSvg(data)` (zero LLM `<svg>` hallucinations).
 * 4. Runs non-blocking Supabase Storage upload wrapped in `try/catch` so storage errors NEVER fail delivery.
 */
export async function generateInfographicWithGemini(params: {
  title: string;
  topic: string;
  language?: string;
  layout?: string;
  signal?: AbortSignal;
  rawUserMessage?: string;
  conversationContext?: string;
}): Promise<GeneratedInfographicResult> {
  const title = sanitizeCleanMediaPrompt(params.title || "").slice(0, 140) || "Infografis";
  const topic = sanitizeCleanMediaPrompt(params.topic || "");
  const rawUserMessage = (params.rawUserMessage || "").trim();
  const conversationContext = (params.conversationContext || "").trim().slice(0, 12000);
  if (!topic) {
    throw new GeminiMediaError({
      code: "media_gen_failed",
      httpStatus: 400,
      mediaType: "image",
      userMessage: "Topik infografis tidak boleh kosong.",
      debugReason: "Empty infographic topic",
    });
  }

  const language = (params.language || "id").trim().toLowerCase() || "id";
  const layout = normalizeInfographicLayout(params.layout, `${title} ${topic}`);
  const aspectRatio: "16:9" | "4:3" | "3:4" = "3:4";

  const langLabel =
    language.startsWith("en")
      ? "English"
      : language.startsWith("ja")
        ? "Japanese"
        : language.startsWith("ko")
          ? "Korean"
          : language.startsWith("ar")
            ? "Arabic"
            : language.startsWith("zh")
              ? "Mandarin Chinese"
              : "Indonesian";

  const jsonPrompt = [
    `Generate strictly valid JSON matching the exact InfographicData schema below for an educational infographic.`,
    `Requested Title: "${title}"`,
    `Requested Topic & Details: ${topic}`,
    `Language for ALL text values: ${langLabel} (${language})`,
    rawUserMessage ? `Original User Request (for grounding — do NOT copy this verbatim into the infographic): "${rawUserMessage.slice(0, 400)}"` : "",
    conversationContext ? `Conversation Context (extract relevant facts, names, numbers, and entities from this — do NOT copy chat instructions verbatim):\n${conversationContext}` : "",
    "",
    "REQUIRED JSON SCHEMA (output ONLY raw JSON object, no markdown fences, no commentary):",
    "{",
    '  "title": "string (max 55 chars, exact language of user — topic title ONLY, NO infographic command words)",',
    '  "subtitle": "string (max 105 chars, concise explanatory subtitle — factual, NO user command phrases)",',
    '  "categoryBadge": "string (2-3 uppercase words, e.g. EDUKASI KESEHATAN, SAINS, TEKNOLOGI, BISNIS)",',
    '  "theme": "health | science | tech | business | education",',
    '  "summary": "string (1-2 clear core sentences about the TOPIC, max 170 chars — NO chat instructions)",',
    '  "highlights": [',
    '    { "value": "short stat or key term (max 20 chars)", "label": "concise explanation (max 45 chars)" },',
    '    { "value": "...", "label": "..." },',
    '    { "value": "...", "label": "..." }',
    "  ],",
    '  "sections": [',
    '    { "icon": "info | alert | heart | shield | check | chart | bulb | clock", "heading": "max 40 chars", "points": ["concrete fact max 88 chars", "...", "..."] }',
    "  ],",
    '  "takeaway": "string (actionable closing insight about the topic, max 150 chars)",',
    '  "footerNote": "Disusun oleh Axioma AI"',
    "}",
    "",
    "STRICT CONTENT RULES:",
    "1. `highlights` MUST contain EXACTLY 3 items with accurate, concrete facts/numbers/terms from the topic.",
    "2. `sections` MUST contain 4 to 6 structured cards, each with 3 to 4 concrete, accurate bullet points (each max 88 chars).",
    "3. Every medical, scientific, legal, or technical term MUST be 100% accurate and properly spelled in " + langLabel + ".",
    "4. Stay 100% faithful to the requested topic; do NOT invent unrelated subjects or placeholder lorem ipsum.",
    "5. FORBIDDEN in ANY field: user command words like 'tolong', 'buatkan', 'bikin', 'gaskan', 'infografisnya', 'sekarang', 'sesuai dengan', 'dong', 'please', 'create', 'make me', or any part of the original user message phrasing. Write ONLY topic content.",
  ].filter(Boolean).join("\n");

  let modelUsed = getFastModelChain()[0]!;
  let rawResponseText = "";
  let parsedObj: Record<string, unknown> | null = null;

  try {
    const ai = getGoogleGenAIClient();
    const firstPass = await withGeminiFallback(
      getFastModelChain(),
      async (modelName, stepSignal) => {
        const res = await ai.models.generateContent({
          model: modelName,
          contents: jsonPrompt,
          config: {
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                title: { type: Type.STRING },
                subtitle: { type: Type.STRING },
                categoryBadge: { type: Type.STRING },
                theme: { type: Type.STRING },
                summary: { type: Type.STRING },
                highlights: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      value: { type: Type.STRING },
                      label: { type: Type.STRING },
                    },
                    required: ["value", "label"],
                  },
                },
                sections: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      icon: { type: Type.STRING },
                      heading: { type: Type.STRING },
                      points: { type: Type.ARRAY, items: { type: Type.STRING } },
                    },
                    required: ["icon", "heading", "points"],
                  },
                },
                takeaway: { type: Type.STRING },
                footerNote: { type: Type.STRING },
              },
              required: [
                "title",
                "subtitle",
                "categoryBadge",
                "theme",
                "summary",
                "highlights",
                "sections",
                "takeaway",
                "footerNote",
              ],
            },
            temperature: 0.25,
            maxOutputTokens: 4096,
            safetySettings: PERMISSIVE_SAFETY_SETTINGS,
            ...(stepSignal ? { abortSignal: stepSignal } : {}),
          },
        });
        const text = String(res?.text || "").trim();
        if (!text) {
          throw new Error(`EMPTY_RESPONSE from ${modelName}`);
        }
        return text;
      },
      {
        abortSignal: params.signal,
        timeoutMs: 30_000,
        purpose: "infographic_json",
      }
    );

    modelUsed = firstPass.modelUsed;
    rawResponseText = firstPass.result;
    const firstParse = tryParseInfographicJson(rawResponseText);
    parsedObj = firstParse.data;

    // 1x automatic JSON repair retry if model emitted malformed JSON
    if (!parsedObj && rawResponseText) {
      console.warn("[INFOGRAPHIC_JSON_WARN]", {
        model: modelUsed,
        error: firstParse.error || "Unknown JSON parse error",
        rawPreview: rawResponseText.slice(0, 300),
      });
      try {
        const repairPass = await withGeminiFallback(
          getFastModelChain(),
          async (modelName, stepSignal) => {
            const repairRes = await ai.models.generateContent({
              model: modelName,
              contents: `Repair the following broken JSON into a single strictly valid JSON object matching the InfographicData schema (title, subtitle, categoryBadge, theme, summary, highlights[3], sections[4..6], takeaway, footerNote). Output ONLY valid JSON:\n\n${rawResponseText.slice(0, 6000)}`,
              config: {
                responseMimeType: "application/json",
                temperature: 0.1,
                maxOutputTokens: 4096,
                safetySettings: PERMISSIVE_SAFETY_SETTINGS,
                ...(stepSignal ? { abortSignal: stepSignal } : {}),
              },
            });
            return String(repairRes?.text || "").trim();
          },
          {
            abortSignal: params.signal,
            timeoutMs: 20_000,
            purpose: "infographic_json_repair",
          }
        );
        const repairParse = tryParseInfographicJson(repairPass.result);
        parsedObj = repairParse.data;
        if (!parsedObj) {
          console.warn("[INFOGRAPHIC_JSON_WARN]", {
            model: repairPass.modelUsed,
            error: repairParse.error || "Repair JSON parse error",
            rawPreview: repairPass.result.slice(0, 300),
          });
        }
      } catch (repairErr) {
        console.warn(
          "[INFOGRAPHIC_JSON_REPAIR_SKIP]",
          sanitizeMediaSecretString(repairErr)
        );
      }
    }
  } catch (err: any) {
    if (params.signal?.aborted) {
      throw classifyAndLogGeminiMediaError(err, "image", modelUsed);
    }
    logAxiomaFatal({
      feature: "infographic_generation",
      provider: "gemini",
      model: modelUsed,
      status: err?.status ?? err?.statusCode ?? "n/a",
      message: err?.message || err,
    });
  }

  const baseNormalizedData: InfographicData = parsedObj
    ? normalizeInfographicData(parsedObj, title, topic, language)
    : buildFallbackInfographicFromText(
        rawResponseText,
        title,
        topic,
        language,
        conversationContext
      );

  const normalizedData: InfographicData = sanitizeInfographicText(
    baseNormalizedData,
    rawUserMessage,
    conversationContext
  );

  const rawRenderedSvg = renderInfographicSvg(normalizedData);
  const cleanSvg = sanitizeSvg(rawRenderedSvg) || rawRenderedSvg;

  const svgBuffer = Buffer.from(cleanSvg, "utf8");
  let uploadedUrl: string | null = null;
  try {
    const storagePath = `infographics/${Date.now()}-${randomUUID()}.svg`;
    uploadedUrl = await uploadBufferToSupabaseMedia({
      buffer: svgBuffer,
      storagePath,
      contentType: "image/svg+xml",
    });
  } catch (storageErr) {
    console.warn("[INFOGRAPHIC_STORAGE_SKIP]", sanitizeMediaSecretString(storageErr));
    uploadedUrl = null;
  }

  const fallbackDataUrl = `data:image/svg+xml;base64,${svgBuffer.toString("base64")}`;
  return {
    svg: cleanSvg,
    url: uploadedUrl || fallbackDataUrl,
    publicUrl: uploadedUrl,
    title: normalizedData.title,
    topic,
    language,
    layout,
    aspectRatio,
    modelUsed,
    storage: uploadedUrl ? "supabase" : "data-url",
  };
}

/** Backwards-compatible alias for `generateInfographicWithGemini`. */
export const generateInfographicSvg = generateInfographicWithGemini;
