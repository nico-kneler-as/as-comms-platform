import type {
  ExternalEmailDeliveryStatus,
  ExternalEmailSendRecord,
  PostmarkWebhookEvent,
  SuppressionReason,
} from "@as-comms/contracts";

/**
 * Postmark webhook events for emails another system (Endurance) sent through
 * Houston's send API (PRD #784, module 4). The webhook route applies them as
 * they arrive; the replay command applies dead-lettered ones the same way.
 */

/** The parts of a Postmark webhook event this needs. */
export interface ExternalSendWebhookEvent {
  readonly externalSendId: string;
  readonly recordType: string;
  /** Postmark's bounce `Type` (Bounce events only). */
  readonly bounceType: string | null;
  /** Postmark's `Inactive` flag: it deactivated the address. */
  readonly inactive: boolean;
  readonly recipient: string;
  /** MessageID, or a fallback; the suppression list's provider event id. */
  readonly providerRecordId: string;
  readonly occurredAt: Date;
}

/** When the event happened, as Postmark reports it per record type. */
export function postmarkWebhookOccurredAt(event: PostmarkWebhookEvent): string {
  switch (event.RecordType) {
    case "Delivery":
      return event.DeliveredAt;
    case "Bounce":
    case "SpamComplaint":
      return event.BouncedAt;
    case "Open":
    case "Click":
      return event.ReceivedAt;
    case "SubscriptionChange":
      return event.ChangedAt;
  }
}

/** The input for {@link applyExternalSendWebhookEvent} from a parsed event. */
export function toExternalSendWebhookEvent(
  event: PostmarkWebhookEvent,
  externalSendId: string,
): ExternalSendWebhookEvent {
  const occurredAt = postmarkWebhookOccurredAt(event);
  const isBounceRecord =
    event.RecordType === "Bounce" || event.RecordType === "SpamComplaint";
  return {
    externalSendId,
    recordType: event.RecordType,
    bounceType: isBounceRecord ? event.Type : null,
    inactive: isBounceRecord ? event.Inactive : false,
    recipient: event.Recipient,
    providerRecordId:
      event.MessageID ?? `${event.Recipient}:${event.RecordType}:${occurredAt}`,
    occurredAt: new Date(occurredAt),
  };
}

export interface ExternalSendWebhookPorts {
  readonly sends: {
    findById(id: string): Promise<ExternalEmailSendRecord | null>;
    recordDelivery(
      id: string,
      status: ExternalEmailDeliveryStatus,
      eventAt: Date,
      at: Date,
    ): Promise<boolean>;
  };
  readonly suppressionList: {
    upsertFromBounce(
      email: string,
      reason: SuppressionReason,
      providerEventId: string,
      eventAt: Date,
    ): Promise<void>;
  };
  readonly now: () => Date;
}

export type ExternalSendWebhookResult =
  /** No send with that id: the caller dead-letters the event as before. */
  | { readonly handled: false }
  | {
      readonly handled: true;
      readonly send: ExternalEmailSendRecord;
      readonly deliveryStatus: ExternalEmailDeliveryStatus | null;
      readonly suppressed: SuppressionReason | null;
    };

/**
 * Postmark reports these as Bounce records, but the message was delivered
 * (an out-of-office reply, a subscribe request), so they must not count as one.
 */
const DELIVERED_BOUNCE_TYPES = new Set([
  "AutoResponder",
  "Subscribe",
  "Unsubscribe",
  "AddressChange",
  "ChallengeVerification",
  "OpenRelayTest",
]);

export function isDeliveredPostmarkBounceType(type: string | null): boolean {
  return type !== null && DELIVERED_BOUNCE_TYPES.has(type);
}

/**
 * What puts an address on Houston's suppression list: a spam complaint, or a
 * bounce where Postmark itself deactivated the address (hard bounce, bad
 * address). Soft bounces, Gmail rate limits and DNS or transient errors are
 * temporary, so the address stays sendable.
 */
export function postmarkSuppressionReason(input: {
  readonly recordType: string;
  readonly inactive: boolean;
}): SuppressionReason | null {
  if (input.recordType === "SpamComplaint") {
    return "complaint";
  }
  if (input.recordType !== "Bounce") {
    return null;
  }
  return input.inactive ? "hard_bounce" : null;
}

/** The delivery status an event reports; null leaves the send as it is. */
export function externalDeliveryStatusFor(input: {
  readonly recordType: string;
  readonly bounceType: string | null;
  readonly inactive: boolean;
}): ExternalEmailDeliveryStatus | null {
  switch (input.recordType) {
    case "Delivery":
      return "delivered";
    case "SpamComplaint":
      return "complained";
    case "Bounce":
      if (isDeliveredPostmarkBounceType(input.bounceType)) {
        return "delivered";
      }
      // A soft bounce may still be delivered on Postmark's retry.
      return input.inactive ? "bounced" : null;
    default:
      return null;
  }
}

export async function applyExternalSendWebhookEvent(
  ports: ExternalSendWebhookPorts,
  event: ExternalSendWebhookEvent,
): Promise<ExternalSendWebhookResult> {
  const send = await ports.sends.findById(event.externalSendId);
  if (send === null) {
    return { handled: false };
  }

  const suppressed = isDeliveredPostmarkBounceType(event.bounceType)
    ? null
    : postmarkSuppressionReason(event);
  if (suppressed !== null) {
    await ports.suppressionList.upsertFromBounce(
      event.recipient,
      suppressed,
      event.providerRecordId,
      event.occurredAt,
    );
  }

  const deliveryStatus = externalDeliveryStatusFor(event);
  if (deliveryStatus !== null) {
    await ports.sends.recordDelivery(
      send.id,
      deliveryStatus,
      event.occurredAt,
      ports.now(),
    );
  }

  return { handled: true, send, deliveryStatus, suppressed };
}
