# Inbox Bundle

**Role:** task packet for Stage 3 Inbox work  
**Audience:** implementers working on one-to-one operator workflows  
**When to read:** before Inbox routes, queue logic, timeline logic, or reply flows  
**Authority:** derivative bundle; core truth lives in `01-core/*`
**Last reviewed:** 2026-12-19

## Purpose

Build the one-to-one operator workspace on top of canonical projections.

## Required Reading

1. [00-index.md](../00-index.md)
2. [product-core.md](../01-core/product-core.md)
3. [system-core.md](../01-core/system-core.md)
4. [data-core.md](../01-core/data-core.md)
5. [interfaces-core.md](../01-core/interfaces-core.md)
6. [engineering-core.md](../01-core/engineering-core.md)
7. [frontend-patterns.md](../01-core/frontend-patterns.md)
8. [delivery-core.md](../01-core/delivery-core.md)
9. [decision-core.md](../01-core/decision-core.md)

## Locked

- one row per person, not one row per thread
- one mixed contact list sorted by most recent inbound message
- `New` and `Opened` are projection-driven by default, with operator-explicit overrides: opening a thread marks it `Opened` and the "Mark as unread" action flips it back to `New`. Shared across operators (single stored `bucket` column, no per-user read state). Live apply keeps the existing incremental rule: inbound strictly newer than stored `lastInboundAt` flips the row to `New` (or any inbound when `lastInboundAt` is null). Rebuild/replay is narrower: a null stored `lastInboundAt` means the row predates inbound tracking, so backfilled history reopens only when inbound is newer than stored `lastActivityAt`.
- unread comes from bucket state
- `needsFollowUp` is an explicit operator-controlled follow-up flag, not a bucket synonym (pure toggle, no auto-clear on inbound/reply/bucket transitions)
- unresolved review layers on top of the row state model
- `hasUnresolved` triggers only on genuine ambiguity cases (`identity_multi_candidate`, `identity_conflict`, `identity_anchor_mismatch`, replay/collapse conflicts), and routing review cases only for Salesforce-anchored contacts (per `D-027`, `D-028`)
- the contact rail shows lifecycle activity only; 1:1 email and SMS render in the main timeline
- the unresolved state in the shipped detail pane is display-only: banner + chip surface the specific reason label, the stored case explanation, and up to three conflicting contacts (`+N more` when truncated). Resolve actions remain deferred.
- send and compose details live in the Composer stage (see `D-026`); inbox stage covers read, overlays, and follow-up toggle
- internal notes are included and stored separately from the canonical event ledger (per `D-029`); team-visible, plain text, inline in the timeline
- owners and tags are not in the first Inbox release
- send behavior defaults to send and remain opened
- Gmail timeline reads fan out to every participant's contact page (PRD #482, `D-048`). The inbox queue row state is NOT affected — sender-driven priority and bucket transitions remain anchored to the single sender contact
- first release does not depend on close / reopen lifecycle actions

## Required Interfaces / Concepts

- contact-centric queue read model
- per-person timeline read model (unions canonical events + operator-authored notes)
- unresolved review evidence surface (shipped detail is display-only; resolve actions remain deferred)
- note-taking support (team-visible, plain text)
- project context and relevant memberships with links to the Expedition Member Salesforce record per project
- reply by email and eligible SMS **is Composer stage scope**, not Inbox stage scope (see `D-026`)
- reminders are **MVP-mock, client-session-only** (per `D-030`); do not build a durable reminders table in this stage

## Allowed / Not Allowed

| Allowed                                                      | Not allowed                                                                        |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| projection-driven bucket state plus explicit follow-up flags | UI-owned queue state                                                               |
| one mixed contact list with secondary row-state filters      | resurrecting queue-tab-first or `Closed` / reopen lifecycle logic in first release |
| unresolved overlays and review queues                        | treating unresolved as its own queue bucket                                        |
| timeline + notes in one workspace                            | thread-first Inbox behavior                                                        |

## Acceptance

