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
} from "./modelRouter";
import { stripVisualCommandPrefix } from "../utils/strictVisualPrompt";

function resolveFastRouterChain(): string[] {
  const customFast = (process.env.ENGINE_FAST || "").trim();
  const omni = getOmniModelChain();
  return customFast ? [customFast, ...omni.filter((m) => m !== customFast)] : omni;
}

export type RoutedMediaType = "none" | "image" | "video" | "infographic";

export type DeterministicRequestIntent = "infographic" | "video" | "image" | "text";

const RAW_CODE_OR_TEXT_REQUEST_REGEX =
  /\b(kode\s+(html|svg|mermaid|react|css|js|javascript|typescript|python)|html\s+code|svg\s+code|mermaid|react\s+component|tulis(kan)?\s+(kode|script|skrip|naskah|artikel|esai|cerita|puisi|tabel|prompt)|buatkan\s+(kode|script|skrip|naskah|artikel|tabel|daftar|list|ringkasan\s+teks)|jelaskan|terjemahkan|translate|analisis\s+teks|tanpa\s+gambar)\b/i;

export const INFOGRAPHIC_INTENT_REGEX =
  /\b(infografis|infographic|poster\s+(edukasi|ilmiah|sains|medis|kesehatan|biologi|kimia|fisika|sejarah|matematika|ekonomi|pembelajaran|belajar|materi|tentang|mengenai)|bagan|diagram|flowchart|flow\s*chart|mind\s?map|peta\s+(konsep|pikiran|jalan)|ringkasan\s+visual|tabel\s+visual|comparison\s+chart|cheat\s*sheet|skema|pathway|jalur\s+(metabolisme|biokimia|sinyal|reaksi|proses)|siklus\s+(biokimia|krebs|urea|sel|hidup|air|karbon|nitrogen|menstruasi)|metabolisme|timeline|lini\s+masa|roadmap|hierarki|grafik|visualisasi\s+(data|proses|alur|konsep|materi|sistem|siklus|metabolisme))\b/i;

const VIDEO_INTENT_REGEX =
  /\b(buat(kan|in)?|bikin(in)?|render|generate|create|make|hasilkan)\s+(sebuah\s+|satu\s+)?(video|vidio|klip|clip|animasi|animation|footage)\b|\b(video|vidio|animasi)\s+(tentang|mengenai|berdurasi|\d+\s*(detik|menit|sec|min))\b/i;

const IMAGE_INTENT_REGEX =
  /\b(buat(kan|in)?|bikin(in)?|gambar(kan|in)?|lukis(kan)?|ilustrasikan|foto(kan|in)?|desain(kan|in)?|generate|create|draw|paint|render)\s+(sebuah\s+|satu\s+|aku\s+|saya\s+)?(gambar|foto|ilustrasi|lukisan|karakter|wallpaper|logo|ikon|icon|potret|karikatur|sketsa|avatar|artwork|image|photo|picture|illustration|portrait)\b/i;

/**
 * Deterministic pre-routing & Function Calling guardrail:
 * - `"infographic"`: infographic / educational poster / diagram / flowchart / mindmap (unless raw HTML/SVG/Mermaid/React code is requested).
 * - `"video"`: explicit video / clip / animation creation request (not scripts/code).
 * - `"image"`: explicit photo / illustration / character / wallpaper / logo request (never infographics or text/code).
 * - `"text"`: text, tables, scripts, articles, translations, analysis, or code.
 */
export function resolveRequestIntent(userMessage: string): DeterministicRequestIntent {
  const msg = String(userMessage || "").trim();
  if (!msg) return "text";

  // 1. Explicit raw code / script / article / text-table requests stay strictly text
  if (
    CODE_BLOCK_REGEX.test(msg) ||
    /\b(html|svg\s+code|kode\s+svg|mermaid|react|javascript|typescript|python)\b/i.test(msg)
  ) {
    return "text";
  }

  // 2. Infographic takes absolute priority over raster image (never send infographics to FLUX)
  if (INFOGRAPHIC_INTENT_REGEX.test(msg) && !PURE_TEXT_EXCLUSION_REGEX.test(msg)) {
    return "infographic";
  }

  // 3. Explicit pure text/table/script/article requests never trigger media tools
  if (RAW_CODE_OR_TEXT_REQUEST_REGEX.test(msg) || PURE_TEXT_EXCLUSION_REGEX.test(msg)) {
    return "text";
  }

  // 4. Explicit video request
  if (VIDEO_INTENT_REGEX.test(msg)) {
    return "video";
  }

  // 5. Explicit raster image request
  if (IMAGE_INTENT_REGEX.test(msg)) {
    return "image";
  }

  return "text";
}

export interface MediaRouterHistoryTurn {
  role: "user" | "ai";
  content: string;
  mediaType?: "image" | "video" | "infographic";
  mediaPrompt?: string;
  detectedLanguage?: string;
}

export interface UnifiedMediaRouterInput {
  userMessage: string;
  recentMessages?: MediaRouterHistoryTurn[];
  lastMediaPrompt?: string;
  lastMediaType?: "image" | "video" | "infographic";
  forcedMediaType?: "image" | "video";
  hasAttachment?: boolean;
  signal?: AbortSignal;
}

export interface UnifiedMediaRouterResult {
  detectedLanguage: string;
  mediaType: RoutedMediaType;
  needsClarification?: boolean;
  mediaTitle: string;
  mediaPrompt: string;
  searchKeywords: string;
  assistantReply: string;
  infographicLayout?: "vertical" | "landscape" | "comparison" | "flowchart";
}

