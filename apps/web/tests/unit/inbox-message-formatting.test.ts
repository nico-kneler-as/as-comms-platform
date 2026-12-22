import { describe, expect, it } from "vitest";

import {
  decodeQuotedPrintable,
  parseCommunicationPreview,
  resolvePreferredMessagePreview,
  sanitizePreviewText,
  stripDuplicateOutboundEcho,
  stripSignature,
  trimQuotedReplyContent,
} from "../../app/inbox/_lib/message-formatting";

describe("inbox message formatting", () => {
  it("decodes quoted-printable HTML and removes MIME scaffolding", () => {
    const raw = [
      "MIME-Version: 1.0",
      "Content-Type: text/html; charset=UTF-8",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "<p>Hello&nbsp;team=21</p><p>We=E2=80=99re ready.</p>",
    ].join("\n");

    expect(sanitizePreviewText(raw)).toBe("Hello team!\nWe\u2019re ready.");
  });

  it("leaves links alone when the text is already decoded", () => {
    const link =
      "https://volunteer.example.org/report?trip=44a13bde-072c-4c1e-9d3a-000000000000";
    expect(sanitizePreviewText(`Report your trip: ${link}`)).toBe(
      `Report your trip: ${link}`,
    );
    expect(sanitizePreviewText(`Hi Maria=2C see ${link}`)).toBe(
      `Hi Maria, see ${link}`,
    );
    const wrapped = "https://example.org/unsubscribe?token=abc=\nBye";
    expect(decodeQuotedPrintable(wrapped)).toBe(wrapped);
  });

  it("still decodes links in text that is really quoted-printable", () => {
    expect(
      decodeQuotedPrintable("https://example.org/report?trip=3D44a13bde"),
    ).toBe("https://example.org/report?trip=44a13bde");
    const firstLine = `See https://example.org/${"a".repeat(51)}=`;
    expect(firstLine).toHaveLength(76);
    expect(decodeQuotedPrintable(`${firstLine}\nbcd for details`)).toBe(
      `See https://example.org/${"a".repeat(51)}bcd for details`,
    );
  });

  it("parses structured provider previews without flattening paragraphs", () => {
    const preview = parseCommunicationPreview(
      [
        "From: Example Volunteer <volunteer@example.com>",
        "To: Adventure Scientists <ops@example.org>",
        "Subject: Field update",
        "Body: Hi team,Thanks for the map.We are ready.This looks good.",
      ].join("\n"),
    );

    expect(preview).toMatchObject({
      structuredEmail: true,
      fromAddresses: ["volunteer@example.com"],
      recipientAddresses: ["ops@example.org"],
      subject: "Field update",
      body: [
        "Hi team,",
        "",
        "Thanks for the map.",
        "",
        "We are ready.",
        "",
        "This looks good.",
      ].join("\n"),
    });
  });

  it("trims quoted replies and forwarded headers from body previews", () => {
    expect(
      trimQuotedReplyContent(
        [
          "Fresh answer from the volunteer.",
          "",
          "On May 1, 2026, Adventure Scientists wrote:",
          "> Older message",
        ].join("\n"),
      ),
    ).toBe("Fresh answer from the volunteer.");

    expect(
      trimQuotedReplyContent(
        [
          "Here is the latest.",
          "",
          "From: Adventure Scientists <ops@example.org>",
          "Date: May 1, 2026 at 9:00 AM",
          "Subject: Earlier note",
        ].join("\n"),
      ),
    ).toBe("Here is the latest.");
  });

  it("strips signatures without removing conversational thanks", () => {
    expect(
      stripSignature(
        [
          "Thanks, Riley and Sam! This answers my question.",
          "",
          "Best,",
          "Example Volunteer",
        ].join("\n"),
      ),
    ).toBe("Thanks, Riley and Sam! This answers my question.");

    expect(
      stripSignature(
        "Best regards, Sam mentioned the confirmation timing in the paragraph above.",
      ),
    ).toBe(
      "Best regards, Sam mentioned the confirmation timing in the paragraph above.",
    );
  });

  it("resolves explicit subjects and direction metadata from candidate previews", () => {
    const resolved = resolvePreferredMessagePreview({
      explicitSubjects: ["  Explicit subject  "],
      rawCandidates: [
        [
          "From: Example Volunteer <volunteer@example.com>",
          "To: Adventure Scientists <ops@example.org>",
          "Subject: Provider subject",
          "Body: The body we should show.",
          "",
          "Thanks,",
          "Example Volunteer",
        ].join("\n"),
      ],
    });

    expect(resolved.subject).toBe("Explicit subject");
    expect(resolved.body).toBe("The body we should show.");
    expect(resolved.directionPreview).toMatchObject({
      structuredEmail: true,
      fromAddresses: ["volunteer@example.com"],
      recipientAddresses: ["ops@example.org"],
    });
  });

  it("keeps invalid quoted-printable sequences readable", () => {
    expect(decodeQuotedPrintable("Ready =ZZ still visible")).toBe(
      "Ready =ZZ still visible",
    );
  });

  it("normalizes control characters and glued sign-offs in previews", () => {
    expect(sanitizePreviewText("I don\u0019t see raw controls.")).toBe(
      "I don't see raw controls.",
    );

    const resolved = resolvePreferredMessagePreview({
      rawCandidates: [
        "Please can you send me a link to log inRegards�Tony Hoult�",
      ],
    });

    expect(resolved.body).toBe(
      "Please can you send me a link to log in",
    );
    expect(resolved.body).not.toContain("�");
  });

  describe("stripDuplicateOutboundEcho", () => {
    it("trims outlook-style exact outbound echoes", () => {
      expect(
        stripDuplicateOutboundEcho({
          inboundBody:
            "Hi, thanks for reaching out! Yes, I'll be there.\n\nHey Tammy, Could you try the link again and see if you now have access?",
          recentOutboundBody:
            "Hey Tammy, Could you try the link again and see if you now have access?",
        }),
      ).toBe("Hi, thanks for reaching out! Yes, I'll be there.");
    });

    it("does not trim paraphrased outbound echoes", () => {
      const inboundBody = [
        "Hi, thanks for reaching out! Yes, I'll be there.",
        "",
        "Hey Tammy, please try the link again and see whether access is working now.",
      ].join("\n");

      expect(
        stripDuplicateOutboundEcho({
          inboundBody,
          recentOutboundBody:
            "Hey Tammy, Could you try the link again and see if you now have access?",
        }),
      ).toBe(inboundBody);
    });

    it("is a no-op when quote markers already let the outer trimmer work", () => {
      const inboundBody = trimQuotedReplyContent(
        [
          "Hi, thanks for reaching out! Yes, I'll be there.",
          "",
          "On May 1, 2026, Adventure Scientists wrote:",
          "Hey Tammy, Could you try the link again and see if you now have access?",
        ].join("\n"),
      );

      expect(
        stripDuplicateOutboundEcho({
          inboundBody,
          recentOutboundBody:
            "Hey Tammy, Could you try the link again and see if you now have access?",
        }),
      ).toBe("Hi, thanks for reaching out! Yes, I'll be there.");
    });

    it("is a no-op when outbound is null", () => {
      const inboundBody = "Hi, thanks for reaching out! Yes, I'll be there.";

      expect(
        stripDuplicateOutboundEcho({
          inboundBody,
          recentOutboundBody: null,
        }),
      ).toBe(inboundBody);
    });

    it("does not trim when the match starts at character 0", () => {
      const inboundBody =
        "Hey Tammy, Could you try the link again and see if you now have access?";

      expect(
        stripDuplicateOutboundEcho({
          inboundBody,
          recentOutboundBody: inboundBody,
        }),
      ).toBe(inboundBody);
    });

    it("strips outbound signatures before matching", () => {
      expect(
        stripDuplicateOutboundEcho({
          inboundBody:
            "Hi, thanks for reaching out! Yes, I'll be there.\n\nHey Tammy, Could you try the link again and see if you now have access?",
          recentOutboundBody: [
            "Hey Tammy, Could you try the link again and see if you now have access?",
            "",
            "Best,",
            "Samantha",
          ].join("\n"),
        }),
      ).toBe("Hi, thanks for reaching out! Yes, I'll be there.");
    });
  });
});

