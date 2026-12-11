/* eslint-disable @typescript-eslint/require-await --
   The in-memory stand-ins below fake async ports with plain values; they
   must stay `async` to match the ports they replace. */
import { describe, expect, it } from "vitest";

import type {
  ExternalEmailSendRecord,
  ExternalSenderProjectRecord,
  ExternalSenderRecord,
} from "@as-comms/contracts";

import {
  EXTERNAL_SEND_STALE_CLAIM_MS,
  createExternalEmailSendService,
  type ExternalEmailRequest,
  type ExternalEmailSendServicePorts,
  type ExternalPostmarkMessage,
  type ExternalPostmarkSendOutcome,
  type ExternalRecipientContact,
} from "../src/external-email-send.js";

const PRODUCTION: ExternalSenderRecord = {
  id: "endurance-production",
  system: "endurance",
  environment: "production",
  paused: false,
  recipientAllowlist: null,
};

const STAGING: ExternalSenderRecord = {
  id: "endurance-staging",
  system: "endurance",
  environment: "staging",
  paused: false,
  recipientAllowlist: ["tester@example.org"],
};

const REGISTRATIONS: readonly ExternalSenderProjectRecord[] = [PRODUCTION, STAGING].map(
  (sender) => ({
    senderId: sender.id,
    projectKey: "TWBP",
    projectId: "project:twbp",
    allowedFrom: ["whitebark@adventurescientists.org"],
    allowedReplyTo: ["whitebark@adventurescientists.org"],
  }),
);

function request(overrides: Partial<ExternalEmailRequest> = {}): ExternalEmailRequest {
  return {
    project: "TWBP",
    messageKey: "youre_in",
    category: "lifecycle",
    to: { email: "Volunteer@Example.org", salesforceContactId: null },
    from: { name: "Whitebark Pine", address: "whitebark@adventurescientists.org" },
    replyTo: "whitebark@adventurescientists.org",
    subject: "You're in",
    textBody: "Welcome to the project.",
    htmlBody: "<p>Welcome to the project.</p>",
    metadata: { enrollmentId: "42" },
    ...overrides,
  };
}

interface Harness {
  readonly service: ReturnType<typeof createExternalEmailSendService>;
  readonly rows: Map<string, ExternalEmailSendRecord>;
  readonly postmarkCalls: ExternalPostmarkMessage[];
  readonly timelineCalls: { contactId: string; providerMessageId: string }[];
  readonly logs: Record<string, unknown>[];
  clock: Date;
  postmarkAnswers: ExternalPostmarkSendOutcome[];
  suppressed: Map<string, "hard_bounce" | "complaint">;
  projectOptOuts: Set<string>;
  contact: ExternalRecipientContact;
  timelineFails: boolean;
  contactLookupFails: boolean;
}

