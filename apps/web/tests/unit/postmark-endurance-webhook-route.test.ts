import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { POST } from "../../app/api/webhooks/postmark-endurance/route";
import {
  createStage1WebTestRuntime,
  type Stage1WebTestRuntime,
} from "../../src/server/stage1-runtime.test-support";

const SECRET = "endurance-webhook-secret";
const CONTACT_ID = "contact:endurance-webhook";
const MESSAGE_ID = "b7bc2f4a-e38e-4336-af7d-e6c392c2f817";

function webhookRequest(
  body: Record<string, unknown>,
  secret: string | null = SECRET,
): Request {
  return new Request("http://localhost/api/webhooks/postmark-endurance", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(secret === null ? {} : { "x-postmark-signature": secret }),
    },
    body: JSON.stringify(body),
  });
}

function delivery(overrides: Record<string, unknown> = {}) {
  return {
    RecordType: "Delivery",
    MessageID: MESSAGE_ID,
    MessageStream: "outbound",
    Recipient: "volunteer@example.org",
    Tag: "youre_in",
    DeliveredAt: "2026-12-07T15:31:00-05:00",
    ...overrides,
  };
}

const messageDetails = {
  MessageID: MESSAGE_ID,
  MessageStream: "outbound",
  To: [{ Email: "volunteer@example.org", Name: null }],
  Recipients: ["volunteer@example.org"],
  ReceivedAt: "2026-12-07T15:30:00-05:00",
  Subject: "You're in for winter",
  TextBody: "Hi there,\n\nYou're in for the winter season.",
  HtmlBody: null,
  Tag: "youre_in",
  Status: "Sent",
  Metadata: { enrollment_id: "enr-1" },
};

describe("Endurance Postmark webhook route", () => {
  const originalEnv = { ...process.env };
  let runtime: Stage1WebTestRuntime | null = null;
  const fetchMock = vi.fn();

  function currentRuntime(): Stage1WebTestRuntime {
    if (runtime === null) throw new Error("runtime not initialised");
    return runtime;
  }

  beforeEach(async () => {
    process.env.ENDURANCE_POSTMARK_WEBHOOK_SECRET = SECRET;
    process.env.ENDURANCE_POSTMARK_SERVER_TOKEN = "endurance-server-token";
    fetchMock.mockReset();
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify(messageDetails), { status: 200 }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    runtime = await createStage1WebTestRuntime();
    await runtime.context.repositories.contacts.upsert({
      id: CONTACT_ID,
      salesforceContactId: "003ENDURANCE00002",
      displayName: "Endurance Volunteer",
      primaryEmail: "volunteer@example.org",
      primaryPhone: null,
      createdAt: "2026-12-01T08:00:00.000Z",
      updatedAt: "2026-12-01T08:00:00.000Z",
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (runtime !== null) {
      await runtime.dispose();
      runtime = null;
    }
    process.env = { ...originalEnv };
  });

  it("answers 503 when the webhook is not configured", async () => {
    delete process.env.ENDURANCE_POSTMARK_WEBHOOK_SECRET;
    const response = await POST(webhookRequest(delivery()));
    expect(response.status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a missing or wrong secret", async () => {
    expect((await POST(webhookRequest(delivery(), null))).status).toBe(400);
    expect(
      (await POST(webhookRequest(delivery(), "wrong-secret"))).status,
    ).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("ignores event types other than Delivery and Bounce", async () => {
    const response = await POST(
      webhookRequest(delivery({ RecordType: "Open" })),
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      outcome: "ignored_record_type",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("records a delivered Endurance email on the timeline only, once", async () => {
    const response = await POST(webhookRequest(delivery()));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      outcome: "recorded",
    });

    const [request] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(request).toBe(
      `https://api.postmarkapp.com/messages/outbound/${MESSAGE_ID}/details`,
    );

    const { repositories } = currentRuntime().context;
    const timeline =
      await repositories.timelineProjection.listByContactId(CONTACT_ID);
    expect(timeline.map((row) => [row.eventType, row.summary])).toEqual([
      ["automated.email.sent", "Automated email sent"],
    ]);
    await expect(
      repositories.inboxProjection.findByContactId(CONTACT_ID),
    ).resolves.toBeNull();
    const [detail] =
      await repositories.salesforceCommunicationDetails.listBySourceEvidenceIds(
        [`source:endurance-email:${MESSAGE_ID}`],
      );
    expect(detail).toMatchObject({
      subject: "You're in for winter",
      sourceLabel: "Endurance",
    });

    const replay = await POST(
      webhookRequest(delivery({ RecordType: "Bounce" })),
    );
    await expect(replay.json()).resolves.toMatchObject({
      outcome: "already_recorded",
    });
    await expect(
      repositories.timelineProjection.listByContactId(CONTACT_ID),
    ).resolves.toHaveLength(1);
  });

  it("answers 200 without writing when the recipient is not a Houston contact", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            ...messageDetails,
            To: [{ Email: "stranger@example.org", Name: null }],
            Recipients: ["stranger@example.org"],
          }),
          { status: 200 },
        ),
      ),
    );
    const response = await POST(webhookRequest(delivery()));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      outcome: "no_contact",
    });
  });

  it("answers 500 so Postmark retries when Postmark cannot be read", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(new Response("{}", { status: 401 })),
    );
    const response = await POST(webhookRequest(delivery()));
    expect(response.status).toBe(500);
  });
});
