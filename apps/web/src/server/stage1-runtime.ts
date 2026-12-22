import {
  accounts,
  aggregateBroadcastLinkClicksByRunId,
  countMediaAssets,
  createSendLogRow,
  createTemplate,
  countBroadcastUploadedRecipientsForRun,
  createOrgSender,
  createMcpOAuthRepositoryFromConnection,
  createMediaAsset,
  createDatabaseConnection,
  insertBroadcastLinkClick,
  insertBroadcastOpen,
  listBroadcastUploadedRecipientsForRun,
  clearBroadcastUploadedExclusionsForRun,
  upsertBroadcastUploadedExclusionsForRun,
  listSendableNewsletterSubscribers as listSendableNewsletterSubscribersFromDb,
  replaceBroadcastUploadedRecipientsForRun,
  searchNewsletterSubscribers as searchNewsletterSubscribersFromDb,
  getOrgSenderByEmail,
  getSendLogRow,
  getLastReceivedAtByTemplateIds,
  getSendStatusCountsByTemplateId,
  claimExternalEmailSend,
  findExternalEmailSendById,
  findExternalEmailSendByKey,
  findExternalSenderByKeyHash,
  findExternalSenderProject,
  finishExternalEmailSend,
  insertExternalSenderKey,
  markStaleExternalEmailSendUnknown,
  reclaimRefusedExternalEmailSend,
  recordExternalEmailSendDelivery,
  setExternalEmailSendContact,
  setExternalSenderPaused,
  upsertExternalSender,
  upsertExternalSenderProject,
  resetHeldSendToReceived,
  getTemplateById,
  findLatestPublishedByKind,
  listMediaAssets,
  listTemplatesByProject,
  listOrgSenders,
  listSendsByTemplate,
  createStage1RepositoryBundle,
  createSubscriptionBoxAudienceSource,
  createStage1RepositoryBundleFromConnection,
  createStage2RepositoryBundle,
  createStage5RepositoryBundle,
  createStage5RepositoryBundleFromConnection,
  createStage2RepositoryBundleFromConnection,
  setOrgSenderEnabled,
  updateOrgSender,
  setTemplateActive,
  deleteTemplate,
  sessions,
  softDeleteMediaAsset,
  updateDraft,
  publishTemplate,
  renameTemplate,
  users,
  verificationTokens,
  type BroadcastUploadedRecipientInsert,
  type DatabaseConnection,
  type McpOAuthRepository,
  type Stage5RepositoryBundle,
} from "@as-comms/db";
import type { CreateOrgSenderInput } from "@as-comms/contracts";
import {
  createStage1InternalNoteService,
  createStage1NormalizationService,
  createStage1PersistenceService,
  createStage1TimelinePresentationService,
  type Stage1InternalNoteService,
  type Stage1NormalizationService,
  type Stage1RepositoryBundle,
  type Stage1TimelinePresentationService,
  type Stage2RepositoryBundle,
  type SubscriptionBoxAudienceSource,
} from "@as-comms/domain";

// Re-export the Auth.js adapter tables so `apps/web/src/server/auth/index.ts`
// can hand them to `DrizzleAdapter` without crossing the composition-root
// boundary. Without this explicit schema map, the adapter falls back to its
// internal defaults (singular `"user"` / `"account"` / `"session"` / `"verificationToken"`
// table names) which do not exist in our DB and cause 42P01 "relation does not
// exist" errors at callback time.
export const authAdapterTables = {
  usersTable: users,
  accountsTable: accounts,
  sessionsTable: sessions,
  verificationTokensTable: verificationTokens,
} as const;

