import type { PostmarkBatchMessage } from "./postmark.js";

/**
 * One email, one attempt. Used where a message must go out at most once (the
 * send API for external systems, PRD #784): the batch client retries after a
 * timeout or a server error, and a retry after an answer that never arrived
 * can send the email twice.
 *
 * The outcome says only what Postmark's answer proves:
 * - accepted: Postmark took the email.
 * - rejected: Postmark answered with an error code, so nothing was sent.
 * - unknown: no readable answer (timeout, network error, server error). The
 *   email may or may not have gone out; the caller must not resend it.
 */
export type PostmarkSingleSendOutcome =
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
  | {
      readonly kind: "unknown";
      readonly detail: "timeout" | "network" | "server_error" | "unreadable";
    };

export interface PostmarkSingleSender {
  sendOnce(message: PostmarkBatchMessage): Promise<PostmarkSingleSendOutcome>;
}

const DEFAULT_BASE_URL = "https://api.postmarkapp.com";
const DEFAULT_TIMEOUT_MS = 10_000;

function readErrorCode(body: unknown): number | null {
  if (body === null || typeof body !== "object") {
    return null;
  }
  const code = (body as Record<string, unknown>).ErrorCode;
  return typeof code === "number" ? code : null;
}

export function createPostmarkSingleSender(opts: {
  readonly serverToken: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}): PostmarkSingleSender {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).trim().replace(/\/$/u, "");
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    async sendOnce(message) {
      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}/email`, {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "X-Postmark-Server-Token": opts.serverToken,
          },
          body: JSON.stringify(message),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        return {
          kind: "unknown",
          detail:
            error instanceof Error && error.name === "TimeoutError"
              ? "timeout"
              : "network",
        };
      }

      if (response.status >= 500) {
        return { kind: "unknown", detail: "server_error" };
      }

      let body: unknown;
      try {
        const text = await response.text();
        body = text.trim().length === 0 ? null : (JSON.parse(text) as unknown);
      } catch {
        // Postmark answered, but the body could not be read. A 2xx may mean
        // it was accepted, so only a 4xx is a definite rejection.
        return response.ok
          ? { kind: "unknown", detail: "unreadable" }
          : { kind: "rejected", errorCode: -1, httpStatus: response.status };
      }

      const errorCode = readErrorCode(body);
      if (!response.ok) {
        return {
          kind: "rejected",
          errorCode: errorCode ?? -1,
          httpStatus: response.status,
        };
      }
      if (errorCode !== null && errorCode !== 0) {
        return { kind: "rejected", errorCode, httpStatus: response.status };
      }

      const record = body as Record<string, unknown> | null;
      const messageId = record?.MessageID;
      const submittedAt = record?.SubmittedAt;
      if (typeof messageId !== "string" || messageId.length === 0) {
        return { kind: "unknown", detail: "unreadable" };
      }
      const parsedAt =
        typeof submittedAt === "string" ? new Date(submittedAt) : null;
      return {
        kind: "accepted",
        messageId,
        submittedAt:
          parsedAt !== null && !Number.isNaN(parsedAt.getTime())
            ? parsedAt.toISOString()
            : new Date().toISOString(),
      };
    },
  };
}
