import { describe, expect, it } from "vitest";

import { classifyPostmarkMessageOrigin } from "../src/postmark-message-origin.js";

const SEND_ID = "6f1c2f4e-8a0b-4c7d-9e2f-1a2b3c4d5e6f";
const TEMPLATE_ID = "0b9e8d7c-6a5b-4c3d-8e1f-0a1b2c3d4e5f";

describe("classifyPostmarkMessageOrigin", () => {
  it("reads a broadcast from its audience snapshot id", () => {
    expect(
      classifyPostmarkMessageOrigin({
        campaignRunId: "run-1",
        audienceSnapshotId: "snapshot-1",
      }),
    ).toEqual({ kind: "broadcast", audienceSnapshotId: "snapshot-1" });
  });

  it("reads the newsletter welcome email from its category", () => {
    expect(
      classifyPostmarkMessageOrigin({ category: "newsletter_welcome" }),
    ).toEqual({ kind: "newsletter_welcome" });
  });

  it("reads an automated email from its send and template ids", () => {
    expect(
      classifyPostmarkMessageOrigin({
        templateId: TEMPLATE_ID,
        sendId: SEND_ID.toUpperCase(),
        expeditionMemberId: "a0B000000000001",
      }),
    ).toEqual({ kind: "automated_email", sendId: SEND_ID });
  });

  it("prefers the audience snapshot when a broadcast also carries other keys", () => {
    expect(
      classifyPostmarkMessageOrigin({
        audienceSnapshotId: "snapshot-1",
        templateId: TEMPLATE_ID,
        sendId: SEND_ID,
      }).kind,
    ).toBe("broadcast");
  });

  it.each([
    ["no metadata", null],
    ["empty metadata", {}],
    ["a send id that is not a uuid", { templateId: TEMPLATE_ID, sendId: "42" }],
    ["a send id without a template id", { sendId: SEND_ID }],
    ["a non-string send id", { templateId: TEMPLATE_ID, sendId: 42 }],
  ])("returns unknown for %s", (_label, metadata) => {
    expect(classifyPostmarkMessageOrigin(metadata)).toEqual({
      kind: "unknown",
    });
  });
});
