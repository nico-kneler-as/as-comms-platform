/**
 * Plain-text form of the inbox row snippet (`contact_inbox_projection.snippet`).
 *
 * The snippet is shown in inbox rows and is trigram-indexed for inbox
 * search, so it must hold readable text only: no tags, no CSS, no entity
 * codes, no runs of whitespace. Both writers (live apply and rebuild) pass
 * their snippet through here; the stored message bodies are not touched.
 */
const HTML_TAG_PATTERN = /<\/?[a-z][\w:-]*(?:\s[^>]*)?\/?>/i;
const HTML_TAG_GLOBAL_PATTERN = /<\/?[a-z][\w:-]*(?:\s[^>]*)?\/?>/gi;
// "selector, selector { property: value; }" left over from an HTML part's
// <style> block that reached a text part, plus CSS comments.
const CSS_COMMENT_PATTERN = /\/\*[\s\S]*?\*\//g;
const CSS_RULE_PATTERN = /[^{}\n]{0,300}\{[^{}]*:[^{}]*\}/g;

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  rsquo: "\u2019",
  lsquo: "\u2018",
  rdquo: "\u201d",
  ldquo: "\u201c",
  ndash: "\u2013",
  mdash: "\u2014",
  hellip: "\u2026",
  zwnj: "",
  zwj: "",
};

function decodeEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
    (match, code: string) => {
      if (code.startsWith("#x") || code.startsWith("#X")) {
        const parsed = Number.parseInt(code.slice(2), 16);
        return Number.isFinite(parsed) ? safeFromCodePoint(parsed, match) : match;
      }

      if (code.startsWith("#")) {
        const parsed = Number.parseInt(code.slice(1), 10);
        return Number.isFinite(parsed) ? safeFromCodePoint(parsed, match) : match;
      }

      return NAMED_ENTITIES[code.toLowerCase()] ?? match;
    },
  );
}

function safeFromCodePoint(codePoint: number, fallback: string): string {
  try {
    return String.fromCodePoint(codePoint);
  } catch {
    return fallback;
  }
}

export function toInboxSnippetText(value: string | null | undefined): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    return "";
  }

  let text = value;

  if (HTML_TAG_PATTERN.test(text) || text.includes("<!--")) {
    text = text
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(style|script|head|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(HTML_TAG_GLOBAL_PATTERN, " ");
  }

  text = decodeEntities(text);

  if (/\{[^{}]*:[^{}]*\}/.test(text)) {
    text = text.replace(CSS_COMMENT_PATTERN, " ").replace(CSS_RULE_PATTERN, " ");
  }

  return text
    .replace(/[\u200b-\u200d\u2060\ufeff\u034f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
