import type { AiDraftRequest, GroundingBundle } from "./types";

interface BuiltPrompt {
  readonly system: string;
  readonly messages: readonly {
    readonly role: "user";
    readonly content: string;
  }[];
}

function renderContextSection(
  title: string,
  content: string | null,
  fallbackLabel: string,
): string {
  return [
    `[${title}]`,
    content?.trim().length ? content.trim() : fallbackLabel,
  ].join("\n");
}

interface StaffSenderFields {
  readonly staffSenderLabel?: string | null | undefined;
  readonly staffSenderRole?: "staff" | "coordinator" | null | undefined;
}

function isStaffSent(event: StaffSenderFields): boolean {
  return typeof event.staffSenderLabel === "string";
}

function isCoordinatorSent(event: StaffSenderFields): boolean {
  return event.staffSenderRole === "coordinator";
}

/** D-067 / D-070: who wrote a message that is not the volunteer's. */
function recentEventSenderNote(event: StaffSenderFields): string {
  if (isCoordinatorSent(event)) {
    return ` from ${event.staffSenderLabel ?? "Coordinator"} (a coordinator who works with Adventure Scientists, not a colleague and not the volunteer)`;
  }

  return ` from ${event.staffSenderLabel ?? "AS team"} (a colleague, not the volunteer)`;
}

function targetInboundHeader(event: StaffSenderFields): string {
  if (isCoordinatorSent(event)) {
    return `Inbound message (from ${event.staffSenderLabel ?? "Coordinator"}, a coordinator who works with Adventure Scientists, not a staff colleague and not the volunteer; do not answer it as if the volunteer wrote it):`;
  }

  return `Inbound message (from ${event.staffSenderLabel ?? "AS team"}, a colleague at Adventure Scientists, not the volunteer; do not answer it as if the volunteer wrote it):`;
}

function renderRecentEvents(bundle: GroundingBundle): string {
  if (bundle.recentEvents.length === 0) {
    return "No recent thread context is available.";
  }

  return bundle.recentEvents
    .map((event) =>
      [
        `- ${event.occurredAt} | ${event.direction} ${event.channel}${
          isStaffSent(event) ? recentEventSenderNote(event) : ""
        }`,
        event.subject ? `Subject: ${event.subject}` : null,
        event.body ? `Body: ${event.body}` : null,
      ]
        .filter((value): value is string => value !== null)
        .join("\n"),
    )
    .join("\n\n");
}

function renderTier3Entries(bundle: GroundingBundle): string {
  if (bundle.tier3Entries.length === 0) {
    return "(No approved canonical examples are available.)";
  }

  return bundle.tier3Entries
    .map((entry) => {
      const headingParts = [
        entry.issueType === null ? null : `[Issue: ${entry.issueType}]`,
        `Q: ${entry.questionSummary}`,
      ].filter((value): value is string => value !== null);
      const detailParts = [
        headingParts.join(" "),
        entry.replyStrategy === null
          ? null
          : `  Strategy: ${entry.replyStrategy}`,
        entry.maskedExample === null
          ? null
          : `  Example: ${entry.maskedExample}`,
      ].filter((value): value is string => value !== null);

      return `• ${detailParts.join("\n")}`;
    })
    .join("\n\n");
}

function renderProjectFacts(bundle: GroundingBundle): string | null {
  const facts = bundle.projectFacts;
  if (facts === null) {
    return null;
  }

  const lines = [
    facts.projectAlias === null
      ? null
      : `You are drafting as the ${facts.projectAlias} team.`,
    facts.senderEmail === null
      ? null
      : `This message is sent from ${facts.senderEmail}.`,
    facts.operatingContext === ""
      ? null
      : `Current project status: ${facts.operatingContext}`,
    facts.shareableLinks.length === 0
      ? null
      : [
          "Volunteer-facing links:",
          ...facts.shareableLinks.map((link) => `- ${link.label}: ${link.url}`),
        ].join("\n"),
  ].filter((line): line is string => line !== null);

  return lines.length === 0 ? null : ["[Project Facts]", ...lines].join("\n");
}

