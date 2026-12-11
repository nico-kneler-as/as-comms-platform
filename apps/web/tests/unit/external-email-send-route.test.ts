import {
  generateExternalSenderKey,
  hashExternalSenderKey,
} from "@as-comms/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { POST } from "../../app/api/external/v1/emails/route";
import { GET } from "../../app/api/external/v1/emails/[idempotencyKey]/route";
import {
  createStage1WebTestRuntime,
  type Stage1WebTestRuntime,
} from "../../src/server/stage1-runtime.test-support";

const SENDER_ID = "endurance-staging";
const RECIPIENT = "tester@example.org";
const CONTACT_ID = "contact-volunteer";
const KEY_HEADER = "endurance:staging:message_log:7";

function body(overrides: Record<string, unknown> = {}) {
  return {
    project: "TWBP",
    messageKey: "youre_in",
    category: "lifecycle",
    to: { email: RECIPIENT },
    from: { name: "Whitebark Pine", address: "whitebark@adventurescientists.org" },
    replyTo: "whitebark@adventurescientists.org",
    subject: "You're in",
    textBody: "Welcome to the project, volunteer.",
    htmlBody: "<p>Welcome to the project, volunteer.</p>",
    metadata: { messageLogId: "7" },
    ...overrides,
  };
}

function post(
  key: string | null,
  payload: unknown,
  options: { readonly idempotencyKey?: string | null } = {},
) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (key !== null) headers.Authorization = `Bearer ${key}`;
  const idempotencyKey =
    options.idempotencyKey === undefined ? KEY_HEADER : options.idempotencyKey;
  if (idempotencyKey !== null) headers["Idempotency-Key"] = idempotencyKey;
  return POST(
    new Request("https://houston.test/api/external/v1/emails", {
      method: "POST",
      headers,
      body: typeof payload === "string" ? payload : JSON.stringify(payload),
    }),
  );
}

function get(key: string | null, idempotencyKey: string) {
  const headers: Record<string, string> = {};
  if (key !== null) headers.Authorization = `Bearer ${key}`;
  return GET(
    new Request(
      `https://houston.test/api/external/v1/emails/${encodeURIComponent(idempotencyKey)}`,
      { headers },
    ),
    { params: Promise.resolve({ idempotencyKey: encodeURIComponent(idempotencyKey) }) },
  );
}

