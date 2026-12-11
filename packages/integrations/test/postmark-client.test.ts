import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createPostmarkClient,
  isPostmarkOutcomeUnknown,
  PostmarkProviderError,
} from "../src/providers/postmark.js";

const TEST_SECRET = "test-webhook-secret";
const TEST_SERVER_TOKEN = "server-token-12345";
const TEST_ACCOUNT_TOKEN = "account-token-67890";

function buildBatchMessage() {
  return {
    From: "forests@adventurescientists.org",
    To: "volunteer@example.org",
    Subject: "Hello",
    HtmlBody: "<p>Hello</p>",
    TextBody: "Hello",
    MessageStream: "broadcast",
  };
}

describe("PostmarkClient — verifyWebhookSignature", () => {
  const client = createPostmarkClient({
    serverToken: TEST_SERVER_TOKEN,
    webhookSigningSecret: TEST_SECRET,
  });

  it("accepts the configured shared secret", () => {
    expect(client.verifyWebhookSignature(TEST_SECRET)).toBe(true);
  });

  it("accepts the shared secret with surrounding whitespace", () => {
    expect(client.verifyWebhookSignature(`  ${TEST_SECRET}  `)).toBe(true);
  });

  it("rejects a token that does not match the secret", () => {
    expect(client.verifyWebhookSignature("not-the-secret")).toBe(false);
  });

  it("rejects a token of a different length", () => {
    expect(client.verifyWebhookSignature("tooshort")).toBe(false);
    expect(client.verifyWebhookSignature("0".repeat(200))).toBe(false);
  });

  it("rejects an empty token", () => {
    expect(client.verifyWebhookSignature("")).toBe(false);
    expect(client.verifyWebhookSignature("   ")).toBe(false);
  });

  it("rejects every token when the signing secret is blank", () => {
    const noSecretClient = createPostmarkClient({
      serverToken: TEST_SERVER_TOKEN,
      webhookSigningSecret: "",
    });

    expect(noSecretClient.verifyWebhookSignature(TEST_SECRET)).toBe(false);
    expect(noSecretClient.verifyWebhookSignature("anything")).toBe(false);
  });
});

