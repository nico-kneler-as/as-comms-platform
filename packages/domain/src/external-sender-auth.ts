import { createHash, randomBytes } from "node:crypto";

import type {
  ExternalSenderProjectRecord,
  ExternalSenderRecord,
} from "@as-comms/contracts";

/**
 * Who may call the send API for external systems, and what they may send
 * (PRD #784 step 2).
 *
 * A caller is identified by its bearer key alone; the request body never
 * claims an identity. Only a SHA-256 hash of each key is stored, and the
 * lookup is by that hash, so a wrong key reveals nothing about a right one.
 */

const KEY_PREFIX = "hxs_";

/** A new bearer key. Shown once by the ops script, never stored. */
export function generateExternalSenderKey(): string {
  return `${KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function hashExternalSenderKey(key: string): string {
  return createHash("sha256").update(key.trim(), "utf8").digest("hex");
}

/** The token from an `Authorization: Bearer <key>` header, or null. */
export function readBearerToken(header: string | null): string | null {
  if (header === null) {
    return null;
  }
  const match = /^Bearer\s+(\S+)\s*$/iu.exec(header.trim());
  return match?.[1] ?? null;
}

export interface ExternalSenderAuthPorts {
  findSenderByKeyHash(keyHash: string): Promise<ExternalSenderRecord | null>;
}

export async function authenticateExternalSender(
  ports: ExternalSenderAuthPorts,
  authorizationHeader: string | null,
): Promise<ExternalSenderRecord | null> {
  const token = readBearerToken(authorizationHeader);
  if (!token?.startsWith(KEY_PREFIX)) {
    return null;
  }
  return ports.findSenderByKeyHash(hashExternalSenderKey(token));
}

export type ExternalSenderAuthorization =
  | {
      readonly ok: true;
      readonly registration: ExternalSenderProjectRecord;
    }
  | {
      readonly ok: false;
      readonly reason: "sender_not_allowed" | "recipient_not_allowed";
    };

function normalize(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Checks a send against the caller's registry: the project must be one the
 * caller may send for, the From and Reply-To addresses must be allowed for
 * it, and a caller with a recipient allowlist (every staging caller) may only
 * send to those addresses.
 */
export function authorizeExternalSend(input: {
  readonly sender: ExternalSenderRecord;
  readonly registration: ExternalSenderProjectRecord | null;
  readonly fromAddress: string;
  readonly replyTo: string | null;
  readonly recipientEmail: string;
}): ExternalSenderAuthorization {
  const registration = input.registration;
  if (registration?.senderId !== input.sender.id) {
    return { ok: false, reason: "sender_not_allowed" };
  }
  const allowedFrom = new Set(registration.allowedFrom.map(normalize));
  if (!allowedFrom.has(normalize(input.fromAddress))) {
    return { ok: false, reason: "sender_not_allowed" };
  }
  if (input.replyTo !== null) {
    const allowedReplyTo = new Set(registration.allowedReplyTo.map(normalize));
    if (!allowedReplyTo.has(normalize(input.replyTo))) {
      return { ok: false, reason: "sender_not_allowed" };
    }
  }
  const allowlist = input.sender.recipientAllowlist;
  if (allowlist !== null) {
    const allowed = new Set(allowlist.map(normalize));
    if (!allowed.has(normalize(input.recipientEmail))) {
      return { ok: false, reason: "recipient_not_allowed" };
    }
  }
  return { ok: true, registration };
}
