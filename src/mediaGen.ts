import { randomInt, randomUUID } from "crypto";
import {
  callGeminiWithFallback,
  generateGeminiContent,
  getGeminiApiKey,
  getOmniModelChain,
  resolveThinkingConfig,
} from "./geminiModels";
import { detectDirectMediaIntent } from "./utils/mediaIntentDetector";
import {
  buildStrictVisualPrompt,
  stripVisualCommandPrefix,
} from "./utils/strictVisualPrompt";

export interface GeneratedImageResult {
  url: string;
  source: "cloudflare-flux" | "imagen-3" | "server-proxy";
  seed: number;
  mediaPrompt: string;
  enhancedPrompt: string;
  revisedPrompt: string;
  originalPrompt: string;
}

export interface GeneratedVideoResult {
  status: "completed" | "billing_required" | "pending" | "not_found";
  jobId: string;
  messageId?: string;
  videoUrl?: string;
  operationName?: string;
  mediaPrompt: string;
  enhancedPrompt: string;
  revisedPrompt: string;
  originalPrompt: string;
  searchKeywords?: string;
  provider?: "veo-2" | "pexels" | "pixabay" | "wikimedia";
  message: string;
}

export interface VideoAsyncJobRecord {
  jobId: string;
  messageId: string;
  chatId?: string;
  userId?: string;
  operationName: string;
  mediaPrompt: string;
  searchKeywords: string;
  status: "pending" | "completed" | "failed";
  videoUrl?: string;
  createdAt: number;
  updatedAt: number;
}

const MAX_VIDEO_JOBS = 1_000;
const VIDEO_JOB_TTL_MS = 60 * 60 * 1000; // 1 hour
const videoJobsById = new Map<string, VideoAsyncJobRecord>();

function saveVideoJob(record: VideoAsyncJobRecord): void {
  const now = Date.now();
  for (const [id, job] of videoJobsById.entries()) {
    if (now - job.updatedAt > VIDEO_JOB_TTL_MS) {
      videoJobsById.delete(id);
    }
  }
  if (videoJobsById.has(record.jobId)) {
    videoJobsById.delete(record.jobId);
  } else if (videoJobsById.size >= MAX_VIDEO_JOBS) {
    const oldestKey = videoJobsById.keys().next().value;
    if (oldestKey !== undefined) {
      videoJobsById.delete(oldestKey);
    }
  }
  videoJobsById.set(record.jobId, record);
}

/**
 * Polls an asynchronous video generation job strictly bound to `jobId` (and `userId` when authenticated)
 * so concurrent video generations never swap or leak results across messages.
 */