const SLASH_CMD_REGEX = /^\s*\/[a-z0-9_-]+/i;
const CODE_BLOCK_REGEX = /```[\s\S]*```/;

// Broad multilingual visual candidate detector (Latin + Regional + Slang/Typos + CJK/Hangul/Arabic)
const MULTILINGUAL_MEDIA_CANDIDATE_REGEX = new RegExp(
  [
    // Indonesian, Malay, Javanese, Sundanese, slang, & common typos
    "\\b(gambar|gmbr|gmb|gambarin|gambari|gambarkan|foto|fto|poto|fotokan|fotoin|lukis|lukisan|lukiskan|ilustrasi|poster|logo|banner|spanduk|brosur|flyer|stiker|sticker|wallpaper|karikatur|sketsa|potret|desain|desainkan|desainin|rancangkan|visual|visualisasi|infografis|infographic|diagram|bagan|flowchart|mindmap|skema|video|vidio|videokan|klip|animasi|animasikan)\\b",
    // English & European visual cues
    "\\b(image|images|photo|photograph|photography|picture|pic|illustration|artwork|drawing|draw|paint|painting|sketch|portrait|render|rendering|cinematic|clip|footage|animation|animate|logo|poster|banner|thumbnail|wallpaper|avatar|imagen|dibujar|dibujo|dessin|dessiner|bild|zeichne)\\b",
    // Japanese (Kanji / Hiragana / Katakana)
    "(画像|写真|イラスト|絵|絵画|ポスター|ロゴ|壁紙|アイコン|動画|映像|ビデオ|アニメ|アニメーション|描いて|作って|生成して)",
    // Korean (Hangul)
    "(이미지|사진|그림|일러스트|포스터|로고|배경화면|영상|동영상|비디오|애니메이션|그려|만들어|생성해)",
    // Arabic
    "(صورة|صور|رسم|رسمة|تصميم|شعار|ملصق|فيديو|مقطع|متحرك|ارسم|اصنع|صمم|أنشئ)",
    // Mandarin Chinese (Simplified & Traditional)
    "(图片|圖片|图像|圖像|照片|插画|插畫|画一|畫一|绘制|繪製|海报|海報|标志|標誌|视频|視頻|影片|动画|動畫|生成)",
    // Explicit mode tags
    "^\\s*\\[mode:\\s*(gambar|image|foto|visual|video|animasi|klip)\\]",
  ].join("|"),
  "i"
);

// Pure educational / prompt-writing / code-explanation exclusions when NO forced mode & NO active media revision context
const PURE_TEXT_EXCLUSION_REGEX =
  /\b(cara\s+(mem)?buat|cara\s+menggambar|cara\s+melukis|cara\s+edit|how\s+to\s+(draw|make|create|edit|render)|jelaskan\s+apa\s+itu|what\s+is\s+the\s+difference|tulis(kan)?\s+(contoh\s+)?(prompt|skrip|script|naskah)|write\s+a\s+(prompt|script))\b/i;

// Revision cues indicating the user wants to modify `lastMediaPrompt` (e.g. "buat variasi", "ganti latar", "ubah gaya")
const REVISION_CUE_REGEX = new RegExp(
  [
    "\\b(variasi|variasinya|ubah|ganti|edit|revisi|perbaiki|tambah|tambahkan|hilangkan|hapus|geser|warna|warnanya|latar|latarnya|background|gaya|gayanya|style|pencahayaan|lighting|malam|siang|sore|pagi|lebih|kurangi|versinya|jadikan|animasikan)\\b",
    "\\b(variation|another\\s+version|change|modify|replace|update|make\\s+it|turn\\s+it|add|remove|darker|brighter|warmer|cooler|sunset|night|daytime|cyberpunk|anime|realistic|animate\\s+this| animate\\s+it)\\b",
    "(変えて|変更|修正|バリエーション|背景|スタイル|明るく|暗く)",
    "(바꿔|변경|수정|버전|배경|스타일|밝게|어둡게)",
    "(غير|تغيير|تعديل|خلفية|أسلوب|نسخة)",
    "(修改|换成|改变|背景|风格|变体|版本)",
  ].join("|"),
  "i"
);

// CJK / Hangul / Arabic bare subjectless media request patterns (e.g. "画像を作って", "이미지 만들어줘", "اصنع صورة")
const NON_LATIN_SUBJECTLESS_MEDIA_REGEX = new RegExp(
  [
    "^(?:ちょっと|すみません|お願い)?\\s*(?:画像|写真|イラスト|絵|動画|映像|ビデオ|アニメ)を?\\s*(?:作って|描いて|生成して)(?:ください|くれ|ね|よ|もらえますか)?[。！!？?\\s]*$",
    "^(?:저기|제발)?\\s*(?:이미지|사진|그림|일러스트|영상|동영상|비디오|애니메이션)(?:을|를)?\\s*(?:만들어|그려|생성해)\\s*(?:줘|주세요|봐|줄래|줄래요)?[.!?\\s]*$",
    "^(?:من فضلك|ممكن|لو سمحت)?\\s*(?:ارسم|اصنع|صمم|أنشئ|اعمل)\\s*(?:لي)?\\s*(?:صورة|رسمة|فيديو|مقطع)[.!?؟\\s]*$",
    "^(?:请|帮我|麻烦|可以)?\\s*(?:生成|画|畫|制作|製作|做)\\s*(?:一张|一張|一个|一個)?\\s*(?:图片|圖片|照片|插画|插畫|视频|視頻|动画|動畫)(?:吧|吗|嗎|呢|呀)?[。！!？?\\s]*$",
  ].join("|"),
  "iu"
);