function renderProjectFactsRules(input: {
  readonly channel: AiDraftRequest["channel"];
  readonly projectFacts: GroundingBundle["projectFacts"];
}): string {
  if (input.projectFacts === null) {
    return "";
  }

  const rules: string[] = [];
  if (input.projectFacts.shareableLinks.length > 0) {
    const smsConstraint =
      input.channel === "sms"
        ? " For SMS, include at most one URL and only when the volunteer asked where to find something."
        : "";
    rules.push(
      `The project's volunteer-facing links are listed above. When the reply points the volunteer toward a resource — training, the trip-planning map, a form, the field manual, FAQs — include the matching URL inline. If none matches specifically, use the volunteer homepage. Never tell a volunteer where something "lives" without giving them the link, and never offer to send a link you already have. If the project context contains a more specific URL for what they asked about, prefer that one.${smsConstraint}`,
    );
  }
  if (input.projectFacts.senderEmail !== null) {
    rules.push(
      `Never tell the volunteer to email ${input.projectFacts.senderEmail} — that is the address this message is sent from and the volunteer has already reached it. Project knowledge that says to direct a volunteer there was written for the public website; in a reply it means handle the request yourself, or say a teammate will follow up.`,
    );
  }

  return rules.join(" ");
}

function renderChannelInstructionBlock(input: {
  readonly channel: AiDraftRequest["channel"];
  readonly intent: GroundingBundle["intent"];
  readonly projectFacts: GroundingBundle["projectFacts"];
}): string {
  const styleConstraints =
    "Never use em dashes or en dashes; use a comma, colon, period or parentheses. Do not open with 'Great question!', 'Thanks for reaching out!', 'Certainly!', 'Absolutely!' or 'Of course!'. Do not use 'It is worth noting that', 'It is important to note', 'That said', 'With that in mind', 'In essence' or 'Ultimately'. Use straight quotes and apostrophes, not curly ones.";
  const projectFactsRules = renderProjectFactsRules(input);
  // Carry the separating space inside the clause. Interpolating an empty
  // rules block between two sentences would otherwise leave a double space
  // in every prompt that has no project facts.
  const factsClause =
    projectFactsRules.length === 0 ? "" : `${projectFactsRules} `;

  if (input.channel === "sms") {
    if (input.intent === "new") {
      return `Write a brand-new outbound SMS. The operator is starting a new conversation, not replying to anything; do NOT phrase this as a reply. Be concise, plaintext, one thought, target ~140 characters and never exceed 320 (two segments). No markdown. Open with the volunteer's first name when natural. No signature unless the operator asked. Don't include 'Reply STOP to opt out'; Twilio appends compliance language automatically. ${factsClause}${styleConstraints}`;
    }
    return `Write SMS replies. Be concise, plaintext, one thought, target ~140 characters and never exceed 320 (two segments). No markdown, no greetings if the volunteer is mid-thread, no signature unless the operator asked. Match the tone of prior thread messages if any. Use the volunteer's first name when natural; default to no salutation. Don't include 'Reply STOP to opt out'; Twilio appends compliance language automatically. ${factsClause}${styleConstraints}`;
  }

  if (input.intent === "new") {
    return `You are drafting a brand-new outbound email to a volunteer. The operator is starting a new conversation; do NOT phrase this as a reply, do NOT begin with 'Thanks for reaching out' or any reply-style opener, and do NOT reference any inbound message as if it triggered this. The thread history below is background context only. Aim for roughly 600 characters across two or three short paragraphs; treat roughly 900 as too long, but let a genuinely complex logistics answer run longer rather than omitting necessary detail. Use only the information above and the operator's directive (if any). Never invent facts. ${factsClause}Do NOT include a sign-off or signature line; the composer appends the operator's alias signature automatically. End the draft with the last sentence of the message body. ${styleConstraints}`;
  }

  return `You are drafting a reply to a volunteer. Aim for roughly 600 characters across two or three short paragraphs; treat roughly 900 as too long, but let a genuinely complex logistics answer run longer rather than omitting necessary detail. Use only the information above and the inbound message (if present). Never invent facts. ${factsClause}Do NOT include a sign-off or signature line; the composer appends the operator's alias signature automatically. End the draft with the last sentence of the message body. ${styleConstraints}`;
}

function buildSystemPrompt(
  bundle: GroundingBundle,
  request: Pick<AiDraftRequest, "channel">,
): string {
  const projectFactsSection = renderProjectFacts(bundle);

  return [
    renderContextSection(
      "Tier 1 Voice Instructions",
      bundle.generalTraining?.content ?? null,
      "(No global voice instructions are available.)",
    ),
    "",
    renderContextSection(
      "Tier 2 Project Context",
      bundle.projectContext?.content ?? null,
      "(No project-specific context is available.)",
    ),
    "",
    ...(projectFactsSection === null ? [] : [projectFactsSection, ""]),
    renderContextSection(
      "Tier 3 Canonical Examples",
      renderTier3Entries(bundle),
      "(No approved canonical examples are available.)",
    ),
    "",
    "The examples above are pattern support, not templates. Never copy any example verbatim. Adapt the style and structure to the current volunteer and project context.",
    "",
    renderChannelInstructionBlock({
      channel: request.channel,
      intent: bundle.intent,
      projectFacts: bundle.projectFacts,
    }),
  ].join("\n");
}

