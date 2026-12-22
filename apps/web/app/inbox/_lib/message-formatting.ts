export interface ParsedPreview {
  readonly structuredEmail: boolean;
  readonly fromAddresses: readonly string[];
  readonly recipientAddresses: readonly string[];
  readonly subject: string | null;
  readonly body: string;
}

export interface ResolvedMessagePreview {
  readonly subject: string | null;
  readonly body: string;
  readonly directionPreview: ParsedPreview | null;
}

const PREVIEW_NOISE_THRESHOLD = 0.3;
const PREVIEW_NOISE_MIN_LENGTH = 32;
const REPLACEMENT_CHARACTER = "�";
const WORD_JOINED_CONTROL_PATTERN = /([\p{L}\p{N}])[\u0018\u0019]([\p{L}\p{N}])/gu;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const GLUED_SIGN_OFF_PATTERN =
  /([\p{Ll}\p{N}])((?:Best|Thanks|Warmly|Cheers|Sincerely|Regards|Saludos)\b,?)/gu;

const STRUCTURED_EMAIL_TRANSLATION_MARKER_PATTERN =
  /\b(?:en|es|fr|de|pt):(?=[A-ZÀ-Ý])/g;
const STRUCTURED_EMAIL_PARAGRAPH_STARTERS = [
  "Thank you",
  "Thanks",
  "We are",
  "We're",
  "This",
  "These",
  "That",
  "The project coordinator",
  "The",
  "Gracias",
  "El coordinador",
  "Esta",
  "Este",
  "Estas",
  "Estos",
  "Saludos,",
] as const;

const SIGNATURE_SEPARATOR_PATTERN = /^(?:---|--)$/;
const SENT_WITH_SIGNATURE_PATTERN = /^Sent with\b/i;
// Mobile-client footers that only ever close a message.
const MOBILE_CLIENT_FOOTER_PATTERN =
  /^(?:Get Outlook for (?:iOS|Android)|Sent from my (?:iPhone|iPad|Android|Galaxy|mobile device|Samsung)\b.*|Sent from Yahoo Mail\b.*|Sent from Mail for Windows\b.*)$/i;
const SIGN_OFF_PREFIX_PATTERN =
  /^(?:Best|Thanks|Warmly|Cheers|Sincerely|Regards|Saludos),?/i;
const HTML_TAG_PATTERN = /<\/?[a-z][\w:-]*(?:\s[^>]*)?>/i;
const HTML_TAG_GLOBAL_PATTERN = /<\/?[a-z][\w:-]*(?:\s[^>]*)?>/gi;

const MIME_HEADER_LINE_PATTERN =
  /^(Content-Type|Content-Transfer-Encoding|Content-Disposition|MIME-Version|charset|boundary|name|filename):/i;
const FORWARDED_HEADER_LINE_PATTERN =
  /^\*?(From|To|Recipients|Cc|Bcc|Reply-To|Sent|Date|Subject):\s?\*?/i;
const STRUCTURED_EMAIL_HEADER_PATTERN =
  /(?:^|\n)(From|To|Recipients|Cc|Bcc|Reply-To|Sent|Date|Subject|Body):/i;
const FROM_HEADER_PATTERN = /(?:^|\n)From:\s*(.+?)(?:\n|$)/i;
const INLINE_IMAGE_PLACEHOLDER_LINE_PATTERN = /^\s*\[image:[^\]]*\]\s*$/gm;
const RECIPIENTS_HEADER_PATTERN = /(?:^|\n)(?:Recipients|To):\s*(.+?)(?:\n|$)/i;
const CC_HEADER_PATTERN = /(?:^|\n)Cc:\s*(.+?)(?:\n|$)/i;
const BCC_HEADER_PATTERN = /(?:^|\n)Bcc:\s*(.+?)(?:\n|$)/i;
const REPLY_TO_HEADER_PATTERN = /(?:^|\n)Reply-To:\s*(.+?)(?:\n|$)/i;
const SUBJECT_HEADER_PATTERN = /(?:^|\n)Subject:\s*(.+?)(?:\n|$)/i;
const BODY_HEADER_PATTERN = /(?:^|\n)Body:\s*([\s\S]*)$/i;

function uniqueStrings(
  values: readonly (string | null | undefined)[],
): string[] {
  return Array.from(
    new Set(
      values.filter((value): value is string => typeof value === "string"),
    ),
  );
}

export function normalizeInlineText(
  value: string | null | undefined,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }

  const normalized = normalizeDisplayTextArtifacts(value)
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > 0 ? normalized : null;
}

