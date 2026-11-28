import {
  callGeminiWithFallback,
  generateGeminiContent,
  getGeminiApiKey,
  getOmniModelChain,
  resolveThinkingConfig,
} from "../geminiModels";
import {
  isFallbackProviderConfigured,
  callOpenAiCompatibleFallback,
} from "../services/modelRouter";

/**
 * Resolves the fast engine model via official Omni chain (`ENGINE_FAST` env override -> `getOmniModelChain()`).
 */
function resolveFastEngineChain(): string[] {
  const customFast = (process.env.ENGINE_FAST || "").trim();
  const omni = getOmniModelChain();
  return customFast ? [customFast, ...omni.filter((m) => m !== customFast)] : omni;
}

const COMMAND_AND_PARTICLE_WORDS = new Set([
  // Greetings, politeness, conversational particles & pronouns
  "halo", "hai", "hi", "hei", "hey", "bro", "kak", "min", "bang", "mas", "mbak", "gan", "sis",
  "tolong", "tolongin", "coba", "cobain", "boleh", "bisa", "minta", "mau", "ingin", "pengen",
  "pingin", "dong", "donk", "dng", "ya", "yaa", "yah", "yuk", "yuks", "nih", "deh", "sih",
  "lah", "kan", "aja", "saja", "dulu", "sekarang", "lagi", "plis", "please", "pls", "plz",
  "can", "could", "would", "you", "me", "my", "for", "i", "want", "need", "to", "let", "lets",
  "us", "now", "aku", "saya", "gue", "gua", "gw", "kita", "kami", "kamu", "anda", "lu", "lo",
  "sampeyan", "kulo", "abdi", "anjeun", "rek", "lur", "atuh", "punten", "tulung", "mangga",
  // Generic creation verbs & generic medium nouns
  "buat", "buatkan", "buatin", "membuat", "bikin", "bikinkan", "bikinin", "membikin",
  "gambarin", "gambari", "gambarkan", "menggambar", "lukis", "lukiskan", "melukis",
  "fotokan", "fotoin", "desain", "desainkan", "desainin", "rancang", "rancangkan",
  "videokan", "animasikan", "ciptakan", "hadirkan", "tampilkan", "kasih", "beri", "berikan",
  "generate", "create", "make", "draw", "paint", "render", "design", "produce", "show", "give",
  "gawekno", "gawe", "nggawe", "nyieun", "pangnyieunkeun",
  "sebuah", "satu", "suatu", "beberapa", "a", "an", "the", "some", "any", "of", "about",
  "bertema", "tentang", "berupa", "gambar", "gmbr", "gmb", "foto", "fto", "poto",
  "ilustrasi", "lukisan", "visual", "visualisasi", "image", "images", "photo", "picture",
  "pic", "illustration", "artwork", "drawing", "painting", "video", "vidio", "klip",
  "clip", "footage", "animasi", "animation", "something", "anything", "sesuatu",
]);

/**
 * Safely extracts only meaningful visual subject tokens when LLM fallback is needed.
 * Unlike rigid prefix regexes, this NEVER leaves behind stray conversational particles
 * such as "dong", "ya", "yuk", "coba", or "please", and returns `""` when no concrete
 * visual subject exists in the message.
 */
