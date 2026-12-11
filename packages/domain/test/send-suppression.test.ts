import { describe, expect, it, vi } from "vitest";

import type { SuppressionReason } from "@as-comms/contracts";

import { checkSendSuppression } from "../src/send-suppression.js";

const AT = new Date("2026-12-11T12:00:00.000Z");

function ports(rows: Readonly<Record<string, SuppressionReason>>) {
  const findActive = vi.fn((email: string) =>
    Promise.resolve(rows[email] === undefined ? null : { reason: rows[email] }),
  );
  return { findActive, ports: { suppressionList: { findActive } } };
}

describe("checkSendSuppression", () => {
  it("allows an address that is not on the suppression list", async () => {
    const { ports: p } = ports({});

    await expect(
      checkSendSuppression(p, { email: "ada@example.org", at: AT }),
    ).resolves.toEqual({ suppressed: false });
  });

  it.each([
    "hard_bounce",
    "soft_bounce_strike3",
    "complaint",
    "manual",
  ] as const)(
    "blocks an address suppressed for %s, with that reason",
    async (reason) => {
      const { ports: p } = ports({ "ada@example.org": reason });

      await expect(
        checkSendSuppression(p, { email: "ada@example.org", at: AT }),
      ).resolves.toEqual({ suppressed: true, reason });
    },
  );

  it("looks the address up trimmed and lowercased, at the given time", async () => {
    const { ports: p, findActive } = ports({ "ada@example.org": "complaint" });

    await expect(
      checkSendSuppression(p, { email: "  Ada@Example.ORG ", at: AT }),
    ).resolves.toEqual({ suppressed: true, reason: "complaint" });
    expect(findActive).toHaveBeenCalledWith("ada@example.org", AT);
  });

  it("does not look up an empty address", async () => {
    const { ports: p, findActive } = ports({});

    await expect(
      checkSendSuppression(p, { email: "   ", at: AT }),
    ).resolves.toEqual({ suppressed: false });
    expect(findActive).not.toHaveBeenCalled();
  });
});