function createHarness(): Harness {
  const rows = new Map<string, ExternalEmailSendRecord>();
  let nextId = 1;
  const keyOf = (senderId: string, key: string) => `${senderId}|${key}`;

  const harness: Harness = {
    service: undefined as never,
    rows,
    postmarkCalls: [],
    timelineCalls: [],
    logs: [],
    clock: new Date("2026-12-11T12:00:00.000Z"),
    postmarkAnswers: [],
    suppressed: new Map(),
    projectOptOuts: new Set(),
    contact: { status: "matched", contactId: "contact:1" },
    timelineFails: false,
    contactLookupFails: false,
  };

  const update = (
    id: string,
    patch: Partial<ExternalEmailSendRecord>,
  ): ExternalEmailSendRecord => {
    const entry = [...rows.entries()].find(([, row]) => row.id === id);
    if (entry === undefined) {
      throw new Error("missing row");
    }
    const next = { ...entry[1], ...patch, updatedAt: harness.clock.toISOString() };
    rows.set(entry[0], next);
    return next;
  };
  const byId = (id: string) => [...rows.values()].find((row) => row.id === id) ?? null;

  const ports: ExternalEmailSendServicePorts = {
    sends: {
      async claim(input) {
        const key = keyOf(input.senderId, input.idempotencyKey);
        const existing = rows.get(key);
        if (existing !== undefined) {
          return { claimed: false, existing };
        }
        const record: ExternalEmailSendRecord = {
          id: `send-${String(nextId++)}`,
          senderId: input.senderId,
          idempotencyKey: input.idempotencyKey,
          requestHash: input.requestHash,
          projectKey: input.projectKey,
          projectId: input.projectId,
          category: input.category,
          messageKey: input.messageKey,
          recipientEmail: input.recipientEmail,
          salesforceContactId: input.salesforceContactId,
          contactId: null,
          contactMatch: null,
          status: "sending",
          reason: null,
          providerMessageId: null,
          submittedAt: null,
          deliveryStatus: null,
          deliveryAt: null,
          subject: input.subject,
          textBody: input.textBody,
          createdAt: input.at.toISOString(),
          updatedAt: input.at.toISOString(),
        };
        rows.set(key, record);
        return { claimed: true, record };
      },
      async findByKey(senderId, key) {
        return rows.get(keyOf(senderId, key)) ?? null;
      },
      async reclaimRefused(id) {
        const row = byId(id);
        return row?.status === "refused"
          ? update(id, { status: "sending", reason: null })
          : null;
      },
      async markStaleUnknown(id, claimedBefore) {
        const row = byId(id);
        if (
          row?.status !== "sending" ||
          new Date(row.updatedAt).getTime() >= claimedBefore.getTime()
        ) {
          return null;
        }
        return update(id, { status: "unknown_outcome", reason: "stale_claim" });
      },
      async finish(id, input) {
        const row = byId(id);
        if (row?.status !== "sending") {
          return null;
        }
        return update(id, {
          status: input.status,
          reason: input.reason,
          providerMessageId: input.providerMessageId ?? null,
          submittedAt: input.submittedAt?.toISOString() ?? null,
        });
      },
      async setContact(id, input) {
        update(id, { contactId: input.contactId, contactMatch: input.contactMatch });
      },
    },
    registry: {
      async findProject(senderId, projectKey) {
        return (
          REGISTRATIONS.find(
            (r) => r.senderId === senderId && r.projectKey === projectKey,
          ) ?? null
        );
      },
    },
    sendability: {
      suppressionList: {
        async findActive(email) {
          const reason = harness.suppressed.get(email);
          return reason === undefined ? null : { reason };
        },
      },
      contactConsent: {
        async isOptedOut(contactId, scope) {
          return harness.projectOptOuts.has(`${contactId}|${scope.id}`);
        },
      },
    },
    contacts: {
      async resolve() {
        if (harness.contactLookupFails) {
          throw new Error("database down");
        }
        return harness.contact;
      },
    },
    postmark: {
      async sendOnce(message) {
        harness.postmarkCalls.push(message);
        return (
          harness.postmarkAnswers.shift() ?? {
            kind: "accepted",
            messageId: `pm-${String(harness.postmarkCalls.length)}`,
            submittedAt: harness.clock.toISOString(),
          }
        );
      },
    },
    timeline: {
      async record(input) {
        if (harness.timelineFails) {
          throw new Error("timeline down");
        }
        harness.timelineCalls.push({
          contactId: input.contactId,
          providerMessageId: input.providerMessageId,
        });
      },
    },
    messageStream: "outbound",
    now: () => harness.clock,
    log: (event) => {
      harness.logs.push(event);
    },
  };

  (harness as { service: Harness["service"] }).service =
    createExternalEmailSendService(ports);
  return harness;
}

const KEY = "endurance:production:message_log:101";

