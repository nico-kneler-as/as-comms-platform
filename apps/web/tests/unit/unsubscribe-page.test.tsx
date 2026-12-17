import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  GET as unsubscribeAllGet,
  POST as unsubscribeAllPost,
} from "../../app/u/[token]/all/route";
import { POST as unsubscribePost } from "../../app/u/[token]/confirm/route";
import UnsubscribeTokenPage from "../../app/u/[token]/page";
import { UnsubscribePageView } from "../../app/u/[token]/_components/unsubscribe-page-view";
import {
  loadUnsubscribePageModel,
  type UnsubscribePageModel,
} from "../../app/u/[token]/_lib/unsubscribe";
import { getStage1WebRuntime } from "../../src/server/stage1-runtime";
import {
  createStage1WebTestRuntime,
  type Stage1WebTestRuntime,
} from "../../src/server/stage1-runtime.test-support";

Object.assign(globalThis, { React });

async function seedTarget(
  runtime: Stage1WebTestRuntime,
  input: {
    readonly kind: "project" | "newsletter";
    readonly token: string;
    readonly contactId?: string | null;
    readonly newsletterSubscriberId?: string | null;
    readonly email?: string;
    readonly audienceListId?: string;
  },
) {
  const campaigns = (await getStage1WebRuntime()).campaigns;
  const email = input.email ?? "taylor@example.org";
  const contactId =
    input.contactId === undefined
      ? input.kind === "project"
        ? "contact-unsubscribe"
        : null
      : input.contactId;
  const newsletterSubscriberId =
    input.newsletterSubscriberId === undefined
      ? input.kind === "newsletter"
        ? input.token === "token-news-null-contact"
          ? "seed-newsletter-null-contact"
          : "seed-newsletter-default"
        : null
      : input.newsletterSubscriberId;

  if (contactId !== null) {
    await runtime.context.repositories.contacts.upsert({
      id: contactId,
      salesforceContactId: null,
      displayName: "Taylor Recipient",
      primaryEmail: email,
      primaryPhone: null,
      createdAt: "2026-05-15T12:00:00.000Z",
      updatedAt: "2026-05-15T12:00:00.000Z",
    });
  }
  let persistedNewsletterSubscriberId: string | null = null;
  if (newsletterSubscriberId !== null) {
    // Drizzle's execute() result type here is intentionally opaque in the web
    // test runtime, so we seed via SQL and narrow the returned id locally.
    const seededSubscriber = await runtime.context.db.execute<{ id: string }>(sql`
            insert into newsletter_subscribers (
              id,
              email,
              first_name,
              last_name,
              status,
              member_rating,
              optin_time,
              optin_ip,
              confirm_time,
              confirm_ip,
              last_changed_at,
              interests,
              tags,
              source,
              created_at,
              updated_at
            ) values (
              gen_random_uuid(),
              ${email},
              ${"Taylor"},
              ${"Recipient"},
              ${"subscribed"},
              ${2},
              ${"2026-05-15T12:00:00.000Z"}::timestamptz,
              null,
              null,
              null,
              ${"2026-05-15T12:00:00.000Z"}::timestamptz,
              null,
              null,
              ${"mailchimp_import"},
              ${"2026-05-15T12:00:00.000Z"}::timestamptz,
              ${"2026-05-15T12:00:00.000Z"}::timestamptz
            )
            on conflict (email) do update
            set
              status = excluded.status,
              updated_at = excluded.updated_at
            returning id
          `);
    persistedNewsletterSubscriberId =
      (seededSubscriber as { rows?: readonly { id?: string }[] }).rows?.[0]?.id?.toString() ??
      null;
  }

  await runtime.context.repositories.projectDimensions.upsert({
    projectId: "project-host",
    projectName: "Forests",
    projectAlias: "forests",
    connectedToProjectId: null,
    source: "manual",
    isActive: true,
    aiKnowledgeUrl: null,
    aiKnowledgeSyncedAt: null,
    aiKnowledgeSources: [],
    aiOperatingContext: "",
    aiAutoSyncSchedule: "never",
    aiOptimizedSynthesizedAt: null,
    aiOptimizedInputHash: null,
  });
  await runtime.context.repositories.projectDimensions.upsert({
    projectId: "project-sub",
    projectName: "Beech Leaf Disease",
    projectAlias: null,
    connectedToProjectId: "project-host",
    source: "manual",
    isActive: true,
    aiKnowledgeUrl: null,
    aiKnowledgeSyncedAt: null,
    aiKnowledgeSources: [],
    aiOperatingContext: "",
    aiAutoSyncSchedule: "never",
    aiOptimizedSynthesizedAt: null,
    aiOptimizedInputHash: null,
  });

  const run = await campaigns.campaignRuns.create({
    id: `run-${input.token}`,
    kind: input.kind,
    launchType: "normal_email",
    projectId: input.kind === "project" ? "project-sub" : null,
    name: null,
    fromEmail: "forests@adventurescientists.org",
    fromName: "Adventure Scientists",
    replyToEmail: "forests@adventurescientists.org",
    subjectTemplate: "Hello",
    bodyHtmlTemplate: "<p>Hello</p>",
    bodyTextTemplate: "Hello",
    preheader: null,
    audienceCriteria: {
      projectId: input.kind === "project" ? "project-sub" : null,
      projectIds: input.kind === "project" ? ["project-sub"] : [],
      statuses: [],
      contactIds: [],
      newsletterSubscriberIds: [],
      expeditionIds: [],
      lastActivityWindow: "all_time",
      hasReplied: "either",
      hasClicked: "either",
      ...(input.audienceListId === undefined
        ? {}
        : {
            initialFilter: "audience_list" as const,
            audienceListId: input.audienceListId,
          }),
    },
    audienceSize: 1,
    createdByUserId: null,
    lastEditedByUserId: null,
  });

  await campaigns.audienceSnapshots.bulkInsert(run.id, [
    {
      id: `snapshot-${input.token}`,
      contactId,
      newsletterSubscriberId: persistedNewsletterSubscriberId,
      frozenEmail: email,
      frozenFirstName: "Taylor",
      frozenProjectName:
        input.kind === "project" ? "Beech Leaf Disease" : null,
      frozenProjectId: input.kind === "project" ? "project-sub" : null,
      frozenAliasEmail: "forests@adventurescientists.org",
      unsubscribeToken: input.token,
      deliveryStatus: "sent",
      providerMessageId: `${input.token}-message-id`,
    },
  ]);

  await campaigns.orgSettings.update({
    physicalAddressLine1: "123 Research Way",
    physicalCity: "Bozeman",
    physicalState: "MT",
    physicalZip: "59715",
    physicalCountry: "USA",
  });
}

