import { z } from "zod";

import {
  aiKnowledgeEntrySchema,
  contactSchema,
  projectKnowledgeEntrySchema,
} from "@as-comms/contracts";

export const aiDraftRequestModeSchema = z.enum([
  "draft",
  "fill",
  "reprompt",
]);
export type AiDraftRequestMode = z.infer<typeof aiDraftRequestModeSchema>;

export const aiDraftWarningCodeSchema = z.enum([
  "provider_not_configured",
  "provider_timeout",
  "provider_rate_limited",
  "provider_unavailable",
  "validation_blocked",
  "grounding_empty",
  "budget_warn",
  "grounding_contradiction",
  "style_adjusted",
]);
export type AiDraftWarningCode = z.infer<typeof aiDraftWarningCodeSchema>;

export const aiDraftWarningSchema = z.object({
  code: aiDraftWarningCodeSchema,
  message: z.string().min(1),
});
export type AiDraftWarning = z.infer<typeof aiDraftWarningSchema>;

export const aiDraftGroundingSchema = z.object({
  tier: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  sourceProvider: z.string().min(1),
  sourceId: z.string().min(1),
  sourceUrl: z.string().nullable(),
  title: z.string().nullable(),
});
export type AiDraftGrounding = z.infer<typeof aiDraftGroundingSchema>;

export const aiDraftResponseModeSchema = z.enum([
  "generated",
  "deterministic_fallback",
]);
export type AiDraftResponseMode = z.infer<typeof aiDraftResponseModeSchema>;

export const aiDraftProviderStatusSchema = z.enum([
  "ready",
  "provider_not_configured",
  "provider_timeout",
  "provider_rate_limited",
  "provider_unavailable",
  "validation_blocked",
]);
export type AiDraftProviderStatus = z.infer<typeof aiDraftProviderStatusSchema>;

export const aiDraftModelParamsSchema = z.object({
  name: z.string().min(1),
  temperature: z.number(),
  maxTokens: z.number().int().positive(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  stopReason: z.string().nullable(),
});
export type AiDraftModelParams = z.infer<typeof aiDraftModelParamsSchema>;

const aiDraftBaseRequestSchema = z.object({
  contactId: z.string().min(1),
  projectId: z.string().min(1).nullable().optional().default(null),
  intent: z.enum(["reply", "new"]).optional().default("reply"),
  threadCursor: z.string().min(1).nullable().optional().default(null),
  repromptIndex: z.number().int().nonnegative().optional().default(0),
  channel: z.enum(["email", "sms"]).default("email"),
});

export const aiDraftRequestSchema = z.discriminatedUnion("mode", [
  aiDraftBaseRequestSchema.extend({
    mode: z.literal("draft"),
  }),
  aiDraftBaseRequestSchema.extend({
    mode: z.literal("fill"),
    operatorPrompt: z.string().min(1),
  }),
  aiDraftBaseRequestSchema.extend({
    mode: z.literal("reprompt"),
    previousDraft: z.string().min(1),
    repromptDirection: z.string().min(1),
  }),
]);
export type AiDraftRequest = z.infer<typeof aiDraftRequestSchema>;
export type AiDraftRequestPayload = z.input<typeof aiDraftRequestSchema>;

export const aiThreadContextEventSchema = z.object({
  canonicalEventId: z.string().min(1),
  occurredAt: z.string().datetime(),
  direction: z.enum(["inbound", "outbound"]),
  channel: z.enum(["email", "sms"]),
  subject: z.string().nullable(),
  summary: z.string(),
  body: z.string(),
  threadId: z.string().nullable(),
  /**
   * D-067: "AS team · <first name>" when a colleague sent this email from
   * their own @adventurescientists.org address. Never the volunteer.
   */
  staffSenderLabel: z.string().nullable().optional(),
  /**
   * D-070: "coordinator" when the sender is a contracted coordinator's role
   * address (`*-coordinator@`); they work with AS but are not staff.
   */
  staffSenderRole: z.enum(["staff", "coordinator"]).nullable().optional(),
});
export type AiThreadContextEvent = z.infer<typeof aiThreadContextEventSchema>;

const shareableLinkSchema = z.object({
  label: z.string(),
  url: z.string(),
});

export const projectDraftFactsSchema = z.object({
  projectId: z.string().min(1),
  resolvedFromProjectId: z.string().min(1),
  projectName: z.string().min(1),
  projectAlias: z.string().nullable(),
  senderEmail: z.string().nullable(),
  operatingContext: z.string(),
  shareableLinks: z.array(shareableLinkSchema),
});
export type ProjectDraftFacts = z.infer<typeof projectDraftFactsSchema>;

export const groundingBundleSchema = z.object({
  contact: contactSchema.nullable(),
  generalTraining: aiKnowledgeEntrySchema.nullable(),
  projectContext: aiKnowledgeEntrySchema.nullable(),
  projectFacts: projectDraftFactsSchema.nullable(),
  tier3Entries: z.array(projectKnowledgeEntrySchema),
  intent: z.enum(["reply", "new"]),
  targetInbound: aiThreadContextEventSchema.nullable(),
  recentEvents: z.array(aiThreadContextEventSchema),
  grounding: z.array(aiDraftGroundingSchema),
});
export type GroundingBundle = z.infer<typeof groundingBundleSchema>;

export const aiDraftResponseSchema = z.object({
  draft: z.string(),
  requestMode: aiDraftRequestModeSchema,
  mode: aiDraftResponseModeSchema,
  grounding: z.array(aiDraftGroundingSchema),
  warnings: z.array(aiDraftWarningSchema),
  costEstimateUsd: z.number().nonnegative(),
  providerStatus: aiDraftProviderStatusSchema,
  draftId: z.string().uuid(),
  repromptIndex: z.number().int().nonnegative(),
  promptPreview: z.string(),
  model: aiDraftModelParamsSchema,
});
export type AiDraftResponse = z.infer<typeof aiDraftResponseSchema>;
