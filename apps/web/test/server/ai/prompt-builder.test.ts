import { describe, expect, it } from "vitest";

import {
  buildDraftPrompt,
  buildFillPrompt,
  buildRepromptPrompt,
} from "../../../src/server/ai/prompt-builder";
import type { GroundingBundle } from "../../../src/server/ai/types";

const baseBundle: GroundingBundle = {
  contact: null,
  generalTraining: {
    id: "ai:global",
    scope: "global",
    scopeKey: null,
    sourceProvider: "notion",
    sourceId: "global",
    sourceUrl: "https://www.notion.so/global",
    title: "General Training",
    content: "Use a warm, direct, field-ready voice.",
    contentHash: "hash:global",
    metadataJson: {},
    sourceLastEditedAt: "2026-04-24T12:00:00.000Z",
    syncedAt: "2026-04-24T12:00:00.000Z",
    createdAt: "2026-04-24T12:00:00.000Z",
    updatedAt: "2026-04-24T12:00:00.000Z",
  },
  projectContext: {
    id: "ai:project:whitebark",
    scope: "project",
    scopeKey: "project:whitebark",
    sourceProvider: "notion",
    sourceId: "whitebark",
    sourceUrl: "https://www.notion.so/whitebark",
    title: "Whitebark Pines",
    content: "Whitebark volunteers should get the latest field kit guidance.",
    contentHash: "hash:whitebark",
    metadataJson: {},
    sourceLastEditedAt: "2026-04-24T12:00:00.000Z",
    syncedAt: "2026-04-24T12:00:00.000Z",
    createdAt: "2026-04-24T12:00:00.000Z",
    updatedAt: "2026-04-24T12:00:00.000Z",
  },
  projectFacts: null,
  tier3Entries: [],
  intent: "reply",
  targetInbound: {
    canonicalEventId: "event:inbound-1",
    occurredAt: "2026-04-24T09:15:00.000Z",
    direction: "inbound",
    channel: "email",
    subject: "Whitebark kit",
    summary: "Whitebark kit",
    body: "Can you send the current field kit list?",
    threadId: "thread:maya",
  },
  recentEvents: [
    {
      canonicalEventId: "event:outbound-1",
      occurredAt: "2026-04-23T08:00:00.000Z",
      direction: "outbound",
      channel: "email",
      subject: "Re: Whitebark kit",
      summary: "Re: Whitebark kit",
      body: "Happy to help with the kit list.",
      threadId: "thread:maya",
    },
  ],
  grounding: [],
};