export async function pollVideoJobById(
  jobId: string,
  requesterUserId?: string
): Promise<VideoAsyncJobRecord | null> {
  const cleanJobId = (jobId || "").trim();
  if (!cleanJobId) return null;
  const record = videoJobsById.get(cleanJobId);
  if (!record) return null;

  if (record.userId && requesterUserId && record.userId !== requesterUserId) {
    return null;
  }

  if (record.status === "completed" || record.status === "failed") {
    return record;
  }

  const geminiApiKey = getGeminiApiKey();
  if (!geminiApiKey || !record.operationName) {
    return record;
  }

  try {
    const cleanOp = record.operationName.replace(/^\/+/, "");
    const statusUrl = `https://generativelanguage.googleapis.com/v1beta/${cleanOp}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    const res = await fetch(statusUrl, {
      headers: {
        "x-goog-api-key": geminiApiKey,
      },
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (res.ok) {
      const data = (await res.json()) as any;
      if (data?.done) {
        const uri =
          data?.response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri ||
          data?.response?.videos?.[0]?.uri;
        if (typeof uri === "string" && uri.startsWith("http")) {
          record.status = "completed";
          record.videoUrl = uri;
          record.updatedAt = Date.now();
          saveVideoJob(record);
        } else if (data?.error) {
          record.status = "failed";
          record.updatedAt = Date.now();
          saveVideoJob(record);
        }
      }
    }
  } catch {
    // Keep pending state for next poll
  }

  return record;
}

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

/**
 * Normalizes a clean `mediaPrompt` before dispatching to image/video providers:
 * - Removes control characters & line breaks while preserving UTF-8 scripts and `"quoted text"`.
 */
export function sanitizeCleanMediaPrompt(rawMediaPrompt: string): string {
  return (rawMediaPrompt || "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const STOP_WORDS = new Set([
  "a", "an", "the", "in", "on", "at", "of", "to", "for", "with", "and", "or", "by", "from",
  "is", "are", "was", "were", "be", "been", "being", "as", "into", "over", "under", "through",
  "cinematic", "shot", "shots", "camera", "close", "up", "medium", "wide", "slow", "pan",
  "dolly", "tracking", "smooth", "lighting", "warm", "natural", "photorealistic", "detailed",
  "high", "quality", "4k", "8k", "scene", "characters", "character", "video", "visual",
  "prompt", "frame", "angle", "motion", "lens", "style", "mood", "atmosphere", "background",
  "wearing", "neat", "clean", "modern", "looking", "while", "around", "near", "their", "his",
  "her", "featuring", "exact", "text",
]);

export function extractFallbackKeywords(text: string): string[] {
  const withoutQuotes = (text || "").replace(/"[^"]*"/g, " ");
  const words = withoutQuotes
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  const unique: string[] = [];
  for (const w of words) {
    if (!unique.includes(w)) {
      unique.push(w);
    }
    if (unique.length >= 4) break;
  }
  return unique;
}

export async function extractVideoSearchKeywords(promptText: string): Promise<string[]> {
  const cleanInput = sanitizeCleanMediaPrompt(promptText);
  if (!cleanInput) return ["nature", "landscape"];

  if (getGeminiApiKey()) {
    try {
      const { result } = await callGeminiWithFallback(
        async (modelName, signal) => {
          const kwPrompt = [
            "Extract 2 to 4 concrete English visual search keywords (nouns/actions only) to search a stock video library for this scene.",
            "RULES:",
            "- Output ONLY 2 to 4 lowercase English words separated by single spaces (e.g. `barista pouring coffee cafe`).",
            "- NO punctuation, NO quotes, NO non-English words, NO camera words (like cinematic/closeup/4k).",
            "",
            `SCENE: ${cleanInput.slice(0, 600)}`,
          ].join("\n");
          const thinkingConfig = resolveThinkingConfig(modelName, { thinkingMode: "quick" });
          const resp = await generateGeminiContent({
            model: modelName,
            contents: kwPrompt,
            config: {
              temperature: 0.1,
              maxOutputTokens: 32,
              abortSignal: signal,
              ...(thinkingConfig ? { thinkingConfig } : {}),
            },
          });
          return (resp.text || "").trim();
        },
        {
          customChain: getOmniModelChain(),
          purpose: "video-stock-keyword-extraction",
          timeoutMs: 6_000,
        }
      );

      const tokens = (result || "")
        .toLowerCase()
        .replace(/[^a-z\s]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length >= 2 && !STOP_WORDS.has(w))
        .slice(0, 4);

      if (tokens.length >= 2) {
        return tokens;
      }
    } catch (err: any) {
      console.warn(
        "[mediaGen] Keyword extraction via Gemini failed, using local extractor:",
        err?.message || err
      );
    }
  }

  const fallback = extractFallbackKeywords(cleanInput);
  return fallback.length > 0 ? fallback : ["scenic", "landscape"];
}

export interface GenerateImageOptions {
  originalPrompt?: string;
  seed?: number;
}

function detectBinaryImageMime(bytes: Uint8Array, fallback = "image/jpeg"): string {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return fallback.startsWith("image/") ? fallback : "image/jpeg";
}

async function tryCloudflareWorkersAiImage(
  prompt: string,
  seed: number
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  const accountId = (process.env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const apiToken = (process.env.CLOUDFLARE_API_TOKEN || "").trim();
  if (!accountId || !apiToken) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 16_000);
  try {
    const cfUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(
      accountId
    )}/ai/run/@cf/black-forest-labs/flux-1-schnell`;
    const res = await fetch(cfUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        prompt,
        steps: 6,
        seed: seed % 2_147_483_647,
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errSnippet = await res.text().catch(() => "");
      console.warn(
        `[mediaGen] Cloudflare Workers AI returned HTTP ${res.status}: ${errSnippet.slice(0, 160)}`
      );
      return null;
    }

    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("application/json")) {
      const json = (await res.json()) as any;
      const rawB64 = String(json?.result?.image || json?.image || "").trim();
      if (!rawB64) return null;
      const cleanB64 = rawB64.includes(",") ? rawB64.split(",")[1] || "" : rawB64;
      const buf = Buffer.from(cleanB64, "base64");
      if (buf.byteLength >= 512) {
        return { buffer: buf, mimeType: detectBinaryImageMime(buf, "image/jpeg") };
      }
      return null;
    }

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength >= 512) {
      return { buffer: buf, mimeType: detectBinaryImageMime(buf, ct || "image/png") };
    }
    return null;
  } catch (err: any) {
    console.warn("[mediaGen] Cloudflare Workers AI error, falling back:", err?.message || err);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Server-side binary image fetcher used by `GET /api/image` on backend:
 * 1. Primary: Cloudflare Workers AI (`@cf/black-forest-labs/flux-1-schnell`, 100% watermark-free)
 * 2. Fallback: Pollinations (`nologo=true&enhance=false` + `POLLINATIONS_API_KEY` / `POLLINATIONS_REFERRER` headers)
 */
export async function fetchServerSideGeneratedImageBuffer(params: {
  prompt: string;
  seed?: number | string;
  width?: number;
  height?: number;
}): Promise<{ buffer: Buffer; mimeType: string }> {
  const cleanPrompt = sanitizeCleanMediaPrompt(params.prompt).slice(0, 800);
  const parsedSeed = Number.parseInt(String(params.seed || ""), 10);
  const seed =
    Number.isFinite(parsedSeed) && parsedSeed > 0
      ? parsedSeed
      : randomInt(100_000, 999_999_999);
  const width =
    typeof params.width === "number" && params.width >= 256 && params.width <= 1024
      ? Math.round(params.width)
      : 1024;
  const height =
    typeof params.height === "number" && params.height >= 256 && params.height <= 1024
      ? Math.round(params.height)
      : 1024;

  const cfImage = await tryCloudflareWorkersAiImage(cleanPrompt, seed);
  if (cfImage) {
    return cfImage;
  }

  const pollenKey = (process.env.POLLINATIONS_API_KEY || "").trim();
  const pollenReferrer = (process.env.POLLINATIONS_REFERRER || "").trim();
  const headers: Record<string, string> = {
    Accept: "image/avif,image/webp,image/png,image/jpeg,image/*,*/*;q=0.8",
    "User-Agent": "AxiomaServer/2.5",
  };
  if (pollenKey) headers["Authorization"] = `Bearer ${pollenKey}`;
  if (pollenReferrer) headers["Referer"] = pollenReferrer;

  const buildQuery = (model: "flux" | "turbo", w: number, h: number) => {
    const q = new URLSearchParams({
      width: String(w),
      height: String(h),
      seed: String(seed),
      model,
      nologo: "true",
      enhance: "false",
      private: "true",
    });
    if (pollenReferrer) q.set("referrer", pollenReferrer);
    return q.toString();
  };

  const encodedPrompt = encodeURIComponent(cleanPrompt);
  const candidateUrls: string[] = [];
  if (pollenKey) {
    candidateUrls.push(
      `https://gen.pollinations.ai/image/${encodedPrompt}?${buildQuery("flux", width, height)}`
    );
  }
  candidateUrls.push(
    `https://image.pollinations.ai/prompt/${encodedPrompt}?${buildQuery("flux", width, height)}`,
    `https://image.pollinations.ai/prompt/${encodedPrompt}?${buildQuery(
      "turbo",
      Math.min(width, 800),
      Math.min(height, 800)
    )}`
  );

  let lastErr: unknown = null;
  for (const url of candidateUrls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 18_000);
    try {
      const res = await fetch(url, { headers, signal: controller.signal });
      if (res.ok) {
        const ct = (res.headers.get("content-type") || "").toLowerCase();
        const buf = Buffer.from(await res.arrayBuffer());
        if (ct.startsWith("image/") && buf.byteLength >= 512) {
          return { buffer: buf, mimeType: detectBinaryImageMime(buf, ct) };
        }
      } else {
        lastErr = new Error(`Pollinations HTTP ${res.status}`);
      }
    } catch (e) {
      lastErr = e;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error("All upstream image providers failed.");
}

/**
 * Generates an HD Image using ONLY the clean English `mediaPrompt` (never raw user conversational text):
 * 1. Primary (if `CLOUDFLARE_ACCOUNT_ID` & `CLOUDFLARE_API_TOKEN` set on backend): Cloudflare Workers AI (`@cf/black-forest-labs/flux-1-schnell`, 100% watermark-free)
 * 2. Secondary: Google Imagen 3 (`imagen-3.0-generate-002:predict`)
 * 3. Server-Wrapped Proxy Route (`/api/image?...`): routes through server-side Cloudflare Workers AI / authenticated Pollinations (`nologo=true&enhance=false`) so the client NEVER hits `pollinations.ai` directly.
 */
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

  // 1. Primary Watermark-Free Provider: Cloudflare Workers AI (`@cf/black-forest-labs/flux-1-schnell`)
  const cfResult = await tryCloudflareWorkersAiImage(cleanMediaPrompt, seed);
  if (cfResult) {
    return {
      url: `data:${cfResult.mimeType};base64,${cfResult.buffer.toString("base64")}`,
      source: "cloudflare-flux",
      seed,
      mediaPrompt: cleanMediaPrompt,
      enhancedPrompt: cleanMediaPrompt,
      revisedPrompt: cleanMediaPrompt,
      originalPrompt,
    };
  }

  // 2. Secondary Watermark-Free Provider: Google Imagen 3 (authenticates via `x-goog-api-key` header)
  const geminiApiKey = getGeminiApiKey();
  if (geminiApiKey) {
    try {
      const imagenUrl =
        "https://generativelanguage.googleapis.com/v1beta/models/imagen-3.0-generate-002:predict";
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12_000);

      const res = await fetch(imagenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "x-goog-api-key": geminiApiKey,
        },
        body: JSON.stringify({
          instances: [{ prompt: cleanMediaPrompt }],
          parameters: {
            sampleCount: 1,
            aspectRatio: "1:1",
            outputMimeType: "image/jpeg",
            seed,
          },
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (res.ok) {
        const data = (await res.json()) as any;
        const base64Data = data.predictions?.[0]?.bytesBase64Encoded;
        if (base64Data && typeof base64Data === "string" && base64Data.length > 100) {
          const mimeType = data.predictions?.[0]?.mimeType || "image/jpeg";
          return {
            url: `data:${mimeType};base64,${base64Data}`,
            source: "imagen-3",
            seed,
            mediaPrompt: cleanMediaPrompt,
            enhancedPrompt: cleanMediaPrompt,
            revisedPrompt: cleanMediaPrompt,
            originalPrompt,
          };
        }
      } else {
        const errorData = await res.json().catch(() => ({}));
        console.info(
          `[mediaGen] Imagen 3 returned status ${res.status}. Seamlessly routing to /api/image server proxy.`,
          errorData?.error?.message || res.statusText
        );
      }
    } catch (imagenErr: any) {
      console.info(
        `[mediaGen] Imagen 3 call error (${imagenErr?.message}). Seamlessly routing to /api/image server proxy.`
      );
    }
  }

  // 3. Server-side `/api/image` proxy URL (client never contacts pollinations.ai directly;
  // server proxy applies Cloudflare Workers AI or Pollinations with `nologo=true&enhance=false` & server credentials)
  const urlReadyPrompt = cleanMediaPrompt
    .replace(/[\[\]]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const boundedPrompt =
    urlReadyPrompt.length > 720
      ? urlReadyPrompt.slice(0, 720).replace(/\s+\S*$/, "")
      : urlReadyPrompt;

  const proxyParams = new URLSearchParams({
    prompt: boundedPrompt || "detailed visual scene",
    seed: String(seed),
    width: "1024",
    height: "1024",
  });
  const serverProxyUrl = `/api/image?${proxyParams.toString().replace(/\(/g, "%28").replace(/\)/g, "%29")}`;

  return {
    url: serverProxyUrl,
    source: "server-proxy",
    seed,
    mediaPrompt: cleanMediaPrompt,
    enhancedPrompt: cleanMediaPrompt,
    revisedPrompt: cleanMediaPrompt,
    originalPrompt,
  };
}

function stripQueryParams(url: string): string {
  return (url || "").split("?")[0].trim();
}

async function searchPexelsVideo(
  query: string,
  excludeUrl?: string
): Promise<string | null> {
  const pexelsKey = (process.env.PEXELS_API_KEY || "").trim();
  if (!pexelsKey || !query.trim()) return null;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6_000);
    const res = await fetch(
      `https://api.pexels.com/videos/search?query=${encodeURIComponent(
        query.trim()
      )}&per_page=8&orientation=landscape`,
      {
        headers: { Authorization: pexelsKey },
        signal: controller.signal,
      }
    );
    clearTimeout(timer);
    if (!res.ok) return null;

    const data = (await res.json()) as any;
    const videos = Array.isArray(data?.videos) ? data.videos : [];
    const candidates: string[] = [];
    const excludedBase = excludeUrl ? stripQueryParams(excludeUrl) : "";

    for (const vid of videos) {
      const files = Array.isArray(vid?.video_files) ? vid.video_files : [];
      const hd =
        files.find((f: any) => f?.file_type === "video/mp4" && f?.quality === "hd" && f?.link) ||
        files.find((f: any) => f?.file_type === "video/mp4" && f?.link) ||
        files[0];
      if (hd?.link && typeof hd.link === "string") {
        if (!excludedBase || stripQueryParams(hd.link) !== excludedBase) {
          candidates.push(hd.link);
        }
      }
    }

    if (candidates.length > 0) {
      // Pick from top relevant hits (top 3) so repeated prompts don't return stale identical video
      const pool = candidates.slice(0, Math.min(3, candidates.length));
      return pool[randomInt(0, pool.length)];
    }
  } catch (err: any) {
    console.warn(`[mediaGen] Pexels search failed for "${query}":`, err?.message || err);
  }
  return null;
}

async function searchPixabayVideo(
  query: string,
  excludeUrl?: string
): Promise<string | null> {
  const pixabayKey = (process.env.PIXABAY_API_KEY || "").trim();
  if (!pixabayKey || !query.trim()) return null;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6_000);
    const res = await fetch(
      `https://pixabay.com/api/videos/?key=${encodeURIComponent(
        pixabayKey
      )}&q=${encodeURIComponent(query.trim())}&per_page=8`,
      { signal: controller.signal }
    );
    clearTimeout(timer);
    if (!res.ok) return null;

    const data = (await res.json()) as any;
    const hits = Array.isArray(data?.hits) ? data.hits : [];
    const candidates: string[] = [];
    const excludedBase = excludeUrl ? stripQueryParams(excludeUrl) : "";

    for (const hit of hits) {
      const url =
        hit?.videos?.medium?.url ||
        hit?.videos?.small?.url ||
        hit?.videos?.large?.url;
      if (typeof url === "string" && url.startsWith("http")) {
        if (!excludedBase || stripQueryParams(url) !== excludedBase) {
          candidates.push(url);
        }
      }
    }

    if (candidates.length > 0) {
      const pool = candidates.slice(0, Math.min(3, candidates.length));
      return pool[randomInt(0, pool.length)];
    }
  } catch (err: any) {
    console.warn(`[mediaGen] Pixabay search failed for "${query}":`, err?.message || err);
  }
  return null;
}

