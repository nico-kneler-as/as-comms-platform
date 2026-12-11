import { createHash } from "node:crypto";

import type {
  ExternalEmailCategory,
  ExternalEmailContactMatch,
  ExternalEmailSendRecord,
  ExternalEmailSendStatus,
  ExternalSenderProjectRecord,
  ExternalSenderRecord,
} from "@as-comms/contracts";

import { checkSendSuppression, type SendSuppressionPorts } from "./send-suppression.js";
import { authorizeExternalSend } from "./external-sender-auth.js";

/**
 * The send API for external systems (PRD #784 step 2), as one service with
 * narrow ports so it is tested without HTTP or a database.
 *
 * Order of work for `send`:
 *   registry → claim the key → contact → suppression list → Postmark → timeline.
 *
 * At most once: the key is claimed (`sending`) before Postmark is called.
 * Postmark is called once, never retried. An answer Houston cannot read
 * becomes `unknown_outcome`, which is final: the email is never sent again
 * for that key. A claim left `sending` for 15 minutes becomes
 * `unknown_outcome` the same way.
 *
 * Final answers (`sent`, `suppressed`, `unknown_outcome`) are replayed for
 * the same key. `refused` means nothing was sent, so the same key may try
 * again. The same key with a different body is refused as reused.
 */

export const EXTERNAL_SEND_STALE_CLAIM_MS = 15 * 60 * 1000;

/** Postmark's "inactive recipient": the address is on Postmark's own block list. */
const POSTMARK_INACTIVE_RECIPIENT_ERROR_CODE = 406;

export interface ExternalEmailRequest {
  readonly project: string;
  readonly messageKey: string;
  readonly category: ExternalEmailCategory;
  readonly to: {
    readonly email: string;
    readonly salesforceContactId: string | null;
  };
  readonly from: { readonly name: string; readonly address: string };
  readonly replyTo: string | null;
  readonly subject: string;
  readonly textBody: string;
  readonly htmlBody: string;
  readonly metadata: Readonly<Record<string, string>>;
}

export type ExternalEmailOutcome =
  | {
      readonly status: "sent";
      readonly sendId: string;
      readonly providerMessageId: string;
      readonly submittedAt: string;
    }
  | {
      readonly status: "suppressed";
      readonly sendId: string;
      readonly reason: string;
    }
  | {
      readonly status: "refused";
      readonly sendId: string | null;
      readonly reason: string;
    }
  | { readonly status: "in_progress"; readonly sendId: string }
  | { readonly status: "unknown_outcome"; readonly sendId: string }
  | { readonly status: "idempotency_key_reused"; readonly sendId: string };

/** The parts of a Postmark message this service builds. */
export interface ExternalPostmarkMessage {
  readonly From: string;
  readonly To: string;
  readonly ReplyTo?: string;
  readonly Subject: string;
  readonly Tag: string;
  readonly HtmlBody: string;
  readonly TextBody: string;
  readonly MessageStream: string;
  readonly Metadata: Record<string, string>;
  readonly TrackOpens: false;
  readonly TrackLinks: "None";
}

export type ExternalPostmarkSendOutcome =
  | {
      readonly kind: "accepted";
      readonly messageId: string;
      readonly submittedAt: string;
    }
  | {
      readonly kind: "rejected";
      readonly errorCode: number;
      readonly httpStatus: number;
    }
  | { readonly kind: "unknown"; readonly detail: string };

export type ExternalRecipientContact =
  | { readonly status: "matched"; readonly contactId: string }
  | { readonly status: "no_contact" }
  | { readonly status: "ambiguous_contact" };

