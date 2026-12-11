import { z } from "zod";

/**
 * Read-only access to a Postmark server's sent-message history: the list of
 * outbound messages and each one's details (subject, text body, recipients).
 *
 * Houston uses it to read the emails another system sent through its own
 * Postmark server (Endurance, today), so they can be shown in the contact's
 * history. It never sends anything.
 */

const DEFAULT_POSTMARK_BASE_URL = "https://api.postmarkapp.com";
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS = 3;
const BACKOFF_MS = 250;

/** Postmark caps `count + offset` of the outbound search at 10,000. */
export const POSTMARK_OUTBOUND_SEARCH_WINDOW = 10_000;
export const POSTMARK_OUTBOUND_PAGE_SIZE = 500;

const recipientSchema = z.object({
  Email: z.string(),
  Name: z.string().nullable().optional(),
});

const outboundMessageSummarySchema = z.object({
  MessageID: z.string().min(1),
  MessageStream: z.string().optional(),
  Recipients: z.array(z.string()).default([]),
  ReceivedAt: z.string(),
  Subject: z.string().nullable().optional(),
  Tag: z.string().nullable().optional(),
  Status: z.string().nullable().optional(),
});

const outboundSearchResponseSchema = z.object({
  TotalCount: z.number().int().nonnegative(),
  Messages: z.array(outboundMessageSummarySchema).default([]),
});

const outboundMessageDetailsSchema = z.object({
  MessageID: z.string().min(1),
  MessageStream: z.string().optional(),
  To: z.array(recipientSchema).default([]),
  Recipients: z.array(z.string()).default([]),
  ReceivedAt: z.string(),
  Subject: z.string().nullable().optional(),
  TextBody: z.string().nullable().optional(),
  HtmlBody: z.string().nullable().optional(),
  Tag: z.string().nullable().optional(),
  Status: z.string().nullable().optional(),
  Metadata: z.record(z.string(), z.unknown()).nullable().optional(),
});

export type PostmarkOutboundMessageSummary = z.infer<
  typeof outboundMessageSummarySchema
>;
export type PostmarkOutboundMessageDetails = z.infer<
  typeof outboundMessageDetailsSchema
>;

export interface PostmarkOutboundSearchPage {
  readonly totalCount: number;
  readonly messages: readonly PostmarkOutboundMessageSummary[];
}

export interface PostmarkMessagesClient {
  listOutboundMessages(input: {
    readonly count: number;
    readonly offset: number;
    /** Inclusive, `YYYY-MM-DD` or an ISO timestamp, in Postmark's time zone (US Eastern). */
    readonly fromDate?: string;
    readonly toDate?: string;
    readonly messageStream?: string;
  }): Promise<PostmarkOutboundSearchPage>;
  /** Null when Postmark no longer has the message (404/422). */
  getOutboundMessageDetails(
    messageId: string,
  ): Promise<PostmarkOutboundMessageDetails | null>;
}

export class PostmarkMessagesError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null) {
    super(message);
    this.name = "PostmarkMessagesError";
    this.status = status;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createPostmarkMessagesClient(opts: {
  readonly serverToken: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}): PostmarkMessagesClient {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const baseUrl = (opts.baseUrl ?? DEFAULT_POSTMARK_BASE_URL).replace(
    /\/+$/u,
    "",
  );
  const token = opts.serverToken.trim();
  if (token.length === 0) {
    throw new PostmarkMessagesError(
      "A Postmark server token is required to read sent messages.",
      null,
    );
  }

  async function getJson(path: string): Promise<{
    readonly status: number;
    readonly body: unknown;
  }> {
    for (let attempt = 1; ; attempt += 1) {
      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}${path}`, {
          method: "GET",
          headers: {
            Accept: "application/json",
            "X-Postmark-Server-Token": token,
          },
          signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
        });
      } catch {
        if (attempt < MAX_ATTEMPTS) {
          await sleep(BACKOFF_MS * 2 ** (attempt - 1));
          continue;
        }
        throw new PostmarkMessagesError(
          "Postmark request failed before receiving a response.",
          null,
        );
      }

      if (response.status >= 500 && attempt < MAX_ATTEMPTS) {
        await sleep(BACKOFF_MS * 2 ** (attempt - 1));
        continue;
      }

      const text = await response.text();
      let body: unknown = null;
      if (text.trim().length > 0) {
        try {
          body = JSON.parse(text) as unknown;
        } catch {
          body = null;
        }
      }
      return { status: response.status, body };
    }
  }

  return {
    async listOutboundMessages(input) {
      const params = new URLSearchParams({
        count: String(input.count),
        offset: String(input.offset),
      });
      if (input.fromDate !== undefined) params.set("fromdate", input.fromDate);
      if (input.toDate !== undefined) params.set("todate", input.toDate);
      if (input.messageStream !== undefined) {
        params.set("messagestream", input.messageStream);
      }

      const { status, body } = await getJson(
        `/messages/outbound?${params.toString()}`,
      );
      if (status < 200 || status >= 300) {
        throw new PostmarkMessagesError(
          `Postmark outbound search failed with status ${String(status)}.`,
          status,
        );
      }
      const parsed = outboundSearchResponseSchema.parse(body);
      return { totalCount: parsed.TotalCount, messages: parsed.Messages };
    },

    async getOutboundMessageDetails(messageId) {
      const { status, body } = await getJson(
        `/messages/outbound/${encodeURIComponent(messageId)}/details`,
      );
      // Postmark answers 422 (ErrorCode 701) for an unknown message ID, and
      // drops a message's content after the server's retention window.
      if (status === 404 || status === 422) {
        return null;
      }
      if (status < 200 || status >= 300) {
        throw new PostmarkMessagesError(
          `Postmark message details failed with status ${String(status)}.`,
          status,
        );
      }
      return outboundMessageDetailsSchema.parse(body);
    },
  };
}