/**
 * Production Stage 1 composition root for `apps/web`.
 *
 * Boundary rule: this file is the ONLY place in `apps/web` allowed to import
 * from `@as-comms/db` (enforced by `scripts/boundary-check.mjs`). It must NOT
 * import `@as-comms/db/test-helpers`, which pulls in PGlite and its dynamic
 * code evaluation — banned under Next.js Edge Runtime used by `middleware.ts`.
 *
 * Test-only wiring (`createStage1WebTestRuntime`, `TestStage1Context`) lives
 * in `./stage1-runtime.test-support.ts` and is imported only from test code.
 */

export interface Stage2RepositoryAccess {
  readonly settings: Stage2RepositoryBundle;
}

export interface Stage1WebRuntime {
  readonly connection: Pick<DatabaseConnection, "db" | "sql"> | null;
  readonly repositories: Stage1RepositoryBundle;
  readonly campaigns: Stage5RepositoryBundle;
  readonly oauth: McpOAuthRepository;
  readonly settings: Stage2RepositoryBundle;
  readonly subscriptionBoxAudienceSource: SubscriptionBoxAudienceSource;
  readonly normalization: Stage1NormalizationService;
  readonly timelinePresentation: Stage1TimelinePresentationService;
  readonly internalNotes: Stage1InternalNoteService;
  readonly automatedEmails: ReturnType<
    typeof createAutomatedEmailWebRepository
  >;
  readonly externalSends: ReturnType<typeof createExternalSendWebRepository>;
}

export interface Stage1WebTransaction {
  readonly db: NonNullable<Stage1WebRuntime["connection"]>["db"];
  readonly repositories: Stage1RepositoryBundle;
  readonly campaigns: Stage5RepositoryBundle;
  readonly oauth: McpOAuthRepository;
  readonly settings: Stage2RepositoryBundle;
  readonly subscriptionBoxAudienceSource: SubscriptionBoxAudienceSource;
}

let runtimeOverride: Stage1WebRuntime | null = null;

const STAGE1_RUNTIME_PROMISE_KEY = "__asCommsWebStage1RuntimePromise";

type Stage1RuntimeGlobal = typeof globalThis & {
  [STAGE1_RUNTIME_PROMISE_KEY]?: Promise<Stage1WebRuntime> | undefined;
};

function getRuntimeGlobal(): Stage1RuntimeGlobal {
  return globalThis as Stage1RuntimeGlobal;
}

function createRuntime(): Stage1WebRuntime {
  const connectionString = process.env.DATABASE_URL;

  if (!connectionString) {
    throw new Error(
      "DATABASE_URL must be set before using the Stage 1 inbox runtime.",
    );
  }

  const connection = createDatabaseConnection({
    connectionString,
  });
  const repositories = createStage1RepositoryBundleFromConnection(connection);
  const campaigns = createStage5RepositoryBundleFromConnection(connection);
  const oauth = createMcpOAuthRepositoryFromConnection(connection);
  const settings = createStage2RepositoryBundleFromConnection(connection);
  const persistence = createStage1PersistenceService(repositories);
  const normalization = createStage1NormalizationService(persistence);
  const internalNotes = createStage1InternalNoteService({
    persistence,
    normalization,
  });

  return {
    connection,
    repositories,
    campaigns,
    oauth,
    settings,
    subscriptionBoxAudienceSource: createSubscriptionBoxAudienceSource(
      connection.db,
    ),
    normalization,
    timelinePresentation: createStage1TimelinePresentationService(repositories),
    internalNotes,
    automatedEmails: createAutomatedEmailWebRepository(connection.db),
    externalSends: createExternalSendWebRepository(connection.db),
  };
}