describe("QA round 2 (2026-12-18) reply display fixes", () => {
  it("does not cut a reply that starts with \"On\" at a later \"wrote:\"", () => {
    const body = [
      "On Saturday I went up to the plot and collected two samples.",
      "The trail was snowy but fine.",
      "",
      "Thanks again!",
      "",
      "On Fri, Dec 12, 2026 at 9:00 AM Adventure Scientists <team@example.org> wrote:",
      "> Here are the instructions.",
    ].join("\n");

    const trimmed = trimQuotedReplyContent(body);

    expect(trimmed).toContain("On Saturday I went up to the plot");
    expect(trimmed).toContain("The trail was snowy but fine.");
    expect(trimmed).not.toContain("Here are the instructions.");
  });

  it("still cuts an attribution wrapped onto two lines", () => {
    const body = [
      "Sounds good.",
      "",
      "On Fri, Dec 12, 2026 at 9:00 AM Adventure Scientists Volunteer Team",
      "<team@example.org> wrote:",
      "> Here are the instructions.",
    ].join("\n");

    expect(trimQuotedReplyContent(body)).toBe("Sounds good.");
  });

  it("keeps a reply that is only a sign-off", () => {
    expect(stripSignature("Thanks")).toBe("Thanks");
    expect(stripSignature("Thanks,\nSamantha")).toBe("Thanks,\nSamantha");
  });

  it("still removes a sign-off under real text", () => {
    expect(stripSignature("See you Saturday.\n\nThanks,\nSamantha")).toBe(
      "See you Saturday.",
    );
  });
});