describe("external email send API", () => {
  const originalEnv = { ...process.env };
  let runtime: Stage1WebTestRuntime | null = null;
  let apiKey = "";
  let postmarkCalls: unknown[] = [];
  let postmarkAnswer: () => Response = () => new Response(null, { status: 500 });

  beforeEach(async () => {
    process.env.POSTMARK_SERVER_TOKEN = "test-server-token";
    process.env.POSTMARK_BASE_URL = "https://postmark.test";
    runtime = await createStage1WebTestRuntime();
    const externalSends = runtime.runtime.externalSends;

    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "project-twbp",
      projectName: "Whitebark Pine",
      projectAlias: "whitebark",
      connectedToProjectId: null,
      source: "manual",
      isActive: true,
      aiKnowledgeUrl: null,
      aiKnowledgeSyncedAt: null,
      aiKnowledgeSources: [],
      aiOperatingContext: "",
      aiAutoSyncSchedule: "never",
    } as never);
    await runtime.context.repositories.contacts.upsert({
      id: CONTACT_ID,
      salesforceContactId: null,
      displayName: "Test Volunteer",
      primaryEmail: RECIPIENT,
      primaryPhone: null,
      createdAt: "2026-05-15T12:00:00.000Z",
      updatedAt: "2026-05-15T12:00:00.000Z",
    });

    await externalSends.upsertSender({
      id: SENDER_ID,
      system: "endurance",
      environment: "staging",
      recipientAllowlist: [RECIPIENT],
    });
    await externalSends.upsertSenderProject({
      senderId: SENDER_ID,
      projectKey: "TWBP",
      projectId: "project-twbp",
      allowedFrom: ["whitebark@adventurescientists.org"],
      allowedReplyTo: ["whitebark@adventurescientists.org"],
    });
    apiKey = generateExternalSenderKey();
    await externalSends.insertSenderKey({
      senderId: SENDER_ID,
      keyHash: hashExternalSenderKey(apiKey),
      label: "test",
    });

    postmarkCalls = [];
    postmarkAnswer = () =>
      Response.json({
        ErrorCode: 0,
        Message: "OK",
        MessageID: "pm-message-1",
        SubmittedAt: "2026-12-11T12:00:00.000Z",
        To: RECIPIENT,
      });
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const sent = typeof init?.body === "string" ? init.body : "null";
        postmarkCalls.push({ url, body: JSON.parse(sent) as unknown });
        return Promise.resolve(postmarkAnswer());
      }),
    );
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (runtime !== null) {
      await runtime.dispose();
      runtime = null;
    }
    process.env = { ...originalEnv };
  });

  it("refuses a missing or unknown key", async () => {
    expect((await post(null, body())).status).toBe(401);
    expect((await post(generateExternalSenderKey(), body())).status).toBe(401);
    expect((await get(null, KEY_HEADER)).status).toBe(401);
    expect(postmarkCalls).toHaveLength(0);
  });

  it("sends once, records the timeline, and replays the answer", async () => {
    const first = await post(apiKey, body());
    const firstBody = (await first.json()) as Record<string, unknown>;

    expect(first.status).toBe(200);
    expect(firstBody).toMatchObject({
      status: "sent",
      providerMessageId: "pm-message-1",
      submittedAt: "2026-12-11T12:00:00.000Z",
    });
    expect(postmarkCalls).toHaveLength(1);
    expect(postmarkCalls[0]).toMatchObject({
      url: "https://postmark.test/email",
      body: {
        To: RECIPIENT,
        MessageStream: "outbound",
        Tag: "youre_in",
        TrackOpens: false,
        Metadata: {
          messageLogId: "7",
          externalSender: SENDER_ID,
          externalSendId: firstBody.sendId,
        },
      },
    });

    if (runtime === null) throw new Error("no runtime");
    const timeline =
      await runtime.context.repositories.timelineProjection.listByContactId(CONTACT_ID);
    expect(timeline.map((row) => row.eventType)).toEqual(["automated.email.sent"]);

    const second = await post(apiKey, body());
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(firstBody);
    expect(postmarkCalls).toHaveLength(1);

    const lookup = await get(apiKey, KEY_HEADER);
    expect(lookup.status).toBe(200);
    expect(await lookup.json()).toEqual({ ...firstBody, delivery: null });
  });

  it("still sends to a volunteer who unsubscribed from the project's broadcasts", async () => {
    if (runtime === null) throw new Error("no runtime");
    // PRD #784 decision 2: Endurance emails have no unsubscribe. A project
    // broadcast unsubscribe stops broadcasts only.
    await runtime.runtime.campaigns.contactConsent.recordOptOut(
      CONTACT_ID,
      { type: "project", id: "project-twbp" },
      "recipient_click",
    );

    const response = await post(apiKey, body());

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "sent" });
    expect(postmarkCalls).toHaveLength(1);
  });

  it("answers 409 for the same key with a different body", async () => {
    await post(apiKey, body());
    const reused = await post(apiKey, body({ subject: "Changed" }));

    expect(reused.status).toBe(409);
    expect(await reused.json()).toMatchObject({ status: "idempotency_key_reused" });
    expect(postmarkCalls).toHaveLength(1);
  });

  it("answers 422 for a recipient outside the staging allowlist, without claiming the key", async () => {
    const refused = await post(apiKey, body({ to: { email: "volunteer@example.org" } }));

    expect(refused.status).toBe(422);
    expect(await refused.json()).toEqual({
      status: "refused",
      sendId: null,
      reason: "recipient_not_allowed",
    });
    expect((await get(apiKey, KEY_HEADER)).status).toBe(404);
    expect(postmarkCalls).toHaveLength(0);
  });

  it("answers 200 unknown_outcome when Postmark does not answer, and never resends", async () => {
    postmarkAnswer = () => new Response("unavailable", { status: 503 });

    const first = await post(apiKey, body());
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ status: "unknown_outcome" });

    postmarkAnswer = () => Response.json({ ErrorCode: 0, MessageID: "pm-2" });
    const second = await post(apiKey, body());
    expect(await second.json()).toMatchObject({ status: "unknown_outcome" });
    expect(postmarkCalls).toHaveLength(1);
  });

  it("answers 503 paused while the caller is paused, and sends nothing", async () => {
    if (runtime === null) throw new Error("no runtime");
    await runtime.runtime.externalSends.setSenderPaused(SENDER_ID, true);

    const paused = await post(apiKey, body());

    expect(paused.status).toBe(503);
    expect(await paused.json()).toMatchObject({ status: "paused" });
    expect(postmarkCalls).toHaveLength(0);
  });

  it("answers 400 with field names only for a bad request", async () => {
    const missingKey = await post(apiKey, body(), { idempotencyKey: null });
    expect(missingKey.status).toBe(400);

    const bad = await post(apiKey, body({ category: "marketing", subject: "" }));
    const badBody = (await bad.json()) as { fields: string[] };
    expect(bad.status).toBe(400);
    expect(badBody.fields.sort()).toEqual(["category", "subject"]);
    expect(JSON.stringify(badBody)).not.toContain(RECIPIENT);

    expect((await post(apiKey, "{not json")).status).toBe(400);
    expect(postmarkCalls).toHaveLength(0);
  });
});
