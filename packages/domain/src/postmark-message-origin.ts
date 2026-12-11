/**
 * Which Houston send a Postmark webhook event belongs to, read from the
 * Metadata Houston attached when it sent the message.
 *
 * - `broadcast`: a broadcast recipient (audience snapshot).
 * - `newsletter_welcome`: the newsletter sign-up welcome email.
 * - `automated_email`: a Salesforce-flow automated email (its send-log row).
 * - `external_send`: an email another system (Endurance) sent through
 *   Houston's send API (its `external_email_sends` row).
 * - `unknown`: none of these; the webhook dead-letters it as before.
 *
 * Only broadcasts have audience snapshots. The other kinds still need their
 * bounces and spam complaints on the suppression list, so one blocked address
 * is blocked for every Houston send.
 */

export type PostmarkMessageOrigin =
  | { readonly kind: "broadcast"; readonly audienceSnapshotId: string }
  | { readonly kind: "newsletter_welcome" }
  | { readonly kind: "automated_email"; readonly sendId: string }
  | { readonly kind: "external_send"; readonly externalSendId: string }
  | { readonly kind: "unknown" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function readString(
  metadata: Readonly<Record<string, unknown>>,
  key: string,
): string {
  const value = metadata[key];
  return typeof value === "string" ? value.trim() : "";
}

export function classifyPostmarkMessageOrigin(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): PostmarkMessageOrigin {
  const fields = metadata ?? {};

  const audienceSnapshotId = readString(fields, "audienceSnapshotId");
  if (audienceSnapshotId.length > 0) {
    return { kind: "broadcast", audienceSnapshotId };
  }

  if (readString(fields, "category") === "newsletter_welcome") {
    return { kind: "newsletter_welcome" };
  }

  // The send API sets externalSendId (Houston's row id); the caller's own
  // metadata keys can't use that name.
  const externalSendId = readString(fields, "externalSendId");
  if (UUID.test(externalSendId)) {
    return { kind: "external_send", externalSendId: externalSendId.toLowerCase() };
  }

  // The automated-email send job sets sendId and templateId (both uuids).
  const sendId = readString(fields, "sendId");
  const templateId = readString(fields, "templateId");
  if (UUID.test(sendId) && UUID.test(templateId)) {
    return { kind: "automated_email", sendId: sendId.toLowerCase() };
  }

  return { kind: "unknown" };
}
