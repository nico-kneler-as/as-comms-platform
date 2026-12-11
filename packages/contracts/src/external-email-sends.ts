/**
 * The send API for external systems (PRD #784 step 2). Endurance decides when
 * and what to send; Houston sends it through its own Postmark server.
 */

export const externalEmailCategoryValues = [
  "lifecycle",
  "staff_test",
  "ops",
] as const;
export type ExternalEmailCategory =
  (typeof externalEmailCategoryValues)[number];

/**
 * `sending` is the claim taken before Postmark is called. `sent`,
 * `suppressed` and `unknown_outcome` are final. `refused` means nothing was
 * sent; the caller may ask again with the same key.
 */
export const externalEmailSendStatusValues = [
  "sending",
  "sent",
  "suppressed",
  "refused",
  "unknown_outcome",
] as const;
export type ExternalEmailSendStatus =
  (typeof externalEmailSendStatusValues)[number];

export type ExternalEmailContactMatch =
  | "matched"
  | "no_contact"
  | "ambiguous_contact"
  | "not_recorded";

export type ExternalEmailDeliveryStatus = "delivered" | "bounced" | "complained";

export interface ExternalSenderRecord {
  readonly id: string;
  readonly system: "endurance";
  readonly environment: "staging" | "production";
  readonly paused: boolean;
  /** Null: any recipient. A staging caller always has a list. */
  readonly recipientAllowlist: readonly string[] | null;
}

export interface ExternalSenderProjectRecord {
  readonly senderId: string;
  readonly projectKey: string;
  readonly projectId: string;
  readonly allowedFrom: readonly string[];
  readonly allowedReplyTo: readonly string[];
}

export interface ExternalEmailSendRecord {
  readonly id: string;
  readonly senderId: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly projectKey: string;
  readonly projectId: string;
  readonly category: ExternalEmailCategory;
  readonly messageKey: string;
  readonly recipientEmail: string;
  readonly salesforceContactId: string | null;
  readonly contactId: string | null;
  readonly contactMatch: ExternalEmailContactMatch | null;
  readonly status: ExternalEmailSendStatus;
  readonly reason: string | null;
  readonly providerMessageId: string | null;
  readonly submittedAt: string | null;
  readonly deliveryStatus: ExternalEmailDeliveryStatus | null;
  readonly deliveryAt: string | null;
  readonly subject: string;
  readonly textBody: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}
