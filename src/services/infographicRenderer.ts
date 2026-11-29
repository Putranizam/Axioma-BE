/**
 * Deterministic Vector SVG Infographic Renderer for Axioma.
 *
 * - Never asks an LLM to write raw `<svg>` tags or pixel coordinates.
 * - Accepts strictly validated `InfographicData` JSON, wraps all text deterministically,
 *   computes dynamic canvas height so zero text can ever overlap or clip, escapes every
 *   XML character (`&`, `<`, `>`, `"`, `'`), and emits pure XSS-safe SVG markup with zero
 *   `<script>`, `<foreignObject>`, `on*` handlers, or external URLs.
 */

export type InfographicTheme =
  | "health"
  | "science"
  | "tech"
  | "business"
  | "education";

export type InfographicIconName =
  | "info"
  | "alert"
  | "heart"
  | "shield"
  | "check"
  | "chart"
  | "bulb"
  | "clock";

export interface InfographicHighlight {
  value: string;
  label: string;
}

export interface InfographicSection {
  icon: InfographicIconName;
  heading: string;
  points: string[];
}

export interface InfographicData {
  title: string;
  subtitle: string;
  categoryBadge: string;
  theme: InfographicTheme;
  summary: string;
  highlights: InfographicHighlight[];
  sections: InfographicSection[];
  takeaway: string;
  footerNote: string;
}

interface ThemePalette {
  headerGradStart: string;
  headerGradEnd: string;
  accent: string;
  accentSoft: string;
  accentBorder: string;
  accentText: string;
  badgeBg: string;
  badgeText: string;
  takeawayBg: string;
  takeawayBorder: string;
  canvasBg: string;
  cardBg: string;
  cardBorder: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
}

const THEME_PALETTES: Record<InfographicTheme, ThemePalette> = {
  health: {
    headerGradStart: "#065f46",
    headerGradEnd: "#0d9488",
    accent: "#0d9488",
    accentSoft: "#f0fdfa",
    accentBorder: "#99f6e4",
    accentText: "#0f766e",
    badgeBg: "rgba(255,255,255,0.18)",
    badgeText: "#ecfdf5",
    takeawayBg: "#ecfdf5",
    takeawayBorder: "#34d399",
    canvasBg: "#f8fafc",
    cardBg: "#ffffff",
    cardBorder: "#e2e8f0",
    textPrimary: "#0f172a",
    textSecondary: "#334155",
    textMuted: "#64748b",
  },
  science: {
    headerGradStart: "#1e3a8a",
    headerGradEnd: "#0284c7",
    accent: "#0284c7",
    accentSoft: "#f0f9ff",
    accentBorder: "#bae6fd",
    accentText: "#0369a1",
    badgeBg: "rgba(255,255,255,0.18)",
    badgeText: "#e0f2fe",
    takeawayBg: "#eff6ff",
    takeawayBorder: "#60a5fa",
    canvasBg: "#f8fafc",
    cardBg: "#ffffff",
    cardBorder: "#e2e8f0",
    textPrimary: "#0f172a",
    textSecondary: "#334155",
    textMuted: "#64748b",
  },
  tech: {
    headerGradStart: "#312e81",
    headerGradEnd: "#6366f1",
    accent: "#4f46e5",
    accentSoft: "#eef2ff",
    accentBorder: "#c7d2fe",
    accentText: "#4338ca",
    badgeBg: "rgba(255,255,255,0.18)",
    badgeText: "#e0e7ff",
    takeawayBg: "#eef2ff",
    takeawayBorder: "#818cf8",
    canvasBg: "#f8fafc",
    cardBg: "#ffffff",
    cardBorder: "#e2e8f0",
    textPrimary: "#0f172a",
    textSecondary: "#334155",
    textMuted: "#64748b",
  },
  business: {
    headerGradStart: "#0f172a",
    headerGradEnd: "#1e40af",
    accent: "#d97706",
    accentSoft: "#fffbeb",
    accentBorder: "#fde68a",
    accentText: "#b45309",
    badgeBg: "rgba(255,255,255,0.16)",
    badgeText: "#fef3c7",
    takeawayBg: "#fffbeb",
    takeawayBorder: "#f59e0b",
    canvasBg: "#f8fafc",
    cardBg: "#ffffff",
    cardBorder: "#e2e8f0",
    textPrimary: "#0f172a",
    textSecondary: "#334155",
    textMuted: "#64748b",
  },
  education: {
    headerGradStart: "#1d4ed8",
    headerGradEnd: "#7c3aed",
    accent: "#2563eb",
    accentSoft: "#eff6ff",
    accentBorder: "#bfdbfe",
    accentText: "#1d4ed8",
    badgeBg: "rgba(255,255,255,0.18)",
    badgeText: "#eff6ff",
    takeawayBg: "#f5f3ff",
    takeawayBorder: "#a78bfa",
    canvasBg: "#f8fafc",
    cardBg: "#ffffff",
    cardBorder: "#e2e8f0",
    textPrimary: "#0f172a",
    textSecondary: "#334155",
    textMuted: "#64748b",
  },
};