export interface ExternalEmailSendServicePorts {
  readonly sends: {
    claim(input: {
      readonly senderId: string;
      readonly idempotencyKey: string;
      readonly requestHash: string;
      readonly projectKey: string;
      readonly projectId: string;
      readonly category: ExternalEmailCategory;
      readonly messageKey: string;
      readonly recipientEmail: string;
      readonly salesforceContactId: string | null;
      readonly subject: string;
      readonly textBody: string;
      readonly at: Date;
    }): Promise<
      | { readonly claimed: true; readonly record: ExternalEmailSendRecord }
      | { readonly claimed: false; readonly existing: ExternalEmailSendRecord }
    >;
    findByKey(
      senderId: string,
      idempotencyKey: string,
    ): Promise<ExternalEmailSendRecord | null>;
    reclaimRefused(id: string, at: Date): Promise<ExternalEmailSendRecord | null>;
    markStaleUnknown(
      id: string,
      claimedBefore: Date,
      at: Date,
    ): Promise<ExternalEmailSendRecord | null>;
    finish(
      id: string,
      input: {
        readonly status: Exclude<ExternalEmailSendStatus, "sending">;
        readonly reason: string | null;
        readonly providerMessageId?: string | null;
        readonly submittedAt?: Date | null;
      },
      at: Date,
    ): Promise<ExternalEmailSendRecord | null>;
    setContact(
      id: string,
      input: {
        readonly contactId: string | null;
        readonly contactMatch: ExternalEmailContactMatch;
      },
      at: Date,
    ): Promise<void>;
  };
  readonly registry: {
    findProject(
      senderId: string,
      projectKey: string,
    ): Promise<ExternalSenderProjectRecord | null>;
  };
  /**
   * Only Houston's suppression list (hard bounce, third soft bounce, spam
   * complaint, manual block) stops these emails. There is no unsubscribe:
   * the way out is the sender's "Remove me from the project" (PRD #784,
   * decision 2). A project broadcast unsubscribe stops broadcasts only.
   */
  readonly suppression: SendSuppressionPorts;
  readonly contacts: {
    resolve(input: {
      readonly email: string;
      readonly salesforceContactId: string | null;
    }): Promise<ExternalRecipientContact>;
  };
  readonly postmark: {
    sendOnce(message: ExternalPostmarkMessage): Promise<ExternalPostmarkSendOutcome>;
  };
  readonly timeline: {
    record(input: {
      readonly senderSystem: ExternalSenderRecord["system"];
      readonly contactId: string;
      readonly providerMessageId: string;
      readonly recipientEmail: string;
      readonly subject: string;
      readonly textBody: string;
      readonly sentAt: string;
      readonly messageKey: string;
    }): Promise<void>;
  };
  readonly messageStream: string;
  readonly now: () => Date;
  /** Structured log line. Never given an address or a body. */
  readonly log: (event: Readonly<Record<string, string | number | null>>) => void;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

/** A stable hash of everything that decides what is sent. */
export function hashExternalEmailRequest(request: ExternalEmailRequest): string {
  const metadata = Object.keys(request.metadata)
    .sort()
    .map((key) => [key, request.metadata[key]]);
  const canonical = JSON.stringify([
    request.project,
    request.messageKey,
    request.category,
    normalizeEmail(request.to.email),
    request.to.salesforceContactId,
    request.from.name,
    normalizeEmail(request.from.address),
    request.replyTo === null ? null : normalizeEmail(request.replyTo),
    request.subject,
    request.textBody,
    request.htmlBody,
    metadata,
  ]);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** The answer a stored row gives (used for replays and lookups). */
export function externalEmailOutcomeFromRecord(
  record: ExternalEmailSendRecord,
): ExternalEmailOutcome {
  switch (record.status) {
    case "sent":
      return {
        status: "sent",
        sendId: record.id,
        providerMessageId: record.providerMessageId ?? "",
        submittedAt: record.submittedAt ?? record.updatedAt,
      };
    case "suppressed":
      return {
        status: "suppressed",
        sendId: record.id,
        reason: record.reason ?? "manual",
      };
    case "refused":
      return {
        status: "refused",
        sendId: record.id,
        reason: record.reason ?? "refused",
      };
    case "unknown_outcome":
      return { status: "unknown_outcome", sendId: record.id };
    case "sending":
      return { status: "in_progress", sendId: record.id };
  }
}

function formatFrom(from: ExternalEmailRequest["from"]): string {
  const name = from.name.replace(/["\\\r\n]/gu, "").trim();
  return name.length === 0 ? from.address.trim() : `"${name}" <${from.address.trim()}>`;
}

export interface ExternalEmailSendService {
  send(
    sender: ExternalSenderRecord,
    idempotencyKey: string,
    request: ExternalEmailRequest,
  ): Promise<ExternalEmailOutcome>;
  lookup(
    sender: ExternalSenderRecord,
    idempotencyKey: string,
  ): Promise<{
    readonly outcome: ExternalEmailOutcome;
    readonly record: ExternalEmailSendRecord;
  } | null>;
}

export function createExternalEmailSendService(
  ports: ExternalEmailSendServicePorts,
): ExternalEmailSendService {
  /** A `sending` row past the stale limit becomes `unknown_outcome`. */
  async function settleIfStale(
    record: ExternalEmailSendRecord,
  ): Promise<ExternalEmailSendRecord> {
    if (record.status !== "sending") {
      return record;
    }
    const now = ports.now();
    const claimedBefore = new Date(now.getTime() - EXTERNAL_SEND_STALE_CLAIM_MS);
    if (new Date(record.updatedAt).getTime() >= claimedBefore.getTime()) {
      return record;
    }
    const settled = await ports.sends.markStaleUnknown(record.id, claimedBefore, now);
    if (settled === null) {
      return (await ports.sends.findByKey(record.senderId, record.idempotencyKey)) ?? record;
    }
    ports.log({
      event: "external_email_send.unknown_outcome",
      sendId: settled.id,
      senderId: settled.senderId,
      detail: "stale_claim",
    });
    return settled;
  }

  async function finish(
    record: ExternalEmailSendRecord,
    input: Parameters<ExternalEmailSendServicePorts["sends"]["finish"]>[1],
  ): Promise<ExternalEmailSendRecord> {
    const finished = await ports.sends.finish(record.id, input, ports.now());
    if (finished !== null) {
      return finished;
    }
    // Someone else settled the row first (the stale rule). Report theirs.
    return (await ports.sends.findByKey(record.senderId, record.idempotencyKey)) ?? record;
  }

  async function deliver(
    sender: ExternalSenderRecord,
    record: ExternalEmailSendRecord,
    request: ExternalEmailRequest,
    recipientEmail: string,
    progress: { postmarkCalled: boolean },
  ): Promise<ExternalEmailOutcome> {
    // The contact is recorded on the row and used for the timeline.
    let contactId: string | null = null;
    if (request.category === "lifecycle") {
      const contact = await ports.contacts.resolve({
        email: recipientEmail,
        salesforceContactId: request.to.salesforceContactId,
      });
      contactId = contact.status === "matched" ? contact.contactId : null;
      await ports.sends.setContact(
        record.id,
        { contactId, contactMatch: contact.status },
        ports.now(),
      );
    }

    const suppression = await checkSendSuppression(ports.suppression, {
      email: recipientEmail,
      at: ports.now(),
    });
    if (suppression.suppressed) {
      const finished = await finish(record, {
        status: "suppressed",
        reason: suppression.reason,
      });
      return externalEmailOutcomeFromRecord(finished);
    }

    progress.postmarkCalled = true;
    const result = await ports.postmark.sendOnce({
      From: formatFrom(request.from),
      To: recipientEmail,
      ...(request.replyTo === null ? {} : { ReplyTo: request.replyTo.trim() }),
      Subject: request.subject,
      Tag: request.messageKey,
      HtmlBody: request.htmlBody,
      TextBody: request.textBody,
      MessageStream: ports.messageStream,
      Metadata: {
        ...request.metadata,
        externalSendId: record.id,
        externalSender: sender.id,
      },
      TrackOpens: false,
      TrackLinks: "None",
    });

    if (result.kind === "unknown") {
      const finished = await finish(record, {
        status: "unknown_outcome",
        reason: `postmark_${result.detail}`,
      });
      ports.log({
        event: "external_email_send.unknown_outcome",
        sendId: record.id,
        senderId: sender.id,
        detail: result.detail,
      });
      return externalEmailOutcomeFromRecord(finished);
    }

    if (result.kind === "rejected") {
      const finished =
        result.errorCode === POSTMARK_INACTIVE_RECIPIENT_ERROR_CODE
          ? await finish(record, {
              status: "suppressed",
              reason: "inactive_recipient",
            })
          : await finish(record, {
              status: "refused",
              reason: `postmark_${String(result.errorCode)}`,
            });
      return externalEmailOutcomeFromRecord(finished);
    }

    const finished = await finish(record, {
      status: "sent",
      reason: null,
      providerMessageId: result.messageId,
      submittedAt: new Date(result.submittedAt),
    });

    // The email is out. A failure from here on is logged, never a resend.
    if (request.category === "lifecycle" && contactId !== null) {
      try {
        await ports.timeline.record({
          senderSystem: sender.system,
          contactId,
          providerMessageId: result.messageId,
          recipientEmail,
          subject: request.subject,
          textBody: request.textBody,
          sentAt: result.submittedAt,
          messageKey: request.messageKey,
        });
      } catch (error) {
        ports.log({
          event: "external_email_send.timeline_failed",
          sendId: record.id,
          errorName: error instanceof Error ? error.name : "unknown",
        });
        await ports.sends
          .setContact(
            record.id,
            { contactId, contactMatch: "not_recorded" },
            ports.now(),
          )
          .catch(() => undefined);
      }
    }

    return externalEmailOutcomeFromRecord(finished);
  }

  return {
    async send(sender, idempotencyKey, request) {
      const recipientEmail = normalizeEmail(request.to.email);
      if (!EMAIL_PATTERN.test(recipientEmail)) {
        return { status: "refused", sendId: null, reason: "invalid_recipient" };
      }

      const registration = await ports.registry.findProject(
        sender.id,
        request.project,
      );
      const authorization = authorizeExternalSend({
        sender,
        registration,
        fromAddress: request.from.address,
        replyTo: request.replyTo,
        recipientEmail,
      });
      if (!authorization.ok) {
        return { status: "refused", sendId: null, reason: authorization.reason };
      }

      const requestHash = hashExternalEmailRequest(request);
      const claim = await ports.sends.claim({
        senderId: sender.id,
        idempotencyKey,
        requestHash,
        projectKey: request.project,
        projectId: authorization.registration.projectId,
        category: request.category,
        messageKey: request.messageKey,
        recipientEmail,
        salesforceContactId: request.to.salesforceContactId,
        subject: request.subject,
        textBody: request.textBody,
        at: ports.now(),
      });

      let record: ExternalEmailSendRecord;
      if (claim.claimed) {
        record = claim.record;
      } else {
        const existing = claim.existing;
        if (existing.requestHash !== requestHash) {
          return { status: "idempotency_key_reused", sendId: existing.id };
        }
        if (existing.status !== "refused") {
          return externalEmailOutcomeFromRecord(await settleIfStale(existing));
        }
        const reclaimed = await ports.sends.reclaimRefused(existing.id, ports.now());
        if (reclaimed === null) {
          // Another call took it back first.
          const current =
            (await ports.sends.findByKey(sender.id, idempotencyKey)) ?? existing;
          return externalEmailOutcomeFromRecord(await settleIfStale(current));
        }
        record = reclaimed;
      }

      const progress = { postmarkCalled: false };
      try {
        return await deliver(sender, record, request, recipientEmail, progress);
      } catch (error) {
        ports.log({
          event: "external_email_send.failed",
          sendId: record.id,
          errorName: error instanceof Error ? error.name : "unknown",
          postmarkCalled: progress.postmarkCalled ? 1 : 0,
        });
        if (progress.postmarkCalled) {
          // Postmark was reached: the row stays `sending` and the stale rule
          // settles it as unknown. Never guess that nothing went out.
          throw error;
        }
        // Postmark was never called, so nothing went out: release the key so
        // the caller can try again with it.
        const released = await ports.sends
          .finish(record.id, { status: "refused", reason: "houston_error" }, ports.now())
          .catch(() => null);
        if (released === null) {
          throw error;
        }
        return externalEmailOutcomeFromRecord(released);
      }
    },

    async lookup(sender, idempotencyKey) {
      const record = await ports.sends.findByKey(sender.id, idempotencyKey);
      if (record === null) {
        return null;
      }
      const settled = await settleIfStale(record);
      return { outcome: externalEmailOutcomeFromRecord(settled), record: settled };
    },
  };
}
