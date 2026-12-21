import { describe, expect, it } from "vitest";

import {
  classifyEmailAddress,
  isAdventureScientistsDomainEmail,
  isAsTeamAddressRole,
  isCoordinatorEmailAddress,
  isStaffContact,
  isStaffEmailAddress,
  STAFF_EMAIL_DOMAIN,
  STAFF_EMAIL_SQL_LIKE_PATTERN,
} from "../src/staff-address.js";

const projectAddresses = new Set([
  "volunteers@adventurescientists.org",
  "pnwbio@adventurescientists.org",
  "forests@adventurescientists.org",
]);

describe("classifyEmailAddress (D-067)", () => {
  it.each([
    ["project alias", "pnwbio@adventurescientists.org", "project"],
    ["monitored mailbox", "volunteers@adventurescientists.org", "project"],
    ["personal staff address", "lila@adventurescientists.org", "staff"],
    ["former staff address", "hailey@adventurescientists.org", "staff"],
    ["role address", "info@adventurescientists.org", "staff"],
    ["admin role address", "admin+1@adventurescientists.org", "staff"],
    ["coordinator role address", "wa-rural-coordinator@adventurescientists.org", "coordinator"],
    ["coordinator role address, mixed case", " OR-Urban-Coordinator@AdventureScientists.org", "coordinator"],
    ["'coordinator' alone is staff", "coordinator@adventurescientists.org", "staff"],
    ["'coordinator' mid-local-part is staff", "coordinator-team@adventurescientists.org", "staff"],
    ["coordinator pattern off the AS domain", "wa-rural-coordinator@example.org", "external"],
    ["staff member's personal Gmail", "lila.sadler@gmail.com", "external"],
    ["volunteer", "barbara@example.org", "external"],
    ["look-alike domain", "someone@notadventurescientists.org.evil.com", "external"],
    ["subdomain", "someone@news.adventurescientists.org", "external"],
    ["empty", "   ", "external"],
  ] as const)("%s → %s", (_label, email, expected) => {
    expect(classifyEmailAddress(email, projectAddresses)).toBe(expected);
  });

  it("ignores case and surrounding whitespace", () => {
    expect(
      classifyEmailAddress("  PNWBio@AdventureScientists.ORG ", projectAddresses),
    ).toBe("project");
    expect(classifyEmailAddress(" Lila@ADVENTURESCIENTISTS.org", projectAddresses)).toBe(
      "staff",
    );
  });

  it("matches project addresses given in mixed case", () => {
    expect(
      classifyEmailAddress(
        "forests@adventurescientists.org",
        new Set(["Forests@AdventureScientists.org"]),
      ),
    ).toBe("project");
  });

  it("counts an alias as staff when no project addresses are given", () => {
    expect(classifyEmailAddress("pnwbio@adventurescientists.org", new Set())).toBe(
      "staff",
    );
  });

  it("can treat a non-domain configured internal address as project", () => {
    expect(
      classifyEmailAddress("ops@partner.org", new Set(["ops@partner.org"])),
    ).toBe("project");
  });
});

describe("domain helpers", () => {
  it("exposes the domain and SQL pattern", () => {
    expect(STAFF_EMAIL_DOMAIN).toBe("adventurescientists.org");
    expect(STAFF_EMAIL_SQL_LIKE_PATTERN).toBe("%@adventurescientists.org");
  });

  it("isAdventureScientistsDomainEmail covers aliases and staff alike", () => {
    expect(isAdventureScientistsDomainEmail("pnwbio@adventurescientists.org")).toBe(
      true,
    );
    expect(isAdventureScientistsDomainEmail("Lila@AdventureScientists.org")).toBe(
      true,
    );
    expect(isAdventureScientistsDomainEmail("lila@gmail.com")).toBe(false);
  });

  it("isStaffEmailAddress excludes project addresses", () => {
    expect(isStaffEmailAddress("lila@adventurescientists.org", projectAddresses)).toBe(
      true,
    );
    expect(
      isStaffEmailAddress("pnwbio@adventurescientists.org", projectAddresses),
    ).toBe(false);
  });
});

describe("coordinators (D-070)", () => {
  it("counts coordinators with staff as AS team, never identity evidence", () => {
    expect(isAsTeamAddressRole("staff")).toBe(true);
    expect(isAsTeamAddressRole("coordinator")).toBe(true);
    expect(isAsTeamAddressRole("project")).toBe(false);
    expect(isAsTeamAddressRole("external")).toBe(false);
    expect(
      isStaffEmailAddress("ca-urban-coordinator@adventurescientists.org"),
    ).toBe(true);
  });

  it("isCoordinatorEmailAddress is true only for the role pattern", () => {
    expect(
      isCoordinatorEmailAddress("ca-rural-coordinator@adventurescientists.org"),
    ).toBe(true);
    expect(isCoordinatorEmailAddress("lila@adventurescientists.org")).toBe(false);
    expect(isCoordinatorEmailAddress("wa-rural-coordinator@gmail.com")).toBe(false);
  });

  it("a project alias that matches the pattern stays the project", () => {
    expect(
      classifyEmailAddress(
        "wa-rural-coordinator@adventurescientists.org",
        new Set(["wa-rural-coordinator@adventurescientists.org"]),
      ),
    ).toBe("project");
  });
});

describe("isStaffContact", () => {
  it("is staff when the primary email is staff", () => {
    expect(
      isStaffContact({ primaryEmail: "lila@adventurescientists.org" }, []),
    ).toBe(true);
  });

  it("is staff when any email identity is staff", () => {
    expect(
      isStaffContact({ primaryEmail: "lila.sadler@gmail.com" }, [
        "lila.sadler@gmail.com",
        "LILA@adventurescientists.org",
      ]),
    ).toBe(true);
  });

  it("is not staff for a volunteer or a staff member's personal-only contact", () => {
    expect(isStaffContact({ primaryEmail: "barbara@example.org" }, [])).toBe(false);
    expect(isStaffContact({ primaryEmail: null }, ["lila.sadler@gmail.com"])).toBe(
      false,
    );
  });

  it("does not count an alias contact as staff when project addresses are given", () => {
    expect(
      isStaffContact(
        { primaryEmail: "pnwbio@adventurescientists.org" },
        ["pnwbio@adventurescientists.org"],
        projectAddresses,
      ),
    ).toBe(false);
  });
});