export function stripVisualCommandPrefix(rawMessage: string): string {
  const withoutMode = (rawMessage || "")
    .trim()
    .replace(/^\[mode:\s*[^\]]+\]\s*:?/i, "")
    .replace(/\b(characters|character|camera|visual|visual\s+prompt|video\s+prompt|scene|duration|prompt)\s*:\s*/gi, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!withoutMode) return "";

  // Preserve quoted literals intact while checking whether non-filler subject tokens exist
  const quotedMatches = withoutMode.match(/"[^"]+"/g) || [];
  const plainTokens = withoutMode
    .replace(/"[^"]+"/g, " ")
    .toLowerCase()
    .replace(/[.,!?;:()\[\]{}]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);

  const meaningfulTokens = plainTokens.filter((tok) => !COMMAND_AND_PARTICLE_WORDS.has(tok));
  if (meaningfulTokens.length === 0 && quotedMatches.length === 0) {
    return "";
  }

  // Trim leading/trailing command & particle words token-by-token so inner prepositions/subjects stay intact
  const rawWords = withoutMode.split(/\s+/);
  let start = 0;
  let end = rawWords.length - 1;

  const normalizeEdgeWord = (w: string) =>
    w.toLowerCase().replace(/^[^a-z0-9\u00c0-\uffff"]+|[^a-z0-9\u00c0-\uffff"]+$/gi, "");

  while (start <= end) {
    const w = normalizeEdgeWord(rawWords[start]);
    if (!w || (!w.includes('"') && COMMAND_AND_PARTICLE_WORDS.has(w))) {
      start++;
    } else {
      break;
    }
  }

  while (end >= start) {
    const w = normalizeEdgeWord(rawWords[end]);
    if (!w || (!w.includes('"') && COMMAND_AND_PARTICLE_WORDS.has(w))) {
      end--;
    } else {
      break;
    }
  }

  return start <= end ? rawWords.slice(start, end + 1).join(" ").trim() : "";
}

const REAL_PHOTO_STYLE_REGEX =
  /\b(foto|potret|photo|photograph|portrait|realistis|realistic|asli|nyata|kamera)\b/i;

const NON_PHOTO_STYLE_REGEX =
  /\b(anime|manga|kartun|cartoon|3d|pixar|ilustrasi|illustration|lukisan|painting|cat\s+air|watercolor|vektor|vector|logo|poster|flat\s+design|minimalis\s+logo|sketsa|sketch|pixel\s*art|komik|comic|chibi|karikatur)\b/i;

function wantsNaturalPhotographyStyle(userMessage: string): boolean {
  return (
    REAL_PHOTO_STYLE_REGEX.test(userMessage) &&
    !NON_PHOTO_STYLE_REGEX.test(userMessage)
  );
}