function normalizeDisplayTextArtifacts(value: string): string {
  return value
    .replace(WORD_JOINED_CONTROL_PATTERN, "$1'$2")
    .replace(CONTROL_CHARACTER_PATTERN, " ")
    .replace(new RegExp(REPLACEMENT_CHARACTER, "g"), "\n")
    .replace(GLUED_SIGN_OFF_PATTERN, "$1\n$2");
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x27;/gi, "'");
}

/**
 * Uppercase escapes that only occur in text that really is quoted-printable:
 * an escaped "=", an escaped UTF-8 multi-byte character, or a soft line break
 * at the usual 76-column wrap.
 */
const QUOTED_PRINTABLE_EVIDENCE_PATTERN =
  /=3D|=[C-F][0-9A-F]=[89AB][0-9A-F]|^.{70,75}=\r?$/m;
const URL_PATTERN = /(https?:\/\/[^\s<>"]+)/gi;

function decodeQuotedPrintableEscapes(value: string): string {
  const unfolded = value.replace(/=(?:\r\n|\r|\n)/g, "");

  return unfolded.replace(/(?:=[0-9A-F]{2})+/gi, (match) => {
    try {
      const bytes = match
        .split("=")
        .filter((segment) => segment.length > 0)
        .map((segment) => Number.parseInt(segment, 16));
      return Buffer.from(bytes).toString("utf8");
    } catch {
      return match;
    }
  });
}

/**
 * Bodies are usually already decoded, so "=44" inside a link is part of the
 * link (`/report?trip=44a1…`), not an escape. Unless the text shows it is
 * still quoted-printable, links are left exactly as written.
 */
export function decodeQuotedPrintable(value: string): string {
  if (QUOTED_PRINTABLE_EVIDENCE_PATTERN.test(value)) {
    return decodeQuotedPrintableEscapes(value);
  }

  return value
    .split(URL_PATTERN)
    .map((segment, index) =>
      index % 2 === 1 ? segment : decodeQuotedPrintableEscapes(segment),
    )
    .join("");
}

export function stripMimeScaffolding(value: string): string {
  const normalized = value.replace(
    /(?<!\n)(Content-Type:|Content-Transfer-Encoding:|Content-Disposition:|MIME-Version:)/gi,
    "\n$1",
  );
  const keptLines: string[] = [];
  let skippingMimeContinuation = false;

  for (const line of normalized.split(/\r\n?|\n/)) {
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      skippingMimeContinuation = false;
      keptLines.push("");
      continue;
    }

    if (MIME_HEADER_LINE_PATTERN.test(trimmed)) {
      skippingMimeContinuation = true;
      continue;
    }

    if (
      skippingMimeContinuation &&
      (/^[\t ]/.test(line) ||
        /^[;=]/.test(trimmed) ||
        /^(charset|boundary|name|filename)=/i.test(trimmed))
    ) {
      continue;
    }

    skippingMimeContinuation = false;

    if (
      /^-{2,}(?:Apple-Mail|_mimepart|=_|[0-9A-Za-z][0-9A-Za-z._:-]{8,})/i.test(
        trimmed,
      )
    ) {
      continue;
    }

    keptLines.push(line);
  }

  return keptLines.join("\n");
}

export function sanitizePreviewText(value: string): string {
  const mimeAware = stripMimeScaffolding(decodeQuotedPrintable(value));
  const htmlAware = HTML_TAG_PATTERN.test(mimeAware)
    ? mimeAware
        // Drop blocks whose text is never message content (CSS, scripts,
        // the <head> title) before tags are removed.
        .replace(/<!--[\s\S]*?-->/g, " ")
        .replace(/<(style|script|head|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
        .replace(/<\s*br\s*\/?>/gi, "\n")
        .replace(
          /<\/(p|div|section|article|tr|table|blockquote|ul|ol)\s*>/gi,
          "\n",
        )
        .replace(/<li[^>]*>/gi, "- ")
        .replace(/<\/li\s*>/gi, "\n")
        .replace(HTML_TAG_GLOBAL_PATTERN, " ")
    : mimeAware;

  return normalizeDisplayTextArtifacts(decodeHtmlEntities(htmlAware))
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export function stripInlineImagePlaceholders(value: string): string {
  return value
    .replace(INLINE_IMAGE_PLACEHOLDER_LINE_PATTERN, "")
    .replace(/\n{3,}/g, "\n\n");
}

export function stripDriveAttachmentBareFilenames(
  value: string,
  driveFilenames: readonly string[],
): string {
  if (driveFilenames.length === 0) {
    return value;
  }

  const escaped = driveFilenames
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const pattern = new RegExp(`^\\s*(?:${escaped})\\s*$`, "gmu");
  return value
    .replace(pattern, "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\s+|\s+$/g, "");
}

function isLikelyPreviewNoise(value: string): boolean {
  const normalized = value.trim();

  if (normalized.length === 0) {
    return false;
  }

  let suspicious = 0;
  let total = 0;

  for (const character of normalized) {
    total += 1;

    if (character === REPLACEMENT_CHARACTER) {
      suspicious += 1;
      continue;
    }

    const code = character.codePointAt(0) ?? 0;

    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      suspicious += 1;
    }
  }

  if (total === 0) {
    return false;
  }

  const ratio = suspicious / total;
  const shortFragments = normalized
    .split(/\s+/)
    .filter((fragment) => fragment.length > 0 && fragment.length <= 2);
  const asciiLetterCount = normalized.match(/[A-Za-z]/g)?.length ?? 0;

  if (
    total < PREVIEW_NOISE_MIN_LENGTH &&
    shortFragments.length >= 4 &&
    asciiLetterCount <= 5
  ) {
    return true;
  }

  if (total < PREVIEW_NOISE_MIN_LENGTH) {
    return suspicious >= 1;
  }

  return ratio >= PREVIEW_NOISE_THRESHOLD;
}

function isStandaloneSignOffLine(value: string): boolean {
  const trimmed = value.trim();

  if (!SIGN_OFF_PREFIX_PATTERN.test(trimmed)) {
    return false;
  }

  const remainder = trimmed.replace(SIGN_OFF_PREFIX_PATTERN, "").trim();

  if (remainder.length === 0) {
    return true;
  }

  if (/[.!?]/.test(remainder)) {
    return false;
  }

  return /^[A-ZÀ-Ý][A-Za-zÀ-ÿ'’.&-]*(?:\s+[A-ZÀ-Ý][A-Za-zÀ-ÿ'’.&-]*){0,4}$/u.test(
    remainder,
  );
}

export function restoreStructuredEmailParagraphs(value: string): string {
  const normalized = value.trim();

  if (normalized.length === 0 || normalized.includes("\n")) {
    return normalized;
  }

  const hasGreeting = /^(?:Hi|Hello|Hey|Hola|Dear)\b[^,\n]{0,80},(?=\S)/i.test(
    normalized,
  );
  const hasTranslationMarker =
    STRUCTURED_EMAIL_TRANSLATION_MARKER_PATTERN.test(normalized);
  const sentenceBreaks = normalized.match(/[.!?](?=\S)/g)?.length ?? 0;

  if (!hasGreeting && !hasTranslationMarker && sentenceBreaks < 3) {
    return normalized;
  }

  const paragraphStarterPattern = new RegExp(
    `([.!?])\\s*(?=(?:¡|¿|${STRUCTURED_EMAIL_PARAGRAPH_STARTERS.map((starter) =>
      starter.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    ).join("|")}))`,
    "g",
  );

  return normalized
    .replace(/^((?:Hi|Hello|Hey|Hola|Dear)\b[^,\n]{0,80},)(?=\S)/i, "$1\n\n")
    .replace(paragraphStarterPattern, "$1\n\n")
    .replace(/([.!?])\s*(?=(?:en|es|fr|de|pt):(?=[A-ZÀ-Ý]))/g, "$1\n\n")
    .replace(STRUCTURED_EMAIL_TRANSLATION_MARKER_PATTERN, "\n\n$&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function extractEmailAddresses(
  value: string | null | undefined,
): string[] {
  if (value === null || value === undefined) {
    return [];
  }

  return Array.from(
    new Set(
      Array.from(value.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)).map(
        (match) => match[0].toLowerCase(),
      ),
    ),
  );
}

export function normalizeEmailAddress(
  value: string | null | undefined,
): string | null {
  const email = extractEmailAddresses(value)[0];
  return email ?? null;
}

function firstNonEmptyNormalized(
  values: readonly (string | null | undefined)[],
): string | null {
  for (const value of values) {
    const normalized = normalizeInlineText(value);

    if (normalized !== null) {
      return normalized;
    }
  }

  return null;
}

function findForwardedHeaderBlockStart(value: string): number {
  const lines = value.split("\n");
  let offset = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();

    if (!FORWARDED_HEADER_LINE_PATTERN.test(trimmed)) {
      offset += line.length + 1;
      continue;
    }

    let headerCount = 0;
    let lineIndex = index;

    while (lineIndex < lines.length) {
      const candidate = lines[lineIndex] ?? "";
      const candidateTrimmed = candidate.trim();

      if (candidateTrimmed.length === 0) {
        break;
      }

      if (FORWARDED_HEADER_LINE_PATTERN.test(candidateTrimmed)) {
        headerCount += 1;
        lineIndex += 1;
        continue;
      }

      if (/^[\t ]/.test(candidate)) {
        lineIndex += 1;
        continue;
      }

      break;
    }

    if (headerCount >= 3) {
      return offset;
    }

    offset += line.length + 1;
  }

  return -1;
}

const QUOTED_TEXT_MAX_CHARS = 20_000;
// Signature images that survive as text: Gmail signature image links,
// "[image.png]"-style placeholders and logo/shield alt text on a line of
// their own.
const SIGNATURE_IMAGE_LINK_PATTERN =
  /\[https?:\/\/ci\d\.googleusercontent\.com\/mail-sig\/[^\]\s]*\][ \t]*/gi;
const SIGNATURE_IMAGE_LINE_PATTERN =
  /^[ \t]*\[(?:[^\]\n]{1,80}\.(?:png|jpe?g|gif)|Image removed by sender\.?|[^\]\n]{0,60}\b(?:Shield|Logo|logo)\b[^\]\n]{0,40})\][ \t]*$/gm;

