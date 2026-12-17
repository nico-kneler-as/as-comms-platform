import { createHmac, timingSafeEqual } from "node:crypto";

import type { CampaignKind, ContactConsentRecord } from "@as-comms/contracts";
import { createConsentLedger, formatOrgAddress } from "@as-comms/domain";

import type { Stage1WebRuntime } from "@/src/server/stage1-runtime";

export interface UnsubscribePageModel {
  readonly state: "pending" | "success" | "invalid";
  readonly token: string;
  /** The POST route the confirm button submits to. */
  readonly confirmAction: "confirm" | "all";
  readonly variant: "project" | "newsletter" | "list";
  readonly headline: string;
  readonly body: string;
  readonly email: string | null;
  readonly ctaPrompt: string | null;
  readonly ctaLabel: string | null;
  readonly showAllBanner: boolean;
  readonly showAllCta: boolean;
  readonly footerAddress: string | null;
}

interface ResolvedProjectScope {
  readonly id: string | null;
  readonly name: string | null;
}

export interface UnsubscribeTarget {
  readonly contactId: string | null;
  readonly newsletterSubscriberId: string | null;
  readonly email: string;
  readonly runId: string;
  readonly kind: CampaignKind;
  readonly project: ResolvedProjectScope;
  readonly list: ResolvedProjectScope;
}

const DIRECT_NEWSLETTER_TOKEN_PREFIX = "ns";

function readDirectNewsletterTokenSecret(): string {
  const configured = process.env.AUTH_SECRET?.trim();
  if (configured && configured.length > 0) {
    return configured;
  }

  if (process.env.NODE_ENV !== "production") {
    return "dev-newsletter-unsubscribe-secret";
  }

  throw new Error("AUTH_SECRET is required for newsletter unsubscribe links.");
}

function signDirectNewsletterToken(newsletterSubscriberId: string): string {
  return createHmac("sha256", readDirectNewsletterTokenSecret())
    .update(`newsletter-subscriber:${newsletterSubscriberId}`)
    .digest("base64url");
}

function parseDirectNewsletterToken(
  token: string,
): { readonly newsletterSubscriberId: string } | null {
  const [prefix, newsletterSubscriberId, signature, extra] = token.split(".");

  if (
    prefix !== DIRECT_NEWSLETTER_TOKEN_PREFIX ||
    newsletterSubscriberId === undefined ||
    signature === undefined ||
    extra !== undefined ||
    newsletterSubscriberId.trim().length === 0 ||
    signature.trim().length === 0
  ) {
    return null;
  }

  let expectedSignature: string;

  try {
    expectedSignature = signDirectNewsletterToken(newsletterSubscriberId);
  } catch {
    return null;
  }

  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expectedSignature);

  if (
    actualBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(actualBuffer, expectedBuffer)
  ) {
    return null;
  }

  return { newsletterSubscriberId };
}

async function resolveDirectNewsletterUnsubscribeTarget(
  runtime: Stage1WebRuntime,
  token: string,
): Promise<UnsubscribeTarget | null> {
  const parsed = parseDirectNewsletterToken(token);
  if (parsed === null) {
    return null;
  }

  const subscriber = await runtime.campaigns.newsletterSubscribers.findById(
    parsed.newsletterSubscriberId,
  );
  if (subscriber === null) {
    return null;
  }

  return {
    contactId: null,
    newsletterSubscriberId: subscriber.id,
    email: subscriber.email,
    runId: `newsletter-subscriber:${subscriber.id}`,
    kind: "newsletter",
    project: { id: null, name: null },
    list: { id: null, name: null },
  };
}

export function createDirectNewsletterUnsubscribeToken(
  newsletterSubscriberId: string,
): string {
  return [
    DIRECT_NEWSLETTER_TOKEN_PREFIX,
    newsletterSubscriberId,
    signDirectNewsletterToken(newsletterSubscriberId),
  ].join(".");
}

function buildInvalidModel(token: string, footerAddress: string | null): UnsubscribePageModel {
  return {
    state: "invalid",
    token,
    confirmAction: "confirm",
    variant: "project",
    headline: "We couldn't find this unsubscribe link.",
    body:
      "If you want to unsubscribe, contact info@adventurescientists.org.",
    email: null,
    ctaPrompt: null,
    ctaLabel: null,
    showAllBanner: false,
    showAllCta: false,
    footerAddress,
  };
}

async function resolveProjectScope(
  runtime: Stage1WebRuntime,
  projectId: string | null,
  fallbackName: string | null,
): Promise<ResolvedProjectScope> {
  if (projectId === null) {
    return {
      id: null,
      name: fallbackName,
    };
  }

  const project = await runtime.settings.projects.findById(projectId);
  const hostProjectId = project?.connectedToProjectId ?? projectId;
  const effective = hostProjectId === projectId
    ? project
    : await runtime.settings.projects.findById(hostProjectId);

  return {
    id: hostProjectId,
    name: effective?.projectName ?? project?.projectName ?? fallbackName,
  };
}