function sanitizeTranslatedPrompt(rawOutput: string): string {
  let cleaned = rawOutput
    .trim()
    .replace(/^```(?:text|txt|markdown|prompt)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .replace(/^(?:here\s+is\s+[^:]*:|visual\s+prompt\s*:|prompt\s*:)\s*/i, "")
    .replace(/\b(characters|character|camera|visual|scene|prompt)\s*:\s*/gi, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Only strip wrapping quotes if the ENTIRE paragraph was wrapped and there are no inner text quotes
  if (
    cleaned.length >= 2 &&
    ((cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.slice(1, -1).indexOf('"') === -1) ||
      (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.slice(1, -1).indexOf("'") === -1))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  return cleaned;
}

function applyPhotoStyleIfRequested(prompt: string, originalMessage: string): string {
  if (!wantsNaturalPhotographyStyle(originalMessage)) {
    return prompt;
  }
  const lower = prompt.toLowerCase();
  const hasPhotoCues =
    lower.includes("photorealistic") ||
    (lower.includes("natural lighting") && lower.includes("sharp focus"));
  if (hasPhotoCues) {
    return prompt;
  }
  const cleanBase = prompt.replace(/[.,;\s]+$/, "");
  return `${cleanBase}, photorealistic, natural lighting, sharp focus`;
}

function buildTranslatorSystemInstruction(type: "image" | "video"): string {
  const mediaLabel = type === "video" ? "video" : "image";
  const videoExtra =
    type === "video"
      ? "\n- For video: preserve all requested motion, actions, and camera movement literally; strictly NO spoken dialogue, captions, or subtitles."
      : "";

  return `You are a literal, ultra-precise visual prompt translator for Axioma's ${mediaLabel} generator.
Your ONLY job is to translate the user's request into ONE single, clean English visual prompt paragraph with 100% strict fidelity.

STRICT RULES:
1. Understand the user's request from ANY language (Indonesian, English, Javanese, Sundanese, Japanese, Korean, Arabic, Mandarin, slang, or typos) and preserve 100% of EVERY detail: main subject(s), exact count/number of objects or people, facial expression, pose/action, clothing/accessories, exact colors, cultural/regional authenticity (e.g. Indonesian batik, warung, Joglo, Japanese torii gate), setting/location/background, time of day, lighting, camera angle/framing, and requested visual style.
2. EXACT TEXT IN VISUALS: If the user asks for specific text, signage, brand name, or title to appear inside the visual, KEEP THAT EXACT TEXT VERBATIM in the user's original language, script, and spelling inside double quotes "" (e.g. featuring the exact text "Kopi Senja"). NEVER translate text meant to appear inside the image/video.
3. FORBIDDEN: Do NOT replace or Westernize cultural subjects, do NOT omit any user-specified detail, do NOT change colors/counts/gender, and do NOT invent random objects or elements that the user did not ask for.
4. Strip all conversational filler and command words in every language ("tolong buatin", "bikinin", "create an image of", "generate video", "作って", "만들어줘", "ارسم", etc.) so ONLY the pure English visual scene description remains.
5. If the user asks for a real photo or portrait ("foto", "potret", "realistis", "photo", "portrait", "写真", "사진") without specifying cartoon/anime/3D/illustration/logo, include natural photography cues: "photorealistic, natural lighting, sharp focus" without changing any scene content.${videoExtra}
6. Output ONLY ONE single-line English visual description paragraph (no markdown, no bullet points, no prefixes like "Prompt:" or "Scene:").`;
}

/**
 * Translates any Indonesian or English user request into a literal, high-precision
 * English visual prompt paragraph using the fast engine (`ENGINE_FAST`) via Model Router,
 * guaranteeing strict prompt adherence without altering subjects or adding unwanted details.
 */
export async function buildStrictVisualPrompt(
  userMessage: string,
  type: "image" | "video"
): Promise<string> {
  const rawInput = (userMessage || "").trim();
  const fallbackCleaned = stripVisualCommandPrefix(rawInput);

  if (!rawInput) {
    return "";
  }

  const systemInstruction = buildTranslatorSystemInstruction(type);

  if (getGeminiApiKey()) {
    try {
      const fastChain = resolveFastEngineChain();
      const { result } = await callGeminiWithFallback(
        async (modelName, signal) => {
          const thinkingConfig = resolveThinkingConfig(modelName, { thinkingMode: "quick" });
          const response = await generateGeminiContent({
            model: modelName,
            contents: rawInput,
            config: {
              systemInstruction,
              temperature: 0.15,
              maxOutputTokens: 256,
              abortSignal: signal,
              ...(thinkingConfig ? { thinkingConfig } : {}),
            },
          });

          return sanitizeTranslatedPrompt(response.text || "");
        },
        {
          customChain: fastChain,
          purpose: `strict-visual-prompt-${type}`,
          timeoutMs: 8_000,
        }
      );

      if (result && result.length >= 6) {
        return applyPhotoStyleIfRequested(result, rawInput);
      }
    } catch (err: any) {
      console.warn(
        `[strictVisualPrompt] Fast Gemini translation failed (${type}), checking fallback:`,
        err?.message || err
      );
    }
  }

  if (isFallbackProviderConfigured()) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8_000);
      const fb = await callOpenAiCompatibleFallback({
        systemInstruction,
        userPrompt: rawInput,
        temperature: 0.15,
        signal: controller.signal,
      });
      clearTimeout(timer);

      const cleanedFb = sanitizeTranslatedPrompt(fb.text || "");
      if (cleanedFb && cleanedFb.length >= 6) {
        return applyPhotoStyleIfRequested(cleanedFb, rawInput);
      }
    } catch (fbErr: any) {
      console.warn(
        `[strictVisualPrompt] Fallback provider failed (${type}):`,
        fbErr?.message || fbErr
      );
    }
  }

  return applyPhotoStyleIfRequested(fallbackCleaned, rawInput);
}