function stripSignatureImageJunk(value: string): string {
  return value
    .replace(SIGNATURE_IMAGE_LINK_PATTERN, "")
    .replace(SIGNATURE_IMAGE_LINE_PATTERN, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n");
}

// Outlook's reply separator is a line of exactly 32 underscores. Longer or
// shorter rules are signature dividers or newsletter layout, not quotes.
const OUTLOOK_REPLY_SEPARATOR_PATTERN = /(?:\n|^)[ \t]*_{32}[ \t]*(?=\n|$)/;
// Corporate safety banners that mail servers prepend to the mail they
// receive. When one follows the sender's own text it marks where the quoted
// mail starts; at the very top of a message it is simply removed.
const SAFETY_BANNER_START_PATTERN =
  /^(?:You don't often get email from\b.*Learn why this is important\s*$|\[External Email\]\s*$|CAUTION: This email originated from outside\b.*$|\*?External sender: This message was not sent through\b.*$)/i;
const SAFETY_BANNER_CONTINUATION_PATTERN =
  /^(?:\[External Email\]\s*$|If this message comes from an unexpected sender\b.*$|Use caution before clicking links or opening attachments\.?\s*$|Please send any concerns or suspicious messages to:.*$|It might be safe, but use caution before interacting with links,?\s*$|attachments, or requests\.\*?\s*$|Do not click links or open attachments unless\b.*$)/i;
const WEEKDAY_OR_MONTH_PATTERN =
  "(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\.?";

function stripLeadingSafetyBanners(value: string): string {
  const lines = value.split("\n");
  let index = 0;

  while (index < lines.length && (lines[index] ?? "").trim().length === 0) {
    index += 1;
  }

  if (!SAFETY_BANNER_START_PATTERN.test((lines[index] ?? "").trim())) {
    return value;
  }

  index += 1;

  while (
    index < lines.length &&
    SAFETY_BANNER_CONTINUATION_PATTERN.test((lines[index] ?? "").trim())
  ) {
    index += 1;
  }

  return lines.slice(index).join("\n");
}

function findSafetyBannerBoundary(value: string): number {
  const lines = value.split("\n");
  let offset = 0;
  let sawContent = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (sawContent && SAFETY_BANNER_START_PATTERN.test(trimmed)) {
      return offset;
    }

    if (trimmed.length > 0) {
      sawContent = true;
    }

    offset += line.length + 1;
  }

  return -1;
}

export function trimQuotedReplyContent(value: string): string {
  return splitQuotedReplyContent(value).reply;
}

/**
 * Splits a message into the sender's own reply and the quoted mail that
 * follows it. Only display uses this: stored bodies are never changed.
 */
export function splitQuotedReplyContent(value: string): {
  readonly reply: string;
  readonly quoted: string | null;
} {
  const normalized = stripLeadingSafetyBanners(sanitizePreviewText(value));

  if (normalized.trim().length === 0) {
    return { reply: "", quoted: null };
  }

  const boundaries = [
    /(?:\n|^)\s*On .+ wrote:\s*$/im,
    // At most one line break inside the attribution, so a reply that starts
    // with \"On …\" is not cut at a later \"wrote:\".
    /(?:\n|^)[ \t]*On [^\n]+?(?:\n[^\n]{0,120}?)? wrote:[ \t]*(?=\n|>)/i,
    // Gmail wraps a long attribution onto a second line ("…Monitoring\nwrote:"),
    // sometimes with nothing quoted after it.
    new RegExp(
      `(?:\\n|^)[ \\t]*On ${WEEKDAY_OR_MONTH_PATTERN}[^\\n]{0,200}\\d[^\\n]{0,200}\\n[^\\n]{0,120}?wrote:[ \\t]*(?=\\n|>|$)`,
      "i",
    ),
    /(?:\n|^)[ \t]*On [^\n]{0,200}?(?:\n[^\n]{0,120}?)? wrote:\s*$/i,
    // Yahoo/AOL glue the attribution to the end of the sender's last line.
    new RegExp(
      `[ \\t\\u00a0]On ${WEEKDAY_OR_MONTH_PATTERN},? [^\\n]{0,40}\\d{4}[^\\n]{0,160}? wrote:[ \\t]*(?=\\n|$)`,
      "i",
    ),
    /(?:\n|^)[ \t]*El [^\n]+?(?:\n[^\n]{0,120}?)? escribi[oó]:[ \t]*(?=\n|>|$)/i,
    /(?:\n|^)\s*\*?From:\s?\*?\s*.+?\n\s*\*?(?:Date|Sent):\s?\*?\s.+/i,
    /(?:\n|^)\s*From:\s.+?(?:Date:|Sent:)\s.+/is,
    /(?:\n|^)\s*-{2,}\s*Original Message\s*-{2,}/im,
    /(?:\n|^)\s*Begin forwarded message:/im,
    /(?:\n|^)\s*Forwarded message:/im,
    /(?:\n|^)\s*>/m,
    OUTLOOK_REPLY_SEPARATOR_PATTERN,
  ];
  let earliestBoundary = -1;

  for (const boundary of boundaries) {
    const match = boundary.exec(normalized);

    if (match === null) {
      continue;
    }

    if (earliestBoundary === -1 || match.index < earliestBoundary) {
      earliestBoundary = match.index;
    }
  }

  for (const candidate of [
    findForwardedHeaderBlockStart(normalized),
    findSafetyBannerBoundary(normalized),
  ]) {
    if (
      candidate !== -1 &&
      (earliestBoundary === -1 || candidate < earliestBoundary)
    ) {
      earliestBoundary = candidate;
    }
  }

  if (earliestBoundary === -1) {
    return { reply: stripSignatureImageJunk(normalized).trim(), quoted: null };
  }

  const quoted = normalized.slice(earliestBoundary).trim();

  return {
    reply: stripSignatureImageJunk(normalized.slice(0, earliestBoundary)).trim(),
    quoted: quoted.length > 0 ? quoted : null,
  };
}

/**
 * The full original text to offer behind a "Show full message" control, or
 * null when the shown body already contains everything worth reading.
 * Anything the display rules hid (quoted mail, banners, signatures) stays
 * reachable this way.
 */
export function resolveQuotedTextForDisplay(input: {
  readonly rawBody: string | null | undefined;
  readonly shownBody: string;
}): string | null {
  if (typeof input.rawBody !== "string" || input.rawBody.trim().length === 0) {
    return null;
  }

  const full = stripInlineImagePlaceholders(
    sanitizePreviewText(input.rawBody),
  ).trim();
  const shown = input.shownBody.trim();

  if (full.length === 0 || full.length <= shown.length + 20) {
    return null;
  }

  return full.length > QUOTED_TEXT_MAX_CHARS
    ? `${full.slice(0, QUOTED_TEXT_MAX_CHARS).trimEnd()}\n…`
    : full;
}

const SUBJECT_BANNER_TAG_PATTERN = /\[\s*(?:EXTERNAL|EXT)\b[^\]]{0,60}\]\s*/gi;
const STACKED_REPLY_PREFIX_PATTERN = /^(?:re\s*:\s*){2,}/i;

