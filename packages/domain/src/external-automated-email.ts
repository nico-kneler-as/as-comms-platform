import { createHash } from "node:crypto";

import type { CanonicalEventRecord } from "@as-comms/contracts";

import { resolveContactsByEmail } from "./contact-email-resolution.js";
import type { Stage1NormalizationService } from "./normalization.js";
import type { Stage1PersistenceService } from "./persistence.js";

/**
 * Emails another system sends on its own (Endurance, today) through its own
 * Postmark server. Houston never sends them, so it learns about them from
 * Postmark and records each one in the recipient's history.
 *
 * D-063: these are automated sends. They go on the contact's timeline only and
 * never touch the Inbox (no `applyInboxProjection`).
 *
 * The subject, body and "sent by" label are stored in
 * `salesforce_communication_details`, the table that already holds the
 * content of automated messages for the timeline (it is keyed by source
 * evidence, not by Salesforce record). Every timeline reader already joins it.
 */

export type ExternalEmailSenderSystem = "endurance";

const SOURCE_LABEL_BY_SENDER: Readonly<
  Record<ExternalEmailSenderSystem, string>
> = {
  endurance: "Endurance",
};

const SNIPPET_MAX_CHARS = 100_000;
const TIMELINE_SUMMARY = "Automated email sent";

export interface ExternalAutomatedEmail {
  readonly senderSystem: ExternalEmailSenderSystem;
  /** The Postmark MessageID: the one key for this email, for any replay. */
  readonly providerMessageId: string;
  readonly recipientEmail: string;
  readonly subject: string | null;
  readonly textBody: string;
  /** ISO timestamp of when Postmark accepted the email. */
  readonly sentAt: string;
  /** The sender's own name for the message (Postmark Tag), e.g. `youre_in`. */
  readonly messageKey: string | null;
}

export type ExternalAutomatedEmailOutcome =
  | "recorded"
  | "already_recorded"
  | "no_contact"
  | "ambiguous_contact";

export interface ExternalAutomatedEmailResult {
  readonly outcome: ExternalAutomatedEmailOutcome;
  readonly contactId: string | null;
}

