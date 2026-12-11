import { z } from "zod";

/**
 * A Postmark message stream's suppression list: read it whole (the "dump")
 * and add addresses to it as manual suppressions.
 *
 * Houston uses it to copy the suppressions on Endurance's Postmark server
 * into Houston (PRD #784 step 5). It never deletes a suppression.
 */

const DEFAULT_POSTMARK_BASE_URL = "https://api.postmarkapp.com";
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 3;
const BACKOFF_MS = 250;

/** Postmark accepts at most 50 addresses per create call. */
export const POSTMARK_SUPPRESSION_BATCH_SIZE = 50;

const suppressionSchema = z.object({
  EmailAddress: z.string(),
  SuppressionReason: z.string(),
  Origin: z.string().nullable().optional(),
  CreatedAt: z.string(),
});

const dumpResponseSchema = z.object({
  Suppressions: z.array(suppressionSchema).default([]),
});

const createResultSchema = z.object({
  EmailAddress: z.string(),
  Status: z.string(),
  Message: z.string().nullable().optional(),
});

const createResponseSchema = z.object({
  Suppressions: z.array(createResultSchema).default([]),
});

export interface PostmarkSuppression {
  readonly email: string;
  /** `HardBounce`, `SpamComplaint` or `ManualSuppression`. */
  readonly reason: string;
  /** `Recipient`, `Customer` or `Admin`. */
  readonly origin: string | null;
  readonly createdAt: string;
}

export interface PostmarkSuppressionCreateResult {
  readonly email: string;
  readonly suppressed: boolean;
}

export interface PostmarkSuppressionsClient {
  dump(streamId: string): Promise<readonly PostmarkSuppression[]>;
  /** At most {@link POSTMARK_SUPPRESSION_BATCH_SIZE} addresses per call. */
  suppress(
    streamId: string,
    emails: readonly string[],
  ): Promise<readonly PostmarkSuppressionCreateResult[]>;
}

export class PostmarkSuppressionsError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null) {
    super(message);
    this.name = "PostmarkSuppressionsError";
    this.status = status;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createPostmarkSuppressionsClient(opts: {
  readonly serverToken: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}): PostmarkSuppressionsClient {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const baseUrl = (opts.baseUrl ?? DEFAULT_POSTMARK_BASE_URL).replace(
    /\/+$/u,
    "",
  );
  const token = opts.serverToken.trim();
  if (token.length === 0) {
    throw new PostmarkSuppressionsError(
      "A Postmark server token is required to read or change suppressions.",
      null,
    );
  }

  // Both calls are safe to repeat: the dump only reads, and suppressing an
  // address twice leaves it suppressed. So network failures and 5xx retry.
  async function request(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<{ readonly status: number; readonly body: unknown }> {
    for (let attempt = 1; ; attempt += 1) {
      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}${path}`, {
          method,
          headers: {
            Accept: "application/json",
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
            "X-Postmark-Server-Token": token,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
        });
      } catch {
        if (attempt < MAX_ATTEMPTS) {
          await sleep(BACKOFF_MS * 2 ** (attempt - 1));
          continue;
        }
        throw new PostmarkSuppressionsError(
          "Postmark request failed before receiving a response.",
          null,
        );
      }

      if (response.status >= 500 && attempt < MAX_ATTEMPTS) {
        await sleep(BACKOFF_MS * 2 ** (attempt - 1));
        continue;
      }

      const text = await response.text();
      let parsed: unknown = null;
      if (text.trim().length > 0) {
        try {
          parsed = JSON.parse(text) as unknown;
        } catch {
          parsed = null;
        }
      }
      return { status: response.status, body: parsed };
    }
  }

  function streamPath(streamId: string): string {
    const id = streamId.trim();
    if (id.length === 0) {
      throw new PostmarkSuppressionsError("A message stream id is required.", null);
    }
    return `/message-streams/${encodeURIComponent(id)}/suppressions`;
  }

  return {
    async dump(streamId) {
      const { status, body } = await request("GET", `${streamPath(streamId)}/dump`);
      if (status < 200 || status >= 300) {
        throw new PostmarkSuppressionsError(
          `Postmark suppression dump failed with status ${String(status)}.`,
          status,
        );
      }
      return dumpResponseSchema.parse(body).Suppressions.map((row) => ({
        email: row.EmailAddress,
        reason: row.SuppressionReason,
        origin: row.Origin ?? null,
        createdAt: row.CreatedAt,
      }));
    },

    async suppress(streamId, emails) {
      if (emails.length === 0) return [];
      if (emails.length > POSTMARK_SUPPRESSION_BATCH_SIZE) {
        throw new PostmarkSuppressionsError(
          `Postmark accepts at most ${String(POSTMARK_SUPPRESSION_BATCH_SIZE)} suppressions per call.`,
          null,
        );
      }
      const { status, body } = await request("POST", streamPath(streamId), {
        Suppressions: emails.map((email) => ({ EmailAddress: email })),
      });
      if (status < 200 || status >= 300) {
        throw new PostmarkSuppressionsError(
          `Postmark suppression create failed with status ${String(status)}.`,
          status,
        );
      }
      return createResponseSchema.parse(body).Suppressions.map((row) => ({
        email: row.EmailAddress,
        suppressed: row.Status === "Suppressed",
      }));
    },
  };
}
