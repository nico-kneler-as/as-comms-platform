/* eslint-disable @typescript-eslint/require-await --
   The fetch stand-ins below return plain values; they must stay `async` to
   match fetch. */
import { describe, expect, it } from "vitest";

import {
  createPostmarkSuppressionsClient,
  PostmarkSuppressionsError,
} from "../src/providers/postmark-suppressions.js";

function clientAnswering(answer: () => Promise<Response>) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return answer();
  }) as unknown as typeof fetch;
  return {
    calls,
    client: createPostmarkSuppressionsClient({
      serverToken: "server-token",
      baseUrl: "https://postmark.test/",
      fetchImpl,
    }),
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

describe("Postmark suppressions client", () => {
  it("reads a stream's suppression dump", async () => {
    const { calls, client } = clientAnswering(async () =>
      json(200, {
        Suppressions: [
          {
            EmailAddress: "volunteer@example.org",
            SuppressionReason: "HardBounce",
            Origin: "Recipient",
            CreatedAt: "2026-06-01T10:00:00-04:00",
          },
        ],
      }),
    );

    const rows = await client.dump("outbound");

    expect(rows).toEqual([
      {
        email: "volunteer@example.org",
        reason: "HardBounce",
        origin: "Recipient",
        createdAt: "2026-06-01T10:00:00-04:00",
      },
    ]);
    expect(calls[0]?.url).toBe(
      "https://postmark.test/message-streams/outbound/suppressions/dump",
    );
    expect(calls[0]?.init?.method).toBe("GET");
    expect(
      (calls[0]?.init?.headers as Record<string, string>)["X-Postmark-Server-Token"],
    ).toBe("server-token");
  });

  it("adds suppressions and reports which ones Postmark accepted", async () => {
    const { calls, client } = clientAnswering(async () =>
      json(200, {
        Suppressions: [
          { EmailAddress: "a@example.org", Status: "Suppressed", Message: null },
          { EmailAddress: "b@example.org", Status: "Failed", Message: "Invalid" },
        ],
      }),
    );

    const results = await client.suppress("outbound", ["a@example.org", "b@example.org"]);

    expect(results).toEqual([
      { email: "a@example.org", suppressed: true },
      { email: "b@example.org", suppressed: false },
    ]);
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(calls[0]?.init?.body as string)).toEqual({
      Suppressions: [{ EmailAddress: "a@example.org" }, { EmailAddress: "b@example.org" }],
    });
  });

  it("refuses more than 50 addresses in one call without calling Postmark", async () => {
    const { calls, client } = clientAnswering(async () => json(200, {}));
    const emails = Array.from({ length: 51 }, (_, i) => `v${String(i)}@example.org`);

    await expect(client.suppress("outbound", emails)).rejects.toBeInstanceOf(
      PostmarkSuppressionsError,
    );
    expect(calls).toHaveLength(0);
  });

  it("throws on a refused request instead of returning an empty list", async () => {
    const { client } = clientAnswering(async () =>
      json(401, { ErrorCode: 10, Message: "Bad token" }),
    );

    await expect(client.dump("outbound")).rejects.toMatchObject({ status: 401 });
  });
});
