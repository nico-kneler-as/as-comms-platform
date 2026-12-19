import { describe, expect, it } from "vitest";

import {
  buildGmailMessageRecord,
  isGmailAutoReply,
  mapGmailRecord,
  readGmailHeader,
  type GmailProviderCloseMessageInput
} from "../src/index.js";

const mailbox = "volunteers@adventurescientists.org";
const alias = "whitebarkpine@adventurescientists.org";

function buildInput(
  headers: Readonly<Record<string, string>>
): GmailProviderCloseMessageInput {
  return {
    recordId: "gmail-1",
    threadId: "thread-1",
    labelIds: ["INBOX"],
    snippet: "Body",
    internalDate: "1767225600000",
    headers,
    payloadRef: "gmail://volunteers/messages/gmail-1",
    checksum: "checksum-1",
    capturedMailbox: mailbox,
    receivedAt: "2026-01-01T00:01:00.000Z",
    internalAddresses: [mailbox, alias],
    projectInboxAliases: [alias]
  };
}

describe("readGmailHeader", () => {
  it("prefers the exact name and falls back to any casing", () => {
    expect(readGmailHeader({ "Message-ID": "<a>" }, "Message-ID")).toBe("<a>");
    expect(readGmailHeader({ "Message-Id": "<b>" }, "Message-ID")).toBe("<b>");
    expect(readGmailHeader({ "message-id": "<c>" }, "Message-ID")).toBe("<c>");
    expect(readGmailHeader({ Subject: "x" }, "Message-ID")).toBeUndefined();
  });
});

describe("buildGmailMessageRecord header casing", () => {
  it("reads Gmail's own `Message-Id` casing into rfc822MessageId and the collapse key", () => {
    const record = buildGmailMessageRecord(
      buildInput({
        From: `Adventure Scientists <${alias}>`,
        To: "volunteer@example.org",
        Subject: "Re: A New Project Just Launched",
        Date: "Thu, 17 Dec 2026 17:45:52 +0000",
        "Message-Id": "<CABMOGC-34i5@mail.gmail.com>"
      })
    );

    expect(record).toMatchObject({
      recordType: "message",
      direction: "outbound",
      rfc822MessageId: "<CABMOGC-34i5@mail.gmail.com>",
      crossProviderCollapseKey: "rfc822:<cabmogc-34i5@mail.gmail.com>"
    });
  });

  it("reads lower-case From, To, Subject and Date", () => {
    const record = buildGmailMessageRecord(
      buildInput({
        from: "Volunteer <volunteer@example.org>",
        to: alias,
        subject: "Hello",
        date: "Thu, 17 Dec 2026 17:45:52 +0000"
      })
    );

    expect(record).toMatchObject({
      direction: "inbound",
      fromEmails: ["volunteer@example.org"],
      toEmails: [alias],
      subject: "Hello",
      occurredAt: "2026-12-17T17:45:52.000Z"
    });
  });
});

describe("Gmail automatic replies", () => {
  it.each([
    [{ "auto-submitted": "auto-generated" }, null],
    [{ "Auto-Submitted": "auto-replied" }, null],
    [{ "X-Autoreply": "yes" }, null],
    [{ "X-Autorespond": "Out of office" }, null],
    [{ Precedence: "auto_reply" }, null],
    [{}, "Automatic reply: Not finding a butternut is still data"],
    [{}, "Out of Office: back on Monday"],
    [{}, "Auto-Reply: thanks for your message"]
  ])("detects %j / %s", (headers, subject) => {
    expect(isGmailAutoReply({ headers, subject })).toBe(true);
  });

  it.each([
    [{ "Auto-Submitted": "no" }, "Re: Gear kit"],
    [{ Precedence: "bulk" }, "Re: Gear kit"],
    [{}, "Re: Automatic reply: hex 09509"],
    [{}, "Out of office next week, can we reschedule?"],
    [{}, null]
  ])("does not flag %j / %s", (headers, subject) => {
    expect(isGmailAutoReply({ headers, subject })).toBe(false);
  });

  it("maps an inbound auto-reply to messageKind auto and leaves outbound alone", () => {
    const inbound = mapGmailRecord(
      buildGmailMessageRecord(
        buildInput({
          From: "Volunteer <volunteer@example.org>",
          To: alias,
          Subject: "Automatic reply: New Projects Near You",
          "auto-submitted": "auto-generated"
        })
      )
    );
    const outbound = mapGmailRecord(
      buildGmailMessageRecord(
        buildInput({
          From: alias,
          To: "volunteer@example.org",
          Subject: "Automatic reply: New Projects Near You",
          "Auto-Submitted": "auto-replied"
        })
      )
    );

    expect(
      inbound.outcome === "command" && inbound.command.kind === "canonical_event"
        ? inbound.command.input.communicationClassification?.messageKind
        : null
    ).toBe("auto");
    expect(
      outbound.outcome === "command" &&
        outbound.command.kind === "canonical_event"
        ? outbound.command.input.communicationClassification?.messageKind
        : null
    ).toBe("one_to_one");
  });
});