describe("PostmarkClient — sendBatch", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function buildResponse(
    init: { status?: number; body?: unknown } = {},
  ): Response {
    return new Response(
      init.body === undefined ? null : JSON.stringify(init.body),
      {
        status: init.status ?? 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }

  it("POSTs the messages to /email/batch and returns Postmark results", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      buildResponse({
        body: [
          {
            ErrorCode: 0,
            Message: "OK",
            MessageID: "pm-message-1",
            SubmittedAt: "2026-05-16T00:00:00Z",
            To: "volunteer@example.org",
          },
        ],
      }),
    );
    const client = createPostmarkClient({
      serverToken: TEST_SERVER_TOKEN,
      webhookSigningSecret: TEST_SECRET,
      fetchImpl,
    });

    const result = await client.sendBatch({
      messages: [buildBatchMessage()],
    });

    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.MessageID).toBe("pm-message-1");
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(typeof url === "string" ? url : (url as URL).toString()).toContain(
      "/email/batch",
    );
    expect(init?.method).toBe("POST");
    const headers = init?.headers as Record<string, string>;
    expect(headers["X-Postmark-Server-Token"]).toBe(TEST_SERVER_TOKEN);
    expect(headers["X-AS-Test"]).toBeUndefined();
    // Postmark `/email/batch` requires a bare array — not a `{ Messages: [...] }`
    // wrapper (that shape is reserved for `/email/batchWithTemplates`).
    const sentBody = JSON.parse(init?.body as string) as unknown[];
    expect(Array.isArray(sentBody)).toBe(true);
    expect(sentBody).toHaveLength(1);
  });

  const acceptedResult = {
    ErrorCode: 0,
    Message: "OK",
    MessageID: "pm-message-1",
    SubmittedAt: "2026-05-16T00:00:00Z",
    To: "volunteer@example.org",
  };

  async function captureError(promise: Promise<unknown>): Promise<unknown> {
    try {
      await promise;
    } catch (error) {
      return error;
    }
    throw new Error("Expected the promise to reject.");
  }

  it("preserves custom message headers in the batch payload", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      buildResponse({ body: [acceptedResult] }),
    );
    const client = createPostmarkClient({
      serverToken: TEST_SERVER_TOKEN,
      webhookSigningSecret: TEST_SECRET,
      fetchImpl,
    });

    await client.sendBatch({
      messages: [
        {
          ...buildBatchMessage(),
          Headers: [
            {
              Name: "List-Unsubscribe",
              Value: "<https://as.example.org/u/token>",
            },
            {
              Name: "List-Unsubscribe-Post",
              Value: "List-Unsubscribe=One-Click",
            },
          ],
        },
      ],
    });

    const [, init] = fetchImpl.mock.calls[0] ?? [];
    const sentBody = JSON.parse(init?.body as string) as {
      readonly Headers?: readonly {
        readonly Name: string;
        readonly Value: string;
      }[];
    }[];
    expect(sentBody[0]?.Headers).toEqual([
      {
        Name: "List-Unsubscribe",
        Value: "<https://as.example.org/u/token>",
      },
      {
        Name: "List-Unsubscribe-Post",
        Value: "List-Unsubscribe=One-Click",
      },
    ]);
  });

  it("adds the X-AS-Test header and uses the test token when isTest is true", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      buildResponse({ body: [acceptedResult] }),
    );
    const client = createPostmarkClient({
      serverToken: TEST_SERVER_TOKEN,
      webhookSigningSecret: TEST_SECRET,
      fetchImpl,
    });

    await client.sendBatch({
      messages: [buildBatchMessage()],
      isTest: true,
    });

    const [, init] = fetchImpl.mock.calls[0] ?? [];
    const headers = init?.headers as Record<string, string>;
    expect(headers["X-AS-Test"]).toBe("true");
    expect(headers["X-Postmark-Server-Token"]).toBe("POSTMARK_API_TEST");
  });

  it("rejects an empty batch", async () => {
    const client = createPostmarkClient({
      serverToken: TEST_SERVER_TOKEN,
      webhookSigningSecret: TEST_SECRET,
      fetchImpl: vi.fn<typeof fetch>(),
    });

    await expect(client.sendBatch({ messages: [] })).rejects.toThrow(
      /at least one message/i,
    );
  });

  it("rejects a batch over 500 messages", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const client = createPostmarkClient({
      serverToken: TEST_SERVER_TOKEN,
      webhookSigningSecret: TEST_SECRET,
      fetchImpl,
    });
    const messages = Array.from({ length: 501 }, () => buildBatchMessage());

    await expect(client.sendBatch({ messages })).rejects.toThrow(
      /at most 500 messages/i,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("sends once and reports an unknown outcome on a 5xx", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      buildResponse({ status: 502, body: { Message: "Bad Gateway" } }),
    );
    const client = createPostmarkClient({
      serverToken: TEST_SERVER_TOKEN,
      webhookSigningSecret: TEST_SECRET,
      fetchImpl,
    });

    const error = await captureError(
      client.sendBatch({ messages: [buildBatchMessage()] }),
    );

    expect(error).toBeInstanceOf(PostmarkProviderError);
    expect(error).toMatchObject({
      outcome: "unknown",
      status: 502,
      retryable: false,
    });
    expect((error as Error).message).toMatch(/status 502/i);
    expect(isPostmarkOutcomeUnknown(error)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("sends once and reports an unknown outcome on a timeout", async () => {
    const timeout = new Error("The operation was aborted due to timeout");
    timeout.name = "TimeoutError";
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(timeout);
    const client = createPostmarkClient({
      serverToken: TEST_SERVER_TOKEN,
      webhookSigningSecret: TEST_SECRET,
      fetchImpl,
    });

    const error = await captureError(
      client.sendBatch({ messages: [buildBatchMessage()] }),
    );

    expect(error).toMatchObject({ outcome: "unknown", retryable: false });
    expect((error as Error).message).toMatch(/timed out/i);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("sends once and reports an unknown outcome on a network error", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new TypeError("fetch failed"));
    const client = createPostmarkClient({
      serverToken: TEST_SERVER_TOKEN,
      webhookSigningSecret: TEST_SECRET,
      fetchImpl,
    });

    const error = await captureError(
      client.sendBatch({ messages: [buildBatchMessage()] }),
    );

    expect(isPostmarkOutcomeUnknown(error)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("reports an unknown outcome when a 2xx body cannot be read", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("<html>gateway</html>", { status: 200 }),
    );
    const client = createPostmarkClient({
      serverToken: TEST_SERVER_TOKEN,
      webhookSigningSecret: TEST_SECRET,
      fetchImpl,
    });

    const error = await captureError(
      client.sendBatch({ messages: [buildBatchMessage()] }),
    );

    expect(error).toMatchObject({ outcome: "unknown", status: 200 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("reports an unknown outcome when the answer does not list one result per message", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      buildResponse({ body: [acceptedResult] }),
    );
    const client = createPostmarkClient({
      serverToken: TEST_SERVER_TOKEN,
      webhookSigningSecret: TEST_SECRET,
      fetchImpl,
    });

    const error = await captureError(
      client.sendBatch({
        messages: [buildBatchMessage(), buildBatchMessage()],
      }),
    );

    expect(isPostmarkOutcomeUnknown(error)).toBe(true);
  });

  it("reports a 4xx as a definite rejection", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      buildResponse({ status: 422, body: { ErrorCode: 300, Message: "Invalid" } }),
    );
    const client = createPostmarkClient({
      serverToken: TEST_SERVER_TOKEN,
      webhookSigningSecret: TEST_SECRET,
      fetchImpl,
    });

    const error = await captureError(
      client.sendBatch({ messages: [buildBatchMessage()] }),
    );

    expect(error).toMatchObject({
      outcome: "rejected",
      status: 422,
      retryable: false,
    });
    expect(isPostmarkOutcomeUnknown(error)).toBe(false);
  });

  it("marks a 429 rate limit as a rejection that is safe to retry", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      buildResponse({ status: 429, body: { Message: "Too many requests" } }),
    );
    const client = createPostmarkClient({
      serverToken: TEST_SERVER_TOKEN,
      webhookSigningSecret: TEST_SECRET,
      fetchImpl,
    });

    const error = await captureError(
      client.sendBatch({ messages: [buildBatchMessage()] }),
    );

    expect(error).toMatchObject({ outcome: "rejected", retryable: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not retry 4xx responses", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      buildResponse({ status: 422, body: { Message: "Unprocessable" } }),
    );
    const client = createPostmarkClient({
      serverToken: TEST_SERVER_TOKEN,
      webhookSigningSecret: TEST_SECRET,
      fetchImpl,
    });

    await expect(
      client.sendBatch({ messages: [buildBatchMessage()] }),
    ).rejects.toThrow(/status 422/i);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("masks the server token in error messages", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      buildResponse({ status: 401, body: { Message: "Bad token" } }),
    );
    const client = createPostmarkClient({
      serverToken: TEST_SERVER_TOKEN,
      webhookSigningSecret: TEST_SECRET,
      fetchImpl,
    });

    await expect(
      client.sendBatch({ messages: [buildBatchMessage()] }),
    ).rejects.toThrow(/ser\*\*\*/);
    await expect(
      client.sendBatch({ messages: [buildBatchMessage()] }),
    ).rejects.not.toThrow(TEST_SERVER_TOKEN);
  });
});

describe("PostmarkClient — getSenderDomainStatus", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function buildResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  it("throws a token-masked error when no account token is configured", async () => {
    const client = createPostmarkClient({
      serverToken: TEST_SERVER_TOKEN,
      webhookSigningSecret: TEST_SECRET,
      // no accountToken
    });

    await expect(
      client.getSenderDomainStatus("adventurescientists.org"),
    ).rejects.toThrow(/account token/i);
  });

  it("returns an 'unverified' shape when the domain isn't on the account", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
      buildResponse({ TotalCount: 0, Domains: [] }),
    );
    const client = createPostmarkClient({
      serverToken: TEST_SERVER_TOKEN,
      accountToken: TEST_ACCOUNT_TOKEN,
      webhookSigningSecret: TEST_SECRET,
      fetchImpl,
    });

    const status = await client.getSenderDomainStatus(
      "adventurescientists.org",
    );
    expect(status).toEqual({
      status: "unverified",
      domain: "adventurescientists.org",
      domainId: null,
      returnPathDomain: null,
      dnsRecords: [],
      raw: null,
    });
  });

  it("returns DNS records and the verified raw payload when Postmark knows the domain", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        buildResponse({
          TotalCount: 1,
          Domains: [{ ID: 42, Name: "adventurescientists.org" }],
        }),
      )
      .mockResolvedValueOnce(
        buildResponse({
          ID: 42,
          Name: "adventurescientists.org",
          DKIMVerified: true,
          DKIMHost: "20260514144334pm._domainkey.adventurescientists.org",
          DKIMTextValue: "k=rsa; p=ABC",
          DKIMPendingHost: "",
          DKIMPendingTextValue: "",
          DKIMRevokedHost: "",
          DKIMRevokedTextValue: "",
          DKIMUpdateStatus: "Verified",
          ReturnPathDomain: "pm-bounces.adventurescientists.org",
          ReturnPathDomainVerified: true,
          ReturnPathDomainCNAMEValue: "pm.mtasv.net",
        }),
      );
    const client = createPostmarkClient({
      serverToken: TEST_SERVER_TOKEN,
      accountToken: TEST_ACCOUNT_TOKEN,
      webhookSigningSecret: TEST_SECRET,
      fetchImpl,
    });

    const status = await client.getSenderDomainStatus(
      "adventurescientists.org",
    );
    expect(status.domainId).toBe(42);
    expect(status.returnPathDomain).toBe("pm-bounces.adventurescientists.org");
    expect(status.dnsRecords).toEqual([
      {
        kind: "dkim",
        host: "20260514144334pm._domainkey.adventurescientists.org",
        type: "TXT",
        value: "k=rsa; p=ABC",
      },
      {
        kind: "return_path",
        host: "pm-bounces.adventurescientists.org",
        type: "CNAME",
        value: "pm.mtasv.net",
      },
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("PostmarkClient — read-only requests keep retrying", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("retries a domain lookup after a 5xx and a network error", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ Message: "Bad Gateway" }), { status: 502 }),
      )
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ TotalCount: 0, Domains: [] }), {
          status: 200,
        }),
      );
    const client = createPostmarkClient({
      serverToken: TEST_SERVER_TOKEN,
      webhookSigningSecret: TEST_SECRET,
      accountToken: TEST_ACCOUNT_TOKEN,
      fetchImpl,
    });

    const pending = client.getSenderDomainStatus("adventurescientists.org");
    await vi.advanceTimersByTimeAsync(2000);

    await expect(pending).resolves.toMatchObject({ status: "unverified" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});