export async function resolveUnsubscribeTarget(
  runtime: Stage1WebRuntime,
  token: string,
): Promise<UnsubscribeTarget | null> {
  const snapshot = await runtime.campaigns.audienceSnapshots.findByUnsubscribeToken(
    token,
  );
  if (snapshot === null) {
    return resolveDirectNewsletterUnsubscribeTarget(runtime, token);
  }

  const run = await runtime.campaigns.campaignRuns.findById(snapshot.campaignRunId);
  if (run === null) {
    return null;
  }

  const list =
    run.audienceListId == null
      ? null
      : await runtime.campaigns.audienceLists.findById(run.audienceListId);
  if (run.audienceListId != null && list === null) {
    return null;
  }

  return {
    contactId: snapshot.contactId,
    newsletterSubscriberId: snapshot.newsletterSubscriberId,
    email: snapshot.frozenEmail,
    runId: run.id,
    kind: run.kind,
    project:
      run.kind === "project"
        ? await resolveProjectScope(
            runtime,
            snapshot.frozenProjectId ?? run.projectId ?? null,
            snapshot.frozenProjectName,
          )
        : { id: null, name: null },
    list:
      list === null
        ? { id: null, name: null }
        : { id: list.id, name: list.name },
  };
}

function hasAllOptOut(records: readonly ContactConsentRecord[]): boolean {
  return records.some((record) => record.scopeType === "all");
}

function hasScopeOptOut(
  records: readonly ContactConsentRecord[],
  scope: UnsubscribeScope,
): boolean {
  if (scope.type === "list") {
    return false;
  }
  if (scope.type === "newsletter") {
    return records.some((record) => record.scopeType === "newsletter");
  }
  return records.some(
    (record) => record.scopeType === "project" && record.scopeId === scope.id,
  );
}

export interface UnsubscribeScope {
  readonly type: "project" | "newsletter" | "list";
  readonly id?: string;
}

export function resolveUnsubscribeScope(
  target: UnsubscribeTarget,
): UnsubscribeScope | null {
  if (target.list.id !== null) {
    return { type: "list", id: target.list.id };
  }
  if (target.kind === "newsletter") {
    return { type: "newsletter" };
  }
  const projectId = target.project.id;
  if (projectId === null) {
    return null;
  }
  return { type: "project", id: projectId };
}

