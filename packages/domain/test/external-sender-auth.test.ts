/* eslint-disable @typescript-eslint/require-await --
   The in-memory stand-ins below fake async ports with plain values; they
   must stay `async` to match the ports they replace. */
import { describe, expect, it } from "vitest";

import type { ExternalSenderRecord } from "@as-comms/contracts";

import {
  authenticateExternalSender,
  authorizeExternalSend,
  generateExternalSenderKey,
  hashExternalSenderKey,
  readBearerToken,
} from "../src/external-sender-auth.js";

const SENDER: ExternalSenderRecord = {
  id: "endurance-staging",
  system: "endurance",
  environment: "staging",
  paused: false,
  recipientAllowlist: ["Tester@Example.org"],
};

describe("external sender authentication", () => {
  it("finds the caller by the hash of its key only", async () => {
    const key = generateExternalSenderKey();
    const stored = new Map([[hashExternalSenderKey(key), SENDER]]);
    const ports = {
      findSenderByKeyHash: async (hash: string) => stored.get(hash) ?? null,
    };

    expect(await authenticateExternalSender(ports, `Bearer ${key}`)).toEqual(SENDER);
    expect(await authenticateExternalSender(ports, `bearer   ${key} `)).toEqual(SENDER);
    expect(await authenticateExternalSender(ports, `Bearer ${generateExternalSenderKey()}`)).toBeNull();
    expect(await authenticateExternalSender(ports, "Bearer not-a-houston-key")).toBeNull();
    expect(await authenticateExternalSender(ports, key)).toBeNull();
    expect(await authenticateExternalSender(ports, null)).toBeNull();
  });

  it("makes distinct keys with the Houston prefix", () => {
    const a = generateExternalSenderKey();
    const b = generateExternalSenderKey();
    expect(a).toMatch(/^hxs_[A-Za-z0-9_-]{43}$/u);
    expect(a).not.toBe(b);
    expect(readBearerToken("Basic abc")).toBeNull();
  });
});

describe("external send authorization", () => {
  const registration = {
    senderId: SENDER.id,
    projectKey: "TWBP",
    projectId: "project:twbp",
    allowedFrom: ["whitebark@adventurescientists.org"],
    allowedReplyTo: ["whitebark@adventurescientists.org"],
  };

  it("allows a registered project, sender and allowlisted recipient (case-insensitive)", () => {
    expect(
      authorizeExternalSend({
        sender: SENDER,
        registration,
        fromAddress: "Whitebark@AdventureScientists.org",
        replyTo: null,
        recipientEmail: "tester@example.org",
      }),
    ).toEqual({ ok: true, registration });
  });

  it("refuses another caller's registration", () => {
    expect(
      authorizeExternalSend({
        sender: { ...SENDER, id: "endurance-production" },
        registration,
        fromAddress: "whitebark@adventurescientists.org",
        replyTo: null,
        recipientEmail: "tester@example.org",
      }),
    ).toEqual({ ok: false, reason: "sender_not_allowed" });
  });
});