const NON_BROLL_TITLE_REGEX =
  /\b(lecture|conference|talk|speech|tutorial|webinar|slides|presentation|podcast|interview|wikipedia|wiki|course|seminar|keynote)\b/i;

async function searchWikimediaVideo(
  query: string,
  excludeUrl?: string
): Promise<string | null> {
  if (!query.trim()) return null;

  try {
    const searchUrl = `https://commons.wikimedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
      `${query.trim()} filetype:video`
    )}&srnamespace=6&srlimit=10&format=json`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6_000);
    const res = await fetch(searchUrl, {
      headers: { "User-Agent": "AxiomaAI/1.0 (https://axioma.my.id)" },
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) return null;
    const data = (await res.json()) as any;
    const hits = Array.isArray(data?.query?.search) ? data.query.search : [];
    if (hits.length === 0) return null;

    const sortedTitles = hits
      .map((h: any) => String(h?.title || ""))
      .filter(Boolean)
      .sort((a: string, b: string) => {
        const aLecture = NON_BROLL_TITLE_REGEX.test(a) ? 1 : 0;
        const bLecture = NON_BROLL_TITLE_REGEX.test(b) ? 1 : 0;
        return aLecture - bLecture;
      })
      .slice(0, 8);

    const titles = sortedTitles.join("|");
    if (!titles) return null;

    const infoController = new AbortController();
    const infoTimer = setTimeout(() => infoController.abort(), 6_000);
    const infoUrl = `https://commons.wikimedia.org/w/api.php?action=query&titles=${encodeURIComponent(
      titles
    )}&prop=imageinfo&iiprop=url|mime&format=json`;
    const infoRes = await fetch(infoUrl, {
      headers: { "User-Agent": "AxiomaAI/1.0 (https://axioma.my.id)" },
      signal: infoController.signal,
    });
    clearTimeout(infoTimer);

    if (!infoRes.ok) return null;
    const infoData = (await infoRes.json()) as any;
    const pages = infoData?.query?.pages || {};

    const brollMp4: string[] = [];
    const brollWebm: string[] = [];
    const fallbackMp4: string[] = [];
    const fallbackWebm: string[] = [];
    const excludedBase = excludeUrl ? stripQueryParams(excludeUrl) : "";

    for (const key of Object.keys(pages)) {
      const pageTitle = String(pages[key]?.title || "");
      const url = pages[key]?.imageinfo?.[0]?.url;
      const mime = String(pages[key]?.imageinfo?.[0]?.mime || "").toLowerCase();
      if (typeof url !== "string" || !url.startsWith("http")) continue;
      if (excludedBase && stripQueryParams(url) === excludedBase) continue;

      const isLecture = NON_BROLL_TITLE_REGEX.test(pageTitle);
      const isMp4 = url.endsWith(".mp4") || mime.includes("mp4");
      const isWebm = url.endsWith(".webm") || mime.includes("webm");

      if (isMp4) {
        (isLecture ? fallbackMp4 : brollMp4).push(url);
      } else if (isWebm) {
        (isLecture ? fallbackWebm : brollWebm).push(url);
      }
    }

    const ordered = [...brollMp4, ...brollWebm, ...fallbackMp4, ...fallbackWebm];
    if (ordered.length > 0) {
      const pool = ordered.slice(0, Math.min(2, ordered.length));
      return pool[randomInt(0, pool.length)];
    }
  } catch (err: any) {
    console.warn(`[mediaGen] Wikimedia search error for "${query}":`, err?.message || err);
  }

  return null;
}