/** The send API for external systems (PRD #784 step 2). */
export function createExternalSendWebRepository(
  db: NonNullable<Stage1WebRuntime["connection"]>["db"],
) {
  return {
    findSenderByKeyHash: (keyHash: string) =>
      findExternalSenderByKeyHash(db, keyHash),
    findSenderProject: (senderId: string, projectKey: string) =>
      findExternalSenderProject(db, senderId, projectKey),
    claim: (input: Parameters<typeof claimExternalEmailSend>[1]) =>
      claimExternalEmailSend(db, input),
    findByKey: (senderId: string, idempotencyKey: string) =>
      findExternalEmailSendByKey(db, senderId, idempotencyKey),
    findById: (id: string) => findExternalEmailSendById(db, id),
    recordDelivery: (
      id: string,
      status: Parameters<typeof recordExternalEmailSendDelivery>[2],
      eventAt: Date,
      at: Date,
    ) => recordExternalEmailSendDelivery(db, id, status, eventAt, at),
    reclaimRefused: (id: string, at: Date) =>
      reclaimRefusedExternalEmailSend(db, id, at),
    markStaleUnknown: (id: string, claimedBefore: Date, at: Date) =>
      markStaleExternalEmailSendUnknown(db, id, claimedBefore, at),
    finish: (
      id: string,
      input: Parameters<typeof finishExternalEmailSend>[2],
      at: Date,
    ) => finishExternalEmailSend(db, id, input, at),
    setContact: (
      id: string,
      input: Parameters<typeof setExternalEmailSendContact>[2],
      at: Date,
    ) => setExternalEmailSendContact(db, id, input, at),
    // Set-up writes; the ops script is the production path for these.
    upsertSender: (input: Parameters<typeof upsertExternalSender>[1]) =>
      upsertExternalSender(db, input),
    upsertSenderProject: (
      input: Parameters<typeof upsertExternalSenderProject>[1],
    ) => upsertExternalSenderProject(db, input),
    insertSenderKey: (input: Parameters<typeof insertExternalSenderKey>[1]) =>
      insertExternalSenderKey(db, input),
    setSenderPaused: (senderId: string, paused: boolean) =>
      setExternalSenderPaused(db, senderId, paused),
  };
}

export function createAutomatedEmailWebRepository(
  db: NonNullable<Stage1WebRuntime["connection"]>["db"],
) {
  return {
    getTemplateById: (id: string) => getTemplateById(db, id),
    listTemplatesByProject: (projectId: string) =>
      listTemplatesByProject(db, projectId),
    createTemplate: (input: Parameters<typeof createTemplate>[1]) =>
      createTemplate(db, input),
    renameTemplate: (id: string, name: string) => renameTemplate(db, id, name),
    updateDraft: (id: string, input: Parameters<typeof updateDraft>[2]) =>
      updateDraft(db, id, input),
    publishTemplate: (id: string, publishedBy: string | null) =>
      publishTemplate(db, id, publishedBy),
    setTemplateActive: (id: string, isActive: boolean) =>
      setTemplateActive(db, id, isActive),
    deleteTemplate: (id: string) => deleteTemplate(db, id),
    findLatestPublishedByKind: (
      kind: Parameters<typeof findLatestPublishedByKind>[1],
      options?: Parameters<typeof findLatestPublishedByKind>[2],
    ) => findLatestPublishedByKind(db, kind, options),
    createSendLogRow: (input: Parameters<typeof createSendLogRow>[1]) =>
      createSendLogRow(db, input),
    getSendLogRow: (id: string) => getSendLogRow(db, id),
    resetHeldSendToReceived: (id: string) => resetHeldSendToReceived(db, id),
    listSendsByTemplate: (input: Parameters<typeof listSendsByTemplate>[1]) =>
      listSendsByTemplate(db, input),
    getLastReceivedAtByTemplateIds: (templateIds: readonly string[]) =>
      getLastReceivedAtByTemplateIds(db, templateIds),
    getSendStatusCountsByTemplateId: (templateId: string) =>
      getSendStatusCountsByTemplateId(db, templateId),
  };
}

export async function getStage1WebRuntime(): Promise<Stage1WebRuntime> {
  if (runtimeOverride !== null) {
    return runtimeOverride;
  }

  const runtimeGlobal = getRuntimeGlobal();
  runtimeGlobal[STAGE1_RUNTIME_PROMISE_KEY] ??=
    Promise.resolve(createRuntime());
  return runtimeGlobal[STAGE1_RUNTIME_PROMISE_KEY];
}

