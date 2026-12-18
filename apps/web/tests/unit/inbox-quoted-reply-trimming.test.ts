import { describe, expect, it } from "vitest";

import {
  resolvePreferredMessagePreview,
  resolveQuotedTextForDisplay,
  sanitizePreviewText,
  stripSubjectBannerTags,
  toInboxRowSnippet,
  trimQuotedReplyContent,
} from "../../app/inbox/_lib/message-formatting";
import {
  BANNER_AFTER_SIGNATURE,
  BANNER_AT_TOP,
  GMAIL_SIGNATURE_IMAGE_LINKS,
  INLINE_YAHOO_WROTE,
  MARKDOWN_BOLD_HEADER_BLOCK,
  NEWSLETTER_LONG_DIVIDER,
  NORMAL_MESSAGE_WITH_UNDERSCORES_AND_FROM,
  ORPHAN_WRAPPED_WROTE_LINE,
  OUTLOOK_UNDERSCORE_WITH_HEADERS,
  OUTLOOK_UNDERSCORE_WITHOUT_HEADERS,
  USDA_BANNER_REPLY,
} from "./fixtures/quoted-reply-fixtures";

function displayedBody(raw: string): string {
  return resolvePreferredMessagePreview({ rawCandidates: [raw] }).body;
}

describe("quoted reply trimming (timeline audit 2026-12-18)", () => {
  it("cuts an Outlook reply at the underscore separator before the quoted header block", () => {
    expect(trimQuotedReplyContent(OUTLOOK_UNDERSCORE_WITH_HEADERS)).toBe(
      [
        "Ah, that's excellent. Thanks for reviewing and accepting my application.",
        "",
        "Take care,",
        "Robin",
      ].join("\n"),
    );
  });

  it("cuts an Outlook mobile reply whose quoted mail has no header block", () => {
    const body = displayedBody(OUTLOOK_UNDERSCORE_WITHOUT_HEADERS);

    expect(body).toContain("Any idea when I might receive it?");
    expect(body).not.toContain("_____");
    expect(body).not.toContain("Heading out into the field");
    expect(body).not.toContain("Get Outlook for iOS");
  });

  it("removes the USDA banner, the shield image and the quoted mail", () => {
    const body = displayedBody(USDA_BANNER_REPLY);

    expect(body).toContain("Yes 1pm will work for me.");
    expect(body).not.toContain("[Forest Service Shield]");
    expect(body).not.toContain("Learn why this is important");
    expect(body).not.toContain("Spam.Abuse@usda.gov");
    expect(body).not.toContain("Fantastic, thank you both.");
  });

  it("treats a banner right after the signature as the start of the quoted mail", () => {
    expect(trimQuotedReplyContent(BANNER_AFTER_SIGNATURE)).toBe(
      [
        "We got these done. We will submit forms to the survey.",
        "",
        "Chris and Kim",
      ].join("\n"),
    );
  });

  it("drops a banner at the very top and keeps the sender's own text", () => {
    expect(trimQuotedReplyContent(BANNER_AT_TOP)).toBe(
      ["Hey team,", "", "The kit arrived today, thank you!"].join("\n"),
    );
  });

  it("cuts at a header block whose labels are markdown bold", () => {
    expect(trimQuotedReplyContent(MARKDOWN_BOLD_HEADER_BLOCK)).toBe(
      ["Thanks for sharing!", "", "Morgan"].join("\n"),
    );
  });

  it("removes an orphan attribution line wrapped onto two lines", () => {
    expect(trimQuotedReplyContent(ORPHAN_WRAPPED_WROTE_LINE)).toBe(
      [
        "I will add it to my list for the weekend so I should be able to provide feedback by next week.",
        "",
        "Cheers!",
      ].join("\n"),
    );
  });

  it("cuts a Yahoo attribution glued to the end of the sender's last line", () => {
    const trimmed = trimQuotedReplyContent(INLINE_YAHOO_WROTE);

    expect(trimmed).toContain("I will go get them before 10:30 this morning");
    expect(trimmed).not.toContain("wrote:");
    expect(trimmed).not.toContain("Sounds great");
  });

  it("removes Gmail signature image links and image placeholders after the -- delimiter", () => {
    const body = displayedBody(GMAIL_SIGNATURE_IMAGE_LINKS);

    expect(body).toBe("Would another day during those hours work for you?");
  });

  it("does not trim a normal message that contains underscores, From: and wrote: mid-sentence", () => {
    expect(trimQuotedReplyContent(NORMAL_MESSAGE_WITH_UNDERSCORES_AND_FROM)).toBe(
      sanitizePreviewText(NORMAL_MESSAGE_WITH_UNDERSCORES_AND_FROM),
    );
  });

  it("keeps the text when a phone footer comes first", () => {
    const raw = [
      "Sent from my iPhone",
      "Good afternoon,",
      "I have two upcoming trips for the forest, both on different days.",
      "Is it possible to do both of them on the same weekend?",
    ].join("\n");

    expect(displayedBody(raw)).toContain(
      "I have two upcoming trips for the forest",
    );
  });

  it("keeps a closing sentence that starts with Thanks", () => {
    expect(
      displayedBody(
        "Ah, that's excellent. Thanks for accepting my application.",
      ),
    ).toBe("Ah, that's excellent. Thanks for accepting my application.");
  });

  it("does not trim at a long newsletter divider that is not the Outlook separator", () => {
    expect(trimQuotedReplyContent(NEWSLETTER_LONG_DIVIDER)).toBe(
      sanitizePreviewText(NEWSLETTER_LONG_DIVIDER),
    );
  });
});