async function fetchRelevantStockVideo(
  keywords: string[],
  excludeUrl?: string
): Promise<{
  url: string;
  matchedQuery: string;
  provider: "pexels" | "pixabay" | "wikimedia";
} | null> {
  const uniqueKw = Array.from(
    new Set(
      keywords
        .map((k) => k.trim().toLowerCase().replace(/[^a-z0-9-]/g, ""))
        .filter((k) => k.length >= 2 && !STOP_WORDS.has(k))
    )
  );
  const queriesToTry: string[] = [];

  if (uniqueKw.length >= 3) {
    queriesToTry.push(uniqueKw.slice(0, 4).join(" "));
  }
  if (uniqueKw.length >= 2) {
    queriesToTry.push(uniqueKw.slice(0, 2).join(" "));
  }
  if (uniqueKw.length >= 1) {
    queriesToTry.push(uniqueKw[0]);
  }
  if (uniqueKw.length >= 2 && uniqueKw[1] !== uniqueKw[0]) {
    queriesToTry.push(uniqueKw[1]);
  }

  if ((process.env.PEXELS_API_KEY || "").trim()) {
    for (const q of queriesToTry) {
      const url = await searchPexelsVideo(q, excludeUrl);
      if (url) {
        console.info(`[mediaGen] Matched Pexels stock video for query="${q}"`);
        return { url, matchedQuery: q, provider: "pexels" };
      }
    }
  }

  if ((process.env.PIXABAY_API_KEY || "").trim()) {
    for (const q of queriesToTry) {
      const url = await searchPixabayVideo(q, excludeUrl);
      if (url) {
        console.info(`[mediaGen] Matched Pixabay stock video for query="${q}"`);
        return { url, matchedQuery: q, provider: "pixabay" };
      }
    }
  }

  for (const q of queriesToTry) {
    const url = await searchWikimediaVideo(q, excludeUrl);
    if (url) {
      console.info(`[mediaGen] Matched Wikimedia stock video for query="${q}"`);
      return { url, matchedQuery: q, provider: "wikimedia" };
    }
  }

  console.warn(
    `[mediaGen] All progressive video queries returned 0 hits (${queriesToTry.join(" | ")}); returning null.`
  );
  return null;
}