/** Removes mail-server safety tags such as "[EXTERNAL: Suspicious Link]" from a subject. */
export function stripSubjectBannerTags(subject: string): string {
  const withoutTags = subject.replace(SUBJECT_BANNER_TAG_PATTERN, "");

  if (withoutTags === subject) {
    return subject;
  }

  return withoutTags.replace(STACKED_REPLY_PREFIX_PATTERN, "Re: ").trim();
}

/**
 * One line of plain text for an inbox row: HTML removed, quoted mail
 * trimmed, whitespace collapsed.
 */
export function toInboxRowSnippet(value: string): string {
  return trimQuotedReplyContent(value).replace(/\s+/g, " ").trim();
}

function normalizeWhitespaceForComparison(value: string): {
  readonly normalized: string;
  readonly normalizedIndexToOriginalIndex: readonly number[];
} {
  let normalized = "";
  const normalizedIndexToOriginalIndex: number[] = [];
  let pendingWhitespace = false;

  for (let index = 0; index < value.length; index += 1) {
    const character = value[index] ?? "";

    if (/\s/u.test(character)) {
      pendingWhitespace = normalized.length > 0;
      continue;
    }

    if (pendingWhitespace) {
      normalizedIndexToOriginalIndex.push(index);
      normalized += " ";
      pendingWhitespace = false;
    }

    normalizedIndexToOriginalIndex.push(index);
    normalized += character.toLowerCase();
  }

  return {
    normalized,
    normalizedIndexToOriginalIndex,
  };
}

