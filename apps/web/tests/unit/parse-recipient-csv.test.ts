import { describe, expect, it } from "vitest";

import { parseRecipientCsv } from "../../src/lib/parse-recipient-csv";

describe("parseRecipientCsv", () => {
  it("parses valid rows with optional names", () => {
    expect(
      parseRecipientCsv(
        "email,firstName,lastName\nalpha@example.org,Alpha,One\nbravo@example.org,,Two",
      ),
    ).toEqual({
      recipients: [
        {
          email: "alpha@example.org",
          firstName: "Alpha",
          lastName: "One",
        },
        {
          email: "bravo@example.org",
          firstName: null,
          lastName: "Two",
        },
      ],
      importedCount: 2,
      invalidSkippedCount: 0,
      duplicatesRemovedCount: 0,
    });
  });

  it("reads spreadsheet-style headers like First Name and Last Name", () => {
    expect(
      parseRecipientCsv(
        "First Name,Last Name,Email\nAda,Lovelace,ada@example.org\n",
      ).recipients,
    ).toEqual([
      { email: "ada@example.org", firstName: "Ada", lastName: "Lovelace" },
    ]);
    expect(
      parseRecipientCsv("E-mail,first_name\ngrace@example.org,Grace\n")
        .recipients,
    ).toEqual([
      { email: "grace@example.org", firstName: "Grace", lastName: null },
    ]);
  });

  it("reads an Email Address column, and prefers Email when both exist", () => {
    expect(
      parseRecipientCsv("Email Address,First Name\nada@example.org,Ada\n")
        .recipients,
    ).toEqual([{ email: "ada@example.org", firstName: "Ada", lastName: null }]);
    expect(
      parseRecipientCsv(
        "Email Address,Email\nold@example.org,new@example.org\n",
      ).recipients.map((recipient) => recipient.email),
    ).toEqual(["new@example.org"]);
  });

  it("skips invalid emails and empty rows", () => {
    expect(
      parseRecipientCsv(
        "email,firstName\nvalid@example.org,Valid\n,\nnot-an-email,Bad\n  \n",
      ),
    ).toEqual({
      recipients: [
        {
          email: "valid@example.org",
          firstName: "Valid",
          lastName: null,
        },
      ],
      importedCount: 1,
      invalidSkippedCount: 3,
      duplicatesRemovedCount: 0,
    });
  });

  it("deduplicates emails case-insensitively and keeps the first row", () => {
    expect(
      parseRecipientCsv(
        "email,firstName\nALPHA@example.org,Alpha\nalpha@example.org,Second\nbravo@example.org,Bravo",
      ),
    ).toEqual({
      recipients: [
        {
          email: "alpha@example.org",
          firstName: "Alpha",
          lastName: null,
        },
        {
          email: "bravo@example.org",
          firstName: "Bravo",
          lastName: null,
        },
      ],
      importedCount: 2,
      invalidSkippedCount: 0,
      duplicatesRemovedCount: 1,
    });
  });

  it("supports quoted fields with commas and escaped quotes", () => {
    expect(
      parseRecipientCsv(
        'email,firstName,lastName\n"alpha@example.org","Alpha, ""A""","One, Jr."',
      ),
    ).toEqual({
      recipients: [
        {
          email: "alpha@example.org",
          firstName: 'Alpha, "A"',
          lastName: "One, Jr.",
        },
      ],
      importedCount: 1,
      invalidSkippedCount: 0,
      duplicatesRemovedCount: 0,
    });
  });

  it("handles CRLF line endings and a leading BOM", () => {
    expect(
      parseRecipientCsv(
        "\uFEFFemail,firstName,lastName\r\nalpha@example.org, Alpha , One \r\n",
      ),
    ).toEqual({
      recipients: [
        {
          email: "alpha@example.org",
          firstName: "Alpha",
          lastName: "One",
        },
      ],
      importedCount: 1,
      invalidSkippedCount: 0,
      duplicatesRemovedCount: 0,
    });
  });

  it("throws when the email column is missing", () => {
    expect(() =>
      parseRecipientCsv("firstName,lastName\nAlpha,One"),
    ).toThrow('CSV must include an "Email" or "Email Address" column.');
  });

  it("throws when the file is empty", () => {
    expect(() => parseRecipientCsv(" \n\r\n ")).toThrow("CSV file is empty.");
  });
});
