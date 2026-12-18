import { describe, expect, it } from "vitest";

import { renderBroadcastSentCopy } from "../src/broadcast-sent-copy.js";

const baseInput = {
  run: {
    launchType: "normal_email" as const,
    kind: "project" as const,
    preheader: null,
    subjectTemplate: "December notes for {{firstName}}",
    subjectTemplateB: "B: {{projectName}} wrap-up",
    bodyHtmlTemplate: "<p>Hi {{firstName}}, thanks for your PNW surveys.</p>",
    bodyTextTemplate: "Hi {{firstName}}, thanks for your PNW surveys.",
    fromEmail: "pnwbio@example.org",
  },
  snapshot: {
    subjectVariant: "a" as const,
    frozenFirstName: "Julie",
    frozenProjectName: "PNW Biodiversity",
    frozenAliasEmail: "pnwbio@example.org",
  },
  projectAlias: "PNW Biodiversity",
  signature: null,
  footerAddress: null,
  senderDisplayName: null,
  listName: null,
};

describe("renderBroadcastSentCopy", () => {
  it("fills merge tags from the contact's frozen snapshot", () => {
    const copy = renderBroadcastSentCopy(baseInput);

    expect(copy.subject).toBe("December notes for Julie");
    expect(copy.html).toContain("Hi Julie, thanks for your PNW surveys.");
    expect(copy.text).toContain("Hi Julie, thanks for your PNW surveys.");
  });

  it("uses the subject of the A/B variant the contact got", () => {
    const copy = renderBroadcastSentCopy({
      ...baseInput,
      snapshot: { ...baseInput.snapshot, subjectVariant: "b" },
    });

    expect(copy.subject).toBe("B: PNW Biodiversity wrap-up");
  });

  it("never carries a working unsubscribe link", () => {
    const copy = renderBroadcastSentCopy(baseInput);

    expect(copy.html).not.toMatch(/\/u\//u);
    expect(copy.text).not.toMatch(/\/u\//u);
    expect(copy.html).toMatch(/href="#"/u);
  });

  it("returns plain text only when the run had no HTML body", () => {
    const copy = renderBroadcastSentCopy({
      ...baseInput,
      run: { ...baseInput.run, bodyHtmlTemplate: null },
    });

    expect(copy.html).toBeNull();
    expect(copy.text).toContain("Hi Julie");
  });
});
