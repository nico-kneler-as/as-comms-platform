import { readFile } from "node:fs/promises";
import type * as MailparserModule from "mailparser";
import type { SimpleParserOptions } from "mailparser";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getActualSimpleParser, setActualSimpleParser, simpleParserMock } =
  vi.hoisted(() => {
    let actualSimpleParser: ((
      source: string | Buffer,
      options?: SimpleParserOptions
    ) => Promise<{ text?: string | null; html?: string | false | null }>) | null =
      null;

    return {
      getActualSimpleParser: () => actualSimpleParser,
      setActualSimpleParser: (
        implementation: (
          source: string | Buffer,
          options?: SimpleParserOptions
        ) => Promise<{ text?: string | null; html?: string | false | null }>
      ) => {
        actualSimpleParser = implementation;
      },
      simpleParserMock: vi.fn()
    };
  });

vi.mock("mailparser", async () => {
  const actual = await vi.importActual<typeof MailparserModule>("mailparser");
  setActualSimpleParser(actual.simpleParser);
  simpleParserMock.mockImplementation(actual.simpleParser);

  return {
    ...actual,
    simpleParser: simpleParserMock
  };
});

import {
  cleanGmailBodyPreviewText,
  collectGmailAttachmentMetadata,
  collectGmailDriveAttachments,
  collectGmailHtmlCidReferences,
  extractDsnOriginalMessageId,
  extractGmailBodyPreviewFromMimeMessageResult,
  extractGmailBodyPreviewFromPayloadResult,
  extractGmailBodyPreviewFromMimeMessage,
  gmailMessageRecordSchema,
  gmailMessageFullResponseSchema,
  mapLiveGmailMessageToRecord,
  type GmailApiMessagePart,
  trimQuotedReplyContent
} from "../src/index.js";

const fixturesDirectory = new URL("./fixtures/gmail/", import.meta.url);
const ONE_MEBIBYTE = 1024 * 1024;
const OVER_LIMIT_DECLARED_BYTES = 26 * 1024 * 1024;

async function readFixtureText(name: string): Promise<string> {
  return readFile(new URL(name, fixturesDirectory), "utf8");
}

async function readFixtureJson<T>(name: string): Promise<T> {
  return JSON.parse(await readFixtureText(name)) as T;
}

function encodeBase64Url(value: string | Buffer): string {
  const buffer = typeof value === "string" ? Buffer.from(value, "utf8") : value;

  return buffer
    .toString("base64")
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_")
    .replace(/=+$/u, "");
}

function buildTextBodyPart(
  text: string,
  size = Buffer.byteLength(text, "utf8")
): GmailApiMessagePart {
  return {
    mimeType: "text/plain",
    headers: [
      { name: "Content-Type", value: "text/plain; charset=utf-8" }
    ],
    body: {
      data: encodeBase64Url(text),
      size
    }
  };
}

function buildNestedPayload(
  depth: number,
  leafPart: GmailApiMessagePart
): GmailApiMessagePart {
  let payload = leafPart;

  for (let index = 0; index < depth; index += 1) {
    payload = {
      mimeType: "multipart/mixed",
      parts: [payload]
    };
  }

  return payload;
}