export async function withStage1WebTransaction<T>(
  callback: (transaction: Stage1WebTransaction) => Promise<T>,
): Promise<T> {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) {
    throw new Error(
      "DATABASE_URL must be set before using the Stage 1 web runtime.",
    );
  }

  return runtime.connection.db.transaction(async (tx) =>
    callback({
      db: tx,
      repositories: createStage1RepositoryBundle(tx),
      campaigns: createStage5RepositoryBundle(tx),
      oauth: createMcpOAuthRepositoryFromConnection({ db: tx }),
      settings: createStage2RepositoryBundle(tx),
      subscriptionBoxAudienceSource: createSubscriptionBoxAudienceSource(tx),
    }),
  );
}

export async function getMcpOAuthRepository(): Promise<McpOAuthRepository> {
  const runtime = await getStage1WebRuntime();
  return runtime.oauth;
}

export async function getSettingsRepositories(): Promise<Stage2RepositoryBundle> {
  const runtime = await getStage1WebRuntime();
  return runtime.settings;
}

export async function createBroadcastMediaAssetRecord(
  input: Parameters<typeof createMediaAsset>[1],
) {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) {
    throw new Error(
      "DATABASE_URL must be set before using the Stage 1 web runtime.",
    );
  }

  return createMediaAsset(runtime.connection.db, input);
}

export async function listBroadcastMediaAssets(
  input: Parameters<typeof listMediaAssets>[1],
) {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) {
    throw new Error(
      "DATABASE_URL must be set before using the Stage 1 web runtime.",
    );
  }

  return listMediaAssets(runtime.connection.db, input);
}

export async function countBroadcastMediaAssets() {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) {
    throw new Error(
      "DATABASE_URL must be set before using the Stage 1 web runtime.",
    );
  }

  return countMediaAssets(runtime.connection.db);
}

export async function recordBroadcastLinkClick(
  input: Parameters<typeof insertBroadcastLinkClick>[1],
) {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) {
    throw new Error(
      "DATABASE_URL must be set before using the Stage 1 web runtime.",
    );
  }

  return insertBroadcastLinkClick(runtime.connection.db, input);
}

export async function recordBroadcastOpen(
  input: Parameters<typeof insertBroadcastOpen>[1],
) {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) {
    throw new Error(
      "DATABASE_URL must be set before using the Stage 1 web runtime.",
    );
  }

  return insertBroadcastOpen(runtime.connection.db, input);
}

export async function aggregateBroadcastLinkClicksForRun(runId: string) {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) {
    throw new Error(
      "DATABASE_URL must be set before using the Stage 1 web runtime.",
    );
  }

  return aggregateBroadcastLinkClicksByRunId(runtime.connection.db, runId);
}

export async function replaceBroadcastUploadedRecipients(
  runId: string,
  rows: readonly BroadcastUploadedRecipientInsert[],
) {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) {
    throw new Error(
      "DATABASE_URL must be set before using the Stage 1 web runtime.",
    );
  }

  return replaceBroadcastUploadedRecipientsForRun(
    runtime.connection.db,
    runId,
    rows,
  );
}

export async function listBroadcastUploadedRecipients(runId: string) {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) {
    throw new Error(
      "DATABASE_URL must be set before using the Stage 1 web runtime.",
    );
  }

  return listBroadcastUploadedRecipientsForRun(runtime.connection.db, runId);
}

export async function countBroadcastUploadedRecipients(runId: string) {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) {
    throw new Error(
      "DATABASE_URL must be set before using the Stage 1 web runtime.",
    );
  }

  return countBroadcastUploadedRecipientsForRun(runtime.connection.db, runId);
}