export function stripDuplicateOutboundEcho(input: {
  readonly inboundBody: string;
  readonly recentOutboundBody: string | null;
}): string {
  const sanitizedOutbound =
    input.recentOutboundBody === null
      ? ""
      : stripSignature(sanitizePreviewText(input.recentOutboundBody));

  if (sanitizedOutbound.length === 0) {
    return input.inboundBody;
  }

  const sanitizedInbound = stripSignature(sanitizePreviewText(input.inboundBody));

  if (sanitizedInbound.length === 0) {
    return input.inboundBody;
  }

  const normalizedInbound = normalizeWhitespaceForComparison(sanitizedInbound);
  const normalizedOutbound = normalizeWhitespaceForComparison(sanitizedOutbound);

  if (normalizedInbound.normalized.length === 0) {
    return input.inboundBody;
  }

  let bestMatchLength = 0;
  let bestMatchInboundStart = -1;

  for (
    let outboundStart = 0;
    outboundStart < normalizedOutbound.normalized.length;
    outboundStart += 1
  ) {
    for (
      let outboundEnd = normalizedOutbound.normalized.length;
      outboundEnd > outboundStart + bestMatchLength;
      outboundEnd -= 1
    ) {
      const candidate = normalizedOutbound.normalized.slice(
        outboundStart,
        outboundEnd,
      );
      const inboundStart = normalizedInbound.normalized.indexOf(candidate);

      if (inboundStart === -1) {
        continue;
      }

      bestMatchLength = candidate.length;
      bestMatchInboundStart = inboundStart;
      break;
    }
  }

  if (
    bestMatchLength < 60 ||
    bestMatchLength < Math.ceil(normalizedOutbound.normalized.length * 0.3) ||
    bestMatchInboundStart <= 0
  ) {
    return input.inboundBody;
  }

  const originalSliceIndex =
    normalizedInbound.normalizedIndexToOriginalIndex[bestMatchInboundStart];

  if (originalSliceIndex === undefined || originalSliceIndex <= 0) {
    return input.inboundBody;
  }

  return sanitizedInbound.slice(0, originalSliceIndex).trimEnd();
}