- queue bucket transitions are driven by a mix of projection rebuilds (on new inbound) and operator-explicit overrides (mark-opened on thread open, mark-unread via the detail-pane button)
- rebuild/replay and incremental live apply preserve their distinct `New` rules; backfilled history must not reopen pre-tracking rows unless inbound crosses the stored activity horizon
- default Inbox ordering is `lastInboundAt desc`, with `lastActivityAt desc` fallback when `lastInboundAt` is missing
- inbox row label matches the sort key: uses `lastInboundAt ?? lastActivityAt` so the list is visually monotonic
- unread filter keys off bucket state, follow-up filter keys off `needsFollowUp`, and unresolved filter keys off `hasUnresolved`
- read state is shared across operators (single stored `bucket` column, no per-user read state)
- timeline remains correct for volunteers and non-volunteer contacts
- unresolved detail surfaces refresh with current case detail without duplicate history
- opening, replying, new inbound resets, and follow-up toggles stay consistent without collapsing bucket and follow-up semantics
- timeline ordering is strictly chronological (`occurredAt`, ID tie-break); volunteer-lifecycle reordering applies only inside adjacent same-day lifecycle runs and never displaces a message
- broadcast events do not mutate Inbox bucket state
- automatic replies (out-of-office; provenance `messageKind = 'auto'` on inbound email) stay on the timeline marked "Automatic reply" but do not flip a row to `New`, advance `lastInboundAt`, or count as replies (D-068)
- inbox server views render dynamically (D-040): `revalidateInboxContact` is preserved as an integration point but currently a no-op; interactive actions call `router.refresh()` to re-read fresh server-rendered state without disturbing client editor / composer state
- staff/admin Gmail delivered to the monitored inbox counts as inbound attention unless it is sent from the monitored mailbox/project alias itself (D-041); do not broaden the default Inbox beyond inbound 1:1 communication rows
- staff addresses (`@adventurescientists.org`, not a project alias or the monitored mailbox) are never identity evidence (D-067): they are dropped before matching; internal mail whose only evidence is a staff address goes to the staff contact (latest inbound, then activity, then id, when several records share it) with no case; a staff address on several records opens no timeline fan-out case; a Salesforce-anchored staff contact opens no `identity_anchor_mismatch`; a staff-sent message with several known volunteers is anchored on the first To recipient (else Cc) whose address matches one contact
- rows for staff contacts (primary email `@adventurescientists.org`) render an `Internal` marker (green) whatever their projects (D-067, replaces the earlier `AS` badge); rows for contracted coordinators (`*-coordinator@adventurescientists.org`) render a `Coordinator` marker instead (D-070); other non-volunteer rows without a project render as `External` (amber)
- email timeline bubbles render right-side iff the sender email is a project inbox alias — any value in `project_aliases.alias` (the admin-managed email-alias table) — or the monitored mailbox the message was captured under. All other senders, including AS staff sending from personal `@adventurescientists.org` addresses, render left-side. SMS messages and the inbox row bump-to-`New` rule are unchanged (D-049)
- staff-sent email (D-067): a message from a staff `@adventurescientists.org` address that is not a project alias or the monitored mailbox always renders as an inbound left-side bubble labelled `AS team · <first name>` (first name from the From display name, else the staff contact's name), never as an operator reply; with no outside person on From/To/Cc it also carries an `Internal` marker. The AI draft context and the MCP timeline carry the same label. Queue rows for staff contacts carry an `Internal` marker (this replaces the earlier `AS` badge, which only showed on staff rows without a project); a volunteer row whose latest message is staff-sent prefixes its preview with `AS team · <first name>:`. A contracted coordinator's `*-coordinator@` address (D-070) reads the same way but is labelled `Coordinator · <first name>` (just `Coordinator` when the From name is the role), its row marker is `Coordinator`, and AI drafts call it a coordinator who works with AS. Display only: buckets, unread, canonical `direction` and projections are unchanged. Wording pending brand review
- inbox search is unified into a single header search bar with two-section results (contact-attribute matches on top; projection snippet+subject matches below). Min query length 3 + 400ms debounce; each section capped at 25 in v1. The dedicated `/inbox/all-contacts` route shipped in PR #374 is removed in PR #379
- connected sub-projects (per `D-044`) are excluded from the Inbox project filter dropdown — their volunteer activity rolls into the host's filter selection
- unread blue dot renders on Inbox list rows for `bucket='new'` items (PR #404); paired with the unread count in the list header title (PR #401)
- unresolved detail surfaces show the mapped reason label (`Possible duplicate contact`, `Multiple matching contacts`, `No Salesforce match`, fallback `Needs review`), the stored explanation text, and up to three conflicting contacts

## Common Failure Modes

- modeling Inbox around transport threads instead of people
- treating Needs Follow-Up as a substitute for queue state
- reintroducing queue tabs as the primary Inbox model
- leaking raw provider models into the workspace
- reintroducing close / reopen complexity because donor code had it

## Reference Links

- services summary: [reference-services.md](../03-reference/reference-services.md)
- donor reuse guide: [reference-donor-reuse.md](../03-reference/reference-donor-reuse.md)