describe("resolveQuotedTextForDisplay", () => {
  it("returns the full original text when the shown body hides quoted content", () => {
    const shown = displayedBody(OUTLOOK_UNDERSCORE_WITH_HEADERS);
    const full = resolveQuotedTextForDisplay({
      rawBody: OUTLOOK_UNDERSCORE_WITH_HEADERS,
      shownBody: shown,
    });

    expect(full).not.toBeNull();
    expect(full).toContain("Your official Adventure Scientists Volunteer ID is 1234.");
    expect(full).toContain("Ah, that's excellent.");
  });

  it("returns null when nothing was hidden", () => {
    const raw = "Thanks, see you Saturday at the trailhead!";

    expect(
      resolveQuotedTextForDisplay({ rawBody: raw, shownBody: displayedBody(raw) }),
    ).toBeNull();
  });
});

describe("stripSubjectBannerTags", () => {
  it("removes stacked [EXTERNAL…] tags before Re:", () => {
    expect(stripSubjectBannerTags("[EXTERNAL: Suspicious Link]Re: Hex 123 pickup")).toBe(
      "Re: Hex 123 pickup",
    );
    expect(stripSubjectBannerTags("RE: [External Email]Re: ARU drop off")).toBe(
      "Re: ARU drop off",
    );
    expect(stripSubjectBannerTags("[EXT] Fwd: Trip report")).toBe("Fwd: Trip report");
  });

  it("keeps other bracketed subject text", () => {
    expect(stripSubjectBannerTags("[Action Required] Confirm your trip")).toBe(
      "[Action Required] Confirm your trip",
    );
    expect(stripSubjectBannerTags("Re: Fwd: Trip report")).toBe("Re: Fwd: Trip report");
  });

  it("is applied to the resolved message subject", () => {
    expect(
      resolvePreferredMessagePreview({
        explicitSubjects: ["[EXTERNAL: Suspicious Link]Re: Hex 123 pickup"],
        rawCandidates: ["Thanks!"],
      }).subject,
    ).toBe("Re: Hex 123 pickup");
  });
});

describe("toInboxRowSnippet", () => {
  it("turns an HTML body with style blocks into one line of plain text", () => {
    expect(
      toInboxRowSnippet(
        '<html><head><style>body, table, td {font-family: Arial !important;}</style></head><body><p><span style="font-size: 14px;">Hi Mar,</span></p><p>Thanks   for\nthe update.</p></body></html>',
      ),
    ).toBe("Hi Mar, Thanks for the update.");
  });

  it("trims quoted content and collapses whitespace", () => {
    expect(toInboxRowSnippet(OUTLOOK_UNDERSCORE_WITH_HEADERS)).toBe(
      "Ah, that's excellent. Thanks for reviewing and accepting my application. Take care, Robin",
    );
  });

  it("returns an empty string for empty input", () => {
    expect(toInboxRowSnippet("")).toBe("");
  });
});
