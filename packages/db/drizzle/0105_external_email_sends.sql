-- PRD #784 step 2: a send API for external systems (Endurance first).
-- Endurance decides when and what to send; Houston sends it through its own
-- Postmark server, so there is one suppression list and one contact history.

-- Who may call the API. One row per caller and environment
-- ("endurance-staging", "endurance-production"). A staging caller must have a
-- recipient allowlist so it can never reach volunteers.
CREATE TABLE "external_senders" (
  "id" text PRIMARY KEY NOT NULL,
  "system" text NOT NULL,
  "environment" text NOT NULL,
  "paused" boolean DEFAULT false NOT NULL,
  "recipient_allowlist" text[],
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "external_senders_system_check" CHECK ("system" IN ('endurance')),
  CONSTRAINT "external_senders_environment_check" CHECK ("environment" IN ('staging', 'production')),
  CONSTRAINT "external_senders_staging_allowlist_check" CHECK ("environment" = 'production' OR "recipient_allowlist" IS NOT NULL)
);
--> statement-breakpoint
-- Bearer keys. Only a SHA-256 hash is stored. Two active keys per caller let a
-- key be rotated without downtime (the ops script enforces the limit).
CREATE TABLE "external_sender_keys" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "sender_id" text NOT NULL REFERENCES "external_senders"("id") ON DELETE CASCADE,
  "key_hash" text NOT NULL,
  "label" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "revoked_at" timestamp with time zone,
  CONSTRAINT "external_sender_keys_key_hash_unique" UNIQUE ("key_hash")
);
--> statement-breakpoint
CREATE INDEX "external_sender_keys_sender_idx" ON "external_sender_keys" USING btree ("sender_id");
--> statement-breakpoint
-- The sender registry: which of the caller's project keys it may send for,
-- the Houston project each maps to, and the From / Reply-To addresses allowed.
CREATE TABLE "external_sender_projects" (
  "sender_id" text NOT NULL REFERENCES "external_senders"("id") ON DELETE CASCADE,
  "project_key" text NOT NULL,
  "project_id" text NOT NULL REFERENCES "project_dimensions"("project_id") ON DELETE RESTRICT,
  "allowed_from" text[] NOT NULL,
  "allowed_reply_to" text[] NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "external_sender_projects_pk" PRIMARY KEY ("sender_id", "project_key")
);
--> statement-breakpoint
-- One row per idempotency key. The row is claimed ('sending') before Postmark
-- is called, so a key is sent at most once.
CREATE TABLE "external_email_sends" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "sender_id" text NOT NULL REFERENCES "external_senders"("id") ON DELETE RESTRICT,
  "idempotency_key" text NOT NULL,
  "request_hash" text NOT NULL,
  "project_key" text NOT NULL,
  "project_id" text NOT NULL,
  "category" text NOT NULL,
  "message_key" text NOT NULL,
  "recipient_email" text NOT NULL,
  "salesforce_contact_id" text,
  "contact_id" text,
  "contact_match" text,
  "status" text NOT NULL,
  "reason" text,
  "provider_message_id" text,
  "submitted_at" timestamp with time zone,
  "delivery_status" text,
  "delivery_at" timestamp with time zone,
  "subject" text NOT NULL,
  "text_body" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "external_email_sends_sender_key_unique" UNIQUE ("sender_id", "idempotency_key"),
  CONSTRAINT "external_email_sends_category_check" CHECK ("category" IN ('lifecycle', 'staff_test', 'ops')),
  CONSTRAINT "external_email_sends_status_check" CHECK ("status" IN ('sending', 'sent', 'suppressed', 'refused', 'unknown_outcome')),
  CONSTRAINT "external_email_sends_contact_match_check" CHECK ("contact_match" IS NULL OR "contact_match" IN ('matched', 'no_contact', 'ambiguous_contact', 'not_recorded')),
  CONSTRAINT "external_email_sends_delivery_status_check" CHECK ("delivery_status" IS NULL OR "delivery_status" IN ('delivered', 'bounced', 'complained'))
);
--> statement-breakpoint
CREATE INDEX "external_email_sends_status_updated_idx" ON "external_email_sends" USING btree ("status", "updated_at");
--> statement-breakpoint
CREATE INDEX "external_email_sends_provider_message_idx" ON "external_email_sends" USING btree ("provider_message_id");