/** The parts of Postmark's message details this module reads. */
export interface PostmarkOutboundMessageDetailsLike {
  readonly MessageID: string;
  readonly To?: readonly { readonly Email: string }[] | undefined;
  readonly Recipients?: readonly string[] | undefined;
  readonly ReceivedAt: string;
  readonly Subject?: string | null | undefined;
  readonly TextBody?: string | null | undefined;
  readonly HtmlBody?: string | null | undefined;
  readonly Tag?: string | null | undefined;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** A readable plain-text version of an HTML body, for emails sent without one. */
export function plainTextFromHtml(html: string): string {
  return html
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1>/giu, " ")
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/giu, "\n")
    .replace(/<[^>]+>/gu, " ")
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;/giu, "'")
    .replace(/[ \t]+/gu, " ")
    .replace(/ *\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/**
 * Turns Postmark's details for one sent message into the email Houston
 * records. Null when Postmark lists no recipient.
 */
export function externalAutomatedEmailFromPostmarkDetails(
  senderSystem: ExternalEmailSenderSystem,
  details: PostmarkOutboundMessageDetailsLike,
): ExternalAutomatedEmail | null {
  const recipientEmail =
    details.Recipients?.find((email) => email.trim().length > 0) ??
    details.To?.find((recipient) => recipient.Email.trim().length > 0)?.Email ??
    null;
  if (recipientEmail === null) {
    return null;
  }

  const text = details.TextBody?.trim() ?? "";
  const textBody =
    text.length > 0 ? text : plainTextFromHtml(details.HtmlBody ?? "");
  const sentAtMs = Date.parse(details.ReceivedAt);
  const subject = details.Subject?.trim() ?? "";
  const messageKey = details.Tag?.trim() ?? "";

  return {
    senderSystem,
    providerMessageId: details.MessageID,
    recipientEmail: recipientEmail.trim(),
    subject: subject.length > 0 ? subject : null,
    textBody,
    sentAt: Number.isNaN(sentAtMs)
      ? details.ReceivedAt
      : new Date(sentAtMs).toISOString(),
    messageKey: messageKey.length > 0 ? messageKey : null,
  };
}

export async function recordExternalAutomatedEmail(
  deps: {
    readonly persistence: Stage1PersistenceService;
    readonly normalization: Pick<
      Stage1NormalizationService,
      "applyTimelineProjection"
    >;
    readonly now?: () => Date;
  },
  email: ExternalAutomatedEmail,
  options: {
    /** A contact the caller already matched; skips matching by email. */
    readonly contactId?: string;
  } = {},
): Promise<ExternalAutomatedEmailResult> {
  let contactId: string;
  if (options.contactId !== undefined) {
    contactId = options.contactId;
  } else {
    const [resolution] = await resolveContactsByEmail({
      normalizedEmails: [email.recipientEmail],
      repositories: deps.persistence.repositories,
    });
    if (resolution === undefined || resolution.status === "no_contact_match") {
      return { outcome: "no_contact", contactId: null };
    }
    if (
      resolution.status === "ambiguous_match" ||
      resolution.contactId === null
    ) {
      return { outcome: "ambiguous_contact", contactId: null };
    }
    contactId = resolution.contactId;
  }
  const receivedAt = (deps.now?.() ?? new Date()).toISOString();
  const key = `${email.senderSystem}-email:${email.providerMessageId}`;
  const sourceEvidenceId = `source:${key}`;
  const recordType = `${email.senderSystem}_email`;

  const evidence = await deps.persistence.recordSourceEvidence({
    id: sourceEvidenceId,
    provider: "postmark",
    providerRecordType: recordType,
    providerRecordId: email.providerMessageId,
    receivedAt,
    occurredAt: email.sentAt,
    payloadRef: `postmark://${email.senderSystem}/outbound/${email.providerMessageId}`,
    idempotencyKey: `${key}:source`,
    checksum: sha256(
      [email.providerMessageId, email.recipientEmail, email.subject ?? ""].join(
        ":",
      ),
    ),
  });
  if (evidence.outcome === "conflict") {
    throw new Error(
      `external_email_source_evidence_conflict:${evidence.reason}`,
    );
  }

  await deps.persistence.upsertSalesforceCommunicationDetail({
    sourceEvidenceId: evidence.record.id,
    providerRecordId: email.providerMessageId,
    channel: "email",
    messageKind: "auto",
    subject: email.subject,
    snippet: email.textBody.slice(0, SNIPPET_MAX_CHARS),
    sourceLabel: SOURCE_LABEL_BY_SENDER[email.senderSystem],
  });

  const event: CanonicalEventRecord = {
    id: `canonical:${key}`,
    contactId,
    eventType: "automated.email.sent",
    channel: "campaign_email",
    occurredAt: email.sentAt,
    contentFingerprint: null,
    sourceEvidenceId: evidence.record.id,
    idempotencyKey: `${key}:event`,
    provenance: {
      primaryProvider: "postmark",
      primarySourceEvidenceId: evidence.record.id,
      supportingSourceEvidenceIds: [],
      winnerReason: "single_source",
      sourceRecordType: recordType,
      sourceRecordId: email.providerMessageId,
      messageKind: "auto",
      campaignRef: null,
      threadRef: null,
      direction: "outbound",
      notes: JSON.stringify({
        senderSystem: email.senderSystem,
        messageKey: email.messageKey,
      }),
    },
    reviewState: "clear",
  };
  const eventWrite = await deps.persistence.persistCanonicalEvent(event);
  if (eventWrite.outcome === "conflict") {
    throw new Error(`external_email_event_conflict:${eventWrite.reason}`);
  }

  // Timeline only (D-063). Re-applying is harmless, so a replay that finds
  // the event already written still repairs a missing timeline row.
  await deps.normalization.applyTimelineProjection({
    canonicalEvent: eventWrite.record,
    summary: TIMELINE_SUMMARY,
  });

  return {
    outcome:
      eventWrite.outcome === "duplicate" ? "already_recorded" : "recorded",
    contactId: eventWrite.record.contactId,
  };
}

/**
 * The Houston contact an external email is for: the Salesforce Contact id
 * first, when the sender knows it (the address may differ from Houston's
 * primary email), then the recipient's email.
 */
export async function resolveExternalRecipientContact(
  repositories: Stage1PersistenceService["repositories"],
  input: {
    readonly email: string;
    readonly salesforceContactId: string | null;
  },
): Promise<
  | { readonly status: "matched"; readonly contactId: string }
  | { readonly status: "no_contact" }
  | { readonly status: "ambiguous_contact" }
> {
  const salesforceContactId = input.salesforceContactId?.trim() ?? "";
  if (salesforceContactId.length > 0) {
    const contact =
      await repositories.contacts.findBySalesforceContactId(salesforceContactId);
    if (contact !== null) {
      return { status: "matched", contactId: contact.id };
    }
  }

  const [resolution] = await resolveContactsByEmail({
    normalizedEmails: [input.email.trim().toLowerCase()],
    repositories,
  });
  if (resolution === undefined || resolution.status === "no_contact_match") {
    return { status: "no_contact" };
  }
  if (resolution.status === "ambiguous_match" || resolution.contactId === null) {
    return { status: "ambiguous_contact" };
  }
  return { status: "matched", contactId: resolution.contactId };
}