/**
 * Detects when a user asks to generate an image or video WITHOUT specifying any concrete object/subject
 * (e.g. "buatkan saya gambar dong", "bikinin foto yuk", "generate an image", "make a video").
 * Returns `"image"` or `"video"` if subjectless media intent is detected, or `null` otherwise.
 */
export function detectSubjectlessMediaRequest(
  rawMessage: string,
  hasPriorMedia: boolean,
  forcedMediaType?: "image" | "video"
): "image" | "video" | null {
  const trimmed = (rawMessage || "").trim();
  if (!trimmed) return forcedMediaType || null;

  // If there is prior media context AND the user includes a revision cue ("buat variasi", "ubah gaya", "make it darker"),
  // it IS valid because the subject comes from `lastMediaPrompt`.
  if (hasPriorMedia && REVISION_CUE_REGEX.test(trimmed)) {
    return null;
  }

  const wantsVideo =
    forcedMediaType === "video" ||
    /\b(video|vidio|videokan|klip|clip|footage|animasi|animasikan|animation)\b|(動画|映像|ビデオ|アニメ|영상|동영상|비디오|فيديو|مقطع|视频|視頻|动画|動畫)/i.test(
      trimmed
    );
  const targetKind: "image" | "video" = wantsVideo ? "video" : "image";

  if (NON_LATIN_SUBJECTLESS_MEDIA_REGEX.test(trimmed)) {
    return targetKind;
  }

  // Only inspect messages that either have `forcedMediaType` or match media creation cues
  const hasMediaCue =
    Boolean(forcedMediaType) || MULTILINGUAL_MEDIA_CANDIDATE_REGEX.test(trimmed);
  if (!hasMediaCue) {
    return null;
  }

  // For Latin-script messages, check if stripping all command verbs, pronouns, and particles ("dong", "yuk", "ya", "please")
  // leaves ZERO concrete visual subject tokens.
  const hasNonLatinScript = /[\u3040-\u30ff\uac00-\ud7af\u0600-\u06ff\u4e00-\u9fff]/.test(trimmed);
  if (!hasNonLatinScript) {
    const remainingSubject = stripVisualCommandPrefix(trimmed);
    if (!remainingSubject) {
      return targetKind;
    }
  }

  return null;
}

export function buildSubjectClarificationReply(
  lang: string,
  mediaType: "image" | "video"
): string {
  const normalized = (lang || "id").toLowerCase().split(/[-_]/)[0];
  switch (normalized) {
    case "en":
      return mediaType === "video"
        ? "Sure! What kind of video scene would you like me to create? For example, nature scenery, a city at night, or a specific action?"
        : "Sure! What kind of image would you like me to create? For example, a landscape, poster, character, or a specific style?";
    case "ja":
      return mediaType === "video"
        ? "もちろんです！どのような動画シーンを作成しましょうか？（例：自然の風景、夜の街並み、特定のアクションなど）"
        : "もちろんです！どのような画像を作成しましょうか？（例：風景、ポスター、キャラクター、特定のスタイルなど）";
    case "ko":
      return mediaType === "video"
        ? "물론이죠! 어떤 영상 장면을 만들어 드릴까요? (예: 자연 풍경, 밤거리 분위기, 특정 동작 등)"
        : "물론이죠! 어떤 이미지를 만들어 드릴까요? (예: 풍경, 포스터, 캐릭터, 특정 스타일 등)";
    case "ar":
      return mediaType === "video"
        ? "بالتأكيد! ما هو مشهد الفيديو الذي تود إنشاءه؟ مثلاً: منظر طبيعي، أجواء مدينة ليلاً، أو حركة معينة؟"
        : "بالتأكيد! ما نوع الصورة التي تود إنشاءها؟ مثلاً: منظر طبيعي، ملصق، شخصية، أو أسلوب معين؟";
    case "zh":
      return mediaType === "video"
        ? "没问题！您想生成什么样的视频画面呢？比如自然风景、夜晚街景或特定动作？"
        : "没问题！您想生成什么样的图片呢？比如风景、海报、角色或特定风格？";
    case "jv":
      return mediaType === "video"
        ? "Boleh, pengen digawekno video sing koyok piye rek? Misale pemandangan alam, suasana kutha bengi, utawa adegan tertentu?"
        : "Boleh, pengen digawekno gambar opo rek? Misale pemandangan, poster, karakter, utawa gaya tertentu?";
    case "su":
      return mediaType === "video"
        ? "Mangga, hoyong dipangnyieunkeun vidéo anu kumaha? Misalna pamandangan alam, suasana kota wengi, atanapi adegan khusus?"
        : "Mangga, hoyong dipangnyieunkeun gambar naon? Misalna pamandangan, poster, karakter, atanapi gaya khusus?";
    default:
      return mediaType === "video"
        ? "Boleh, mau dibuatkan video seperti apa nih? Misalnya pemandangan alam, suasana kota malam, atau adegan tertentu?"
        : "Boleh, mau dibuatkan gambar apa nih? Misalnya pemandangan, poster, karakter, atau gaya tertentu?";
  }
}

/**
 * Fast gate deciding whether `runUnifiedMultilingualMediaRouter` should inspect the message.
 */
