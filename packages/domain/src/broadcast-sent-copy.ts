import type { CampaignKind, LaunchType } from "@as-comms/contracts";

import { renderBroadcastEmail } from "./broadcast-email-render.js";
import { createMergeRenderer } from "./merge-renderer.js";

/**
 * The copy of a Houston broadcast one contact received, for the contact
 * timeline's "View email".
 *
 * Built the way the send path builds each message (campaign-send-orchestrator:
 * renderBroadcastEmail, then the merge renderer with the recipient's frozen
 * snapshot fields and A/B subject), with two deliberate differences:
 *  - unsubscribe links point nowhere, so an operator reading the email can
 *    never unsubscribe the volunteer by clicking;
 *  - no "view in browser" line (opening the timeline must not create a public
 *    web version).
 * Signature and footer address are today's values, not a snapshot from send.
 */

const INERT_HREF = "#";

export interface BroadcastSentCopyInput {
  readonly run: {
    readonly launchType: LaunchType;
    readonly kind: CampaignKind;
    readonly preheader: string | null;
    readonly subjectTemplate: string | null;
    readonly subjectTemplateB: string | null;
    readonly bodyHtmlTemplate: string | null;
    readonly bodyTextTemplate: string | null;
    readonly fromEmail: string | null;
  };
  readonly snapshot: {
    readonly subjectVariant: "a" | "b" | null;
    readonly frozenFirstName: string | null;
    readonly frozenProjectName: string | null;
    readonly frozenAliasEmail: string | null;
  };
  readonly projectAlias: string | null;
  readonly signature: string | null;
  readonly footerAddress: string | null;
  readonly senderDisplayName: string | null;
  readonly listName: string | null;
}

export interface BroadcastSentCopy {
  readonly subject: string;
  /** Null when the run had no HTML body (plain text only). */
  readonly html: string | null;
  readonly text: string;
}

export function renderBroadcastSentCopy(
  input: BroadcastSentCopyInput,
): BroadcastSentCopy {
  const { run, snapshot } = input;
  const composed = renderBroadcastEmail({
    launchType: run.launchType,
    kind: run.kind,
    projectName: snapshot.frozenProjectName,
    projectAlias: input.projectAlias,
    footerAddress: input.footerAddress,
    preheader: run.preheader,
    bodyHtmlTemplate: run.bodyHtmlTemplate ?? "",
    bodyTextTemplate: run.bodyTextTemplate ?? "",
    signature: input.signature,
    scopedUnsubscribeHref: INERT_HREF,
    allUnsubscribeHref: INERT_HREF,
    senderEmail: run.fromEmail ?? snapshot.frozenAliasEmail ?? "",
    senderDisplayName: input.senderDisplayName,
    ...(input.listName === null ? {} : { listName: input.listName }),
  });
  const rendered = createMergeRenderer().render(
    {
      subject:
        snapshot.subjectVariant === "b"
          ? (run.subjectTemplateB ?? run.subjectTemplate ?? "")
          : (run.subjectTemplate ?? ""),
      bodyHtml: composed.bodyHtml,
      bodyText: composed.bodyText,
    },
    {
      firstName: snapshot.frozenFirstName,
      projectName: snapshot.frozenProjectName,
      aliasEmail: snapshot.frozenAliasEmail,
      viewInBrowserUrl: null,
      // A personal list link would sign the volunteer up if clicked here.
      summerListUrl: null,
    },
  );
  const hasHtmlBody = (run.bodyHtmlTemplate ?? "").trim().length > 0;

  return {
    subject: rendered.subject,
    html: hasHtmlBody ? rendered.html : null,
    text: rendered.text,
  };
}
