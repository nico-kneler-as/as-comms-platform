import { TONE_CLASSES } from "@/app/_lib/design-tokens-v2";

import type { InboxUnresolvedCaseViewModel } from "../_lib/view-models";
import { AlertTriangleIcon } from "./icons";

export interface GroupedUnresolvedCase extends InboxUnresolvedCaseViewModel {
  /** How many open cases share this type, reason and matched contacts. */
  readonly count: number;
}

function caseGroupKey(unresolvedCase: InboxUnresolvedCaseViewModel): string {
  const matchedContacts = unresolvedCase.otherContacts
    .map(
      (otherContact) =>
        `${otherContact.displayName}\u0000${otherContact.email ?? ""}`,
    )
    .sort()
    .join("\u0001");

  return [
    unresolvedCase.kind,
    unresolvedCase.reasonLabel,
    unresolvedCase.explanation,
    matchedContacts,
    unresolvedCase.moreCount.toString(),
  ].join("\u0002");
}

/**
 * Identity cases are opened once per ingested message (case id =
 * source evidence + reason), so one ambiguous contact can carry many
 * identical open cases. Show each distinct (type, reason, matched contacts)
 * once, with a count. Input order is preserved (newest first).
 */
export function groupUnresolvedCases(
  unresolvedCases: readonly InboxUnresolvedCaseViewModel[],
): readonly GroupedUnresolvedCase[] {
  const groups = new Map<string, GroupedUnresolvedCase>();

  for (const unresolvedCase of unresolvedCases) {
    const key = caseGroupKey(unresolvedCase);
    const existing = groups.get(key);
    groups.set(
      key,
      existing === undefined
        ? { ...unresolvedCase, count: 1 }
        : { ...existing, count: existing.count + 1 },
    );
  }

  return Array.from(groups.values());
}

export function formatUnresolvedMatchLabel(
  unresolvedCase: InboxUnresolvedCaseViewModel,
): string {
  const labels = unresolvedCase.otherContacts.map((otherContact) =>
    otherContact.email === null
      ? otherContact.displayName
      : `${otherContact.displayName} (${otherContact.email})`,
  );
  const joinedLabels = labels.join(" · ");

  if (unresolvedCase.moreCount === 0) {
    return joinedLabels;
  }

  return `${joinedLabels} +${unresolvedCase.moreCount.toString()} more`;
}

function summarizeByReason(groups: readonly GroupedUnresolvedCase[]): string {
  const countByReason = new Map<string, number>();

  for (const group of groups) {
    countByReason.set(
      group.reasonLabel,
      (countByReason.get(group.reasonLabel) ?? 0) + group.count,
    );
  }

  return Array.from(countByReason.entries())
    .map(([reasonLabel, count]) =>
      count > 1 ? `${reasonLabel} ×${count.toString()}` : reasonLabel,
    )
    .join(" · ");
}

function UnresolvedCaseLine({
  unresolvedCase,
}: {
  readonly unresolvedCase: GroupedUnresolvedCase;
}) {
  return (
    <div>
      <p className="text-sm text-amber-900">
        <span className="font-semibold">{unresolvedCase.reasonLabel}</span>
        {unresolvedCase.count > 1 ? (
          <span className="ml-1 rounded-sm bg-amber-100 px-1 text-xs font-medium tabular-nums text-amber-800">
            ×{unresolvedCase.count.toString()}
          </span>
        ) : null}{" "}
        {unresolvedCase.explanation}
      </p>
      {unresolvedCase.otherContacts.length > 0 ? (
        <p className="text-xs text-amber-800">
          Matches: {formatUnresolvedMatchLabel(unresolvedCase)}
        </p>
      ) : null}
    </div>
  );
}

export function UnresolvedBanner({
  unresolvedCases,
}: {
  readonly unresolvedCases: readonly InboxUnresolvedCaseViewModel[];
}) {
  const groups = groupUnresolvedCases(unresolvedCases);
  const totalCount = unresolvedCases.length;
  const onlyIdentity = unresolvedCases.every(
    (unresolvedCase) => unresolvedCase.kind === "identity",
  );
  const noticeNoun = onlyIdentity ? "identity review notices" : "review notices";

  return (
    <div
      className={`flex items-start gap-2 border-b border-amber-200 px-6 py-2.5 ${TONE_CLASSES.amber.subtle}`}
      role="status"
    >
      <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-amber-600" />
      {groups.length === 0 ? (
        <span className="text-sm font-medium text-amber-900">
          Unresolved items need attention
        </span>
      ) : totalCount === 1 && groups[0] !== undefined ? (
        <div className="min-w-0">
          <UnresolvedCaseLine unresolvedCase={groups[0]} />
        </div>
      ) : (
        // Collapsed by default so a contact with many open cases does not
        // push the timeline off screen. Native <details> keeps it keyboard
        // accessible with no client state.
        <details className="group min-w-0 flex-1">
          <summary className="cursor-pointer list-none text-sm text-amber-900 marker:hidden [&::-webkit-details-marker]:hidden">
            <span className="font-semibold">
              {totalCount.toString()} {noticeNoun}
            </span>{" "}
            <span className="text-amber-800">— {summarizeByReason(groups)}</span>{" "}
            <span className="text-xs font-medium text-amber-700 underline underline-offset-2 group-open:hidden">
              Show details
            </span>
            <span className="hidden text-xs font-medium text-amber-700 underline underline-offset-2 group-open:inline">
              Hide details
            </span>
          </summary>
          <div className="mt-2 space-y-2">
            {groups.map((group) => (
              <UnresolvedCaseLine
                key={caseGroupKey(group)}
                unresolvedCase={group}
              />
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