function renderModel(model: UnsubscribePageModel): string {
  return renderToStaticMarkup(<UnsubscribePageView model={model} />);
}

describe("public unsubscribe page", () => {
  let runtime: Stage1WebTestRuntime | null = null;

  beforeEach(async () => {
    runtime = await createStage1WebTestRuntime();
    await seedTarget(runtime, { kind: "project", token: "token-project" });
    await seedTarget(runtime, { kind: "newsletter", token: "token-news" });
    await seedTarget(runtime, {
      kind: "newsletter",
      token: "token-news-null-contact",
      contactId: null,
      newsletterSubscriberId: "newsletter-subscriber-1",
    });
    // CSV-imported project recipient: project send, no contact, frozen email.
    await seedTarget(runtime, {
      kind: "project",
      token: "token-project-csv",
      contactId: null,
    });
    // Org-sender CSV recipient: newsletter-kind send, but no contact AND no
    // newsletter subscriber — a one-off uploaded email, not a subscriber.
    await seedTarget(runtime, {
      kind: "newsletter",
      token: "token-org-csv",
      contactId: null,
      newsletterSubscriberId: null,
    });
    await seedTarget(runtime, {
      kind: "newsletter",
      token: "token-insiders",
      contactId: "contact-insiders",
      newsletterSubscriberId: null,
      audienceListId: "insiders",
    });
  });

  afterEach(async () => {
    await runtime?.dispose();
    runtime = null;
  });

  it("GET renders a pending confirmation page without recording an opt-out", async () => {
    const page = await UnsubscribeTokenPage({
      params: Promise.resolve({ token: "token-project" }),
      searchParams: Promise.resolve({}),
    });
    const html = renderToStaticMarkup(page);

    expect(html).toContain("Unsubscribe from Forests emails?");
    expect(html).toContain("Confirm unsubscribe");
    expect(html).toContain("taylor@example.org");
    expect(html).toContain('action="/u/token-project/confirm"');
    if (!runtime) {
      throw new Error("runtime not initialized");
    }
    const campaigns = (await getStage1WebRuntime()).campaigns;
    const consentRows = await campaigns.contactConsent.listForContact(
      "contact-unsubscribe",
    );
    expect(consentRows).toHaveLength(0);
  });

  it("POST records the scope-specific opt-out and redirects with ?confirmed=1", async () => {
    const response = await unsubscribePost(
      new Request("http://localhost/u/token-project/confirm", { method: "POST" }),
      { params: Promise.resolve({ token: "token-project" }) },
    );

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      "/u/token-project?confirmed=1",
    );
    if (!runtime) {
      throw new Error("runtime not initialized");
    }
    const campaigns = (await getStage1WebRuntime()).campaigns;
    const consentRows = await campaigns.contactConsent.listForContact(
      "contact-unsubscribe",
    );
    expect(consentRows).toHaveLength(1);
    expect(consentRows[0]).toMatchObject({
      scopeType: "project",
      scopeId: "project-host",
      source: "recipient_click",
      sourceRunId: "run-token-project",
    });
    // Raw SQL: apps/web tests may not import @as-comms/db (boundary rule).
    const outboxResult = await runtime.context.db.execute(sql`
      select email, contact_id, event_kind from salesforce_subscription_outbox
    `);
    const outboxRows =
      (outboxResult as { rows?: readonly Record<string, unknown>[] }).rows ??
      [];
    expect(outboxRows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        email: "taylor@example.org",
        contact_id: "contact-unsubscribe",
        event_kind: "project_opt_out",
      }),
    ]));
  });

  it("GET with ?confirmed=1 renders the success page", async () => {
    const page = await UnsubscribeTokenPage({
      params: Promise.resolve({ token: "token-project" }),
      searchParams: Promise.resolve({ confirmed: "1" }),
    });
    const html = renderToStaticMarkup(page);

    expect(html).toContain("You&#x27;ve been unsubscribed from Forests emails.");
    expect(html).toContain("taylor@example.org");
  });

  it("renders a valid project unsubscribe page for a no-contact (CSV) recipient", async () => {
    const page = await UnsubscribeTokenPage({
      params: Promise.resolve({ token: "token-project-csv" }),
      searchParams: Promise.resolve({}),
    });
    const html = renderToStaticMarkup(page);

    // Not the "invalid link" page — a working confirm page.
    expect(html).toContain("Unsubscribe from Forests emails?");
    expect(html).toContain("Confirm unsubscribe");
    expect(html).toContain(
      'action="/u/token-project-csv/confirm"',
    );
  });

  it("POST suppresses a no-contact (CSV) recipient by email", async () => {
    if (!runtime) {
      throw new Error("runtime not initialized");
    }
    const campaigns = (await getStage1WebRuntime()).campaigns;
    expect(
      await campaigns.suppressionList.isSuppressed(
        "taylor@example.org",
        new Date(),
      ),
    ).toBe(false);

    const response = await unsubscribePost(
      new Request("http://localhost/u/token-project-csv/confirm", {
        method: "POST",
      }),
      { params: Promise.resolve({ token: "token-project-csv" }) },
    );

    expect(response.status).toBe(303);
    expect(
      await campaigns.suppressionList.isSuppressed(
        "taylor@example.org",
        new Date(),
      ),
    ).toBe(true);
  });

  it("POST suppresses an org-sender CSV recipient (newsletter-kind, no subscriber) via the suppression list, not newsletter suppressions", async () => {
    if (!runtime) {
      throw new Error("runtime not initialized");
    }
    const campaigns = (await getStage1WebRuntime()).campaigns;

    const response = await unsubscribePost(
      new Request("http://localhost/u/token-org-csv/confirm", {
        method: "POST",
      }),
      { params: Promise.resolve({ token: "token-org-csv" }) },
    );

    expect(response.status).toBe(303);
    // Suppressed via the general suppression list (which CSV sends honor).
    expect(
      await campaigns.suppressionList.isSuppressed(
        "taylor@example.org",
        new Date(),
      ),
    ).toBe(true);
    // NOT added to newsletter suppressions (they didn't leave the newsletter).
    expect(
      await campaigns.newsletterSuppressions.findByEmail("taylor@example.org"),
    ).toBeNull();
  });

  it("POST records only a list opt-out for an audience-list recipient", async () => {
    if (!runtime) {
      throw new Error("runtime not initialized");
    }
    const campaigns = (await getStage1WebRuntime()).campaigns;

    const response = await unsubscribePost(
      new Request("http://localhost/u/token-insiders/confirm", {
        method: "POST",
      }),
      { params: Promise.resolve({ token: "token-insiders" }) },
    );

    expect(response.status).toBe(303);
    expect(
      await campaigns.emailOptOuts.listEmails(
        { type: "list", listId: "insiders" },
        new Date(),
      ),
    ).toEqual(new Set(["taylor@example.org"]));
    await expect(
      campaigns.contactConsent.listForContact("contact-insiders"),
    ).resolves.toEqual([]);
    await expect(
      campaigns.newsletterSuppressions.findByEmail("taylor@example.org"),
    ).resolves.toBeNull();
    await expect(
      campaigns.suppressionList.isSuppressed(
        "taylor@example.org",
        new Date(),
      ),
    ).resolves.toBe(false);
  });

  it("renders list-specific pending and success copy", async () => {
    const pendingPage = await UnsubscribeTokenPage({
      params: Promise.resolve({ token: "token-insiders" }),
      searchParams: Promise.resolve({}),
    });
    const successPage = await UnsubscribeTokenPage({
      params: Promise.resolve({ token: "token-insiders" }),
      searchParams: Promise.resolve({ confirmed: "1" }),
    });
    const pendingHtml = renderToStaticMarkup(pendingPage);
    const successHtml = renderToStaticMarkup(successPage);

    expect(pendingHtml).toContain("Unsubscribe from Insiders emails?");
    expect(successHtml).toContain(
      "You&#x27;ve been unsubscribed from Insiders emails.",
    );
    expect(successHtml).toContain(
      "You won&#x27;t receive any more Insiders emails. Other Adventure Scientists emails are not affected.",
    );
    expect(successHtml).toContain("Unsubscribe from all AS emails");
  });

  it("loads a valid newsletter page model for a null-contact recipient", async () => {
    const page = await UnsubscribeTokenPage({
      params: Promise.resolve({ token: "token-news-null-contact" }),
      searchParams: Promise.resolve({}),
    });
    const html = renderToStaticMarkup(page);

    expect(html).toContain("Unsubscribe from the AS newsletter?");
    expect(html).toContain("Confirm unsubscribe");
    expect(html).toContain('action="/u/token-news-null-contact/confirm"');
  });

  it("GET does not record an opt-out for link prefetchers (regression test)", async () => {
    // Simulates Outlook/Gmail link scanners that load the URL.
    // This test is the load-bearing assertion for the GET-unsubscribe
    // fix — link scanners must not be able to silently opt anyone out.
    for (let pass = 0; pass < 3; pass += 1) {
      await UnsubscribeTokenPage({
        params: Promise.resolve({ token: "token-project" }),
        searchParams: Promise.resolve({}),
      });
    }
    if (!runtime) {
      throw new Error("runtime not initialized");
    }
    const campaigns = (await getStage1WebRuntime()).campaigns;
    const consentRows = await campaigns.contactConsent.listForContact(
      "contact-unsubscribe",
    );
    expect(consentRows).toHaveLength(0);
  });

  it("renders a friendly error page for an invalid token", async () => {
    const page = await UnsubscribeTokenPage({
      params: Promise.resolve({ token: "missing-token" }),
      searchParams: Promise.resolve({}),
    });
    const html = renderToStaticMarkup(page);

    expect(html).toContain("We couldn&#x27;t find this unsubscribe link.");
    expect(html).toContain("info@adventurescientists.org");
  });

  it("renders a valid confirm page for a non-newsletter null-contact target", async () => {
    const webRuntime = await getStage1WebRuntime();
    const originalFindSnapshot =
      webRuntime.campaigns.audienceSnapshots.findByUnsubscribeToken.bind(
        webRuntime.campaigns.audienceSnapshots,
      );
    const originalFindRun =
      webRuntime.campaigns.campaignRuns.findById.bind(
        webRuntime.campaigns.campaignRuns,
      );
    const originalFindProject = webRuntime.settings.projects.findById.bind(
      webRuntime.settings.projects,
    );

    webRuntime.campaigns.audienceSnapshots.findByUnsubscribeToken = () =>
      Promise.resolve({
        id: "snapshot-project-null-contact",
        campaignRunId: "run-project-null-contact",
        contactId: null,
        newsletterSubscriberId: null,
        frozenEmail: "taylor@example.org",
        frozenFirstName: "Taylor",
        frozenProjectName: "Forests",
        frozenProjectId: "project-host",
        frozenAliasEmail: "forests@adventurescientists.org",
        unsubscribeToken: "token-project-csv",
        deliveryStatus: "sent",
        providerMessageId: "provider-project-null-contact",
        subjectVariant: null,
        sentAt: null,
        deliveredAt: null,
        bouncedAt: null,
        openedAt: null,
        clickedAt: null,
        complainedAt: null,
        unsubscribedAt: null,
        lastEventAt: null,
        createdAt: "2026-05-15T12:00:00.000Z",
      });
    webRuntime.campaigns.campaignRuns.findById = () =>
      Promise.resolve({
        id: "run-project-null-contact",
        workspace: "volunteers",
        kind: "project",
        launchType: "normal_email",
        state: "scheduled",
        projectId: "project-host",
        name: null,
        fromEmail: "forests@adventurescientists.org",
        fromName: "Adventure Scientists",
        replyToEmail: "forests@adventurescientists.org",
        subjectTemplate: "Hello",
        subjectTemplateB: null,
        abTestEnabled: false,
        bodyHtmlTemplate: "<p>Hello</p>",
        bodyTextTemplate: "Hello",
        bodyDesignJson: null,
        preheader: null,
        audienceCriteria: {
          projectId: "project-host",
          projectIds: ["project-host"],
          statuses: [],
          contactIds: [],
          newsletterSubscriberIds: [],
          expeditionIds: [],
          lastActivityWindow: "all_time",
          hasReplied: "either",
          hasClicked: "either",
        },
        audienceSize: 1,
        scheduledAt: null,
        startedAt: null,
        completedAt: null,
        finalizedAt: null,
        cancelledAt: null,
        cancelledReason: null,
        createdByUserId: null,
        lastEditedByUserId: null,
        createdAt: "2026-05-15T12:00:00.000Z",
        updatedAt: "2026-05-15T12:00:00.000Z",
      });
    webRuntime.settings.projects.findById = (() =>
      Promise.resolve({
        projectId: "project-host",
        projectName: "Forests",
        projectAlias: "forests",
        connectedToProjectId: null,
        source: "manual",
        isActive: true,
        aiKnowledgeUrl: null,
        aiKnowledgeSyncedAt: null,
        aiKnowledgeSources: [],
        aiOperatingContext: "",
        aiAutoSyncSchedule: "never",
        aiOptimizedSynthesizedAt: null,
        aiOptimizedInputHash: null,
      })) as unknown as typeof webRuntime.settings.projects.findById;

    const model = await loadUnsubscribePageModel({
      runtime: webRuntime,
      token: "token-project-csv",
      requestedAllBanner: false,
      confirmed: false,
    });

    webRuntime.campaigns.audienceSnapshots.findByUnsubscribeToken =
      originalFindSnapshot;
    webRuntime.campaigns.campaignRuns.findById = originalFindRun;
    webRuntime.settings.projects.findById = originalFindProject;

    expect(model.state).toBe("pending");
    expect(model.variant).toBe("project");
  });

  it("renders the same success state for an already-unsubscribed token", async () => {
    if (!runtime) {
      throw new Error("runtime not initialized");
    }
    const campaigns = (await getStage1WebRuntime()).campaigns;
    await campaigns.contactConsent.recordOptOut(
      "contact-unsubscribe",
      { type: "project", id: "project-host" },
      "provider_event",
      "run-token-project",
    );

    const page = await UnsubscribeTokenPage({
      params: Promise.resolve({ token: "token-project" }),
      searchParams: Promise.resolve({}),
    });
    const html = renderToStaticMarkup(page);

    expect(html).toContain("You&#x27;ve been unsubscribed from Forests emails.");
    const consentRows = await campaigns.contactConsent.listForContact(
      "contact-unsubscribe",
    );
    expect(consentRows).toHaveLength(1);
  });

  it("records an all-scope opt-out via the POST handler and redirects back with the banner state", async () => {
    const response = await unsubscribeAllPost(
      new Request("http://localhost/u/token-project/all", { method: "POST" }),
      { params: Promise.resolve({ token: "token-project" }) },
    );

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      "/u/token-project?all=1",
    );
    if (!runtime) {
      throw new Error("runtime not initialized");
    }
    const campaigns = (await getStage1WebRuntime()).campaigns;
    const consentRows = await campaigns.contactConsent.listForContact(
      "contact-unsubscribe",
    );
    expect(consentRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          scopeType: "all",
          scopeId: null,
          source: "recipient_click",
          sourceRunId: "run-token-project",
        }),
      ]),
    );
    expect(
      await campaigns.emailOptOuts.listEmails({ type: "all" }, new Date()),
    ).toContain("taylor@example.org");
    // Raw SQL: apps/web tests may not import @as-comms/db (boundary rule).
    const outboxResult = await runtime.context.db.execute(sql`
      select email, contact_id, event_kind from salesforce_subscription_outbox
    `);
    const outboxRows =
      (outboxResult as { rows?: readonly Record<string, unknown>[] }).rows ??
      [];
    expect(outboxRows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        email: "taylor@example.org",
        contact_id: "contact-unsubscribe",
        event_kind: "all_opt_out",
      }),
    ]));
  });

  it("opens a confirmation page from the footer's unsubscribe-from-all link without opting anyone out", async () => {
    const response = await unsubscribeAllGet(
      new Request("http://localhost/u/token-project/all"),
      { params: Promise.resolve({ token: "token-project" }) },
    );

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/u/token-project?scope=all");

    const html = renderToStaticMarkup(
      await UnsubscribeTokenPage({
        params: Promise.resolve({ token: "token-project" }),
        searchParams: Promise.resolve({ scope: "all" }),
      }),
    );
    expect(html).toContain("Unsubscribe from all Adventure Scientists emails?");
    expect(html).toContain('action="/u/token-project/all"');

    const campaigns = (await getStage1WebRuntime()).campaigns;
    expect(
      await campaigns.contactConsent.listForContact("contact-unsubscribe"),
    ).toHaveLength(0);
    expect(
      await campaigns.emailOptOuts.listEmails({ type: "all" }, new Date()),
    ).not.toContain("taylor@example.org");
  });

  it("still asks to confirm leaving everything when only the project was unsubscribed", async () => {
    await unsubscribePost(
      new Request("http://localhost/u/token-project/confirm", { method: "POST" }),
      { params: Promise.resolve({ token: "token-project" }) },
    );
    const html = renderToStaticMarkup(
      await UnsubscribeTokenPage({
        params: Promise.resolve({ token: "token-project" }),
        searchParams: Promise.resolve({ scope: "all" }),
      }),
    );

    expect(html).toContain('action="/u/token-project/all"');
  });

  it.each(["token-project", "token-project-csv", "token-org-csv", "token-insiders"])(
    "confirms the all opt-out and stops offering it for %s",
    async (token) => {
      await unsubscribeAllPost(
        new Request(`http://localhost/u/${token}/all`, { method: "POST" }),
        { params: Promise.resolve({ token }) },
      );

      for (const searchParams of [{ all: "1" }, { scope: "all" }]) {
        const html = renderToStaticMarkup(
          await UnsubscribeTokenPage({
            params: Promise.resolve({ token }),
            searchParams: Promise.resolve(searchParams),
          }),
        );
        expect(html).toContain("now unsubscribed from every Adventure Scientists");
        expect(html).not.toContain(`action="/u/${token}/all"`);
      }
    },
  );

  it("writes a newsletter suppression for a null-contact newsletter confirm click", async () => {
    const response = await unsubscribePost(
      new Request("http://localhost/u/token-news-null-contact/confirm", {
        method: "POST",
      }),
      { params: Promise.resolve({ token: "token-news-null-contact" }) },
    );

    expect(response.status).toBe(303);
    const campaigns = (await getStage1WebRuntime()).campaigns;
    const suppression = await campaigns.newsletterSuppressions.findByEmail(
      "taylor@example.org",
    );

    expect(suppression).toMatchObject({
      email: "taylor@example.org",
      reason: "platform_optout",
      source: "recipient_click",
    });

    await unsubscribePost(
      new Request("http://localhost/u/token-news-null-contact/confirm", {
        method: "POST",
      }),
      { params: Promise.resolve({ token: "token-news-null-contact" }) },
    );

    expect(
      await campaigns.newsletterSuppressions.findByEmail("taylor@example.org"),
    ).toMatchObject({
      email: "taylor@example.org",
      reason: "platform_optout",
      source: "recipient_click",
    });
    // A newsletter-only unsubscribe is not "unsubscribe from all".
    expect(
      await campaigns.emailOptOuts.listEmails({ type: "all" }, new Date()),
    ).not.toContain("taylor@example.org");
  });

  it("writes a newsletter suppression for a null-contact newsletter all click", async () => {
    const response = await unsubscribeAllPost(
      new Request("http://localhost/u/token-news-null-contact/all", {
        method: "POST",
      }),
      { params: Promise.resolve({ token: "token-news-null-contact" }) },
    );

    expect(response.status).toBe(303);
    const campaigns = (await getStage1WebRuntime()).campaigns;

    expect(
      await campaigns.newsletterSuppressions.findByEmail("taylor@example.org"),
    ).toMatchObject({
      email: "taylor@example.org",
      reason: "platform_optout",
      source: "recipient_click",
    });
    // A newsletter subscriber's "all" click must stop list sends too, which
    // ignore newsletter suppressions (PRD #768).
    expect(
      await campaigns.emailOptOuts.listEmails({ type: "all" }, new Date()),
    ).toContain("taylor@example.org");
  });

  it("records all consent for a platform contact owning a newsletter recipient email", async () => {
    if (!runtime) {
      throw new Error("runtime not initialized");
    }
    const email = "newsletter-contact-owner@example.org";
    await runtime.context.repositories.contacts.upsert({
      id: "contact-newsletter-owner",
      salesforceContactId: null,
      displayName: "Newsletter owner",
      primaryEmail: email,
      primaryPhone: null,
      createdAt: "2026-05-15T12:00:00.000Z",
      updatedAt: "2026-05-15T12:00:00.000Z",
    });
    await seedTarget(runtime, {
      kind: "newsletter",
      token: "token-news-contact-owner",
      contactId: null,
      newsletterSubscriberId: "newsletter-contact-owner",
      email,
    });

    const response = await unsubscribeAllPost(
      new Request("http://localhost/u/token-news-contact-owner/all", {
        method: "POST",
      }),
      { params: Promise.resolve({ token: "token-news-contact-owner" }) },
    );

    expect(response.status).toBe(303);
    await expect(
      (await getStage1WebRuntime()).campaigns.contactConsent.listForContact(
        "contact-newsletter-owner",
      ),
    ).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({
        scopeType: "all",
        source: "recipient_click",
        sourceRunId: "run-token-news-contact-owner",
      }),
    ]));
  });

  it("records an all-opt-out outbox row with the newsletter suppression for a subscriber without a contact", async () => {
    if (!runtime) {
      throw new Error("runtime not initialized");
    }
    const email = "newsletter-no-contact@example.org";
    await seedTarget(runtime, {
      kind: "newsletter",
      token: "token-news-no-contact",
      contactId: null,
      newsletterSubscriberId: "newsletter-no-contact",
      email,
    });

    const response = await unsubscribeAllPost(
      new Request("http://localhost/u/token-news-no-contact/all", { method: "POST" }),
      { params: Promise.resolve({ token: "token-news-no-contact" }) },
    );

    expect(response.status).toBe(303);
    await expect(
      (await getStage1WebRuntime()).campaigns.newsletterSuppressions.findByEmail(email),
    ).resolves.toMatchObject({
      email,
      reason: "platform_optout",
      source: "recipient_click",
    });
    const outboxResult = await runtime.context.db.execute(sql`
      select email, contact_id, event_kind from salesforce_subscription_outbox
      where email = ${email}
    `);
    const outboxRows =
      (outboxResult as { rows?: readonly Record<string, unknown>[] }).rows ?? [];
    expect(outboxRows).toEqual([
      expect.objectContaining({
        email,
        contact_id: null,
        event_kind: "all_opt_out",
      }),
    ]);
  });

  it("keeps the no-contact, no-subscriber all-click behavior on the suppression list", async () => {
    if (!runtime) {
      throw new Error("runtime not initialized");
    }
    const email = "csv-no-contact@example.org";
    await seedTarget(runtime, {
      kind: "project",
      token: "token-project-no-contact",
      contactId: null,
      newsletterSubscriberId: null,
      email,
    });

    const response = await unsubscribeAllPost(
      new Request("http://localhost/u/token-project-no-contact/all", {
        method: "POST",
      }),
      { params: Promise.resolve({ token: "token-project-no-contact" }) },
    );

    expect(response.status).toBe(303);
    await expect(
      (await getStage1WebRuntime()).campaigns.suppressionList.isSuppressed(
        email,
        new Date(),
      ),
    ).resolves.toBe(true);
    await expect(
      (await getStage1WebRuntime()).campaigns.emailOptOuts.listEmails(
        { type: "all" },
        new Date(),
      ),
    ).resolves.toContain(email);
    // Nothing else reaches Salesforce for this recipient, so the "all" click
    // queues exactly one all_opt_out (PRD #768).
    const outboxResult = await runtime.context.db.execute(sql`
      select email, contact_id, event_kind from salesforce_subscription_outbox
      where email = ${email}
    `);
    expect(
      (outboxResult as { rows?: readonly Record<string, unknown>[] }).rows ?? [],
    ).toEqual([
      { email, contact_id: null, event_kind: "all_opt_out" },
    ]);
  });

  it("queues one Salesforce all_opt_out for a contact's all click", async () => {
    if (!runtime) {
      throw new Error("runtime not initialized");
    }

    await unsubscribeAllPost(
      new Request("http://localhost/u/token-project/all", { method: "POST" }),
      { params: Promise.resolve({ token: "token-project" }) },
    );

    const outboxResult = await runtime.context.db.execute(sql`
      select event_kind from salesforce_subscription_outbox
      where event_kind = 'all_opt_out'
    `);
    expect(
      ((outboxResult as { rows?: readonly Record<string, unknown>[] }).rows ?? [])
        .length,
    ).toBe(1);
  });

  it("matches the project snapshot", () => {
    const html = renderModel({
      state: "success",
      token: "token-project",
      confirmAction: "confirm",
      variant: "project",
      headline: "You've been unsubscribed from Forests emails.",
      body:
        "You won't receive any more broadcast emails from this project. Your project-team correspondence — replies to direct conversations, trip logistics, gear pickups — will keep flowing as usual.",
      email: "taylor@example.org",
      ctaPrompt:
        "Want to unsubscribe from all Adventure Scientists emails instead?",
      ctaLabel: "Unsubscribe from all AS emails →",
      showAllBanner: false,
      showAllCta: true,
      footerAddress: "123 Research Way • Bozeman, MT, 59715 • USA",
    });

    expect(html).toMatchSnapshot();
  });

  it("matches the newsletter snapshot", () => {
    const html = renderModel({
      state: "success",
      token: "token-news",
      confirmAction: "confirm",
      variant: "newsletter",
      headline: "You've been unsubscribed from the AS newsletter.",
      body:
        "You won't receive the monthly Adventure Scientists newsletter anymore. If you're an active volunteer, project-specific emails will keep coming.",
      email: "taylor@example.org",
      ctaPrompt:
        "Want to stop every Adventure Scientists email — project updates included?",
      ctaLabel: "Unsubscribe from all AS emails →",
      showAllBanner: false,
      showAllCta: true,
      footerAddress: "123 Research Way • Bozeman, MT, 59715 • USA",
    });

    expect(html).toMatchSnapshot();
  });

  it("matches the all-opt-out banner snapshot", () => {
    const html = renderModel({
      state: "success",
      token: "token-project",
      confirmAction: "confirm",
      variant: "project",
      headline: "You've been unsubscribed from Forests emails.",
      body:
        "You won't receive any more broadcast emails from this project. Your project-team correspondence — replies to direct conversations, trip logistics, gear pickups — will keep flowing as usual.",
      email: "taylor@example.org",
      ctaPrompt:
        "Want to unsubscribe from all Adventure Scientists emails instead?",
      ctaLabel: "Unsubscribe from all AS emails →",
      showAllBanner: true,
      showAllCta: false,
      footerAddress: "123 Research Way • Bozeman, MT, 59715 • USA",
    });

    expect(html).toMatchSnapshot();
  });
});