function signatureLooksLikeClosing(
  lines: readonly string[],
  index: number,
): boolean {
  const trailingLines = lines.slice(index);
  const trailingNonEmpty = trailingLines.filter(
    (line) => line.trim().length > 0,
  );

  if (trailingNonEmpty.length === 0 || trailingNonEmpty.length > 6) {
    return false;
  }

  if (index === lines.length - 1) {
    return true;
  }

  return trailingLines.slice(1).some((line) => {
    const trimmed = line.trim();

    return (
      trimmed.length === 0 ||
      /^[A-Z][A-Za-zÀ-ÿ'’.-]+(?:\s+[A-Z][A-Za-zÀ-ÿ'’.-]+){0,3}$/.test(
        trimmed,
      ) ||
      /@|https?:\/\/|\b(?:adventure scientists|docuseal|sent from my)\b/i.test(
        trimmed,
      )
    );
  });
}

// "Sent from my iPhone" closes a message only when the sender wrote above it
// and little follows; some clients put it first, above the real text.
function isClosingMobileClientFooter(
  lines: readonly string[],
  index: number,
): boolean {
  if (!MOBILE_CLIENT_FOOTER_PATTERN.test((lines[index] ?? "").trim())) {
    return false;
  }

  const hasTextBefore = lines
    .slice(0, index)
    .some((line) => line.trim().length > 0);
  const linesAfter = lines
    .slice(index + 1)
    .filter((line) => line.trim().length > 0).length;

  return hasTextBefore && linesAfter <= 6;
}

