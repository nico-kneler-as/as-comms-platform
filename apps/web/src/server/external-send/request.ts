import { z } from "zod";

import {
  externalEmailCategoryValues,
} from "@as-comms/contracts";
import type { ExternalEmailRequest } from "@as-comms/domain";

/**
 * The body of `POST /api/external/v1/emails` (PRD #784, API contract v1).
 * Sizes are bounded so one call cannot store an unbounded row.
 */

const RESERVED_METADATA_KEYS = new Set(["externalSendId", "externalSender"]);

const shortText = (max: number) => z.string().trim().min(1).max(max);

const metadataSchema = z
  .record(z.string().min(1).max(20), z.string().max(80))
  .default({})
  .refine((value) => Object.keys(value).length <= 8, {
    message: "metadata takes at most 8 keys",
  })
  .refine(
    (value) => Object.keys(value).every((key) => !RESERVED_METADATA_KEYS.has(key)),
    { message: "metadata key is reserved" },
  );

export const externalEmailRequestSchema = z
  .object({
    project: shortText(100),
    messageKey: shortText(100),
    category: z.enum(externalEmailCategoryValues),
    to: z
      .object({
        email: shortText(320),
        salesforceContactId: z.string().trim().min(1).max(18).nullish(),
      })
      .strict(),
    from: z
      .object({
        name: z.string().trim().max(200),
        address: shortText(320),
      })
      .strict(),
    replyTo: z.string().trim().min(1).max(320).nullish(),
    subject: shortText(998),
    textBody: z.string().min(1).max(200_000),
    htmlBody: z.string().min(1).max(500_000),
    metadata: metadataSchema,
  })
  .strict();

export type ExternalEmailRequestParse =
  | { readonly ok: true; readonly request: ExternalEmailRequest }
  | { readonly ok: false; readonly fields: readonly string[] };

/** Parses a body. On failure only the field paths are returned, never values. */
export function parseExternalEmailRequest(body: unknown): ExternalEmailRequestParse {
  const parsed = externalEmailRequestSchema.safeParse(body);
  if (!parsed.success) {
    const fields = [
      ...new Set(parsed.error.issues.map((issue) => issue.path.join(".") || "body")),
    ];
    return { ok: false, fields };
  }
  const value = parsed.data;
  return {
    ok: true,
    request: {
      project: value.project,
      messageKey: value.messageKey,
      category: value.category,
      to: {
        email: value.to.email,
        salesforceContactId: value.to.salesforceContactId ?? null,
      },
      from: { name: value.from.name, address: value.from.address },
      replyTo: value.replyTo ?? null,
      subject: value.subject,
      textBody: value.textBody,
      htmlBody: value.htmlBody,
      metadata: value.metadata,
    },
  };
}

/** Idempotency keys: printable, no spaces, bounded. */
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9:_.\-]{1,200}$/u;

export function readIdempotencyKey(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const key = value.trim();
  return IDEMPOTENCY_KEY_PATTERN.test(key) ? key : null;
}