describe("external email send service", () => {
  it("sends once on Houston's transactional stream and records the timeline", async () => {
    const h = createHarness();

    const outcome = await h.service.send(PRODUCTION, KEY, request());

    expect(outcome).toEqual({
      status: "sent",
      sendId: "send-1",
      providerMessageId: "pm-1",
      submittedAt: "2026-12-11T12:00:00.000Z",
    });
    expect(h.postmarkCalls).toHaveLength(1);
    expect(h.postmarkCalls[0]).toMatchObject({
      From: '"Whitebark Pine" <whitebark@adventurescientists.org>',
      To: "volunteer@example.org",
      ReplyTo: "whitebark@adventurescientists.org",
      Tag: "youre_in",
      MessageStream: "outbound",
      TrackOpens: false,
      TrackLinks: "None",
      Metadata: {
        enrollmentId: "42",
        externalSendId: "send-1",
        externalSender: "endurance-production",
      },
    });
    expect(h.timelineCalls).toEqual([
      { contactId: "contact:1", providerMessageId: "pm-1" },
    ]);
    expect(h.rows.get(`endurance-production|${KEY}`)?.contactMatch).toBe("matched");
  });

  it("replays the answer for the same key without sending again", async () => {
    const h = createHarness();
    const first = await h.service.send(PRODUCTION, KEY, request());
    const second = await h.service.send(PRODUCTION, KEY, request());

    expect(second).toEqual(first);
    expect(h.postmarkCalls).toHaveLength(1);
    expect(h.timelineCalls).toHaveLength(1);
  });

  it("refuses the same key with a different body and sends nothing", async () => {
    const h = createHarness();
    await h.service.send(PRODUCTION, KEY, request());

    const outcome = await h.service.send(
      PRODUCTION,
      KEY,
      request({ subject: "Something else" }),
    );

    expect(outcome).toEqual({ status: "idempotency_key_reused", sendId: "send-1" });
    expect(h.postmarkCalls).toHaveLength(1);
  });

  it("keeps keys apart per caller", async () => {
    const h = createHarness();
    await h.service.send(PRODUCTION, KEY, request());
    const staging = await h.service.send(
      STAGING,
      KEY,
      request({ to: { email: "tester@example.org", salesforceContactId: null } }),
    );

    expect(staging.status).toBe("sent");
    expect(h.postmarkCalls).toHaveLength(2);
  });

  it("never sends to a suppressed address", async () => {
    const h = createHarness();
    h.suppressed.set("volunteer@example.org", "hard_bounce");

    const outcome = await h.service.send(PRODUCTION, KEY, request());

    expect(outcome).toEqual({ status: "suppressed", sendId: "send-1", reason: "hard_bounce" });
    expect(h.postmarkCalls).toHaveLength(0);
    expect(await h.service.send(PRODUCTION, KEY, request())).toEqual(outcome);
    expect(h.postmarkCalls).toHaveLength(0);
  });

  it("applies the project opt-out to lifecycle emails only", async () => {
    const h = createHarness();
    h.projectOptOuts.add("contact:1|project:twbp");

    const lifecycle = await h.service.send(PRODUCTION, KEY, request());
    const staffTest = await h.service.send(
      PRODUCTION,
      "endurance:production:message_log:102",
      request({ category: "staff_test" }),
    );

    expect(lifecycle).toMatchObject({ status: "suppressed", reason: "project_opt_out" });
    expect(staffTest.status).toBe("sent");
    expect(h.postmarkCalls).toHaveLength(1);
  });

  it("writes no timeline event for staff tests and ops emails", async () => {
    const h = createHarness();
    await h.service.send(PRODUCTION, "k:1", request({ category: "staff_test" }));
    await h.service.send(PRODUCTION, "k:2", request({ category: "ops" }));

    expect(h.postmarkCalls).toHaveLength(2);
    expect(h.timelineCalls).toHaveLength(0);
  });

  it("turns an unreadable Postmark answer into a final unknown outcome", async () => {
    const h = createHarness();
    h.postmarkAnswers.push({ kind: "unknown", detail: "timeout" });

    const first = await h.service.send(PRODUCTION, KEY, request());
    const second = await h.service.send(PRODUCTION, KEY, request());

    expect(first).toEqual({ status: "unknown_outcome", sendId: "send-1" });
    expect(second).toEqual(first);
    expect(h.postmarkCalls).toHaveLength(1);
    expect(h.logs).toContainEqual(
      expect.objectContaining({ event: "external_email_send.unknown_outcome", detail: "timeout" }),
    );
  });

  it("maps Postmark's inactive recipient (406) to suppressed", async () => {
    const h = createHarness();
    h.postmarkAnswers.push({ kind: "rejected", errorCode: 406, httpStatus: 422 });

    const outcome = await h.service.send(PRODUCTION, KEY, request());

    expect(outcome).toMatchObject({ status: "suppressed", reason: "inactive_recipient" });
  });

  it("lets a definite Postmark rejection be tried again with the same key", async () => {
    const h = createHarness();
    h.postmarkAnswers.push({ kind: "rejected", errorCode: 300, httpStatus: 422 });

    const first = await h.service.send(PRODUCTION, KEY, request());
    const second = await h.service.send(PRODUCTION, KEY, request());

    expect(first).toEqual({ status: "refused", sendId: "send-1", reason: "postmark_300" });
    expect(second).toMatchObject({ status: "sent", sendId: "send-1" });
    expect(h.postmarkCalls).toHaveLength(2);
  });

  it("answers in progress while another call holds the key, then unknown once stale", async () => {
    const h = createHarness();
    // A claim that was never finished (the process died mid-send).
    await h.service.send(PRODUCTION, KEY, request());
    const key = `endurance-production|${KEY}`;
    const row = h.rows.get(key);
    if (row === undefined) throw new Error("no row");
    h.rows.set(key, { ...row, status: "sending", providerMessageId: null });

    expect(await h.service.send(PRODUCTION, KEY, request())).toEqual({
      status: "in_progress",
      sendId: "send-1",
    });

    h.clock = new Date(h.clock.getTime() + EXTERNAL_SEND_STALE_CLAIM_MS + 1);
    expect(await h.service.send(PRODUCTION, KEY, request())).toEqual({
      status: "unknown_outcome",
      sendId: "send-1",
    });
    const looked = await h.service.lookup(PRODUCTION, KEY);
    expect(looked?.outcome).toEqual({ status: "unknown_outcome", sendId: "send-1" });
    expect(h.postmarkCalls).toHaveLength(1);
  });

  it("keeps a sent email sent when the timeline write fails", async () => {
    const h = createHarness();
    h.timelineFails = true;

    const outcome = await h.service.send(PRODUCTION, KEY, request());
    const again = await h.service.send(PRODUCTION, KEY, request());

    expect(outcome.status).toBe("sent");
    expect(again).toEqual(outcome);
    expect(h.postmarkCalls).toHaveLength(1);
    expect(h.rows.get(`endurance-production|${KEY}`)?.contactMatch).toBe("not_recorded");
  });

  it("still sends when no contact matches, and says so on the row", async () => {
    const h = createHarness();
    h.contact = { status: "ambiguous_contact" };

    const outcome = await h.service.send(PRODUCTION, KEY, request());

    expect(outcome.status).toBe("sent");
    expect(h.timelineCalls).toHaveLength(0);
    expect(h.rows.get(`endurance-production|${KEY}`)?.contactMatch).toBe("ambiguous_contact");
  });

  it("releases the key when Houston fails before calling Postmark", async () => {
    const h = createHarness();
    h.contactLookupFails = true;

    const first = await h.service.send(PRODUCTION, KEY, request());
    h.contactLookupFails = false;
    const second = await h.service.send(PRODUCTION, KEY, request());

    expect(first).toEqual({ status: "refused", sendId: "send-1", reason: "houston_error" });
    expect(second.status).toBe("sent");
    expect(h.postmarkCalls).toHaveLength(1);
  });

  it("refuses sends outside the caller's registry without claiming the key", async () => {
    const h = createHarness();

    const results = await Promise.all([
      h.service.send(PRODUCTION, "k:1", request({ project: "OTHER" })),
      h.service.send(
        PRODUCTION,
        "k:2",
        request({ from: { name: "x", address: "someone@else.org" } }),
      ),
      h.service.send(PRODUCTION, "k:3", request({ replyTo: "someone@else.org" })),
      h.service.send(STAGING, "k:4", request()),
      h.service.send(
        PRODUCTION,
        "k:5",
        request({ to: { email: "not-an-address", salesforceContactId: null } }),
      ),
    ]);

    expect(results.map((r) => r.status === "refused" && r.reason)).toEqual([
      "sender_not_allowed",
      "sender_not_allowed",
      "sender_not_allowed",
      "recipient_not_allowed",
      "invalid_recipient",
    ]);
    expect(h.rows.size).toBe(0);
    expect(h.postmarkCalls).toHaveLength(0);
  });

  it("returns null from lookup for a key Houston never claimed", async () => {
    const h = createHarness();
    expect(await h.service.lookup(PRODUCTION, KEY)).toBeNull();
  });

  it("never logs an address or a body", async () => {
    const h = createHarness();
    h.postmarkAnswers.push({ kind: "unknown", detail: "network" });
    await h.service.send(PRODUCTION, KEY, request());

    const logged = JSON.stringify(h.logs);
    expect(logged).not.toContain("example.org");
    expect(logged).not.toContain("Welcome");
  });
});