export async function upsertBroadcastUploadedExclusions(
  runId: string,
  normalizedEmails: readonly string[],
) {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) throw new Error("DATABASE_URL must be set before using the Stage 1 web runtime.");
  return upsertBroadcastUploadedExclusionsForRun(runtime.connection.db, runId, normalizedEmails);
}

export async function clearBroadcastUploadedExclusions(runId: string) {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) throw new Error("DATABASE_URL must be set before using the Stage 1 web runtime.");
  return clearBroadcastUploadedExclusionsForRun(runtime.connection.db, runId);
}

export async function listEnabledOrgSenders() {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) {
    throw new Error(
      "DATABASE_URL must be set before using the Stage 1 web runtime.",
    );
  }

  return listOrgSenders(runtime.connection.db, { enabledOnly: true });
}

export async function listAllOrgSenders() {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) {
    throw new Error(
      "DATABASE_URL must be set before using the Stage 1 web runtime.",
    );
  }

  return listOrgSenders(runtime.connection.db, { enabledOnly: false });
}

export async function createOrgSenderRecord(input: CreateOrgSenderInput) {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) {
    throw new Error(
      "DATABASE_URL must be set before using the Stage 1 web runtime.",
    );
  }

  return createOrgSender(runtime.connection.db, input);
}

export async function setOrgSenderPresentationState(
  id: string,
  input: { readonly signature?: string; readonly minimalFooter?: boolean },
) {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) {
    throw new Error(
      "DATABASE_URL must be set before using the Stage 1 web runtime.",
    );
  }

  return updateOrgSender(runtime.connection.db, id, input);
}

export async function setOrgSenderDisplayNameState(
  id: string,
  displayName: string,
) {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) {
    throw new Error(
      "DATABASE_URL must be set before using the Stage 1 web runtime.",
    );
  }

  return updateOrgSender(runtime.connection.db, id, { displayName });
}

export async function setOrgSenderEnabledState(id: string, enabled: boolean) {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) {
    throw new Error(
      "DATABASE_URL must be set before using the Stage 1 web runtime.",
    );
  }

  return setOrgSenderEnabled(runtime.connection.db, id, enabled);
}

export async function getOrgSenderByEmailRecord(email: string) {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) {
    throw new Error(
      "DATABASE_URL must be set before using the Stage 1 web runtime.",
    );
  }

  return getOrgSenderByEmail(runtime.connection.db, email);
}

/** The cross-org sender behind an address, or null for any other address. */
export async function readOrgSender(email: string | null) {
  const normalized = email?.trim().toLowerCase() ?? "";
  if (normalized.length === 0) {
    return null;
  }
  return getOrgSenderByEmailRecord(normalized);
}

/** A cross-org sender's From display name, or null for any other address. */
export async function readOrgSenderDisplayName(
  email: string | null,
): Promise<string | null> {
  return (await readOrgSender(email))?.displayName ?? null;
}

export async function listSendableNewsletterSubscribers() {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) {
    throw new Error(
      "DATABASE_URL must be set before using the Stage 1 web runtime.",
    );
  }

  return listSendableNewsletterSubscribersFromDb(runtime.connection.db);
}

export async function searchNewsletterSubscribers(
  query: string,
  limit: number,
) {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) {
    throw new Error(
      "DATABASE_URL must be set before using the Stage 1 web runtime.",
    );
  }

  return searchNewsletterSubscribersFromDb(runtime.connection.db, query, limit);
}

export async function softDeleteBroadcastMediaAsset(id: string) {
  const runtime = await getStage1WebRuntime();
  if (runtime.connection === null) {
    throw new Error(
      "DATABASE_URL must be set before using the Stage 1 web runtime.",
    );
  }

  return softDeleteMediaAsset(runtime.connection.db, id);
}

export function setStage1WebRuntimeForTests(
  runtime: Stage1WebRuntime | null,
): void {
  runtimeOverride = runtime;
  getRuntimeGlobal()[STAGE1_RUNTIME_PROMISE_KEY] = undefined;
}