export interface GenerateVideoOptions {
  originalPrompt?: string;
  searchKeywords?: string;
  jobId?: string;
  messageId?: string;
  chatId?: string;
  userId?: string;
  excludeVideoUrl?: string;
}

/**
 * Generates or retrieves a matching video:
 * - Generative AI (Google Veo 2): receives ONLY the clean `mediaPrompt`, with async job strictly bound to `jobId` & `messageId`.
 * - Stock Video APIs (Pexels / Pixabay / Wikimedia): receives ONLY concise 2–4 word English `searchKeywords` + anti-cache selection.
 */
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

  // Resolve 2–4 concise English keywords for Stock Video APIs
  const providedKwTokens = (opts.searchKeywords || "")
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w))
    .slice(0, 4);

  const searchKeywordsArr =
    providedKwTokens.length >= 1
      ? providedKwTokens
      : await extractVideoSearchKeywords(cleanMediaPrompt);
  const searchKeywordsStr = searchKeywordsArr.join(" ");
  const geminiApiKey = getGeminiApiKey();

  // 1. Generative Video Provider (Google Veo 2) — sends ONLY clean `cleanMediaPrompt` & `x-goog-api-key` header
  if (geminiApiKey) {
    try {
      const veoUrl =
        "https://generativelanguage.googleapis.com/v1beta/models/veo-2.0-generate-001:predictLongRunning";
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);

      const res = await fetch(veoUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "x-goog-api-key": geminiApiKey,
        },
        body: JSON.stringify({
          instances: [{ prompt: cleanMediaPrompt }],
          parameters: {
            sampleCount: 1,
            aspectRatio: "16:9",
            durationSeconds: 5,
          },
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (res.ok) {
        const data = (await res.json()) as any;
        if (data?.name && typeof data.name === "string") {
          const previewStock = await fetchRelevantStockVideo(
            searchKeywordsArr,
            opts.excludeVideoUrl
          );
          const withAntiCacheUrl = previewStock?.url
            ? `${previewStock.url}${previewStock.url.includes("?") ? "&" : "?"}v=${encodeURIComponent(
                jobId.slice(0, 8)
              )}`
            : undefined;

          saveVideoJob({
            jobId,
            messageId,
            chatId: opts.chatId,
            userId: opts.userId,
            operationName: data.name,
            mediaPrompt: cleanMediaPrompt,
            searchKeywords: previewStock?.matchedQuery || searchKeywordsStr,
            status: "pending",
            videoUrl: withAntiCacheUrl,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });

          return {
            status: "pending",
            jobId,
            messageId,
            operationName: data.name,
            videoUrl: withAntiCacheUrl,
            mediaPrompt: cleanMediaPrompt,
            enhancedPrompt: cleanMediaPrompt,
            revisedPrompt: cleanMediaPrompt,
            originalPrompt,
            searchKeywords: previewStock?.matchedQuery || searchKeywordsStr,
            provider: "veo-2",
            message: "Video sedang dirender.",
          };
        }
      }
    } catch {
      console.info("[mediaGen] Veo 2 unavailable, activating progressive English stock video match.");
    }
  }

  // 2. Stock Video API Fallback — sends ONLY concise 2–4 word English `searchKeywordsArr`
  const stockMatch = await fetchRelevantStockVideo(searchKeywordsArr, opts.excludeVideoUrl);
  if (!stockMatch) {
    return {
      status: "not_found",
      jobId,
      messageId,
      videoUrl: undefined,
      mediaPrompt: cleanMediaPrompt,
      enhancedPrompt: cleanMediaPrompt,
      revisedPrompt: cleanMediaPrompt,
      originalPrompt,
      searchKeywords: searchKeywordsStr,
      message:
        "Belum ditemukan video yang sesuai dengan permintaan Anda. Coba ubah atau perjelas deskripsi adegan.",
    };
  }

  const antiCacheVideoUrl = `${stockMatch.url}${
    stockMatch.url.includes("?") ? "&" : "?"
  }v=${encodeURIComponent(jobId.slice(0, 8))}`;

  return {
    status: "completed",
    jobId,
    messageId,
    videoUrl: antiCacheVideoUrl,
    mediaPrompt: cleanMediaPrompt,
    enhancedPrompt: cleanMediaPrompt,
    revisedPrompt: cleanMediaPrompt,
    originalPrompt,
    searchKeywords: stockMatch.matchedQuery || searchKeywordsStr,
    provider: stockMatch.provider,
    message: "Video berhasil dirender.",
  };
}