export async function loadUnsubscribePageModel(input: {
  readonly runtime: Stage1WebRuntime;
  readonly token: string;
  readonly requestedAllBanner: boolean;
  /** Arrived from the footer's "unsubscribe from all" link. */
  readonly requestedAllScope?: boolean;
  readonly confirmed: boolean;
}): Promise<UnsubscribePageModel> {
  const footerAddress = formatOrgAddress(await input.runtime.campaigns.orgSettings.read());
  const target = await resolveUnsubscribeTarget(input.runtime, input.token);

  if (target === null) {
    return buildInvalidModel(input.token, footerAddress);
  }

  if (target.kind === "project" && target.project.id === null) {
    return buildInvalidModel(input.token, footerAddress);
  }
  // A CSV-imported recipient has no contact but carries a frozen email; it can
  // still unsubscribe (applied by email to the suppression list on confirm).
  // Only a no-contact, non-newsletter target with no email is truly invalid.
  if (
    target.contactId === null &&
    target.kind !== "newsletter" &&
    target.email.trim().length === 0
  ) {
    return buildInvalidModel(input.token, footerAddress);
  }

  const scope = resolveUnsubscribeScope(target);
  if (scope === null) {
    return buildInvalidModel(input.token, footerAddress);
  }

  const consentRows =
    target.contactId === null
      ? []
      : await createConsentLedger({
          repositories: input.runtime.campaigns,
        }).listForContact(target.contactId);
  const newsletterSuppression =
    target.kind === "newsletter" && target.contactId === null
      ? await input.runtime.campaigns.newsletterSuppressions.findByEmail(
          target.email,
        )
      : null;
  const listOptedOut =
    scope.type === "list" && scope.id !== undefined
      ? (
          await input.runtime.campaigns.emailOptOuts.listEmails(
            { type: "list", listId: scope.id },
            new Date(),
          )
        ).has(target.email.trim().toLowerCase())
      : false;
  // A recipient without a contact has no consent rows: the email ledger is the
  // only place that says they left every list.
  const allOptedOut =
    hasAllOptOut(consentRows) ||
    (
      await input.runtime.campaigns.emailOptOuts.listEmails(
        { type: "all" },
        new Date(),
      )
    ).has(target.email.trim().toLowerCase());
  const alreadyOptedOut =
    scope.type === "list"
      ? listOptedOut
      : target.kind === "newsletter" && target.contactId === null
      ? allOptedOut || newsletterSuppression !== null
      : allOptedOut || hasScopeOptOut(consentRows, scope);
  const requestedAllScope = input.requestedAllScope === true;
  const isSuccess =
    input.confirmed || (requestedAllScope ? allOptedOut : alreadyOptedOut);
  const showAllBanner =
    (input.requestedAllBanner || requestedAllScope) && allOptedOut;

  if (requestedAllScope && !isSuccess) {
    return {
      state: "pending",
      token: input.token,
      confirmAction: "all",
      variant: scope.type,
      headline: "Unsubscribe from all Adventure Scientists emails?",
      body:
        "Click confirm to stop receiving every Adventure Scientists campaign email, across every project and the newsletter. Your project-team correspondence — replies to direct conversations, trip logistics, gear pickups — will keep flowing as usual.",
      email: target.email,
      ctaPrompt: null,
      ctaLabel: null,
      showAllBanner: false,
      showAllCta: false,
      footerAddress,
    };
  }

  if (scope.type === "list") {
    const listName = target.list.name ?? "this list";
    if (!isSuccess) {
      return {
        state: "pending",
        token: input.token,
        confirmAction: "confirm",
        variant: "list",
        headline: `Unsubscribe from ${listName} emails?`,
        body: `Click confirm to stop receiving ${listName} emails. Other Adventure Scientists emails are not affected.`,
        email: target.email,
        ctaPrompt: null,
        ctaLabel: null,
        showAllBanner: false,
        showAllCta: false,
        footerAddress,
      };
    }
    return {
      state: "success",
      token: input.token,
      confirmAction: "confirm",
      variant: "list",
      headline: `You've been unsubscribed from ${listName} emails.`,
      body: `You won't receive any more ${listName} emails. Other Adventure Scientists emails are not affected.`,
      email: target.email,
      ctaPrompt: "Want to unsubscribe from all Adventure Scientists emails instead?",
      ctaLabel: "Unsubscribe from all AS emails →",
      showAllBanner,
      showAllCta: !allOptedOut,
      footerAddress,
    };
  }

  if (target.kind === "newsletter") {
    if (!isSuccess) {
      return {
        state: "pending",
        token: input.token,
        confirmAction: "confirm",
        variant: "newsletter",
        headline: "Unsubscribe from the AS newsletter?",
        body:
          "Click confirm to stop receiving the monthly Adventure Scientists newsletter. Project-specific emails will keep coming if you're an active volunteer.",
        email: target.email,
        ctaPrompt: null,
        ctaLabel: null,
        showAllBanner: false,
        showAllCta: false,
        footerAddress,
      };
    }
    return {
      state: "success",
      token: input.token,
      confirmAction: "confirm",
      variant: "newsletter",
      headline: "You've been unsubscribed from the AS newsletter.",
      body:
        "You won't receive the monthly Adventure Scientists newsletter anymore. If you're an active volunteer, project-specific emails will keep coming.",
      email: target.email,
      ctaPrompt:
        "Want to stop every Adventure Scientists email — project updates included?",
      ctaLabel: "Unsubscribe from all AS emails →",
      showAllBanner,
      showAllCta: !allOptedOut,
      footerAddress,
    };
  }

  const projectName = target.project.name ?? "this project";
  if (!isSuccess) {
    return {
      state: "pending",
      token: input.token,
      confirmAction: "confirm",
      variant: "project",
      headline: `Unsubscribe from ${projectName} emails?`,
      body:
        "Click confirm to stop receiving campaign emails from this project. Your project-team correspondence — replies to direct conversations, trip logistics, gear pickups — will keep flowing as usual.",
      email: target.email,
      ctaPrompt: null,
      ctaLabel: null,
      showAllBanner: false,
      showAllCta: false,
      footerAddress,
    };
  }
  return {
    state: "success",
    token: input.token,
    confirmAction: "confirm",
    variant: "project",
    headline: `You've been unsubscribed from ${projectName} emails.`,
    body:
      "You won't receive any more broadcast emails from this project. Your project-team correspondence — replies to direct conversations, trip logistics, gear pickups — will keep flowing as usual.",
    email: target.email,
    ctaPrompt:
      "Want to unsubscribe from all Adventure Scientists emails instead?",
    ctaLabel: "Unsubscribe from all AS emails →",
    showAllBanner,
    showAllCta: !allOptedOut,
    footerAddress,
  };
}
