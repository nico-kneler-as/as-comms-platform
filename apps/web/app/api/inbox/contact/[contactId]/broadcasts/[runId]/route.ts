import { NextResponse } from "next/server";

import {
  formatOrgAddress,
  normalizeAliasEmail,
  renderBroadcastSentCopy,
} from "@as-comms/domain";

import { requireApiSession } from "@/src/server/auth/api";
import {
  getStage1WebRuntime,
  readOrgSenderDisplayName,
} from "@/src/server/stage1-runtime";

export const dynamic = "force-dynamic";

function notFound() {
  return NextResponse.json(
    { ok: false, code: "broadcast_email_not_found" },
    { status: 404, headers: { "Cache-Control": "no-store" } },
  );
}

/**
 * The Houston broadcast email one contact received, for "View email" in the
 * contact timeline. Only answers for a run the contact was actually in, and
 * returns content with inert unsubscribe links (see renderBroadcastSentCopy).
 */
export async function GET(
  _request: Request,
  context: {
    readonly params: Promise<{
      readonly contactId: string;
      readonly runId: string;
    }>;
  },
) {
  const session = await requireApiSession(["volunteers"]);
  if (!session.ok) {
    return session.response;
  }

  const params = await context.params;
  const contactId = decodeURIComponent(params.contactId);
  const runId = decodeURIComponent(params.runId);
  const runtime = await getStage1WebRuntime();
  const run = await runtime.campaigns.campaignRuns.findById(runId);

  if (run === null) {
    return notFound();
  }

  const snapshot =
    (await runtime.campaigns.audienceSnapshots.findForRunAndContact?.(
      runId,
      contactId,
    )) ?? null;

  if (snapshot === null) {
    return notFound();
  }

  const senderAlias = normalizeAliasEmail(
    run.fromEmail ?? snapshot.frozenAliasEmail,
  );
  const [project, alias, orgSettings, orgSenderName, audienceList] =
    await Promise.all([
      run.projectId === null
        ? null
        : runtime.settings.projects.findById(run.projectId),
      senderAlias === null
        ? null
        : runtime.settings.aliases.findByAlias(senderAlias),
      runtime.campaigns.orgSettings.read(),
      readOrgSenderDisplayName(run.fromEmail),
      run.audienceListId == null
        ? null
        : runtime.campaigns.audienceLists.findById(run.audienceListId),
    ]);
  const copy = renderBroadcastSentCopy({
    run,
    snapshot,
    projectAlias: project?.projectAlias ?? null,
    signature: alias?.signature ?? null,
    footerAddress: formatOrgAddress(orgSettings),
    // Same rule as the send path: only a cross-org sender shows its own name.
    senderDisplayName: orgSenderName === null ? null : run.fromName,
    listName: audienceList?.name ?? null,
  });

  return NextResponse.json(
    { ok: true, ...copy },
    { headers: { "Cache-Control": "no-store" } },
  );
}