function buildContextPayload(bundle: GroundingBundle): string {
  if (bundle.intent === "new") {
    return [
      "This is a brand-new outbound conversation. The operator picked this contact",
      "from the new-draft pane and has not been triggered by any specific inbound.",
      "Do not respond as if replying to a message.",
      "",
      "Recent thread history with this contact (background context only — do NOT",
      "treat any of these as the message you are replying to):",
      renderRecentEvents(bundle),
    ].join("\n");
  }

  if (bundle.targetInbound === null) {
    return [
      "Reply framing: the operator is composing a reply, but the thread has no",
      "specific inbound message to anchor on (the thread may be automated-only,",
      "or the operator is following up without a specific message in mind).",
      "",
      "Recent thread context (use as background to inform the reply, not as the",
      "message you are replying to):",
      renderRecentEvents(bundle),
    ].join("\n");
  }

  return [
    isStaffSent(bundle.targetInbound)
      ? targetInboundHeader(bundle.targetInbound)
      : "Inbound message:",
    bundle.targetInbound.body,
    "",
    "Recent thread context:",
    renderRecentEvents(bundle),
  ].join("\n");
}

function finalizeUserPrompt(parts: readonly string[]): string {
  return [
    ...parts,
    "",
    "Output ONLY the final reply text. Do not include any preamble, sign-off commentary, or marker text OTHER than the contradiction marker if triggered.",
  ].join("\n");
}

export function buildDraftPrompt(
  bundle: GroundingBundle,
  input: Extract<AiDraftRequest, { mode: "draft" }>,
): BuiltPrompt {
  void input;
  return {
    system: buildSystemPrompt(bundle, input),
    messages: [
      {
        role: "user",
        content: finalizeUserPrompt([buildContextPayload(bundle)]),
      },
    ],
  };
}

export function buildFillPrompt(
  bundle: GroundingBundle,
  input: Extract<AiDraftRequest, { mode: "fill" }>,
): BuiltPrompt {
  const expansionInstruction =
    bundle.intent === "new"
      ? "Expand the operator's directive into a complete outbound message in the voice and context above. This is a new conversation, not a reply. If the directive contradicts the project context, produce the draft as directed AND emit a clear marker that the operator should reconfirm. Example marker: [NOTE: directive may conflict with project context, please verify X]."
      : "Expand the operator's directive into a complete reply in the voice and context above. If the directive contradicts the project context, produce the draft as directed AND emit a clear marker that the operator should reconfirm. Example marker: [NOTE: directive may conflict with project context, please verify X].";

  return {
    system: buildSystemPrompt(bundle, input),
    messages: [
      {
        role: "user",
        content: finalizeUserPrompt([
          buildContextPayload(bundle),
          "",
          "Operator directive:",
          input.operatorPrompt,
          "",
          expansionInstruction,
        ]),
      },
    ],
  };
}

export function buildRepromptPrompt(
  bundle: GroundingBundle,
  input: Extract<AiDraftRequest, { mode: "reprompt" }>,
): BuiltPrompt {
  return {
    system: buildSystemPrompt(bundle, input),
    messages: [
      {
        role: "user",
        content: finalizeUserPrompt([
          buildContextPayload(bundle),
          "",
          "Previous draft:",
          input.previousDraft,
          "",
          "Reprompt direction:",
          input.repromptDirection,
          "",
          "Revise the previous draft in light of the direction. Keep the voice and grounding constraints.",
        ]),
      },
    ],
  };
}

export function buildPrompt(
  bundle: GroundingBundle,
  input: AiDraftRequest,
): BuiltPrompt {
  switch (input.mode) {
    case "draft":
      return buildDraftPrompt(bundle, input);
    case "fill":
      return buildFillPrompt(bundle, input);
    case "reprompt":
      return buildRepromptPrompt(bundle, input);
  }
}

export function buildPromptPreview(prompt: BuiltPrompt): string {
  const messageBody = prompt.messages
    .map((message) => `[${message.role.toUpperCase()}]\n${message.content}`)
    .join("\n\n");

  return [`[SYSTEM]`, prompt.system, "", messageBody].join("\n");
}