beforeEach(() => {
  const actualSimpleParser = getActualSimpleParser();

  if (actualSimpleParser !== null) {
    simpleParserMock.mockReset();
    simpleParserMock.mockImplementation(actualSimpleParser);
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Gmail body extraction", () => {
  it("rejects oversized Gmail snippet and body preview fields", () => {
    const result = gmailMessageRecordSchema.safeParse({
      recordType: "message",
      recordId: "gmail-oversized-1",
      direction: "inbound",
      occurredAt: "2026-01-01T00:00:00.000Z",
      receivedAt: "2026-01-01T00:01:00.000Z",
      payloadRef: "payloads/gmail/gmail-oversized-1.json",
      checksum: "checksum-oversized-1",
      snippet: "x".repeat(10_001),
      snippetClean: "x".repeat(10_001),
      bodyTextPreview: "x".repeat(100_001),
      normalizedParticipantEmails: ["volunteer@example.org"],
    });

    expect(result.success).toBe(false);
  });

  it("accepts Gmail snippet and body preview fields within bounds", () => {
    expect(
      gmailMessageRecordSchema.parse({
        recordType: "message",
        recordId: "gmail-bounded-1",
        direction: "inbound",
        occurredAt: "2026-01-01T00:00:00.000Z",
        receivedAt: "2026-01-01T00:01:00.000Z",
        payloadRef: "payloads/gmail/gmail-bounded-1.json",
        checksum: "checksum-bounded-1",
        snippet: "x".repeat(2_000),
        snippetClean: "x".repeat(2_000),
        bodyTextPreview: "x".repeat(20_000),
        normalizedParticipantEmails: ["volunteer@example.org"],
      }),
    ).toMatchObject({
      snippet: "x".repeat(2_000),
      snippetClean: "x".repeat(2_000),
      bodyTextPreview: "x".repeat(20_000),
    });
  });

  it("cleans flattened MIME previews without leaving scaffolding behind", async () => {
    const flattenedPreview = await readFixtureText("body-preview-flat-mime.txt");
    const cleanedPreview = cleanGmailBodyPreviewText(flattenedPreview);

    expect(cleanedPreview).toContain("Hello there. I don't understand.");
    expect(cleanedPreview).toContain(
      "I completed my training a week ago."
    );
    expect(cleanedPreview).not.toContain("Content-Type:");
    expect(cleanedPreview).not.toContain("Content-Transfer-Encoding:");
    expect(cleanedPreview).not.toContain("--00000000000027fc9f064e932947");
    expect(cleanedPreview).not.toContain("=C3=B3");
    expect(cleanedPreview).not.toContain("=E2=80=99");
  });

  it("extracts the text/plain body from multipart mbox messages and trims quoted replies", async () => {
    const mboxMessage = await readFixtureText("historical-message.mbox");
    const rawMessage = mboxMessage.replace(/^From .+\n/u, "");
    const bodyPreview = await extractGmailBodyPreviewFromMimeMessage({
      rawMessage
    });

    expect(bodyPreview).toBe(
      [
        "Hello there.",
        "I don't understand.",
        "I completed my training a week ago.",
        "",
        "Could you clarify why I need to do this again?",
        "I'm even accepted in Strava."
      ].join("\n")
    );
  });

  it("stores an encrypted placeholder for application/pkcs7-mime payloads", async () => {
    const payload = await readFixtureJson<GmailApiMessagePart>(
      "encrypted-pkcs7-payload.json"
    );

    await expect(extractGmailBodyPreviewFromPayloadResult(payload)).resolves.toEqual(
      {
        bodyTextPreview: "[Encrypted message — open in Gmail to read]",
        bodyKind: "encrypted_placeholder",
      }
    );
  });

  it("stores an encrypted placeholder for multipart/encrypted MIME messages", async () => {
    const rawMessage = await readFixtureText("encrypted-multipart.mbox");
    const parsed = await extractGmailBodyPreviewFromMimeMessageResult({
      rawMessage: rawMessage.replace(/^From .+\n/u, ""),
    });

    expect(parsed).toEqual({
      bodyTextPreview: "[Encrypted message — open in Gmail to read]",
      bodyKind: "encrypted_placeholder",
    });
  });

  it("stores a binary fallback placeholder when a multipart payload has no text parts", async () => {
    const payload = await readFixtureJson<GmailApiMessagePart>(
      "binary-only-payload.json"
    );

    await expect(extractGmailBodyPreviewFromPayloadResult(payload)).resolves.toEqual(
      {
        bodyTextPreview:
          "[Message body could not be extracted — open in Gmail]",
        bodyKind: "binary_fallback",
      }
    );
  });

  it("collects attachment metadata while skipping inline data and signature wrappers", () => {
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/mixed",
      parts: [
        {
          mimeType: "image/png",
          filename: "inline.png",
          body: {
            data: Buffer.from("inline", "utf8").toString("base64url"),
            size: 6,
          },
        },
        {
          mimeType: "image/jpeg",
          filename: "field-photo.jpg",
          body: {
            attachmentId: "att-image",
            size: 12_345,
          },
        },
        {
          mimeType: "application/pdf",
          filename: "packet.pdf",
          body: {
            attachmentId: "att-pdf",
            size: 98_765,
          },
        },
        {
          mimeType: "application/pkcs7-signature",
          filename: "smime.p7s",
          body: {
            attachmentId: "att-signature",
            size: 512,
          },
        },
      ],
    };

    expect(collectGmailAttachmentMetadata(payload)).toEqual([
      {
        partIndexPath: "1",
        mimeType: "image/jpeg",
        filename: "field-photo.jpg",
        sizeBytes: 12_345,
        gmailAttachmentId: "att-image",
        contentDisposition: null,
        contentId: null,
      },
      {
        partIndexPath: "2",
        mimeType: "application/pdf",
        filename: "packet.pdf",
        sizeBytes: 98_765,
        gmailAttachmentId: "att-pdf",
        contentDisposition: null,
        contentId: null,
      },
    ]);
  });

  it("collects normalized cid references from html body parts", () => {
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/alternative",
      parts: [
        {
          mimeType: "text/html",
          body: {
            data: Buffer.from(
              '<html><body><img src="cid:<ABC@x>"><img src="CID:def@x"></body></html>',
              "utf8",
            ).toString("base64url"),
          },
        },
      ],
    };

    expect(collectGmailHtmlCidReferences(payload)).toEqual(["abc@x", "def@x"]);
  });

  it("captures a single Drive anchor", () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/alternative",
      parts: [
        {
          mimeType: "text/html",
          body: {
            data: encodeBase64Url(
              '<a href="https://drive.google.com/file/d/abc123/view?usp=drive_link">IMG_2634.jpeg</a>',
            ),
          },
        },
      ],
    };

    expect(
      collectGmailDriveAttachments(payload, {
        messageIdentifier: "gmail-drive-single",
      }),
    ).toEqual([
      {
        driveFileId: "abc123",
        driveUrl:
          "https://drive.google.com/file/d/abc123/view?usp=drive_link",
        filename: "IMG_2634.jpeg",
      },
    ]);
    expect(infoSpy).toHaveBeenCalledWith(
      "Drive attachment captured.",
      expect.objectContaining({
        event: "drive_attachment.captured",
        gmailMessageId: "gmail-drive-single",
        driveFileId: "abc123",
        filename: "IMG_2634.jpeg",
      }),
    );
  });

  it("captures multiple Drive anchors in insertion order", () => {
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/alternative",
      parts: [
        {
          mimeType: "text/html",
          body: {
            data: encodeBase64Url(
              [
                '<a href="https://drive.google.com/file/d/id-1/view">one.jpg</a>',
                '<a href="https://drive.google.com/file/d/id-2/view">two.jpg</a>',
                '<a href="https://drive.google.com/file/d/id-3/view">three.jpg</a>',
                '<a href="https://drive.google.com/file/d/id-4/view">four.jpg</a>',
                '<a href="https://drive.google.com/file/d/id-5/view">five.jpg</a>',
              ].join(" "),
            ),
          },
        },
      ],
    };

    expect(collectGmailDriveAttachments(payload)).toEqual([
      {
        driveFileId: "id-1",
        driveUrl: "https://drive.google.com/file/d/id-1/view",
        filename: "one.jpg",
      },
      {
        driveFileId: "id-2",
        driveUrl: "https://drive.google.com/file/d/id-2/view",
        filename: "two.jpg",
      },
      {
        driveFileId: "id-3",
        driveUrl: "https://drive.google.com/file/d/id-3/view",
        filename: "three.jpg",
      },
      {
        driveFileId: "id-4",
        driveUrl: "https://drive.google.com/file/d/id-4/view",
        filename: "four.jpg",
      },
      {
        driveFileId: "id-5",
        driveUrl: "https://drive.google.com/file/d/id-5/view",
        filename: "five.jpg",
      },
    ]);
  });

  it("dedupes anchors with the same driveFileId", () => {
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/alternative",
      parts: [
        {
          mimeType: "text/html",
          body: {
            data: encodeBase64Url(
              [
                '<a href="https://drive.google.com/file/d/shared-id/view">first-name.jpg</a>',
                '<a href="https://drive.google.com/file/d/shared-id/preview">second-name.jpg</a>',
              ].join(" "),
            ),
          },
        },
      ],
    };

    expect(collectGmailDriveAttachments(payload)).toEqual([
      {
        driveFileId: "shared-id",
        driveUrl: "https://drive.google.com/file/d/shared-id/view",
        filename: "first-name.jpg",
      },
    ]);
  });

  it("decodes html entities in a Drive attachment filename", () => {
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/alternative",
      parts: [
        {
          mimeType: "text/html",
          body: {
            data: encodeBase64Url(
              '<a href="https://drive.google.com/file/d/xyz/view">Photo &amp; notes.png</a>',
            ),
          },
        },
      ],
    };

    expect(collectGmailDriveAttachments(payload)).toEqual([
      {
        driveFileId: "xyz",
        driveUrl: "https://drive.google.com/file/d/xyz/view",
        filename: "Photo & notes.png",
      },
    ]);
  });

  it("stores a null filename when the Drive anchor text is empty", () => {
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/alternative",
      parts: [
        {
          mimeType: "text/html",
          body: {
            data: encodeBase64Url(
              '<a href="https://drive.google.com/file/d/empty/view"></a>',
            ),
          },
        },
      ],
    };

    expect(collectGmailDriveAttachments(payload)).toEqual([
      {
        driveFileId: "empty",
        driveUrl: "https://drive.google.com/file/d/empty/view",
        filename: null,
      },
    ]);
  });

  it("strips nested html from Drive anchor text", () => {
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/alternative",
      parts: [
        {
          mimeType: "text/html",
          body: {
            data: encodeBase64Url(
              '<a href="https://drive.google.com/file/d/nested/view"><span>real_name.jpg</span></a>',
            ),
          },
        },
      ],
    };

    expect(collectGmailDriveAttachments(payload)).toEqual([
      {
        driveFileId: "nested",
        driveUrl: "https://drive.google.com/file/d/nested/view",
        filename: "real_name.jpg",
      },
    ]);
  });

  it("ignores non-Drive urls", () => {
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/alternative",
      parts: [
        {
          mimeType: "text/html",
          body: {
            data: encodeBase64Url(
              [
                '<a href="https://docs.google.com/document/d/abc/edit">Doc</a>',
                '<a href="https://example.org/file/d/abc/view">Other</a>',
              ].join(" "),
            ),
          },
        },
      ],
    };

    expect(collectGmailDriveAttachments(payload)).toEqual([]);
  });

  it("ignores anchors inside text/plain parts", () => {
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/alternative",
      parts: [
        buildTextBodyPart(
          '<a href="https://drive.google.com/file/d/plain-ignored/view">plain.txt</a>',
        ),
      ],
    };

    expect(collectGmailDriveAttachments(payload)).toEqual([]);
  });

  it("ignores anchors inside attachment parts", () => {
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/mixed",
      parts: [
        {
          mimeType: "text/html",
          filename: "x.html",
          headers: [
            { name: "Content-Type", value: "text/html; charset=utf-8" },
            {
              name: "Content-Disposition",
              value: 'attachment; filename="x.html"',
            },
          ],
          body: {
            data: encodeBase64Url(
              '<a href="https://drive.google.com/file/d/attached/view">attached.html</a>',
            ),
          },
        },
      ],
    };

    expect(collectGmailDriveAttachments(payload)).toEqual([]);
  });

  it("returns an empty array when no Drive anchors exist", () => {
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/alternative",
      parts: [
        {
          mimeType: "text/html",
          body: {
            data: encodeBase64Url("<p>No attachments here.</p>"),
          },
        },
      ],
    };

    expect(collectGmailDriveAttachments(payload)).toEqual([]);
  });

  it("warns and skips malformed Drive file ids", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/alternative",
      parts: [
        {
          mimeType: "text/html",
          body: {
            data: encodeBase64Url(
              '<a href="https://drive.google.com/file/d//view">x</a>',
            ),
          },
        },
      ],
    };

    expect(
      collectGmailDriveAttachments(payload, {
        messageIdentifier: "gmail-drive-malformed",
      }),
    ).toEqual([]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      "Drive attachment parse failed.",
      expect.objectContaining({
        event: "drive_attachment.parse_failed",
        gmailMessageId: "gmail-drive-malformed",
      }),
    );
  });

  it("treats a text/plain part containing decoded binary noise as a binary fallback", async () => {
    // Lone UTF-8 continuation bytes (0x80..0xBF) without lead bytes — each one
    // decodes to U+FFFD, producing a body with ~50% replacement characters.
    // This is the same shape we observe in production for S/MIME envelopes
    // misdeclared as text/plain (e.g. tetratech.com Tetra Tech Outlook S/MIME).
    const binaryBytes = Buffer.alloc(80);
    for (let i = 0; i < 40; i += 1) {
      binaryBytes[i * 2] = 0x80 + (i % 0x40);
      binaryBytes[i * 2 + 1] = 0x21 + (i % 0x40);
    }

    const payload: GmailApiMessagePart = {
      mimeType: "multipart/mixed",
      parts: [
        {
          mimeType: "text/plain",
          headers: [
            { name: "Content-Type", value: "text/plain; charset=utf-8" }
          ],
          body: {
            data: binaryBytes
              .toString("base64")
              .replace(/\+/g, "-")
              .replace(/\//g, "_")
              .replace(/=+$/u, "")
          }
        }
      ]
    };

    await expect(
      extractGmailBodyPreviewFromPayloadResult(payload)
    ).resolves.toEqual({
      bodyTextPreview: "[Message body could not be extracted — open in Gmail]",
      bodyKind: "binary_fallback"
    });
  });

  it("treats a short replacement-heavy text/plain part as a binary fallback", async () => {
    const payload: GmailApiMessagePart = {
      mimeType: "text/plain",
      headers: [{ name: "Content-Type", value: "text/plain; charset=utf-8" }],
      body: {
        data: encodeBase64Url(Buffer.from([0x80, 0x81, 0x82, 0x83, 0x84, 0x85])),
        size: 6,
      },
    };

    await expect(
      extractGmailBodyPreviewFromPayloadResult(payload),
    ).resolves.toEqual({
      bodyTextPreview: "[Message body could not be extracted — open in Gmail]",
      bodyKind: "binary_fallback",
    });
  });

  it("treats a short ASCII-interleaved text/plain part with stray invalid bytes as a binary fallback", async () => {
    // proton.me PGP-signed envelope leak: 8 bytes where 2 are invalid UTF-8
    // (0xFF, 0xFE) interleaved with ASCII. Decodes to "v+�)^�د"
    // (7 chars, 2 FFFDs, 28% ratio). Pre-fix this slipped past the short-body
    // threshold and rendered as a 3-line garbled body in the inbox.
    const payload: GmailApiMessagePart = {
      mimeType: "text/plain",
      headers: [{ name: "Content-Type", value: "text/plain; charset=utf-8" }],
      body: {
        data: encodeBase64Url(
          Buffer.from([0x76, 0x2b, 0xff, 0x29, 0x5e, 0xfe, 0xd8, 0xaf]),
        ),
        size: 8,
      },
    };

    await expect(
      extractGmailBodyPreviewFromPayloadResult(payload),
    ).resolves.toEqual({
      bodyTextPreview: "[Message body could not be extracted — open in Gmail]",
      bodyKind: "binary_fallback",
    });
  });

  it("extracts the full text/plain body from a multipart/signed PGP envelope via direct decode", async () => {
    const bodyText =
      "Hi there,\n\nThe coordinates of my HEXs are 48.7687950, -120.6502200.\n\nThanks,\nNicole";
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/signed",
      headers: [
        {
          name: "Content-Type",
          value:
            'multipart/signed; protocol="application/pgp-signature"; micalg="pgp-sha256"; boundary="abc"',
        },
      ],
      parts: [
        {
          mimeType: "text/plain",
          headers: [
            { name: "Content-Type", value: "text/plain; charset=utf-8" },
          ],
          body: {
            data: encodeBase64Url(Buffer.from(bodyText, "utf8")),
            size: Buffer.byteLength(bodyText, "utf8"),
          },
        },
        {
          mimeType: "application/pgp-signature",
          body: {
            data: encodeBase64Url(Buffer.from("-----BEGIN PGP SIGNATURE-----")),
            size: 29,
          },
        },
      ],
    };

    const result = await extractGmailBodyPreviewFromPayloadResult(payload);
    expect(result.bodyKind).toBe("plaintext");
    expect(result.bodyTextPreview).toContain(
      "The coordinates of my HEXs are 48.7687950, -120.6502200",
    );
    expect(result.bodyTextPreview).toContain("Hi there,");
  });

  it.each([
    ["UTF-8 bytes under a windows-1252 header", "utf8", "windows-1252"],
    ["UTF-8 bytes under an iso-8859-1 header", "utf8", "iso-8859-1"],
    ["real latin1 bytes under an iso-8859-1 header", "latin1", "iso-8859-1"],
  ] as const)("decodes %s", async (_label, encoding, charset) => {
    const text =
      encoding === "utf8" ? "I\u2019m away, caf\u00e9" : "Away at the caf\u00e9";
    const bytes = Buffer.from(text, encoding);
    const result = await extractGmailBodyPreviewFromPayloadResult({
      mimeType: "text/plain",
      headers: [
        { name: "Content-Type", value: `text/plain; charset="${charset}"` },
      ],
      body: { data: encodeBase64Url(bytes), size: bytes.length },
    });

    expect(result.bodyTextPreview).toBe(text);
  });

  it("does not decode escapes inside links of an already decoded body", async () => {
    const text =
      "My report: https://volunteer.example.org/report?trip=44a13bde-072c";
    const result = await extractGmailBodyPreviewFromPayloadResult({
      mimeType: "text/plain",
      headers: [{ name: "Content-Type", value: "text/plain; charset=utf-8" }],
      body: { data: encodeBase64Url(Buffer.from(text)), size: text.length },
    });

    expect(result.bodyTextPreview).toBe(text);
  });

  it("decodes a quoted-printable text/plain body inside a signed envelope", async () => {
    // ProtonMail's typical wire format wraps quoted-printable content in a
    // multipart/signed envelope. mailparser frequently mis-extracts these;
    // direct decode handles it cleanly.
    const qpBody = "Hi=20there=2C=0A=0AThe=20coordinates=20are=2048=2E76";
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/signed",
      headers: [
        {
          name: "Content-Type",
          value:
            'multipart/signed; protocol="application/pgp-signature"; boundary="x"',
        },
      ],
      parts: [
        {
          mimeType: "text/plain",
          headers: [
            { name: "Content-Type", value: "text/plain; charset=utf-8" },
            { name: "Content-Transfer-Encoding", value: "quoted-printable" },
          ],
          body: {
            data: encodeBase64Url(Buffer.from(qpBody, "ascii")),
            size: qpBody.length,
          },
        },
        {
          mimeType: "application/pgp-signature",
          body: {
            data: encodeBase64Url(Buffer.from("sig")),
            size: 3,
          },
        },
      ],
    };

    const result = await extractGmailBodyPreviewFromPayloadResult(payload);
    expect(result.bodyKind).toBe("plaintext");
    expect(result.bodyTextPreview).toContain("Hi there,");
    expect(result.bodyTextPreview).toContain("48.76");
  });

  it("extracts S/MIME-signed text/plain bodies via direct decode", async () => {
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/signed",
      headers: [
        {
          name: "Content-Type",
          value:
            'multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256; boundary="xyz"',
        },
      ],
      parts: [
        {
          mimeType: "text/plain",
          headers: [
            { name: "Content-Type", value: "text/plain; charset=utf-8" },
          ],
          body: {
            data: encodeBase64Url(Buffer.from("Status update for the project", "utf8")),
            size: 29,
          },
        },
        {
          mimeType: "application/pkcs7-signature",
          body: {
            data: encodeBase64Url(Buffer.from("smime-sig-blob")),
            size: 14,
          },
        },
      ],
    };

    const result = await extractGmailBodyPreviewFromPayloadResult(payload);
    expect(result.bodyKind).toBe("plaintext");
    expect(result.bodyTextPreview).toContain("Status update for the project");
  });

  it("falls back to binary_fallback when a signed envelope's text/plain part is unreadable", async () => {
    // Stray 0xFF/0xFE bytes interleaved with ASCII inside the signed envelope
    // — direct decode produces FFFD soup that fails the noise check, so we
    // signal binary_fallback and let the live capture path lift Gmail's
    // snippet.
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/signed",
      headers: [
        {
          name: "Content-Type",
          value:
            'multipart/signed; protocol="application/pgp-signature"; boundary="x"',
        },
      ],
      parts: [
        {
          mimeType: "text/plain",
          headers: [
            { name: "Content-Type", value: "text/plain; charset=utf-8" },
          ],
          body: {
            data: encodeBase64Url(
              Buffer.from([0x76, 0x2b, 0xff, 0x29, 0x5e, 0xfe, 0xd8, 0xaf]),
            ),
            size: 8,
          },
        },
        {
          mimeType: "application/pgp-signature",
          body: {
            data: encodeBase64Url(Buffer.from("sig")),
            size: 3,
          },
        },
      ],
    };

    const result = await extractGmailBodyPreviewFromPayloadResult(payload);
    expect(result.bodyKind).toBe("binary_fallback");
    expect(result.bodyTextPreview).toBe(
      "[Message body could not be extracted — open in Gmail]",
    );
  });

  it("does not flag plain multipart/signed without a recognized protocol", async () => {
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/signed",
      headers: [
        {
          name: "Content-Type",
          value: 'multipart/signed; boundary="xyz"',
        },
      ],
      parts: [
        {
          mimeType: "text/plain",
          headers: [
            { name: "Content-Type", value: "text/plain; charset=utf-8" },
          ],
          body: {
            data: encodeBase64Url(Buffer.from("Hello there", "utf8")),
            size: 11,
          },
        },
      ],
    };

    const result = await extractGmailBodyPreviewFromPayloadResult(payload);
    expect(result.bodyKind).toBe("plaintext");
    expect(result.bodyTextPreview).toContain("Hello there");
  });

  it("uses a readable Gmail snippet when live body extraction returns a short binary fallback", async () => {
    const binaryPart: GmailApiMessagePart = {
      mimeType: "text/plain",
      headers: [{ name: "Content-Type", value: "text/plain; charset=utf-8" }],
      body: {
        data: encodeBase64Url(Buffer.from([0x80, 0x81, 0x82, 0x83, 0x84, 0x85])),
        size: 6,
      },
    };

    const record = await mapLiveGmailMessageToRecord({
      message: {
        id: "gmail-short-binary-snippet",
        threadId: "thread-short-binary-snippet",
        labelIds: ["INBOX"],
        snippet: "Thanks. Will work on this. May take a day or two",
        internalDate: "1777566721000",
        payload: {
          mimeType: "multipart/mixed",
          headers: [
            { name: "From", value: "Joe <joe@example.org>" },
            { name: "To", value: "PNW Biodiversity <pnwbio@example.org>" },
            { name: "Subject", value: "Re: Placement completed 28 April" },
            { name: "Date", value: "Thu, 30 Apr 2026 09:31:58 -0800" },
            {
              name: "Message-ID",
              value: "<gmail-short-binary-snippet@example.org>",
            },
          ],
          parts: [binaryPart],
        },
      },
      capturedMailbox: "pnwbio@example.org",
      liveAccount: "pnwbio@example.org",
      projectInboxAliases: ["pnwbio@example.org"],
      receivedAt: "2026-04-30T16:33:00.147Z",
    });

    expect(record).toMatchObject({
      recordType: "message",
      bodyTextPreview: "Thanks. Will work on this. May take a day or two",
      bodyKind: "plaintext",
      snippetClean: "Thanks. Will work on this. May take a day or two",
    });
  });

  it("preserves a normal email body that contains a handful of stray control characters", async () => {
    // Mirrors the OpenAI marketing-email shape from production: ~7%
    // replacement-or-control chars in an otherwise readable body. These must
    // stay rendered as plaintext, not be replaced with the fallback.
    const noisyText =
      "Greetings from the Pod!\n\nThank you for being a part of the project. " +
      "Many communities have been impacted by recent rainfall and flooding. " +
      "Stay safe out there.\n\nO O O O — Project Team";

    const payload: GmailApiMessagePart = {
      mimeType: "multipart/alternative",
      parts: [
        {
          mimeType: "text/plain",
          headers: [
            { name: "Content-Type", value: "text/plain; charset=utf-8" }
          ],
          body: {
            data: Buffer.from(noisyText, "utf8")
              .toString("base64")
              .replace(/\+/g, "-")
              .replace(/\//g, "_")
              .replace(/=+$/u, "")
          }
        }
      ]
    };

    const result = await extractGmailBodyPreviewFromPayloadResult(payload);
    expect(result.bodyKind).toBe("plaintext");
    expect(result.bodyTextPreview).toContain("Greetings from the Pod!");
  });

  it("strips multi-dash MIME boundary markers from flattened previews", () => {
    expect(
      cleanGmailBodyPreviewText(
        "------=_Part_2324998_585856288.1775021416555\nrest of body"
      )
    ).toBe("rest of body");
  });

  it("maps live Gmail full payloads to decoded body previews instead of snippets", async () => {
    const fixtureJson = JSON.parse(
      await readFixtureText("live-message-full.json")
    ) as unknown;
    const fixture = gmailMessageFullResponseSchema.parse(fixtureJson);
    const record = await mapLiveGmailMessageToRecord({
      message: {
        id: fixture.id,
        threadId: fixture.threadId ?? null,
        labelIds: fixture.labelIds,
        snippet: fixture.snippet,
        internalDate: fixture.internalDate,
        payload: fixture.payload
      },
      capturedMailbox: "volunteers@example.org",
      liveAccount: "volunteers@example.org",
      projectInboxAliases: ["pnw@example.org"],
      receivedAt: "2026-03-26T10:16:00.000Z"
    });

    expect(record).toMatchObject({
      recordType: "message",
      snippet: "Thanks for the update. We can confirm your training is complete.",
      snippetClean:
        "Thanks for the update. We can confirm your training is complete.",
      bodyTextPreview:
        "Hello Silvia,\n\nThanks for the update. We can confirm your training is complete."
    });

    const messageRecord = gmailMessageRecordSchema.parse(record);

    expect(messageRecord.bodyTextPreview).not.toBe(messageRecord.snippet);
    expect(messageRecord.bodyTextPreview).not.toContain("=E2=80=99");
    expect(messageRecord.bodyTextPreview).not.toContain("Hi Silvia");
  });

  it("trims quoted reply chains after an On ... wrote marker", () => {
    expect(
      trimQuotedReplyContent(
        [
          "Thanks for the clarification.",
          "",
          "On Thu, Mar 26, 2026 at 9:15 AM PNW Forest Biodiversity <pnw@example.org> wrote:",
          "> Prior message"
        ].join("\n")
      )
    ).toBe("Thanks for the clarification.");
  });

  it("does not trim plain body content that happens to include From and Sent lines", () => {
    expect(
      trimQuotedReplyContent(
        [
          "Hello Samantha,",
          "Here is an update on placing the ARUs.",
          "From: Basin Ridge",
          "Sent: after the snow melted"
        ].join("\n")
      )
    ).toBe(
      [
        "Hello Samantha,",
        "Here is an update on placing the ARUs.",
        "From: Basin Ridge",
        "Sent: after the snow melted"
      ].join("\n")
    );
  });

  it("does not treat a normal sentence containing 'on' as an On ... wrote quote marker", () => {
    expect(
      trimQuotedReplyContent(
        [
          "Hello Samantha,",
          "",
          "Here is an update on placing the ARUs for HEX 08456.",
          "",
          "On Fri, Apr 3, 2026 at 12:19 PM PNW Forest Biodiversity wrote:",
          "> Prior message"
        ].join("\n")
      )
    ).toBe(
      [
        "Hello Samantha,",
        "",
        "Here is an update on placing the ARUs for HEX 08456."
      ].join("\n")
    );
  });

  it("does not truncate Spark-style replies at the casual word 'on' before the quoted-reply marker", async () => {
    const mboxMessage = await readFixtureText("spark-casual-on.mbox");
    const rawMessage = mboxMessage.replace(/^From .+\n/u, "");
    const bodyPreview = await extractGmailBodyPreviewFromMimeMessage({
      rawMessage
    });

    expect(bodyPreview).toContain("Thank you for these directions");
    expect(bodyPreview).toContain("I am planning on picking up my ARUs");
    expect(bodyPreview).toContain("Have a great week");
    expect(bodyPreview).toContain("Volunteer Name");
    expect(bodyPreview).not.toContain("On Mon, Apr 6, 2026");
    expect(bodyPreview).not.toContain("> Hi Volunteer");
  });

  it("preserves bodies longer than 2000 characters", () => {
    const longBody = `Hello Samantha,\n\n${"A".repeat(2_600)}`;

    expect(cleanGmailBodyPreviewText(longBody)).toBe(longBody);
  });

  it("extracts the original message id from a delivery-status MIME part", () => {
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/report",
      parts: [
        {
          mimeType: "message/delivery-status",
          body: {
            data: Buffer.from(
              [
                "Reporting-MTA: dns; googlemail.com",
                "Final-Recipient: rfc822; volunteer@example.org",
                "Original-Message-ID: <123.abcde-67890@example.org>",
              ].join("\r\n"),
              "utf8",
            )
              .toString("base64")
              .replace(/\+/g, "-")
              .replace(/\//g, "_")
              .replace(/=+$/u, ""),
          },
        },
      ],
    };

    expect(extractDsnOriginalMessageId(payload)).toBe(
      "<123.abcde-67890@example.org>",
    );
  });

  it("returns null when no DSN-bearing MIME parts exist", () => {
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/alternative",
      parts: [
        {
          mimeType: "text/plain",
          body: {
            data: Buffer.from("Normal body", "utf8")
              .toString("base64")
              .replace(/\+/g, "-")
              .replace(/\//g, "_")
              .replace(/=+$/u, ""),
          },
        },
      ],
    };

    expect(extractDsnOriginalMessageId(payload)).toBeNull();
  });

  it("extracts a DSN original message id within the default depth budget", () => {
    const payload = buildNestedPayload(32, {
      mimeType: "message/delivery-status",
      body: {
        data: encodeBase64Url(
          "Original-Message-ID: <depth-under-limit@example.org>"
        ),
        size: 51
      }
    });

    expect(
      extractDsnOriginalMessageId(payload, {
        messageIdentifier: "gmail-depth-under-limit"
      })
    ).toBe("<depth-under-limit@example.org>");
  });

  it("returns undefined and warns once when DSN extraction exceeds the depth budget", () => {
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const payload = buildNestedPayload(128, {
      mimeType: "message/delivery-status",
      body: {
        data: encodeBase64Url(
          "Original-Message-ID: <depth-over-limit@example.org>"
        ),
        size: 50
      }
    });

    expect(
      extractDsnOriginalMessageId(payload, {
        messageIdentifier: "gmail-depth-over-limit"
      })
    ).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      "Gmail MIME parsing budget exceeded.",
      expect.objectContaining({
        budgetName: "depth",
        limit: 64,
        messageIdentifier: "gmail-depth-over-limit"
      })
    );
  });

  it("extracts a plaintext part within the default part-count budget", async () => {
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/mixed",
      parts: Array.from({ length: 256 }, (_, index) =>
        buildTextBodyPart(`Sibling part ${String(index)}`)
      )
    };

    await expect(
      extractGmailBodyPreviewFromPayloadResult(payload, {
        messageIdentifier: "gmail-parts-under-limit"
      })
    ).resolves.toEqual({
      bodyTextPreview: "Sibling part 0",
      bodyKind: "plaintext"
    });
  });

  it("returns the encrypted placeholder and warns once when part traversal exceeds the budget", async () => {
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/mixed",
      parts: Array.from({ length: 1024 }, (_, index) =>
        buildTextBodyPart(`Sibling part ${String(index)}`)
      )
    };

    await expect(
      extractGmailBodyPreviewFromPayloadResult(payload, {
        messageIdentifier: "gmail-parts-over-limit"
      })
    ).resolves.toEqual({
      bodyTextPreview: "[Encrypted message — open in Gmail to read]",
      bodyKind: "encrypted_placeholder"
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      "Gmail MIME parsing budget exceeded.",
      expect.objectContaining({
        budgetName: "parts",
        limit: 512,
        messageIdentifier: "gmail-parts-over-limit"
      })
    );
  });

  it("extracts plaintext within the default decoded-size budget", async () => {
    const largeText = "A".repeat(ONE_MEBIBYTE);
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/alternative",
      parts: [buildTextBodyPart(largeText)]
    };

    const result = await extractGmailBodyPreviewFromPayloadResult(payload, {
      messageIdentifier: "gmail-decoded-under-limit"
    });

    expect(result.bodyKind).toBe("plaintext");
    expect(result.bodyTextPreview.length).toBe(ONE_MEBIBYTE);
    expect(result.bodyTextPreview.startsWith("AAAA")).toBe(true);
  });

  it("returns the binary fallback and warns once when decoded bytes exceed the budget", async () => {
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const payload: GmailApiMessagePart = {
      mimeType: "multipart/alternative",
      parts: [
        {
          mimeType: "text/plain",
          headers: [
            { name: "Content-Type", value: "text/plain; charset=utf-8" }
          ],
          body: {
            data: encodeBase64Url("small body"),
            size: OVER_LIMIT_DECLARED_BYTES
          }
        }
      ]
    };

    await expect(
      extractGmailBodyPreviewFromPayloadResult(payload, {
        messageIdentifier: "gmail-decoded-over-limit"
      })
    ).resolves.toEqual({
      bodyTextPreview: "[Message body could not be extracted — open in Gmail]",
      bodyKind: "binary_fallback"
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      "Gmail MIME parsing budget exceeded.",
      expect.objectContaining({
        budgetName: "decoded_bytes",
        limit: 20 * 1024 * 1024,
        messageIdentifier: "gmail-decoded-over-limit"
      })
    );
  });

  it("parses a small MIME message within the default parser timeout", async () => {
    const result = await extractGmailBodyPreviewFromMimeMessageResult({
      rawMessage: "Subject: Quick parse\r\n\r\nHello within the timeout.",
      messageIdentifier: "mbox://timeout-under-limit"
    });

    expect(result).toEqual({
      bodyTextPreview: "Hello within the timeout.",
      bodyKind: "plaintext"
    });
  });

  it("falls back and warns once when MIME parsing exceeds the timeout budget", async () => {
    vi.useFakeTimers();
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    simpleParserMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve({ text: "Delayed parse output" });
          }, 11_000);
        })
    );

    const extractionPromise = extractGmailBodyPreviewFromMimeMessageResult({
      rawMessage: "Subject: Slow parse\r\n\r\nIgnored body",
      fallbackBodyText: "Fallback body",
      messageIdentifier: "mbox://timeout-over-limit"
    });

    await vi.advanceTimersByTimeAsync(10_000);
    await expect(extractionPromise).resolves.toEqual({
      bodyTextPreview: "Fallback body",
      bodyKind: "plaintext"
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      "Gmail MIME parsing budget exceeded.",
      expect.objectContaining({
        budgetName: "parse_timeout_ms",
        limit: 10_000,
        messageIdentifier: "mbox://timeout-over-limit"
      })
    );
    await vi.advanceTimersByTimeAsync(1_000);
  });
});
