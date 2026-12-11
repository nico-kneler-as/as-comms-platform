/* eslint-disable @typescript-eslint/require-await --
   The in-memory stand-ins below fake async ports with plain values; they
   must stay `async` to match the ports they replace. */
import { describe, expect, it } from "vitest";

import { createPostmarkSingleSender } from "../src/providers/postmark-single-send.js";

const MESSAGE = {
  From: "whitebark@adventurescientists.org",
  To: "volunteer@example.org",
  Subject: "You're in",
  TextBody: "Welcome",
};

function senderAnswering(answer: () => Promise<Response>) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return answer();
  }) as unknown as typeof fetch;
  return {
    calls,
    sender: createPostmarkSingleSender({
      serverToken: "server-token",
      baseUrl: "https://postmark.test/",
      fetchImpl,
    }),
  };
}

describe("postmark single sender", () => {
  it("posts one email and reads the accepted answer", async () => {
    const { calls, sender } = senderAnswering(async () =>
      Response.json({
        ErrorCode: 0,
        Message: "OK",
        MessageID: "pm-1",
        SubmittedAt: "2026-12-11T07:00:00.1234567-05:00",
        To: "volunteer@example.org",
      }),
    );

    expect(await sender.sendOnce(MESSAGE)).toEqual({
      kind: "accepted",
      messageId: "pm-1",
      submittedAt: "2026-12-11T12:00:00.123Z",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://postmark.test/email");
    expect(calls[0]?.init?.method).toBe("POST");
  });

  it("reports a Postmark error code as a definite rejection", async () => {
    const { sender } = senderAnswering(async () =>
      Response.json({ ErrorCode: 406, Message: "Inactive recipient" }, { status: 422 }),
    );
    expect(await sender.sendOnce(MESSAGE)).toEqual({
      kind: "rejected",
      errorCode: 406,
      httpStatus: 422,
    });
  });

  it("never retries: a timeout, a network error or a server error is unknown", async () => {
    const timeout = senderAnswering(async () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    });
    const network = senderAnswering(async () => {
      throw new TypeError("fetch failed");
    });
    const server = senderAnswering(async () => new Response("oops", { status: 503 }));

    expect(await timeout.sender.sendOnce(MESSAGE)).toEqual({ kind: "unknown", detail: "timeout" });
    expect(await network.sender.sendOnce(MESSAGE)).toEqual({ kind: "unknown", detail: "network" });
    expect(await server.sender.sendOnce(MESSAGE)).toEqual({
      kind: "unknown",
      detail: "server_error",
    });
    expect([timeout.calls, network.calls, server.calls].map((c) => c.length)).toEqual([1, 1, 1]);
  });

  it("treats an unreadable success as unknown", async () => {
    const { sender } = senderAnswering(async () => new Response("not json", { status: 200 }));
    expect(await sender.sendOnce(MESSAGE)).toEqual({ kind: "unknown", detail: "unreadable" });
  });
});
