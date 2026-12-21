"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useRef } from "react";

import {
  isAdventureScientistsDomainEmail,
  isCoordinatorEmailAddress,
} from "@as-comms/domain/staff-address";

import {
  COORDINATOR_LABEL,
  INTERNAL_MARKER_LABEL,
} from "../_lib/staff-sender";
import type { InboxListItemViewModel } from "../_lib/view-models";
import { InboxAvatar } from "./inbox-avatar";
import { FlagIcon, MailIcon, PhoneIcon } from "./icons";
import { FOCUS_RING, TRANSITION } from "@/app/_lib/design-tokens-v2";

interface RowProps {
  readonly item: InboxListItemViewModel;
  readonly isActive: boolean;
}

/**
 * List row for a contact. The left accent bar is sky when the row has
 * bucket === "new" and rose when needsFollowUp is set. If both apply,
 * both colors remain visible via stacked segments.
 *
 * The href preserves the current URL search params (`q=`, `filter=`,
 * `projectId=`) so navigating into a thread doesn't reset the search
 * bar. The InboxList view-model URL sync keeps the input populated
 * because the param survives the navigation. Operators can still clear
 * the search via the input's X button.
 */
export function InboxRow({ item, isActive }: RowProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const prefetchedRef = useRef(false);
  const isUnread = item.isUnread;
  const ChannelIcon = item.latestChannel === "email" ? MailIcon : PhoneIcon;
  const isNonVolunteerWithoutProject =
    item.projectLabel === null && item.volunteerStage === "non-volunteer";
  const isAdventuresScientistsContact =
    item.primaryEmail !== null &&
    isAdventureScientistsDomainEmail(item.primaryEmail);
  // D-070: a contracted coordinator's role address is not staff.
  const showCoordinatorBadge =
    isAdventuresScientistsContact &&
    isCoordinatorEmailAddress(item.primaryEmail);
  // D-067: every staff contact's row is internal, whatever its projects.
  const showInternalBadge =
    isAdventuresScientistsContact && !showCoordinatorBadge;
  const showExternalBadge =
    isNonVolunteerWithoutProject && !isAdventuresScientistsContact;
  const queryString = searchParams.toString();
  const href = queryString.length > 0
    ? `/inbox/${encodeURIComponent(item.contactId)}?${queryString}`
    : `/inbox/${encodeURIComponent(item.contactId)}`;

  const showBadges =
    Boolean(item.projectLabel) ||
    showInternalBadge ||
    showExternalBadge ||
    item.isSpam === true ||
    item.needsFollowUp;

  const prefetchDetail = useCallback(() => {
    if (prefetchedRef.current) {
      return;
    }

    prefetchedRef.current = true;
    router.prefetch(href);
  }, [href, router]);

  return (
    <li>
      <Link
        href={href}
        prefetch={false}
        data-inbox-row="true"
        data-contact-id={item.contactId}
        data-active={isActive ? "true" : "false"}
        aria-current={isActive ? "page" : undefined}
        aria-keyshortcuts="Enter"
        onMouseEnter={prefetchDetail}
        onFocus={prefetchDetail}
        className={`relative flex w-full gap-3 border-b border-slate-100 px-4 py-3 text-left ${TRANSITION.fast} ${FOCUS_RING} ${TRANSITION.reduceMotion} ${
          isActive
            ? "bg-sky-50/50"
            : item.needsFollowUp
              ? "hover:bg-rose-50/40"
              : "hover:bg-slate-50"
        }`}
      >
        <AccentBar unread={isUnread} needsFollowUp={item.needsFollowUp} />

        <InboxAvatar
          initials={item.initials}
          tone={item.avatarTone}
          size="xs"
        />

        <div className="min-w-0 flex-1">
          <div className="flex items-baseline justify-between gap-2">
            <p className="truncate text-[13px] font-semibold text-slate-900">
              {item.displayName}
            </p>
            <span
              className={`shrink-0 text-[11px] tabular-nums ${
                isUnread ? "font-medium text-sky-600" : "text-slate-400"
              }`}
            >
              {item.lastActivityLabel}
            </span>
          </div>

          <div className="mt-0.5 flex items-center gap-1 text-[12px]">
            <ChannelIcon
              className={`size-3 shrink-0 ${
                isUnread ? "text-sky-600" : "text-slate-400"
              }`}
              aria-label={
                item.latestChannel === "email" ? "Email" : "SMS"
              }
            />
            <p
              className={`truncate ${
                isUnread ? "font-medium text-slate-800" : "text-slate-700"
              }`}
            >
              {item.latestSubject}
            </p>
          </div>

          <p className="mt-0.5 truncate text-[11px] text-slate-400">
            {item.snippet}
          </p>

          {showBadges || isUnread ? (
            <div className="mt-2 flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                {item.projectLabel ? (
                  <span
                    className={`inline-flex items-center rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600 ${
                      item.projectSubLabel === null ? "" : "gap-1"
                    }`}
                    title={
                      item.projectSubLabel === null
                        ? undefined
                        : `${item.projectLabel} (via ${item.projectSubLabel})`
                    }
                  >
                    <span>{item.projectLabel}</span>
                    {item.projectSubLabel === null ? null : (
                      <span className="text-slate-400">
                        via {item.projectSubLabel}
                      </span>
                    )}
                  </span>
                ) : null}
                {showInternalBadge ? (
                  <span className="inline-flex items-center rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 ring-1 ring-inset ring-emerald-200">
                    {INTERNAL_MARKER_LABEL}
                  </span>
                ) : null}
                {showCoordinatorBadge ? (
                  <span className="inline-flex items-center rounded bg-sky-50 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 ring-1 ring-inset ring-sky-200">
                    {COORDINATOR_LABEL}
                  </span>
                ) : null}
                {showExternalBadge ? (
                  <span className="inline-flex items-center rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 ring-1 ring-inset ring-amber-200">
                    External
                  </span>
                ) : null}
                {item.isSpam === true ? (
                  <span className="inline-flex items-center rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 ring-1 ring-inset ring-amber-200">
                    Spam
                  </span>
                ) : null}
                {item.needsFollowUp ? (
                  <span className="inline-flex items-center gap-1 rounded bg-rose-50 px-1.5 py-0.5 text-[10px] text-rose-700">
                    <FlagIcon className="size-2.5" />
                    Follow-up
                  </span>
                ) : null}
              </div>
              {isUnread ? (
                <>
                  <span
                    aria-hidden="true"
                    data-testid="inbox-row-unread-dot"
                    className="size-2 shrink-0 rounded-full bg-sky-500"
                  />
                  <span className="sr-only">Unread</span>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      </Link>
    </li>
  );
}

/**
 * Left accent bar. Renders both flags as stacked segments when a contact is
 * both unread and flagged for follow-up, so neither signal is hidden by the
 * other. When only one applies, the active color fills the full height —
 * visually identical to the previous single-color bar.
 */
function AccentBar({
  unread,
  needsFollowUp
}: {
  readonly unread: boolean;
  readonly needsFollowUp: boolean;
}) {
  if (!unread && !needsFollowUp) {
    return null;
  }

  if (unread && needsFollowUp) {
    return (
      <span
        aria-hidden="true"
        className="pointer-events-none absolute left-0 top-0 flex h-full w-0.5 flex-col"
      >
        <span className="h-1/2 w-full bg-sky-500" />
        <span className="h-1/2 w-full bg-rose-500" />
      </span>
    );
  }

  return (
    <span
      aria-hidden="true"
      className={`pointer-events-none absolute left-0 top-0 h-full w-0.5 ${
        unread ? "bg-sky-500" : "bg-rose-500"
      }`}
    />
  );
}