const VALID_THEMES = new Set<InfographicTheme>([
  "health",
  "science",
  "tech",
  "business",
  "education",
]);

const VALID_ICONS = new Set<InfographicIconName>([
  "info",
  "alert",
  "heart",
  "shield",
  "check",
  "chart",
  "bulb",
  "clock",
]);

const ICON_CYCLE: InfographicIconName[] = [
  "info",
  "alert",
  "heart",
  "shield",
  "check",
  "chart",
  "bulb",
  "clock",
];

/**
 * Escapes all XML special characters so every SVG text node is 100% valid XML
 * across Chrome, Safari iOS, Firefox, and Android WebView.
 */
export function escapeXml(raw: unknown): string {
  return String(raw ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Deterministically wraps `text` into lines of at most `maxCharsPerLine` characters,
 * splitting cleanly on whitespace and breaking extra-long tokens safely.
 */
export function wrapText(text: string, maxCharsPerLine: number): string[] {
  const clean = String(text || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return [""];
  const limit = Math.max(8, Math.floor(maxCharsPerLine));
  const words = clean.split(" ");
  const lines: string[] = [];
  let current = "";

  for (const rawWord of words) {
    let word = rawWord;
    while (word.length > limit) {
      if (current) {
        lines.push(current);
        current = "";
      }
      lines.push(word.slice(0, limit - 1) + "-");
      word = word.slice(limit - 1);
    }

    if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= limit) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) {
    lines.push(current);
  }
  return lines.length > 0 ? lines : [""];
}

function clampString(raw: unknown, maxLen: number, fallback = ""): string {
  const clean = String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return fallback;
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function inferInfographicTheme(hint: string): InfographicTheme {
  const lower = (hint || "").toLowerCase();
  if (
    /\b(kesehatan|medis|penyakit|diabetes|jantung|hipertensi|nutrisi|gizi|diet|vaksin|dokter|obat|gejala|pencegahan|health|medical|disease|anatomy|mental)\b/i.test(
      lower
    )
  ) {
    return "health";
  }
  if (
    /\b(biologi|kimia|fisika|sains|science|dna|rna|purin|pirimidin|nukleotida|metabolisme|fotosintesis|ekosistem|iklim|astronomi|planet|sel|enzim)\b/i.test(
      lower
    )
  ) {
    return "science";
  }
  if (
    /\b(teknologi|ai|kecerdasan\s+buatan|software|cloud|server|keamanan\s+siber|cyber|coding|pemrograman|api|data|blockchain|internet|tech|machine\s+learning)\b/i.test(
      lower
    )
  ) {
    return "tech";
  }
  if (
    /\b(bisnis|keuangan|finansial|investasi|saham|marketing|pemasaran|startup|manajemen|strategi|ekonomi|umkm|penjualan|business|finance)\b/i.test(
      lower
    )
  ) {
    return "business";
  }
  return "education";
}

/**
 * Validates and normalizes untrusted JSON into a complete, layout-safe `InfographicData`.
 */
export function normalizeInfographicData(
  raw: unknown,
  fallbackTitle: string,
  fallbackTopic: string,
  language = "id"
): InfographicData {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const isEn = language.toLowerCase().startsWith("en");

  const title = clampString(obj.title, 55, clampString(fallbackTitle, 55, "Infografis"));
  const subtitle = clampString(
    obj.subtitle,
    105,
    clampString(
      fallbackTopic,
      105,
      isEn
        ? "Structured visual guide with key facts and actionable takeaways"
        : "Ringkasan visual terstruktur berisi fakta kunci dan poin penting"
    )
  );

  const rawTheme = String(obj.theme || "").trim().toLowerCase() as InfographicTheme;
  const theme: InfographicTheme = VALID_THEMES.has(rawTheme)
    ? rawTheme
    : inferInfographicTheme(`${title} ${subtitle} ${fallbackTopic}`);

  const defaultBadges: Record<InfographicTheme, string> = isEn
    ? {
        health: "HEALTH EDUCATION",
        science: "SCIENCE & BIOLOGY",
        tech: "TECHNOLOGY",
        business: "BUSINESS & STRATEGY",
        education: "EDUCATIONAL GUIDE",
      }
    : {
        health: "EDUKASI KESEHATAN",
        science: "SAINS & ILMU PENGETAHUAN",
        tech: "TEKNOLOGI & DIGITAL",
        business: "BISNIS & STRATEGI",
        education: "PANDUAN EDUKASI",
      };

  const categoryBadge = clampString(
    obj.categoryBadge,
    32,
    defaultBadges[theme]
  ).toUpperCase();

  const summary = clampString(
    obj.summary,
    170,
    isEn
      ? `Key overview of ${title} covering core concepts, factors, and practical steps.`
      : `Ringkasan inti mengenai ${title} yang mencakup konsep utama, faktor penting, dan langkah praktis.`
  );

  // Normalize highlights to EXACTLY 3 cards
  const rawHighlights = Array.isArray(obj.highlights) ? obj.highlights : [];
  const highlights: InfographicHighlight[] = [];
  for (const item of rawHighlights) {
    if (highlights.length >= 3) break;
    if (item && typeof item === "object") {
      const hObj = item as Record<string, unknown>;
      const value = clampString(hObj.value, 22, "");
      const label = clampString(hObj.label, 48, "");
      if (value && label) {
        highlights.push({ value, label });
      }
    }
  }
  const defaultHighlights: InfographicHighlight[] = isEn
    ? [
        { value: "Primary", label: `Main scope of ${title}` },
        { value: "Focus", label: "Essential details & structure" },
        { value: "Outcome", label: "Key takeaways & results" },
      ]
    : [
        { value: "Utama", label: `Inti pembahasan ${title}` },
        { value: "Fokus", label: "Poin penting & struktur materi" },
        { value: "Hasil", label: "Sasaran & kesimpulan utama" },
      ];
  while (highlights.length < 3) {
    highlights.push(defaultHighlights[highlights.length]!);
  }

  // Normalize sections to 4–6 structured cards, each 3–4 points (max 90 chars)
  const rawSections = Array.isArray(obj.sections) ? obj.sections : [];
  const sections: InfographicSection[] = [];
  for (let i = 0; i < rawSections.length && sections.length < 6; i++) {
    const sec = rawSections[i];
    if (!sec || typeof sec !== "object") continue;
    const sObj = sec as Record<string, unknown>;
    const heading = clampString(sObj.heading, 44, "");
    const rawIcon = String(sObj.icon || "").trim().toLowerCase() as InfographicIconName;
    const icon: InfographicIconName = VALID_ICONS.has(rawIcon)
      ? rawIcon
      : ICON_CYCLE[sections.length % ICON_CYCLE.length]!;
    const rawPoints = Array.isArray(sObj.points) ? sObj.points : [];
    const points = rawPoints
      .map((p) => clampString(p, 90, ""))
      .filter((p) => p.length > 0)
      .slice(0, 4);

    if (heading && points.length > 0) {
      sections.push({ icon, heading, points });
    }
  }

  const fallbackSections: InfographicSection[] = isEn
    ? [
        {
          icon: "info",
          heading: "Overview",
          points: [
            `Core principles and fundamentals of ${title}`,
            "Primary mechanisms and components involved",
            "Why this topic is relevant and important",
          ],
        },
        {
          icon: "alert",
          heading: "Key Factors",
          points: [
            "Primary drivers and contributing elements",
            "Common indicators to watch for",
            "Frequent misconceptions to avoid",
          ],
        },
        {
          icon: "shield",
          heading: "Best Practices",
          points: [
            "Consistent habits that support optimal outcomes",
            "Evidence-informed approaches for better results",
            "Ongoing monitoring and periodic evaluation",
          ],
        },
        {
          icon: "check",
          heading: "Practical Steps",
          points: [
            "Begin with realistic, measurable improvements",
            "Track progress and adjust as needed",
            "Consult reliable sources or domain specialists",
          ],
        },
      ]
    : [
        {
          icon: "info",
          heading: "Gambaran Umum",
          points: [
            `Prinsip dan dasar-dasar utama mengenai ${title}`,
            "Komponen dan mekanisme kerja yang terlibat",
            "Mengapa topik ini relevan dan penting",
          ],
        },
        {
          icon: "alert",
          heading: "Faktor Utama",
          points: [
            "Pemicu utama dan faktor-faktor yang berkontribusi",
            "Indikator umum yang perlu diperhatikan",
            "Kesalahpahaman yang sering terjadi",
          ],
        },
        {
          icon: "shield",
          heading: "Praktik Terbaik",
          points: [
            "Kebiasaan konsisten yang mendukung hasil optimal",
            "Pendekatan berbasis bukti untuk hasil lebih baik",
            "Pemantauan dan evaluasi berkala",
          ],
        },
        {
          icon: "check",
          heading: "Langkah Konkret",
          points: [
            "Mulai dengan perubahan realistis dan terukur",
            "Pantau perkembangan dan sesuaikan bila perlu",
            "Konsultasikan ke sumber terpercaya atau pakar",
          ],
        },
      ];

  while (sections.length < 4) {
    sections.push(fallbackSections[sections.length % fallbackSections.length]!);
  }

  const takeaway = clampString(
    obj.takeaway,
    150,
    isEn
      ? `Key Takeaway: Consistent understanding and practical action on ${title} lead to lasting positive results.`
      : `Inti Pesan: Pemahaman yang tepat dan langkah konsisten pada ${title} adalah kunci hasil terbaik.`
  );

  const footerNote = clampString(
    obj.footerNote,
    70,
    "Disusun oleh Axioma AI"
  );

  return {
    title,
    subtitle,
    categoryBadge,
    theme,
    summary,
    highlights,
    sections,
    takeaway,
    footerNote,
  };
}

/**
 * Renders a crisp 24x24 vector icon path centered inside a 40x40 badge at `(cx, cy)`.
 */
function renderVectorIcon(icon: InfographicIconName, x: number, y: number, color: string): string {
  const strokeAttrs = `fill="none" stroke="${color}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"`;
  let inner = "";
  switch (icon) {
    case "alert":
      inner = `<path ${strokeAttrs} d="M12 3L2.5 19.5h19L12 3z"/><line ${strokeAttrs} x1="12" y1="9.5" x2="12" y2="14"/><circle cx="12" cy="17" r="1" fill="${color}"/>`;
      break;
    case "heart":
      inner = `<path ${strokeAttrs} d="M12 20.5s-7.5-4.7-9.2-9.2C1.6 8 3.6 4.5 7 4.5c2 0 3.7 1.1 5 2.8 1.3-1.7 3-2.8 5-2.8 3.4 0 5.4 3.5 4.2 6.8-1.7 4.5-9.2 9.2-9.2 9.2z"/>`;
      break;
    case "shield":
      inner = `<path ${strokeAttrs} d="M12 2.5l7.5 3.2v5.8c0 5-3.2 8.7-7.5 10-4.3-1.3-7.5-5-7.5-10V5.7L12 2.5z"/><path ${strokeAttrs} d="M9 12.2l2 2 4.2-4.2"/>`;
      break;
    case "check":
      inner = `<circle ${strokeAttrs} cx="12" cy="12" r="9"/><path ${strokeAttrs} d="M8.5 12.3l2.3 2.4 4.8-5"/>`;
      break;
    case "chart":
      inner = `<line ${strokeAttrs} x1="4" y1="20" x2="20" y2="20"/><rect ${strokeAttrs} x="5.5" y="12" width="3" height="8" rx="0.8"/><rect ${strokeAttrs} x="10.5" y="8" width="3" height="12" rx="0.8"/><rect ${strokeAttrs} x="15.5" y="4.5" width="3" height="15.5" rx="0.8"/>`;
      break;
    case "bulb":
      inner = `<path ${strokeAttrs} d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.8 10.6c.7.6 1.1 1.5 1.3 2.4h5c.2-.9.6-1.8 1.3-2.4A6 6 0 0 0 12 3z"/>`;
      break;
    case "clock":
      inner = `<circle ${strokeAttrs} cx="12" cy="12" r="9"/><path ${strokeAttrs} d="M12 7v5.2l3.5 2"/>`;
      break;
    case "info":
    default:
      inner = `<circle ${strokeAttrs} cx="12" cy="12" r="9"/><line ${strokeAttrs} x1="12" y1="11" x2="12" y2="16.5"/><circle cx="12" cy="7.8" r="1.1" fill="${color}"/>`;
      break;
  }
  return `<g transform="translate(${x}, ${y})">${inner}</g>`;
}

function renderTspans(
  lines: string[],
  x: number,
  startY: number,
  lineHeight: number,
  attrs: string
): string {
  const tspans = lines
    .map(
      (line, idx) =>
        `<tspan x="${x}" ${idx === 0 ? `y="${startY}"` : `dy="${lineHeight}"`}>${escapeXml(
          line
        )}</tspan>`
    )
    .join("");
  return `<text ${attrs}>${tspans}</text>`;
}

const COMMAND_LEAK_REGEX =
  /\b(kamu|tolong|buatkan|buatin|bikin|bikinin|gaskan|infografisnya|sekarang|sesuai\s+dengan|dong|please|create\s+an?\s+infographic|make\s+me)\b/i;

/**
 * Returns true if `text` contains chat-command phrasing or >= 50% significant word overlap
 * with the raw user prompt (indicating the model echoed the command instead of topic facts).
 */
export function containsCommandLeak(text: string, rawUserMessage: string): boolean {
  const cleanText = String(text || "").trim();
  if (!cleanText) return false;
  if (COMMAND_LEAK_REGEX.test(cleanText)) return true;

  const cleanUser = String(rawUserMessage || "").trim();
  if (!cleanUser) return false;

  const stopWords = new Set([
    "yang",
    "dan",
    "di",
    "ke",
    "dari",
    "untuk",
    "dengan",
    "adalah",
    "atau",
    "ini",
    "itu",
    "the",
    "a",
    "an",
    "is",
    "of",
    "in",
    "to",
    "and",
    "or",
  ]);
  const sig = (s: string) =>
    s
      .toLowerCase()
      .split(/[^a-z0-9]+/i)
      .filter((w) => w.length > 3 && !stopWords.has(w));

  const userWords = new Set(sig(cleanUser));
  if (userWords.size === 0) return false;

  const textWords = sig(cleanText);
  if (textWords.length === 0) return false;

  const matches = textWords.filter((w) => userWords.has(w)).length;
  return matches / userWords.size >= 0.5;
}

/**
 * Strips any leaked user-command phrasing from key infographic text fields,
 * replacing affected fields with clean factual sentences from `conversationContext` when available.
 */
export function sanitizeInfographicText(
  data: InfographicData,
  rawUserMessage: string,
  conversationContext: string
): InfographicData {
  const contextSentences = String(conversationContext || "")
    .split(/[.!?\n;]+/)
    .map((s) => s.replace(/^[-*•\d.)\s]+/, "").trim())
    .filter(
      (s) =>
        s.length > 16 &&
        s.length < 160 &&
        !containsCommandLeak(s, rawUserMessage)
    );

  let sentenceCursor = 0;
  const cleanField = (value: string, field: "title" | "subtitle" | "summary" | "takeaway"): string => {
    let text = String(value || "").trim();
    if (field === "title") {
      text = text.replace(/^infografis\s+(tentang\s+)?/i, "").trim();
    }
    if (!containsCommandLeak(text, rawUserMessage)) {
      return text;
    }
    const replacement = contextSentences[sentenceCursor];
    if (replacement) {
      sentenceCursor += 1;
      return field === "title" ? clampString(replacement, 55, "Ringkasan Topik") : replacement;
    }
    const stripped = text.replace(COMMAND_LEAK_REGEX, "").replace(/\s+/g, " ").trim();
    return stripped || (field === "title" ? "Ringkasan Topik" : "Ringkasan informasi utama");
  };

  return {
    ...data,
    title: cleanField(data.title, "title"),
    subtitle: cleanField(data.subtitle, "subtitle"),
    summary: cleanField(data.summary, "summary"),
    takeaway: cleanField(data.takeaway, "takeaway"),
  };
}

/**
 * Deterministically renders `InfographicData` into a clean, publication-grade 1080px-wide SVG
 * with dynamically calculated height so text never overflows, overlaps, or clips.
 */
export function renderInfographicSvg(rawData: InfographicData): string {
  const data = normalizeInfographicData(rawData, rawData.title, rawData.subtitle);
  const p = THEME_PALETTES[data.theme] || THEME_PALETTES.education;
  const FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

  const W = 1080;
  const PAD = 48;
  const CONTENT_W = W - PAD * 2; // 984

  const parts: string[] = [];

  // 1. HEADER BANNER (dynamic height based on wrapped title + subtitle)
  const titleLines = wrapText(data.title, 30);
  const subtitleLines = wrapText(data.subtitle, 62);
  const titleLineH = 48;
  const subtitleLineH = 28;
  const badgeY = 44;
  const titleStartY = badgeY + 62;
  const subtitleStartY = titleStartY + titleLines.length * titleLineH + 10;
  const headerH = Math.max(
    220,
    subtitleStartY + subtitleLines.length * subtitleLineH + 30
  );

  // Decorative subtle circles inside header (clipped to header rect)
  const badgeWidth = Math.min(360, Math.max(170, data.categoryBadge.length * 10.5 + 36));

  parts.push(
    `<g clip-path="url(#headerClip)">`,
    `<rect x="0" y="0" width="${W}" height="${headerH}" fill="url(#headerGrad)"/>`,
    `<circle cx="${W - 70}" cy="40" r="150" fill="#ffffff" fill-opacity="0.06"/>`,
    `<circle cx="${W - 180}" cy="${headerH + 10}" r="120" fill="#ffffff" fill-opacity="0.05"/>`,
    `<rect x="${PAD}" y="${badgeY}" width="${badgeWidth}" height="34" rx="17" fill="${p.badgeBg}"/>`,
    `<text x="${PAD + 18}" y="${badgeY + 22}" font-family="${FONT}" font-size="13.5" font-weight="700" letter-spacing="1.2" fill="${p.badgeText}">${escapeXml(
      data.categoryBadge
    )}</text>`,
    renderTspans(
      titleLines,
      PAD,
      titleStartY,
      titleLineH,
      `font-family="${FONT}" font-size="40" font-weight="800" fill="#ffffff"`
    ),
    renderTspans(
      subtitleLines,
      PAD,
      subtitleStartY,
      subtitleLineH,
      `font-family="${FONT}" font-size="19" font-weight="400" fill="#e2e8f0"`
    ),
    `</g>`
  );

  let curY = headerH + 28;

  // 2. SUMMARY CALLOUT CARD
  const summaryLines = wrapText(data.summary, 78);
  const summaryLineH = 27;
  const summaryCardH = 24 + summaryLines.length * summaryLineH + 22;

  parts.push(
    `<rect x="${PAD}" y="${curY}" width="${CONTENT_W}" height="${summaryCardH}" rx="18" fill="${p.cardBg}" stroke="${p.cardBorder}" stroke-width="1.5"/>`,
    `<rect x="${PAD}" y="${curY}" width="7" height="${summaryCardH}" rx="3.5" fill="${p.accent}"/>`,
    renderTspans(
      summaryLines,
      PAD + 28,
      curY + 34,
      summaryLineH,
      `font-family="${FONT}" font-size="18" font-weight="500" fill="${p.textSecondary}"`
    )
  );

  curY += summaryCardH + 24;

  // 3. THREE HIGHLIGHTS CARDS (equal width, synchronized height)
  const hlGap = 18;
  const hlW = Math.floor((CONTENT_W - hlGap * 2) / 3); // 316px
  const hlMeasured = data.highlights.slice(0, 3).map((hl) => {
    const valLines = wrapText(hl.value, 14);
    const lblLines = wrapText(hl.label, 27);
    const h = 24 + valLines.length * 34 + 8 + lblLines.length * 21 + 22;
    return { valLines, lblLines, h };
  });
  const hlRowH = Math.max(118, ...hlMeasured.map((m) => m.h));

  hlMeasured.forEach((m, idx) => {
    const x = PAD + idx * (hlW + hlGap);
    const valStartY = curY + 42;
    const lblStartY = valStartY + m.valLines.length * 34 + 6;
    parts.push(
      `<rect x="${x}" y="${curY}" width="${hlW}" height="${hlRowH}" rx="18" fill="${p.accentSoft}" stroke="${p.accentBorder}" stroke-width="1.5"/>`,
      renderTspans(
        m.valLines,
        x + 22,
        valStartY,
        34,
        `font-family="${FONT}" font-size="27" font-weight="800" fill="${p.accentText}"`
      ),
      renderTspans(
        m.lblLines,
        x + 22,
        lblStartY,
        21,
        `font-family="${FONT}" font-size="15.5" font-weight="600" fill="${p.textSecondary}"`
      )
    );
  });

  curY += hlRowH + 28;

  // 4. TWO-COLUMN SECTIONS GRID (row heights synchronized per pair)
  const colGap = 24;
  const colW = Math.floor((CONTENT_W - colGap) / 2); // 480px
  const cardPadX = 24;
  const cardPadTop = 24;
  const headingLineH = 26;
  const pointLineH = 23;
  const pointGap = 12;

  interface MeasuredSection {
    section: InfographicSection;
    headingLines: string[];
    wrappedPoints: string[][];
    cardHeight: number;
  }

  const measuredSections: MeasuredSection[] = data.sections.map((sec) => {
    const headingLines = wrapText(sec.heading, 28);
    const wrappedPoints = sec.points.map((pt) => wrapText(pt, 42));
    const headerBlockH = Math.max(44, headingLines.length * headingLineH + 6);
    const pointsTotalH = wrappedPoints.reduce(
      (acc, lines, idx) =>
        acc + lines.length * pointLineH + (idx > 0 ? pointGap : 0),
      0
    );
    const cardHeight = cardPadTop + headerBlockH + 18 + pointsTotalH + 26;
    return { section: sec, headingLines, wrappedPoints, cardHeight };
  });

  for (let i = 0; i < measuredSections.length; i += 2) {
    const left = measuredSections[i]!;
    const right = measuredSections[i + 1];
    const rowH = right
      ? Math.max(left.cardHeight, right.cardHeight)
      : left.cardHeight;

    const rowPair = right ? [left, right] : [left];
    rowPair.forEach((item, colIdx) => {
      const isSingleFull = !right;
      const cardX = isSingleFull ? PAD : PAD + colIdx * (colW + colGap);
      const cardWidth = isSingleFull ? CONTENT_W : colW;

      parts.push(
        `<rect x="${cardX}" y="${curY}" width="${cardWidth}" height="${rowH}" rx="20" fill="${p.cardBg}" stroke="${p.cardBorder}" stroke-width="1.5"/>`,
        // Icon badge
        `<rect x="${cardX + cardPadX}" y="${curY + cardPadTop}" width="42" height="42" rx="12" fill="${p.accentSoft}" stroke="${p.accentBorder}" stroke-width="1"/>`,
        renderVectorIcon(
          item.section.icon,
          cardX + cardPadX + 9,
          curY + cardPadTop + 9,
          p.accent
        ),
        // Section heading
        renderTspans(
          item.headingLines,
          cardX + cardPadX + 56,
          curY + cardPadTop + (item.headingLines.length === 1 ? 28 : 20),
          headingLineH,
          `font-family="${FONT}" font-size="20" font-weight="700" fill="${p.textPrimary}"`
        )
      );

      const headerBlockH = Math.max(44, item.headingLines.length * headingLineH + 6);
      const dividerY = curY + cardPadTop + headerBlockH + 6;
      parts.push(
        `<line x1="${cardX + cardPadX}" y1="${dividerY}" x2="${cardX + cardWidth - cardPadX}" y2="${dividerY}" stroke="${p.cardBorder}" stroke-width="1"/>`
      );

      let ptY = dividerY + 26;
      const bulletX = cardX + cardPadX + 8;
      const textX = cardX + cardPadX + 24;

      const pointsToRender = isSingleFull
        ? item.section.points.map((pt) => wrapText(pt, 86))
        : item.wrappedPoints;

      for (const pLines of pointsToRender) {
        parts.push(
          `<circle cx="${bulletX}" cy="${ptY - 5}" r="3.5" fill="${p.accent}"/>`,
          renderTspans(
            pLines,
            textX,
            ptY,
            pointLineH,
            `font-family="${FONT}" font-size="16" font-weight="400" fill="${p.textSecondary}"`
          )
        );
        ptY += pLines.length * pointLineH + pointGap;
      }
    });

    curY += rowH + 22;
  }

  // 5. PROMINENT TAKEAWAY BOX
  const takeawayLines = wrapText(data.takeaway, 74);
  const takeawayLineH = 26;
  const takeawayH = 26 + takeawayLines.length * takeawayLineH + 24;

  parts.push(
    `<rect x="${PAD}" y="${curY}" width="${CONTENT_W}" height="${takeawayH}" rx="18" fill="${p.takeawayBg}" stroke="${p.takeawayBorder}" stroke-width="1.8"/>`,
    `<rect x="${PAD + 20}" y="${curY + 20}" width="38" height="38" rx="11" fill="${p.accent}"/>`,
    renderVectorIcon("bulb", PAD + 27, curY + 27, "#ffffff"),
    renderTspans(
      takeawayLines,
      PAD + 74,
      curY + 38,
      takeawayLineH,
      `font-family="${FONT}" font-size="17.5" font-weight="700" fill="${p.textPrimary}"`
    )
  );

  curY += takeawayH + 28;

  // 6. FOOTER BAR
  const footerH = 44;
  const totalH = curY + footerH + 16;

  parts.push(
    `<line x1="${PAD}" y1="${curY}" x2="${W - PAD}" y2="${curY}" stroke="${p.cardBorder}" stroke-width="1"/>`,
    `<text x="${PAD}" y="${curY + 28}" font-family="${FONT}" font-size="14" font-weight="600" fill="${p.textMuted}">${escapeXml(
      data.footerNote
    )}</text>`,
    `<text x="${W - PAD}" y="${curY + 28}" text-anchor="end" font-family="${FONT}" font-size="13.5" font-weight="500" fill="${p.textMuted}">axioma.my.id</text>`
  );

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${totalH}" width="${W}" height="${totalH}" role="img" aria-label="${escapeXml(
      data.title
    )}">`,
    `<defs>`,
    `<linearGradient id="headerGrad" x1="0%" y1="0%" x2="100%" y2="100%">`,
    `<stop offset="0%" stop-color="${p.headerGradStart}"/>`,
    `<stop offset="100%" stop-color="${p.headerGradEnd}"/>`,
    `</linearGradient>`,
    `<clipPath id="headerClip"><rect x="0" y="0" width="${W}" height="${headerH}"/></clipPath>`,
    `</defs>`,
    `<rect x="0" y="0" width="${W}" height="${totalH}" fill="${p.canvasBg}"/>`,
    ...parts,
    `</svg>`,
  ].join("");
}