/**
 * Removes the sign-off and signature block. A reply that is nothing but a
 * sign-off ("Thanks", "Thanks, Samantha") is kept as written, so it never
 * shows as an empty message.
 */
export function stripSignature(body: string): string {
  const stripped = stripSignatureBlock(body);

  if (stripped.length > 0) {
    return stripped;
  }

  const normalized = body.replace(/\r\n?/g, "\n").trim();
  const firstLine = (normalized.split("\n")[0] ?? "").trim();

  return isStandaloneSignOffLine(firstLine) ||
    /^(?:BEST|[Bb]est|THANKS|[Tt]hanks|[Tt]hank you|[Ww]armly|[Cc]heers|[Ss]incerely|[Rr]egards|[Ss]aludos)\b/u.test(
      firstLine,
    )
    ? normalized
    : "";
}

function stripSignatureBlock(body: string): string {
  const normalized = body.replace(/\r\n?/g, "\n").trim();

  if (normalized.length === 0) {
    return "";
  }

  const lines = normalized.split("\n");

  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? "").trim();

    if (
      SIGNATURE_SEPARATOR_PATTERN.test(trimmed) ||
      SENT_WITH_SIGNATURE_PATTERN.test(trimmed) ||
      isClosingMobileClientFooter(lines, index) ||
      /^(?:[-—]\s*)?The Adventure Scientists Team$/i.test(trimmed) ||
      /^Adventure Scientists$/i.test(trimmed)
    ) {
      // Cut at the delimiter, then let the sign-off rules below tidy the
      // closing ("Best,\nSam") that usually sits right above it.
      return index === 0
        ? ""
        : stripSignatureBlock(lines.slice(0, index).join("\n"));
    }
  }

  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? "").trim();

    if (
      isStandaloneSignOffLine(trimmed) &&
      signatureLooksLikeClosing(lines, index)
    ) {
      return lines.slice(0, index).join("\n").trim();
    }
  }

  const inlineClosingMatch =
    // Sign-off word in any case, but the name after it must be capitalised:
    // "Thanks for accepting my application." is a sentence, not a closing.
    /([.!?])\s*(?:BEST|[Bb]est|THANKS|[Tt]hanks|[Ww]armly|[Cc]heers|[Ss]incerely|[Rr]egards|[Ss]aludos),?\s*(?:[A-ZÀ-Ý][A-Za-zÀ-ÿ'’.&-]*(?:\s+[A-ZÀ-Ý][A-Za-zÀ-ÿ'’.&-]*){0,4})?\s*$/u.exec(
      normalized,
    );

  if (
    inlineClosingMatch !== null &&
    inlineClosingMatch.index >= normalized.length - 200
  ) {
    return normalized.slice(0, inlineClosingMatch.index + 1).trim();
  }

  const trailingSignatureMatch =
    /\n+\s*(?:BEST|[Bb]est|THANKS|[Tt]hanks|[Ww]armly|[Cc]heers|[Ss]incerely|[Rr]egards|[Ss]aludos),?\s*(?:[A-ZÀ-Ý][A-Za-zÀ-ÿ'’.&-]*(?:\s+[A-ZÀ-Ý][A-Za-zÀ-ÿ'’.&-]*){0,4})?\s*$/u.exec(
      normalized,
    );

  if (
    trailingSignatureMatch !== null &&
    trailingSignatureMatch.index >= normalized.length - 200
  ) {
    return normalized.slice(0, trailingSignatureMatch.index).trim();
  }

  return normalized;
}

