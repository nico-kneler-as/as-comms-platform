import { describe, expect, it } from "vitest";

import {
  buildEnduranceListLinkUrl,
  createEnduranceListLinkToken,
  DEFAULT_ENDURANCE_SITE_URL,
  readEnduranceListLinkConfig,
} from "../src/endurance-list-link.js";
import { createMergeRenderer } from "../src/merge-renderer.js";

// A token Endurance's src/lib/list-link.ts made (listLinkToken), so a drift
// in either app's scheme fails here.
const SECRET = "local-preview-list-link-secret-0123456789";
const ENDURANCE_VECTOR =
  "l1.wbp-summer.c2FtLnRlc3RAZXhhbXBsZS5vcmc.Qqp9qa0a4z8KF4Vgfrw0R04VnFsnZoZExo-bEUZVwd8";

describe("Endurance email list link", () => {
  it("signs exactly as Endurance does, trimming and lowercasing the address", () => {
    expect(
      createEnduranceListLinkToken({ list: "wbp-summer", email: " Sam.Test@Example.org ", secret: SECRET }),
    ).toBe(ENDURANCE_VECTOR);
  });

  it("builds the /lists URL, and nothing without config or for a non-address", () => {
    const config = { secret: SECRET, baseUrl: "https://volunteer.example.org" };
    expect(buildEnduranceListLinkUrl({ list: "wbp-summer", email: "sam.test@example.org", config })).toBe(
      `https://volunteer.example.org/lists/${ENDURANCE_VECTOR}`,
    );
    expect(buildEnduranceListLinkUrl({ list: "wbp-summer", email: "sam.test@example.org", config: null })).toBeNull();
    expect(buildEnduranceListLinkUrl({ list: "wbp-summer", email: "not an address", config })).toBeNull();
  });

  it("reads LIST_LINK_SECRET (32+ characters) and defaults the site URL", () => {
    expect(readEnduranceListLinkConfig({})).toBeNull();
    expect(readEnduranceListLinkConfig({ LIST_LINK_SECRET: "short" })).toBeNull();
    expect(readEnduranceListLinkConfig({ LIST_LINK_SECRET: SECRET })).toEqual({
      secret: SECRET,
      baseUrl: DEFAULT_ENDURANCE_SITE_URL,
    });
    expect(
      readEnduranceListLinkConfig({ LIST_LINK_SECRET: SECRET, ENDURANCE_SITE_URL: "https://x.example.org/" }),
    ).toEqual({ secret: SECRET, baseUrl: "https://x.example.org" });
  });

  it("renders {{summerListLink}} from the context and never reports it missing", () => {
    const renderer = createMergeRenderer();
    const url = `https://volunteer.example.org/lists/${ENDURANCE_VECTOR}`;
    const rendered = renderer.render(
      { subject: "Hi", bodyHtml: '<a href="{{summerListLink}}">Summer</a>', bodyText: "{{summerListLink}}" },
      { firstName: "Sam", projectName: null, aliasEmail: null, viewInBrowserUrl: null, summerListUrl: url },
    );
    expect(rendered.html).toBe(`<a href="${url}">Summer</a>`);
    expect(rendered.text).toBe(url);
    const missing = renderer.validateTokens({ subject: "", bodyHtml: "{{summerListLink}}" }, [
      {
        contactId: "c1",
        newsletterSubscriberId: null,
        frozenEmail: "sam.test@example.org",
        frozenFirstName: "Sam",
        frozenProjectName: null,
        frozenProjectId: null,
        frozenAliasEmail: null,
      },
    ]);
    expect(missing).toEqual({});
  });
});