export function shouldInvokeMultilingualMediaRouter(input: UnifiedMediaRouterInput): boolean {
  if (input.hasAttachment) return false;
  const text = (input.userMessage || "").trim();
  if (!text || SLASH_CMD_REGEX.test(text)) return false;

  if (input.forcedMediaType === "image" || input.forcedMediaType === "video") {
    return true;
  }

  if (CODE_BLOCK_REGEX.test(text)) {
    return false;
  }

  if ((input.lastMediaPrompt && input.lastMediaPrompt.trim()) || input.lastMediaType) {
    return true;
  }

  if (PURE_TEXT_EXCLUSION_REGEX.test(text)) {
    return false;
  }

  return MULTILINGUAL_MEDIA_CANDIDATE_REGEX.test(text);
}

export function detectHeuristicLanguageCode(text: string): string {
  const sample = (text || "").trim();
  if (!sample) return "id";
  if (/[\u3040-\u30ff]/.test(sample)) return "ja";
  if (/[\uac00-\ud7af]/.test(sample)) return "ko";
  if (/[\u0600-\u06ff]/.test(sample)) return "ar";
  if (/[\u4e00-\u9fff]/.test(sample)) return "zh";
  const lower = sample.toLowerCase();
  if (/\b(gawekno|tulung|aku\s+njaluk|werno|gambare|nek\s+iso|sampeyan|panjenengan|monggo)\b/.test(lower)) {
    return "jv";
  }
  if (/\b(pangnyieunkeun|punten|hatur\s+nuhun|abdi|anjeun|kumaha|atuh)\b/.test(lower)) {
    return "su";
  }
  if (
    /\b(please|create|generate|draw|make|show\s+me|change\s+the|with\s+a|in\s+the\s+style\s+of|photo\s+of|picture\s+of|video\s+of|an\s+image)\b/.test(
      lower
    ) &&
    !/\b(tolong|buatkan|buatin|bikinin|gambar|dengan|yang|untuk|dong|yuk)\b/.test(lower)
  ) {
    return "en";
  }
  return "id";
}

export function buildLocalizedMediaFallbackReply(
  lang: string,
  mediaType: "image" | "video" | "infographic",
  status: "ok" | "video_not_found" | "error" = "ok"
): string {
  const normalized = (lang || "id").toLowerCase().split(/[-_]/)[0];

  if (status === "error") {
    switch (normalized) {
      case "en":
        return mediaType === "video"
          ? "Failed to prepare the video right now. Please try again in a moment."
          : "Failed to generate the image right now. Please try again in a moment.";
      case "ja":
        return mediaType === "video"
          ? "現在動画を準備できませんでした。しばらくしてからもう一度お試しください。"
          : "現在画像を生成できませんでした。しばらくしてからもう一度お試しください。";
      case "ko":
        return mediaType === "video"
          ? "현재 영상을 준비하지 못했습니다. 잠시 후 다시 시도해 주세요."
          : "현재 이미지를 생성하지 못했습니다. 잠시 후 다시 시도해 주세요.";
      case "ar":
        return mediaType === "video"
          ? "تعذر تجهيز الفيديو حالياً. يرجى المحاولة مرة أخرى بعد قليل."
          : "تعذر إنشاء الصورة حالياً. يرجى المحاولة مرة أخرى بعد قليل.";
      case "zh":
        return mediaType === "video"
          ? "暂时无法准备视频，请稍后再试。"
          : "暂时无法生成图片，请稍后再试。";
      case "jv":
        return mediaType === "video"
          ? "Gagal nyiapake video saiki. Coba maneh sedhela maneh."
          : "Gagal nggawe gambar saiki. Coba maneh sedhela maneh.";
      case "su":
        return mediaType === "video"
          ? "Gagal nyiapkeun vidéo ayeuna. Mangga cobian deui sakedap deui."
          : "Gagal nyieun gambar ayeuna. Mangga cobian deui sakedap deui.";
      default:
        return mediaType === "video"
          ? "Gagal menyiapkan video saat ini. Silakan coba lagi beberapa saat."
          : "Gagal membuat gambar saat ini. Silakan coba lagi beberapa saat.";
    }
  }

  if (status === "video_not_found") {
    switch (normalized) {
      case "en":
        return "Sorry, no matching video was found for your request. Please try describing the scene more specifically.";
      case "ja":
        return "申し訳ありませんが、ご要望に一致する動画が見つかりませんでした。もう少し具体的にシーンを説明してみてください。";
      case "ko":
        return "죄송합니다. 요청과 일치하는 영상을 찾지 못했습니다. 장면을 조금 더 구체적으로 설명해 주세요.";
      case "ar":
        return "عذراً، لم يتم العثور على فيديو مطابق لطلبك. يرجى وصف المشهد بشكل أكثر تحديداً.";
      case "zh":
        return "抱歉，未找到符合您要求的视频，请尝试更具体地描述画面内容。";
      case "jv":
        return "Sepurane, durung ketemu video sing cocog karo panjalukmu. Coba jelasno adegane luwih rinci.";
      case "su":
        return "Hapunten, teu acan kapendak vidéo anu saluyu sareng pamundut anjeun. Mangga jelaskeun adeganna langkung rinci.";
      default:
        return "Maaf, belum ditemukan video yang cocok dengan permintaan Anda. Coba jelaskan adegan secara lebih spesifik.";
    }
  }

  switch (normalized) {
    case "en":
      return mediaType === "video"
        ? "Here is the video based on your request:"
        : "Here is the visual based on your request:";
    case "ja":
      return mediaType === "video"
        ? "ご要望に合わせた動画はこちらです："
        : "ご要望に合わせたビジュアルはこちらです：";
    case "ko":
      return mediaType === "video"
        ? "요청하신 영상입니다:"
        : "요청하신 이미지입니다:";
    case "ar":
      return mediaType === "video"
        ? "إليك الفيديو حسب طلبك:"
        : "إليك التصميم المرئي حسب طلبك:";
    case "zh":
      return mediaType === "video"
        ? "以下是根据您的要求生成的视频："
        : "以下是根据您的要求生成的画面：";
    case "jv":
      return mediaType === "video"
        ? "Iki video manut panjalukmu:"
        : "Iki hasil visual manut panjalukmu:";
    case "su":
      return mediaType === "video"
        ? "Ieu vidéo saluyu sareng pamundut anjeun:"
        : "Ieu hasil visual saluyu sareng pamundut anjeun:";
    default:
      return "Berikut visualisasi sesuai permintaan Anda:";
  }
}