export function parseCommunicationPreview(raw: string): ParsedPreview {
  const sanitized = sanitizePreviewText(raw);

  if (sanitized.length === 0) {
    return {
      structuredEmail: false,
      fromAddresses: [],
      recipientAddresses: [],
      subject: null,
      body: "",
    };
  }

  const structuredEmail = STRUCTURED_EMAIL_HEADER_PATTERN.test(sanitized);
  const forwardedHeaderBlockStart = findForwardedHeaderBlockStart(sanitized);
  const headerMetadataAllowed = forwardedHeaderBlockStart <= 0;
  const fromMatch = headerMetadataAllowed
    ? FROM_HEADER_PATTERN.exec(sanitized)
    : null;
  const recipientsMatch = headerMetadataAllowed
    ? RECIPIENTS_HEADER_PATTERN.exec(sanitized)
    : null;
  const ccMatch = headerMetadataAllowed ? CC_HEADER_PATTERN.exec(sanitized) : null;
  const bccMatch = headerMetadataAllowed
    ? BCC_HEADER_PATTERN.exec(sanitized)
    : null;
  const replyToMatch = headerMetadataAllowed
    ? REPLY_TO_HEADER_PATTERN.exec(sanitized)
    : null;
  const subjectMatch = SUBJECT_HEADER_PATTERN.exec(sanitized);
  const subject = normalizeInlineText(subjectMatch?.[1] ?? null);
  const fromAddresses = extractEmailAddresses(fromMatch?.[1]);
  const recipientAddresses = uniqueStrings([
    ...extractEmailAddresses(recipientsMatch?.[1]),
    ...extractEmailAddresses(ccMatch?.[1]),
    ...extractEmailAddresses(bccMatch?.[1]),
    ...extractEmailAddresses(replyToMatch?.[1]),
  ]);

  if (!structuredEmail) {
    return {
      structuredEmail: false,
      fromAddresses,
      recipientAddresses,
      subject: null,
      body: trimQuotedReplyContent(sanitized),
    };
  }

  const bodyMatch = BODY_HEADER_PATTERN.exec(sanitized);

  if (bodyMatch !== null) {
    return {
      structuredEmail: true,
      fromAddresses,
      recipientAddresses,
      subject,
      body: restoreStructuredEmailParagraphs(
        trimQuotedReplyContent(bodyMatch[1] ?? ""),
      ),
    };
  }

  const body = sanitized
    .split("\n")
    .filter(
      (line) =>
        !/^(From|To|Recipients|Cc|Bcc|Reply-To|Sent|Date|Subject|Body):/i.test(
          line.trim(),
        ),
    )
    .join("\n");

  return {
    structuredEmail: true,
    fromAddresses,
    recipientAddresses,
    subject,
    body: restoreStructuredEmailParagraphs(trimQuotedReplyContent(body)),
  };
}

export function resolvePreferredMessagePreview(input: {
  readonly explicitSubjects?: readonly (string | null | undefined)[];
  readonly rawCandidates: readonly (string | null | undefined)[];
}): ResolvedMessagePreview {
  const subjectFromExplicit = firstNonEmptyNormalized(
    input.explicitSubjects ?? [],
  );
  let subjectFromPreview: string | null = null;
  let body = "";
  let sanitizedFallback = "";
  let directionPreview: ParsedPreview | null = null;

  for (const rawCandidate of input.rawCandidates) {
    if (typeof rawCandidate !== "string" || rawCandidate.trim().length === 0) {
      continue;
    }

    // Run the noise check on the raw candidate: sanitizePreviewText replaces
    // U+FFFD with newlines, so a post-sanitize check can't see the suspicious
    // chars on bodies like "v+�)^�د" (proton.me PGP-signed leak).
    if (isLikelyPreviewNoise(rawCandidate)) {
      continue;
    }

    const parsed = parseCommunicationPreview(rawCandidate);

    if (
      directionPreview === null &&
      parsed.structuredEmail &&
      (parsed.fromAddresses.length > 0 || parsed.recipientAddresses.length > 0)
    ) {
      directionPreview = parsed;
    }

    if (subjectFromPreview === null && parsed.subject !== null) {
      subjectFromPreview = parsed.subject;
    }

    if (
      body.length === 0 &&
      parsed.body.length > 0 &&
      !isLikelyPreviewNoise(parsed.body)
    ) {
      body = parsed.body;
      continue;
    }

    if (sanitizedFallback.length === 0) {
      const sanitized = sanitizePreviewText(rawCandidate);

      if (sanitized.length > 0 && !isLikelyPreviewNoise(sanitized)) {
        sanitizedFallback = sanitized;
      }
    }
  }

  const subject = subjectFromExplicit ?? subjectFromPreview;

  return {
    subject: subject === null ? null : stripSubjectBannerTags(subject),
    body: stripSignature(body.length > 0 ? body : sanitizedFallback),
    directionPreview,
  };
}