describe("prompt builder", () => {
  it("renders project facts after tier 2 and before tier 3", () => {
    const prompt = buildDraftPrompt(
      {
        ...baseBundle,
        projectFacts: {
          projectId: "project:whitebark",
          resolvedFromProjectId: "project:whitebark",
          projectName: "Whitebark Pines",
          projectAlias: "Whitebark",
          senderEmail: "whitebark@adventurescientists.org",
          operatingContext: "Field season closes October 1.",
          shareableLinks: [
            {
              label: "Trip-planning map",
              url: "https://adventurescientists.org/whitebark-trip-planning",
            },
          ],
        },
      },
      {
        contactId: "contact:maya",
        projectId: "project:whitebark",
        intent: "reply",
        threadCursor: "event:inbound-1",
        repromptIndex: 0,
        channel: "email",
        mode: "draft",
      },
    );

    expect(prompt.system.indexOf("[Tier 2 Project Context]")).toBeLessThan(
      prompt.system.indexOf("[Project Facts]"),
    );
    expect(prompt.system.indexOf("[Project Facts]")).toBeLessThan(
      prompt.system.indexOf("[Tier 3 Canonical Examples]"),
    );
    expect(prompt.system).toContain("You are drafting as the Whitebark team.");
    expect(prompt.system).toContain(
      "This message is sent from whitebark@adventurescientists.org.",
    );
    expect(prompt.system).toContain("Current project status: Field season closes October 1.");
    expect(prompt.system).toContain(
      "- Trip-planning map: https://adventurescientists.org/whitebark-trip-planning",
    );
  });

  it("omits empty project-fact lines and the whole section when no facts can render", () => {
    const partialPrompt = buildDraftPrompt(
      {
        ...baseBundle,
        projectFacts: {
          projectId: "project:whitebark",
          resolvedFromProjectId: "project:whitebark",
          projectName: "Whitebark Pines",
          projectAlias: null,
          senderEmail: null,
          operatingContext: "",
          shareableLinks: [
            {
              label: "Volunteer homepage",
              url: "https://adventurescientists.org/whitebark",
            },
          ],
        },
      },
      {
        contactId: "contact:maya",
        projectId: "project:whitebark",
        intent: "reply",
        threadCursor: "event:inbound-1",
        repromptIndex: 0,
        channel: "email",
        mode: "draft",
      },
    );
    expect(partialPrompt.system).toContain("Volunteer-facing links:");
    expect(partialPrompt.system).not.toContain("You are drafting as the");
    expect(partialPrompt.system).not.toContain("This message is sent from");
    expect(partialPrompt.system).not.toContain("Current project status:");

    const emptyPrompt = buildDraftPrompt(
      {
        ...baseBundle,
        projectFacts: {
          projectId: "project:whitebark",
          resolvedFromProjectId: "project:whitebark",
          projectName: "Whitebark Pines",
          projectAlias: null,
          senderEmail: null,
          operatingContext: "",
          shareableLinks: [],
        },
      },
      {
        contactId: "contact:maya",
        projectId: "project:whitebark",
        intent: "reply",
        threadCursor: "event:inbound-1",
        repromptIndex: 0,
        channel: "email",
        mode: "draft",
      },
    );
    const noFactsPrompt = buildDraftPrompt(baseBundle, {
      contactId: "contact:maya",
      projectId: null,
      intent: "reply",
      threadCursor: "event:inbound-1",
      repromptIndex: 0,
      channel: "email",
      mode: "draft",
    });
    expect(emptyPrompt.system).not.toContain("[Project Facts]");
    expect(noFactsPrompt.system).not.toContain("[Project Facts]");
  });

  it("adds conditional link and self-referral rules with the real sender address", () => {
    const facts = {
      projectId: "project:whitebark",
      resolvedFromProjectId: "project:whitebark",
      projectName: "Whitebark Pines",
      projectAlias: null,
      senderEmail: "whitebark@adventurescientists.org",
      operatingContext: "",
      shareableLinks: [
        {
          label: "Volunteer homepage",
          url: "https://adventurescientists.org/whitebark",
        },
      ],
    };
    const emailPrompt = buildDraftPrompt(
      { ...baseBundle, projectFacts: facts },
      {
        contactId: "contact:maya",
        projectId: "project:whitebark",
        intent: "reply",
        threadCursor: "event:inbound-1",
        repromptIndex: 0,
        channel: "email",
        mode: "draft",
      },
    );
    const smsPrompt = buildDraftPrompt(
      { ...baseBundle, projectFacts: facts },
      {
        contactId: "contact:maya",
        projectId: "project:whitebark",
        intent: "new",
        threadCursor: null,
        repromptIndex: 0,
        channel: "sms",
        mode: "draft",
      },
    );
    const noRulesPrompt = buildDraftPrompt(baseBundle, {
      contactId: "contact:maya",
      projectId: null,
      intent: "reply",
      threadCursor: "event:inbound-1",
      repromptIndex: 0,
      channel: "email",
      mode: "draft",
    });

    expect(emailPrompt.system).toContain(
      "The project's volunteer-facing links are listed above.",
    );
    expect(emailPrompt.system).toContain(
      "Never tell the volunteer to email whitebark@adventurescientists.org",
    );
    expect(emailPrompt.system).not.toContain("{senderEmail}");
    expect(smsPrompt.system).toContain(
      "For SMS, include at most one URL and only when the volunteer asked where to find something.",
    );
    expect(noRulesPrompt.system).not.toContain(
      "The project's volunteer-facing links are listed above.",
    );
    expect(noRulesPrompt.system).not.toContain("Never tell the volunteer to email");
  });

  it("labels a colleague's email as AS team so the draft never answers them as the volunteer (D-067)", () => {
    const prompt = buildDraftPrompt(
      {
        ...baseBundle,
        targetInbound:
          baseBundle.targetInbound === null
            ? null
            : { ...baseBundle.targetInbound, staffSenderLabel: "AS team · Lila" },
        recentEvents: [
          {
            ...baseBundle.recentEvents[0]!,
            direction: "inbound",
            staffSenderLabel: "AS team · Chrissy",
          },
        ],
      },
      {
        contactId: "contact:maya",
        projectId: "project:whitebark",
        intent: "reply",
        threadCursor: "event:inbound-1",
        repromptIndex: 0,
        channel: "email",
        mode: "draft",
      },
    );
    const content = prompt.messages[0]?.content ?? "";

    expect(content).toContain(
      "Inbound message (from AS team · Lila, a colleague at Adventure Scientists, not the volunteer",
    );
    expect(content).toContain(
      "| inbound email from AS team · Chrissy (a colleague, not the volunteer)",
    );
  });

  it("labels a coordinator's email as from a coordinator, not a colleague or the volunteer (D-070)", () => {
    const prompt = buildDraftPrompt(
      {
        ...baseBundle,
        targetInbound:
          baseBundle.targetInbound === null
            ? null
            : {
                ...baseBundle.targetInbound,
                staffSenderLabel: "Coordinator · Deb",
                staffSenderRole: "coordinator",
              },
        recentEvents: [
          {
            ...baseBundle.recentEvents[0]!,
            direction: "inbound",
            staffSenderLabel: "Coordinator · Deb",
            staffSenderRole: "coordinator",
          },
        ],
      },
      {
        contactId: "contact:maya",
        projectId: "project:whitebark",
        intent: "reply",
        threadCursor: "event:inbound-1",
        repromptIndex: 0,
        channel: "email",
        mode: "draft",
      },
    );
    const content = prompt.messages[0]?.content ?? "";

    expect(content).toContain(
      "Inbound message (from Coordinator · Deb, a coordinator who works with Adventure Scientists, not a staff colleague and not the volunteer",
    );
    expect(content).toContain(
      "| inbound email from Coordinator · Deb (a coordinator who works with Adventure Scientists, not a colleague and not the volunteer)",
    );
    expect(content).not.toContain("a colleague at Adventure Scientists");
  });

  it("builds the draft prompt", () => {
    const prompt = buildDraftPrompt(baseBundle, {
      contactId: "contact:maya",
      projectId: "project:whitebark",
      intent: "reply",
      threadCursor: "event:inbound-1",
      repromptIndex: 0,
      channel: "email",
      mode: "draft",
    });

    expect(prompt).toMatchInlineSnapshot(`
      {
        "messages": [
          {
            "content": "Inbound message:
      Can you send the current field kit list?

      Recent thread context:
      - 2026-04-23T08:00:00.000Z | outbound email
      Subject: Re: Whitebark kit
      Body: Happy to help with the kit list.

      Output ONLY the final reply text. Do not include any preamble, sign-off commentary, or marker text OTHER than the contradiction marker if triggered.",
            "role": "user",
          },
        ],
        "system": "[Tier 1 Voice Instructions]
      Use a warm, direct, field-ready voice.

      [Tier 2 Project Context]
      Whitebark volunteers should get the latest field kit guidance.

      [Tier 3 Canonical Examples]
      (No approved canonical examples are available.)

      The examples above are pattern support, not templates. Never copy any example verbatim. Adapt the style and structure to the current volunteer and project context.

      You are drafting a reply to a volunteer. Aim for roughly 600 characters across two or three short paragraphs; treat roughly 900 as too long, but let a genuinely complex logistics answer run longer rather than omitting necessary detail. Use only the information above and the inbound message (if present). Never invent facts. Do NOT include a sign-off or signature line; the composer appends the operator's alias signature automatically. End the draft with the last sentence of the message body. Never use em dashes or en dashes; use a comma, colon, period or parentheses. Do not open with 'Great question!', 'Thanks for reaching out!', 'Certainly!', 'Absolutely!' or 'Of course!'. Do not use 'It is worth noting that', 'It is important to note', 'That said', 'With that in mind', 'In essence' or 'Ultimately'. Use straight quotes and apostrophes, not curly ones.",
      }
    `);
    expect(prompt.system).toContain("You are drafting a reply to a volunteer.");
    expect(prompt.system).toContain(
      "Use only the information above and the inbound message (if present). Never invent facts.",
    );
  });

  it("builds the fill prompt", () => {
    expect(
      buildFillPrompt(baseBundle, {
        contactId: "contact:maya",
        projectId: "project:whitebark",
        intent: "reply",
        threadCursor: "event:inbound-1",
        repromptIndex: 0,
        channel: "email",
        mode: "fill",
        operatorPrompt: "Tell her the revised field kit will ship tomorrow.",
      }),
    ).toMatchInlineSnapshot(`
      {
        "messages": [
          {
            "content": "Inbound message:
      Can you send the current field kit list?

      Recent thread context:
      - 2026-04-23T08:00:00.000Z | outbound email
      Subject: Re: Whitebark kit
      Body: Happy to help with the kit list.

      Operator directive:
      Tell her the revised field kit will ship tomorrow.

      Expand the operator's directive into a complete reply in the voice and context above. If the directive contradicts the project context, produce the draft as directed AND emit a clear marker that the operator should reconfirm. Example marker: [NOTE: directive may conflict with project context, please verify X].

      Output ONLY the final reply text. Do not include any preamble, sign-off commentary, or marker text OTHER than the contradiction marker if triggered.",
            "role": "user",
          },
        ],
        "system": "[Tier 1 Voice Instructions]
      Use a warm, direct, field-ready voice.

      [Tier 2 Project Context]
      Whitebark volunteers should get the latest field kit guidance.

      [Tier 3 Canonical Examples]
      (No approved canonical examples are available.)

      The examples above are pattern support, not templates. Never copy any example verbatim. Adapt the style and structure to the current volunteer and project context.

      You are drafting a reply to a volunteer. Aim for roughly 600 characters across two or three short paragraphs; treat roughly 900 as too long, but let a genuinely complex logistics answer run longer rather than omitting necessary detail. Use only the information above and the inbound message (if present). Never invent facts. Do NOT include a sign-off or signature line; the composer appends the operator's alias signature automatically. End the draft with the last sentence of the message body. Never use em dashes or en dashes; use a comma, colon, period or parentheses. Do not open with 'Great question!', 'Thanks for reaching out!', 'Certainly!', 'Absolutely!' or 'Of course!'. Do not use 'It is worth noting that', 'It is important to note', 'That said', 'With that in mind', 'In essence' or 'Ultimately'. Use straight quotes and apostrophes, not curly ones.",
      }
    `);
  });

  it("builds the reprompt prompt", () => {
    expect(
      buildRepromptPrompt(baseBundle, {
        contactId: "contact:maya",
        projectId: "project:whitebark",
        intent: "reply",
        threadCursor: "event:inbound-1",
        repromptIndex: 1,
        channel: "email",
        mode: "reprompt",
        previousDraft: "Thanks for checking in.",
        repromptDirection: "Make it warmer and add the ship date.",
      }),
    ).toMatchInlineSnapshot(`
      {
        "messages": [
          {
            "content": "Inbound message:
      Can you send the current field kit list?

      Recent thread context:
      - 2026-04-23T08:00:00.000Z | outbound email
      Subject: Re: Whitebark kit
      Body: Happy to help with the kit list.

      Previous draft:
      Thanks for checking in.

      Reprompt direction:
      Make it warmer and add the ship date.

      Revise the previous draft in light of the direction. Keep the voice and grounding constraints.

      Output ONLY the final reply text. Do not include any preamble, sign-off commentary, or marker text OTHER than the contradiction marker if triggered.",
            "role": "user",
          },
        ],
        "system": "[Tier 1 Voice Instructions]
      Use a warm, direct, field-ready voice.

      [Tier 2 Project Context]
      Whitebark volunteers should get the latest field kit guidance.

      [Tier 3 Canonical Examples]
      (No approved canonical examples are available.)

      The examples above are pattern support, not templates. Never copy any example verbatim. Adapt the style and structure to the current volunteer and project context.

      You are drafting a reply to a volunteer. Aim for roughly 600 characters across two or three short paragraphs; treat roughly 900 as too long, but let a genuinely complex logistics answer run longer rather than omitting necessary detail. Use only the information above and the inbound message (if present). Never invent facts. Do NOT include a sign-off or signature line; the composer appends the operator's alias signature automatically. End the draft with the last sentence of the message body. Never use em dashes or en dashes; use a comma, colon, period or parentheses. Do not open with 'Great question!', 'Thanks for reaching out!', 'Certainly!', 'Absolutely!' or 'Of course!'. Do not use 'It is worth noting that', 'It is important to note', 'That said', 'With that in mind', 'In essence' or 'Ultimately'. Use straight quotes and apostrophes, not curly ones.",
      }
    `);
  });

  it("renders empty sections when tier-1 or tier-2 grounding is missing", () => {
    expect(
      buildDraftPrompt(
        {
          ...baseBundle,
          generalTraining: null,
          projectContext: null,
        },
        {
          contactId: "contact:maya",
          projectId: null,
          intent: "reply",
          threadCursor: null,
          repromptIndex: 0,
          channel: "email",
          mode: "draft",
        },
      ),
    ).toMatchInlineSnapshot(`
      {
        "messages": [
          {
            "content": "Inbound message:
      Can you send the current field kit list?

      Recent thread context:
      - 2026-04-23T08:00:00.000Z | outbound email
      Subject: Re: Whitebark kit
      Body: Happy to help with the kit list.

      Output ONLY the final reply text. Do not include any preamble, sign-off commentary, or marker text OTHER than the contradiction marker if triggered.",
            "role": "user",
          },
        ],
        "system": "[Tier 1 Voice Instructions]
      (No global voice instructions are available.)

      [Tier 2 Project Context]
      (No project-specific context is available.)

      [Tier 3 Canonical Examples]
      (No approved canonical examples are available.)

      The examples above are pattern support, not templates. Never copy any example verbatim. Adapt the style and structure to the current volunteer and project context.

      You are drafting a reply to a volunteer. Aim for roughly 600 characters across two or three short paragraphs; treat roughly 900 as too long, but let a genuinely complex logistics answer run longer rather than omitting necessary detail. Use only the information above and the inbound message (if present). Never invent facts. Do NOT include a sign-off or signature line; the composer appends the operator's alias signature automatically. End the draft with the last sentence of the message body. Never use em dashes or en dashes; use a comma, colon, period or parentheses. Do not open with 'Great question!', 'Thanks for reaching out!', 'Certainly!', 'Absolutely!' or 'Of course!'. Do not use 'It is worth noting that', 'It is important to note', 'That said', 'With that in mind', 'In essence' or 'Ultimately'. Use straight quotes and apostrophes, not curly ones.",
      }
    `);
  });

  it("renders tier-3 examples between project context and the inbound", () => {
    expect(
      buildDraftPrompt(
        {
          ...baseBundle,
          tier3Entries: [
            {
              id: "knowledge:field-kit",
              projectId: "project:whitebark",
              kind: "canonical_reply",
              issueType: "Trip planning",
              volunteerStage: null,
              questionSummary: "Current field kit list",
              replyStrategy:
                "Confirm the latest kit source and invite follow-up.",
              maskedExample:
                "Hi {NAME}, the latest kit list is in the volunteer portal.",
              sourceKind: "hand_authored",
              approvedForAi: true,
              sourceEventId: null,
              metadataJson: {},
              lastReviewedAt: null,
              createdAt: "2026-04-24T12:00:00.000Z",
              updatedAt: "2026-04-24T12:00:00.000Z",
            },
          ],
        },
        {
          contactId: "contact:maya",
          projectId: "project:whitebark",
          intent: "reply",
          threadCursor: "event:inbound-1",
          repromptIndex: 0,
          channel: "email",
          mode: "draft",
        },
      ).system,
    ).toContain(
      "[Tier 3 Canonical Examples]\n• [Issue: Trip planning] Q: Current field kit list\n  Strategy: Confirm the latest kit source and invite follow-up.\n  Example: Hi {NAME}, the latest kit list is in the volunteer portal.",
    );
  });

  it("uses brand-new outbound framing when intent is new", () => {
    const prompt = buildDraftPrompt(
      {
        ...baseBundle,
        intent: "new",
        targetInbound: null,
      },
      {
        contactId: "contact:maya",
        projectId: "project:whitebark",
        intent: "new",
        threadCursor: null,
        repromptIndex: 0,
        channel: "email",
        mode: "draft",
      },
    );

    expect(prompt.system).toContain("brand-new outbound email");
    expect(prompt.messages[0]?.content).toContain(
      "This is a brand-new outbound conversation.",
    );
  });

  it("keeps reply framing when intent is reply but there is no specific inbound", () => {
    const prompt = buildDraftPrompt(
      {
        ...baseBundle,
        intent: "reply",
        targetInbound: null,
      },
      {
        contactId: "contact:maya",
        projectId: "project:whitebark",
        intent: "reply",
        threadCursor: null,
        repromptIndex: 0,
        channel: "email",
        mode: "draft",
      },
    );

    expect(prompt.system).toContain("drafting a reply to a volunteer");
    expect(prompt.messages[0]?.content).toContain(
      "Reply framing: the operator is composing a reply, but the thread has no",
    );
  });

  it("builds the sms system prompt variant", () => {
    const prompt = buildDraftPrompt(baseBundle, {
      contactId: "contact:maya",
      projectId: "project:whitebark",
      intent: "reply",
      threadCursor: "event:inbound-1",
      repromptIndex: 0,
      channel: "sms",
      mode: "draft",
    });

    expect(prompt.system).toContain("Write SMS replies. Be concise, plaintext");
    expect(prompt.system).toContain("target ~140 characters");
    expect(prompt.system).toContain("never exceed 320");
    expect(prompt.system).toContain("Don't include 'Reply STOP to opt out'");
    expect(prompt.system).toContain("Never use em dashes or en dashes");
    expect(prompt.system).toContain("Use straight quotes and apostrophes");
  });

  it("reinforces email concision and style constraints in the final instruction", () => {
    const prompt = buildDraftPrompt(baseBundle, {
      contactId: "contact:maya",
      projectId: "project:whitebark",
      intent: "reply",
      threadCursor: "event:inbound-1",
      repromptIndex: 0,
      channel: "email",
      mode: "draft",
    });

    expect(prompt.system).toContain(
      "Aim for roughly 600 characters across two or three short paragraphs",
    );
    expect(prompt.system).toContain("treat roughly 900 as too long");
    expect(prompt.system).toContain(
      "genuinely complex logistics answer run longer",
    );
    expect(prompt.system).toContain("Never use em dashes or en dashes");
    expect(prompt.system).toContain("Do not open with 'Great question!'");
    expect(prompt.system).toContain("Do not use 'It is worth noting that'");
    expect(prompt.system).toContain("Use straight quotes and apostrophes");
  });
});
