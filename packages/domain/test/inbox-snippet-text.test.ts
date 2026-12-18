import { describe, expect, it } from "vitest";

import { toInboxSnippetText } from "../src/inbox-snippet-text.js";

describe("toInboxSnippetText", () => {
  it("turns stored HTML into plain text without tags or style text", () => {
    expect(
      toInboxSnippetText(
        '<p><span style="font-size: 14px;">Hi Mar,</span></p><p>Your trip&nbsp;is &amp; ready.</p>',
      ),
    ).toBe("Hi Mar, Your trip is & ready.");
  });

  it("drops style, script and head blocks and HTML comments", () => {
    expect(
      toInboxSnippetText(
        "<html><head><title>x</title><style>.a{color:red}</style></head><!-- tracking --><body><script>var a=1;</script>Hello there</body></html>",
      ),
    ).toBe("Hello there");
  });

  it("drops bare CSS rule text left over from a text part", () => {
    expect(
      toInboxSnippetText(
        "body, table, td, p {font-family: Arial, sans-serif !important;}\ntable {border-collapse: collapse;}\nWelcome to the project",
      ),
    ).toBe("Welcome to the project");
  });

  it("collapses whitespace in plain text and leaves normal text alone", () => {
    expect(toInboxSnippetText("Thank you\n\n  see you   soon")).toBe(
      "Thank you see you soon",
    );
    expect(toInboxSnippetText("5 < 6 and 7 > 3")).toBe("5 < 6 and 7 > 3");
  });

  it("decodes numeric entities", () => {
    expect(toInboxSnippetText("I&#8217;m in &#x1F332;")).toBe("I’m in 🌲");
  });

  it("returns an empty string for empty input", () => {
    expect(toInboxSnippetText("")).toBe("");
    expect(toInboxSnippetText("   ")).toBe("");
  });
});
