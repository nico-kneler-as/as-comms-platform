# Broadcasts Bundle

**Role:** task packet for Stage 5 broadcasts work  
**Audience:** implementers working on one-to-many messaging  
**When to read:** before broadcast audience, compose, review, send, or monitor work  
**Authority:** derivative bundle; core truth lives in `01-core/*`
**Last reviewed:** 2026-07-23

## Purpose

Add one-to-many messaging inside the same product foundation, with Email first and SMS second.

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

- `5A` Email Broadcasts (project-scope) shipped before `5B` SMS Broadcasts (`D-014`)
- broadcast runs remain single-channel
- audience uses canonical platform identity and exclusions
- broadcast content, review state, and frozen audience remain product-owned
- Postmark is the Email delivery provider, not the authoring source of truth (`D-045`). Currently on the 10K tier (5A + HTML composer); 50K-tier upgrade triggers when Stage 5C newsletter migration begins production sending.
- Stage structure locked by `D-046` (2026-05-19), current state as of 2026-07-23:
  - **Stage 5A** — Email Broadcasts (project-scope, Markdown composer): **shipped + validated** (validation cleared 2026-06-08; #418-#436).
  - **Stage 5B** — SMS: **1:1 platform LIVE 2026-07-01** (A2P 10DLC approved); **SMS Broadcasts shipped**. Worker send path is `sms-broadcast-send`; run detail reads live `sms_messages` state (`queued`, `sent`, `delivered`, `failed`, `undelivered`, `suppressed`).
  - **Stage 5C** in three carve-outs — **HTML composer** (`kind='project'` only, Unlayer): **shipped 2026-06-09** per PRD [#536](https://github.com/nico-kneler-as/as-comms-platform/issues/536), locked as `D-050`. **Newsletter migration**: in flight per PRD [#584](https://github.com/nico-kneler-as/as-comms-platform/issues/584), locked as `D-051` (newsletter audience is a separate store: `newsletter_subscribers` + `newsletter_suppressions`, NOT `contacts`). **Mailchimp decommission**: still deferred, gated on real production use of the new newsletter path.
  - **Stage 6** — Workflows replacing Salesforce Auto-Emails: roadmap intent only, no product definition yet.
    Supersedes the prior D-045 "Phase A → B → C → D=5B" rollout shape. See PRD [#412](https://github.com/nico-kneler-as/as-comms-platform/issues/412) and [stage-5a-campaigns.md](../04-implementation-specs/stage-5a-campaigns.md).
- Org senders are first-class alongside project aliases (`D-052`, PRD #577): `org_senders` table represents cross-project or org-scoped senders like `newsletter@`. Composer's sender picker gates audience modes by sender type.
- Broadcast media assets live on Cloudflare R2 (bucket `as-comms-images`; PRD #567). Composer's image upload path optimizes via `sharp` before storing.
- Media assets also cover MP3/M4A/WAV/PDF, classified by magic bytes rather than the declared MIME type (`D-059`, PR #704); caps are 10 MB images / 25 MB audio-PDF, and non-images bypass the optimizer.
- Sent newsletters and HTML broadcasts get a public web version at `/b/<token>` (`D-058`, PRD #703). Plain typed emails do not — eligibility flows through the single shared `isBroadcastWebVersionEligible` rule; do not re-derive the condition at a call site.
- Mailchimp remains historical + transition-period live ingest scope until Stage 5C decommissions it
- transition-period live Mailchimp ingest is operational for the cutover window; see PRD #283 and the [Mailchimp decommission runbook](../runbooks/mailchimp-decommission.md)

## Required Interfaces / Concepts

- recent broadcast runs and run detail
- guided audience builder
- compose, preview, and optional test send
- frozen review and final confirmation
- send now, schedule, monitoring, cancel, retry
- live metric tiles for email and SMS runs
- email subject-variant breakdown for A/B tests
- link-click panel and bot/scanner activity panel for email runs
- CSV audience import for project email runs
- timeline visibility for broadcast events

## Allowed / Not Allowed

| Allowed                              | Not allowed                                           |
| ------------------------------------ | ----------------------------------------------------- |
| Email-first rollout                  | early bulk SMS expansion before Email trust is proven |
| product-owned broadcast review state | provider-owned authoring truth                        |
| broadcast timeline visibility        | broadcast events mutating Inbox bucket state          |
| transition-period Mailchimp ingest   | treating Mailchimp as the future authoring UX         |

## Acceptance

- broadcast state is durable and auditable
- review and frozen-audience safeguards block unsafe launch behavior
- timeline integration does not corrupt Inbox state
- Email Broadcasts are operationally trusted before SMS expansion
- SMS Broadcasts are operationally trusted on the shipped Twilio worker path
- run detail surfaces real persisted metrics rather than placeholders
- project email runs support A/B subject tests and CSV audience import
- CSV email audiences leave out newsletter unsubscribes by default; a project sender can include them per broadcast (`D-066`)
- email run detail surfaces link clicks and bot/scanner breakdown when event data exists
- newsletter subscribers stay separate from `contacts` (`D-051`)
- org-scoped sends use `org_senders`, not `project_aliases` (`D-052`)

## Common Failure Modes

- export-first audience workflows
- hidden exclusions or dedupe behavior
- turning Broadcasts into a separate identity universe from Inbox

## Reference Links

- services summary: [reference-services.md](../03-reference/reference-services.md)
- Salesforce mapping reference: [reference-salesforce-mapping.md](../03-reference/reference-salesforce-mapping.md)
- HTML composer carve-out PRD: [#536](https://github.com/nico-kneler-as/as-comms-platform/issues/536) (`D-050`)
- Broadcast media library / R2 PRD: [#567](https://github.com/nico-kneler-as/as-comms-platform/issues/567)
- HTML upload sub-mode PRD: [#568](https://github.com/nico-kneler-as/as-comms-platform/issues/568)
- Org senders PRD: [#577](https://github.com/nico-kneler-as/as-comms-platform/issues/577) (`D-052`)
- Newsletter audience migration PRD: [#584](https://github.com/nico-kneler-as/as-comms-platform/issues/584) (`D-051`)
- SMS Broadcasts PRD: [#589](https://github.com/nico-kneler-as/as-comms-platform/issues/589)
- HTML composer design spec: [docs/design-briefs/stage-5c-html-composer-spec.md](../design-briefs/stage-5c-html-composer-spec.md)
- HTML composer Unlayer config: [docs/design-briefs/stage-5c-unlayer-config.md](../design-briefs/stage-5c-unlayer-config.md)