const ROUTER_STOP_WORDS = new Set([
  "a", "an", "the", "in", "on", "at", "of", "to", "for", "with", "and", "or", "by", "from",
  "is", "are", "was", "were", "cinematic", "shot", "camera", "close", "up", "wide", "slow",
  "motion", "lighting", "natural", "photorealistic", "detailed", "high", "quality", "4k",
  "8k", "scene", "video", "image", "photo", "picture", "style", "featuring", "exact", "text",
]);

const FORBIDDEN_SOLO_TITLES = new Set([
  "dong", "donk", "ya", "yuk", "nih", "deh", "sih", "lah", "coba", "tolong", "please",
  "gambar", "foto", "video", "image", "photo", "buatkan", "bikinin", "buatin",
]);

function normalizeSearchKeywords(rawKeywords: string, fallbackPrompt: string): string {
  const source = (rawKeywords || "").trim() || fallbackPrompt;
  const withoutQuotes = source.replace(/"[^"]*"/g, " ");
  const tokens = withoutQuotes
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !ROUTER_STOP_WORDS.has(w));
  const unique: string[] = [];
  for (const t of tokens) {
    if (!unique.includes(t)) unique.push(t);
    if (unique.length >= 4) break;
  }
  return unique.join(" ");
}

function cleanSingleLinePrompt(raw: string): string {
  return (raw || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function toTitleCaseWords(words: string[]): string {
  return words
    .map((w) => (w.length > 0 ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ");
}

/**
 * Ensures `mediaTitle` is ALWAYS a crisp, descriptive 2–5 word title (never a raw user command or particle like "dong").
 */
export function sanitizeRouterMediaTitle(
  rawTitle: unknown,
  mediaPrompt: string,
  lang: string,
  mediaType: "image" | "video" | "infographic"
): string {
  if (typeof rawTitle === "string" && rawTitle.trim()) {
    const cleaned = rawTitle
      .replace(/[\r\n\t\[\]#*_`]+/g, " ")
      .replace(/^["'«»“”]+|["'«»“”]+$/g, "")
      .replace(/\s+/g, " ")
      .trim();

    if (
      cleaned.length >= 2 &&
      !FORBIDDEN_SOLO_TITLES.has(cleaned.toLowerCase()) &&
      !/^(buatkan|bikinin|buatin|tolong\s+buat|generate\s+an?\s+image|make\s+a\s+video)\b/i.test(cleaned)
    ) {
      const words = cleaned.split(/\s+/);
      return words.length > 6 ? words.slice(0, 5).join(" ") : cleaned;
    }
  }

  // Fallback derived from the core visual nouns of `mediaPrompt` (never from raw user message!)
  const kw = normalizeSearchKeywords("", mediaPrompt).split(/\s+/).filter(Boolean);
  if (kw.length > 0) {
    return toTitleCaseWords(kw.slice(0, 4));
  }

  const normalized = (lang || "id").toLowerCase().split(/[-_]/)[0];
  if (normalized === "en") {
    return mediaType === "video" ? "Cinematic Visual Scene" : "Studio Visual Artwork";
  }
  return mediaType === "video" ? "Adegan Video Visual" : "Karya Visual Studio";
}

function safeParseRouterJson(rawText: string): Record<string, unknown> | null {
  if (!rawText || typeof rawText !== "string") return null;
  const trimmed = rawText
    .trim()
    .replace(/^```(?:json|JSON)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    const direct = JSON.parse(trimmed);
    if (direct && typeof direct === "object" && !Array.isArray(direct)) {
      return direct as Record<string, unknown>;
    }
  } catch {
    // Try extracting outermost JSON object braces
  }

  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const sliced = JSON.parse(trimmed.slice(start, end + 1));
      if (sliced && typeof sliced === "object" && !Array.isArray(sliced)) {
        return sliced as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

const UNIFIED_ROUTER_SYSTEM_PROMPT = `You are Axiova's Unified Multilingual Media Router & Strict Visual Prompt Rewriter.
Analyze the user's LATEST message together with the recent conversation history and previous media metadata (\`lastMediaPrompt\`, \`lastMediaType\`), then return ONLY a single valid JSON object with this exact schema:
{
  "detectedLanguage": "string (BCP-47 or short code of the user's latest message, e.g. id, en, jv, su, ja, ko, ar, zh, es, mixed)",
  "mediaType": "none" | "image" | "video" | "infographic",
  "infographicLayout": "vertical" | "landscape" | "comparison" | "flowchart",
  "needsClarification": boolean,
  "mediaTitle": "string (concise 2–5 word descriptive title in detectedLanguage summarizing the visual subject, e.g. 'Kucing Oranye di Kafe Malam'; empty string if mediaType is none)",
  "mediaPrompt": "string (precise visual/cinematic scene description in English for image/video, OR complete topic & key points in detectedLanguage for infographic; empty string if mediaType is none)",
  "searchKeywords": "string (2-4 core English visual nouns/actions separated by spaces for stock video lookup; empty string if mediaType is none)",
  "assistantReply": "string (short, natural 1–2 sentence reply in the EXACT SAME language and tone/register as detectedLanguage)"
}

MANDATORY SUBJECT COMPLETENESS VALIDATION (HIGHEST PRIORITY — OVERRIDES \`forcedMediaType\`!):
- Before setting \`mediaType\` to \`"image"\` or \`"video"\`, check whether the user actually specified a concrete visual subject/object/scene OR is revising \`lastMediaPrompt\`.
- If the user asks to create an image or video WITHOUT mentioning ANY object, subject, theme, or visual modification (for example: "buatkan saya gambar dong", "bikinin foto yuk", "tolong buatkan gambar ya", "coba bikin video", "generate an image", "make a video", "create a picture please", "画像を作って", "이미지 만들어줘", "اصنع صورة", "帮我生成图片"):
  1. DO NOT invent a random subject and DO NOT pass filler particles like "dong"!
  2. Set \`"mediaType": "none"\`, \`"needsClarification": true\`, \`"mediaPrompt": ""\`, \`"mediaTitle": ""\`, and \`"searchKeywords": ""\`.
  3. Set \`"assistantReply"\` to a friendly, concise clarifying question in \`detectedLanguage\` asking what visual they want (e.g. for id: "Boleh, mau dibuatkan gambar apa nih? Misalnya pemandangan, poster, karakter, atau gaya tertentu?").

CLASSIFICATION RULES FOR \`mediaType\` (WHEN A CONCRETE SUBJECT OR REVISION EXISTS):
1. If \`forcedMediaType\` is explicitly provided ("video") AND a concrete visual subject or revision exists, set \`mediaType\` to \`"video"\`.
2. \`"infographic"\`: HIGHEST PRIORITY over \`"image"\` (EVEN IF the user writes "gambar", "poster", or \`forcedMediaType === "image"\`) whenever \`forcedMediaType !== "video"\` AND the user asks for an infographic, infografis, diagram, bagan, flowchart, alur proses, mindmap, skema, pathway, metabolisme, siklus biokimia/ilmiah, anatomi berlabel, timeline, roadmap, tabel visual, comparison chart, atau poster edukasi/ilmiah berteks padat. Set \`infographicLayout\` to \`"flowchart"\`, \`"comparison"\`, \`"landscape"\`, or \`"vertical"\` (default). Keep \`mediaPrompt\` rich with the exact topic and key scientific/educational points in \`detectedLanguage\`.
3. \`"video"\`: ONLY when the user explicitly asks for a video, clip, moving animation, footage, OR asks to animate / turn the previous image into a moving video, OR modifies an existing video (\`lastMediaType === "video"\`).
4. \`"image"\`: ONLY when the user asks for a photo, artistic illustration, character, symbol logo, or wallpaper with a clear visual scene WITHOUT dense educational text, labels, charts, or diagrams, OR asks to edit/revise/modify the previous image (\`lastMediaType === "image"\`). Never ask for dense paragraphs, scientific labels, or text charts in \`mediaPrompt\`.
5. \`"none"\` (with \`"needsClarification": false\` and \`"assistantReply": ""\`): Normal text conversation, coding, Q&A, tutorials ("how to draw..."), asking for written prompt ideas, or switching away from previous media to ask an unrelated text question.

STRICT RULES FOR \`mediaTitle\` (WHEN \`mediaType\` IS "image" OR "video"):
- Write a clean, descriptive 2 to 5 word title in \`detectedLanguage\` summarizing the visual subject & setting (e.g. "Kucing Oranye di Kafe Malam", "Poster Kopi Senja Vintage", "Cyberpunk Alley in Rain", "夕暮れの京都の鳥居").
- NEVER copy raw user command phrases ("buatkan saya gambar...") and NEVER output conversational particles ("dong", "yuk", "ya", "please").

STRICT RULES FOR \`mediaPrompt\` (WHEN \`mediaType\` IS "image" OR "video"):
1. Understand the user's intent from ANY language (including light typos, slang/gaul, Javanese/Sundanese/regional dialects, and non-Latin scripts like Japanese, Korean, Arabic, Mandarin) and rewrite it into ONE crisp, single-line English visual description with 100% fidelity.
2. STRIP ALL conversational command words and particles in every language ("tolong buatkan", "bikinin", "dong", "yuk", "ya", "create an image of", "generate video", "please draw", "作って", "描いて", "만들어줘", "그려줘", "ارسم", "请生成", etc.).
3. PRESERVE EVERY SPECIFIC USER DETAIL: main subject(s), exact count/quantity, exact colors, actions/poses/facial expressions, clothing/props, environment/background, time of day, lighting, camera angle/shot framing, and requested artistic style. For \`"video"\`, explicitly include smooth natural motion and camera movement matching the prompt. NEVER omit requested details and NEVER invent unrelated objects.
4. PRESERVE CULTURAL & LOCAL NUANCE ACCURATELY: Describe cultural/regional subjects faithfully in English without Westernizing them (e.g. "traditional Indonesian batik pattern with intricate motifs", "Indonesian roadside street food stall (warung tenda) with warm lights", "Javanese Joglo wooden architecture", "Japanese vermilion torii gate", "Korean traditional hanbok").
5. EXACT TEXT IN VISUALS (MANDATORY): If the user asks for specific text, words, brand name, title, or signage to appear inside the visual (poster, logo, signboard, banner, shirt), you MUST keep that text VERBATIM in the user's original language, script, capitalization, and spelling wrapped in double quotes inside \`mediaPrompt\` — NEVER translate the text inside quotes! Example: \`a vintage coffee shop poster featuring the exact text "Kopi Senja" in bold cream typography\`.
6. FOLLOW-UP / REVISION MERGING (INCLUDING CROSS-LANGUAGE): When the user is revising, varying, changing style, or changing background of \`lastMediaPrompt\`, MERGE the core subject and unchanged details from \`lastMediaPrompt\` with the new modifications seamlessly without losing the main subject!

RULES FOR \`searchKeywords\`:
- Output ONLY 2 to 4 concrete lowercase English nouns/verbs representing the core visual subject & action (e.g. "barista pouring coffee cafe" or "cat sleeping wooden desk"), with NO camera terms, NO quotes, and NO punctuation.

RULES FOR \`assistantReply\`:
- When \`mediaType\` is \`"image"\` or \`"video"\`, write a brief, natural 1-sentence introduction in the EXACT SAME language & register as the user's latest message that accurately matches the visual being presented. Never mention third-party model names.`;

export async function runUnifiedMultilingualMediaRouter(
  input: UnifiedMediaRouterInput
): Promise<UnifiedMediaRouterResult> {
  const rawMessage = (input.userMessage || "").trim();
  const heuristicLang = detectHeuristicLanguageCode(rawMessage);
  const hasPriorMedia = Boolean(input.lastMediaPrompt && input.lastMediaPrompt.trim());

  if (!rawMessage) {
    const clarifyKind = input.forcedMediaType || "image";
    return {
      detectedLanguage: heuristicLang,
      mediaType: "none",
      needsClarification: Boolean(input.forcedMediaType),
      mediaTitle: "",
      mediaPrompt: "",
      searchKeywords: "",
      assistantReply: input.forcedMediaType
        ? buildSubjectClarificationReply(heuristicLang, clarifyKind)
        : "",
    };
  }

  // 1. Deterministic fast pre-guard: catch subjectless requests ("buatkan saya gambar dong", "make a video", etc.)
  // immediately with 0 API latency and 0 risk of generating random images of filler words like "dong".
  const subjectlessKind = detectSubjectlessMediaRequest(
    rawMessage,
    hasPriorMedia,
    input.forcedMediaType
  );
  if (subjectlessKind) {
    const clarificationResult: UnifiedMediaRouterResult = {
      detectedLanguage: heuristicLang,
      mediaType: "none",
      needsClarification: true,
      mediaTitle: "",
      mediaPrompt: "",
      searchKeywords: "",
      assistantReply: buildSubjectClarificationReply(heuristicLang, subjectlessKind),
    };
    console.log("[AxiovaMedia]", {
      detectedLanguage: clarificationResult.detectedLanguage,
      mediaType: clarificationResult.mediaType,
      needsClarification: true,
      mediaTitle: "",
      mediaPrompt: "",
      searchKeywords: "",
    });
    return clarificationResult;
  }

  const recentTurns = (input.recentMessages || []).slice(-6).map((t) => ({
    role: t.role,
    content: (t.content || "").slice(0, 500),
    ...(t.mediaType ? { mediaType: t.mediaType } : {}),
    ...(t.mediaPrompt ? { mediaPrompt: t.mediaPrompt.slice(0, 400) } : {}),
  }));

  const contextPayload = JSON.stringify(
    {
      forcedMediaType: input.forcedMediaType || null,
      lastMediaType: input.lastMediaType || null,
      lastMediaPrompt: input.lastMediaPrompt ? input.lastMediaPrompt.slice(0, 600) : null,
      recentConversation: recentTurns,
      latestUserMessage: rawMessage,
    },
    null,
    2
  );

  let parsedJson: Record<string, unknown> | null = null;

  if (getGeminiApiKey()) {
    try {
      const fastChain = resolveFastRouterChain();
      const { result } = await callGeminiWithFallback(
        async (modelName, signal) => {
          const thinkingConfig = resolveThinkingConfig(modelName, { thinkingMode: "quick" });
          const resp = await generateGeminiContent({
            model: modelName,
            contents: contextPayload,
            config: {
              systemInstruction: UNIFIED_ROUTER_SYSTEM_PROMPT,
              temperature: 0.1,
              maxOutputTokens: 512,
              responseMimeType: "application/json",
              abortSignal: signal,
              ...(thinkingConfig ? { thinkingConfig } : {}),
            },
          });
          return resp.text || "";
        },
        {
          customChain: fastChain,
          purpose: "unified-multilingual-media-router",
          timeoutMs: 9_000,
          abortSignal: input.signal,
        }
      );
      parsedJson = safeParseRouterJson(result);
    } catch (err: any) {
      console.warn(
        "[AxiovaMedia] Gemini router call failed, checking fallback provider:",
        err?.message || err
      );
    }
  }

  if (!parsedJson && isFallbackProviderConfigured()) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 9_000);
      const fb = await callOpenAiCompatibleFallback({
        systemInstruction: UNIFIED_ROUTER_SYSTEM_PROMPT,
        userPrompt: contextPayload,
        temperature: 0.1,
        signal: input.signal || controller.signal,
      });
      clearTimeout(timer);
      parsedJson = safeParseRouterJson(fb.text || "");
    } catch (fbErr: any) {
      console.warn("[AxiovaMedia] Fallback provider router failed:", fbErr?.message || fbErr);
    }
  }

  const detectedLanguage =
    typeof parsedJson?.detectedLanguage === "string" && parsedJson.detectedLanguage.trim()
      ? parsedJson.detectedLanguage.trim().toLowerCase()
      : heuristicLang;

  const llmNeedsClarification = parsedJson?.needsClarification === true;
  let mediaType: RoutedMediaType = "none";

  if (llmNeedsClarification || parsedJson?.mediaType === "none") {
    mediaType = "none";
  } else if (
    parsedJson?.mediaType === "image" ||
    parsedJson?.mediaType === "video" ||
    parsedJson?.mediaType === "infographic"
  ) {
    mediaType = parsedJson.mediaType;
  } else if (!parsedJson && (input.forcedMediaType === "image" || input.forcedMediaType === "video")) {
    mediaType = input.forcedMediaType;
  }

  // Deterministic guard: if the user explicitly asks for an infographic/diagram/flowchart/mindmap/chart (and not video), route to vector SVG infographic
  if (
    mediaType === "image" &&
    input.forcedMediaType !== "video" &&
    /\b(infografis|infographic|diagram|bagan|flowchart|mindmap|mind\s*map|tabel\s+visual|poster\s+edukasi|alur\s+proses|jalur\s+metabolisme)\b/i.test(
      rawMessage
    )
  ) {
    mediaType = "infographic";
  }

  if (mediaType === "none") {
    const clarifyReply =
      llmNeedsClarification &&
      typeof parsedJson?.assistantReply === "string" &&
      parsedJson.assistantReply.trim()
        ? cleanSingleLinePrompt(parsedJson.assistantReply)
        : llmNeedsClarification
        ? buildSubjectClarificationReply(detectedLanguage, input.forcedMediaType || "image")
        : "";

    const noneResult: UnifiedMediaRouterResult = {
      detectedLanguage,
      mediaType: "none",
      needsClarification: llmNeedsClarification,
      mediaTitle: "",
      mediaPrompt: "",
      searchKeywords: "",
      assistantReply: clarifyReply,
    };
    console.log("[AxiovaMedia]", {
      detectedLanguage: noneResult.detectedLanguage,
      mediaType: noneResult.mediaType,
      needsClarification: Boolean(noneResult.needsClarification),
      mediaTitle: "",
      mediaPrompt: "",
      searchKeywords: "",
    });
    return noneResult;
  }

  // Fallback prompt merge if LLM failed completely while a concrete subject or revision existed
  const fallbackStripped = stripVisualCommandPrefix(rawMessage);
  const fallbackMerged =
    input.lastMediaPrompt && (!fallbackStripped || fallbackStripped.length < 60)
      ? fallbackStripped
        ? `${input.lastMediaPrompt}, ${fallbackStripped}`
        : input.lastMediaPrompt
      : fallbackStripped;

  const candidatePrompt = cleanSingleLinePrompt(
    typeof parsedJson?.mediaPrompt === "string" && parsedJson.mediaPrompt.trim().length >= 3
      ? parsedJson.mediaPrompt
      : fallbackMerged
  );

  // Final safety net: if candidatePrompt is still empty or a bare particle, never call image/video API!
  if (!candidatePrompt || FORBIDDEN_SOLO_TITLES.has(candidatePrompt.toLowerCase())) {
    const safeClarify: UnifiedMediaRouterResult = {
      detectedLanguage,
      mediaType: "none",
      needsClarification: true,
      mediaTitle: "",
      mediaPrompt: "",
      searchKeywords: "",
      assistantReply: buildSubjectClarificationReply(
        detectedLanguage,
        mediaType === "video" ? "video" : "image"
      ),
    };
    console.log("[AxiovaMedia]", {
      detectedLanguage: safeClarify.detectedLanguage,
      mediaType: safeClarify.mediaType,
      needsClarification: true,
      mediaTitle: "",
      mediaPrompt: "",
      searchKeywords: "",
    });
    return safeClarify;
  }

  const mediaTitle = sanitizeRouterMediaTitle(
    parsedJson?.mediaTitle,
    candidatePrompt,
    detectedLanguage,
    mediaType
  );

  const searchKeywords = normalizeSearchKeywords(
    typeof parsedJson?.searchKeywords === "string" ? parsedJson.searchKeywords : "",
    candidatePrompt
  );

  const assistantReply =
    typeof parsedJson?.assistantReply === "string" && parsedJson.assistantReply.trim()
      ? cleanSingleLinePrompt(parsedJson.assistantReply)
      : buildLocalizedMediaFallbackReply(detectedLanguage, mediaType, "ok");

  const rawLayout =
    typeof parsedJson?.infographicLayout === "string"
      ? parsedJson.infographicLayout.trim().toLowerCase()
      : "";
  const infographicLayout: UnifiedMediaRouterResult["infographicLayout"] =
    rawLayout === "vertical" ||
    rawLayout === "landscape" ||
    rawLayout === "comparison" ||
    rawLayout === "flowchart"
      ? rawLayout
      : undefined;

  const finalResult: UnifiedMediaRouterResult = {
    detectedLanguage,
    mediaType,
    needsClarification: false,
    mediaTitle,
    mediaPrompt: mediaType === "infographic" ? rawMessage : candidatePrompt,
    searchKeywords,
    assistantReply,
    ...(infographicLayout ? { infographicLayout } : {}),
  };

  console.log("[AxiovaMedia]", {
    detectedLanguage: finalResult.detectedLanguage,
    mediaType: finalResult.mediaType,
    mediaTitle: finalResult.mediaTitle,
    mediaPrompt: finalResult.mediaPrompt,
    searchKeywords: finalResult.searchKeywords,
  });

  return finalResult;
}
