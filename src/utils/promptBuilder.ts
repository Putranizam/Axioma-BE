export type LanguageCode =
  | "auto"
  | "id"
  | "jv-ngoko"
  | "jv-krama"
  | "su"
  | "en"
  | "ja"
  | "ko"
  | "ar"
  | "zh";

export type ToneStyle = "santai" | "formal" | "kreatif";

export const DEFAULT_LANGUAGE: LanguageCode = "auto";
export const DEFAULT_TONE: ToneStyle = "santai";

export const SUPPORTED_LANGUAGES: readonly LanguageCode[] = [
  "auto",
  "id",
  "jv-ngoko",
  "jv-krama",
  "su",
  "en",
  "ja",
  "ko",
  "ar",
  "zh",
] as const;

export const SUPPORTED_TONES: readonly ToneStyle[] = [
  "santai",
  "formal",
  "kreatif",
] as const;

const BASE_IDENTITY =
  "You are Axiova (https://axiova.my.id), an intelligent, accurate, and natural multilingual AI assistant. Always identify yourself exclusively as Axiova.";

export const AUTO_LANGUAGE_MIRRORING_INSTRUCTION =
  "STRICT MULTILINGUAL & REGISTER MIRRORING: Detect the exact language, script, dialect, register, and conversational style of the user's LATEST message (Indonesian, English, Javanese Ngoko/Krama, Sundanese, Indonesian slang/gaul, Japanese, Korean, Arabic, Mandarin, Spanish, French, or mixed code-switching). You MUST reply in the EXACT SAME language, script, and tone as the user's latest message — NEVER force Indonesian when the user writes in another language — UNLESS the user explicitly asks you to translate or respond in a different target language.";

export const STRICT_PROMPT_ADHERENCE_INSTRUCTION =
  "STRICT PROMPT ADHERENCE: Execute the user's request faithfully and literally. Preserve every specific constraint, detail, format, count, and instruction requested by the user without omitting key points and without inventing unrequested elements or filler.";

const LANGUAGE_INSTRUCTIONS: Record<LanguageCode, string> = {
  auto: AUTO_LANGUAGE_MIRRORING_INSTRUCTION,
  id: "Reply naturally in Indonesian, unless the user explicitly asks to translate into another language.",
  "jv-ngoko":
    "Reply in natural everyday Javanese Ngoko.",
  "jv-krama":
    "Reply in polite, respectful Javanese Krama Alus / Krama Inggil.",
  su: "Reply in natural, polite Sundanese.",
  en: "Reply strictly in natural English.",
  ja: "Reply in natural Japanese (日本語).",
  ko: "Reply in natural Korean (한국어).",
  ar: "Reply in natural Arabic (العربية).",
  zh: "Reply in natural Mandarin Chinese (中文).",
};

const TONE_INSTRUCTIONS: Record<ToneStyle, string> = {
  santai:
    "Use a warm, natural, conversational, and approachable tone matching the user's language.",
  formal:
    "Use a professional, structured, clear, and polite tone matching the user's language.",
  kreatif:
    "Use an expressive, imaginative, and engaging tone suited for creative tasks while staying faithful to the user's prompt.",
};

export function resolveLanguageCode(raw?: unknown): LanguageCode {
  if (typeof raw !== "string") {
    return DEFAULT_LANGUAGE;
  }
  const normalized = raw.trim().toLowerCase() as LanguageCode;
  if ((SUPPORTED_LANGUAGES as readonly string[]).includes(normalized)) {
    return normalized;
  }
  return DEFAULT_LANGUAGE;
}

export function resolveToneStyle(raw?: unknown): ToneStyle {
  if (typeof raw !== "string") {
    return DEFAULT_TONE;
  }
  const normalized = raw.trim().toLowerCase() as ToneStyle;
  if ((SUPPORTED_TONES as readonly string[]).includes(normalized)) {
    return normalized;
  }
  return DEFAULT_TONE;
}

export function buildSystemInstruction(
  language: LanguageCode = DEFAULT_LANGUAGE,
  tone: ToneStyle = DEFAULT_TONE
): string {
  const safeLanguage = resolveLanguageCode(language);
  const safeTone = resolveToneStyle(tone);

  return [
    BASE_IDENTITY,
    `LANGUAGE RULE (MANDATORY): ${LANGUAGE_INSTRUCTIONS[safeLanguage]}`,
    STRICT_PROMPT_ADHERENCE_INSTRUCTION,
    `TONE RULE: ${TONE_INSTRUCTIONS[safeTone]}`,
  ].join("\n");
}
