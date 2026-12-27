import "server-only";

import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import {
  accountSnapshot,
  brokerConnection,
  document,
  extractionJob,
  financialAccount,
  stagedRow,
} from "~/server/db/schema";
import { type AccessScope, resolveAccessScope } from "~/server/lib/access";
import { decryptSecret } from "~/server/lib/secrets";
import { commitImportJob } from "~/server/modules/imports/commit";
import { stageExtraction } from "~/server/modules/imports/stage";
import { sha256 } from "~/server/modules/imports/storage";
import { FlexReportError, readFlexReport } from "./flex";
import { fetchFlexReport, FlexServiceError } from "./flex-client";

/** Longer than the client ever waits, so a running sync is never started twice. */
const SYNC_LOST_AFTER_MS = 5 * 60_000;
/** A little under a day, so the daily sync does not drift later and later. */
const SYNC_EVERY_MS = 20 * 60 * 60_000;

/** What the owner sees; anything unexpected stays in the server log, without the token. */
function describe(error: unknown, token: string | null) {
  if (error instanceof FlexServiceError)
    return { message: error.message, needsAttention: error.needsAttention };
  if (error instanceof FlexReportError)
    return { message: error.message, needsAttention: true };
  // Name and cause only: a failed query quotes its values, which here are someone's finances.
  const cause = error instanceof Error ? (error.cause ?? error) : null;
  const detail =
    cause instanceof Error && !("query" in cause)
      ? `${cause.name}: ${cause.message.split("\n")[0]}`
      : "unexpected error";
  console.error(
    "[brokers] sync failed:",
    token ? detail.replaceAll(token, "[token]") : detail,
  );
  return {
    message: "The report could not be read. The server log has the details.",
    needsAttention: false,
  };
}

function savedToken(encrypted: string) {
  try {
    return decryptSecret(encrypted);
  } catch {
    throw new FlexServiceError(
      "The saved token can no longer be read. Paste it again.",
      true,
    );
  }
}

/** Marks a sync as running. False when one already is, or the connection is gone. */
export async function claimSync(
  db: Pick<Database, "update">,
  scope: AccessScope,
  id: string,
  now = Date.now(),
) {
  const [row] = await db
    .update(brokerConnection)
    .set({ syncStartedAt: new Date(now), lastAttemptAt: new Date(now) })
    .where(
      and(
        eq(brokerConnection.id, id),
        eq(brokerConnection.ownerId, scope.userId),
        or(
          isNull(brokerConnection.syncStartedAt),
          lt(
            brokerConnection.syncStartedAt,
            new Date(now - SYNC_LOST_AFTER_MS),
          ),
        ),
      ),
    )
    .returning({ id: brokerConnection.id });
  return !!row;
}

/**
 * Fetches one report and stages it for review, like an uploaded statement. Call after `claimSync`.
 * Failures are recorded on the connection for the owner instead of being thrown.
 */
export async function runSync(
  db: Database,
  scope: AccessScope,
  id: string,
  fetchReport: typeof fetchFlexReport = fetchFlexReport,
) {
  const mine = and(
    eq(brokerConnection.id, id),
    eq(brokerConnection.ownerId, scope.userId),
  );
  let token: string | null = null;
  try {
    const [connection] = await db.select().from(brokerConnection).where(mine);
    if (!connection) return;
    token = savedToken(connection.tokenEncrypted);
    const xml = await fetchReport({
      token,
      queryId: connection.queryId,
    });
    const jobId = await stageReport(db, scope, connection, xml);
    if (jobId && connection.autoSave) await saveUndisputed(db, scope, jobId);
    await db
      .update(brokerConnection)
      .set({
        syncStartedAt: null,
        lastSyncedAt: new Date(),
        lastError: null,
        needsAttention: false,
      })
      .where(mine);
  } catch (error) {
    const { message, needsAttention } = describe(error, token);
    await db
      .update(brokerConnection)
      .set({ syncStartedAt: null, lastError: message, needsAttention })
      .where(mine);
  }
}

/** Stages a report as an import waiting for review. Null when it says nothing new. */
async function stageReport(
  db: Database,
  scope: AccessScope,
  connection: typeof brokerConnection.$inferSelect,
  xml: string,
) {
  const report = readFlexReport(xml);
  const asOf = report.periodEnd!;
  return db.transaction(async (tx) => {
    const [account] = await tx
      .select({
        id: financialAccount.id,
        type: financialAccount.type,
        currency: financialAccount.currency,
        institutionId: financialAccount.institutionId,
      })
      .from(financialAccount)
      .where(
        and(
          eq(financialAccount.id, connection.accountId),
          eq(financialAccount.ownerId, scope.userId),
          isNull(financialAccount.archivedAt),
        ),
      )
      .for("update");
    if (!account)
      throw new FlexServiceError("The account was archived or removed.", true);
    const hash = sha256(new TextEncoder().encode(xml));
    const [doc] = await tx
      .insert(document)
      .values({
        ownerId: scope.userId,
        accountId: account.id,
        institutionId: account.institutionId,
        brokerConnectionId: connection.id,
        fileName: `Interactive Brokers ${asOf}`,
        mimeType: "application/xml",
        sizeBytes: xml.length,
        sha256: hash,
        // The report can be fetched again at any time, so it is never written to disk.
        storageKey: `broker/${hash}`,
        filePurgedAt: new Date(),
        kind: "brokerage_statement",
        periodStart: report.periodStart,
        periodEnd: asOf,
      })
      .onConflictDoNothing()
      .returning({ id: document.id });
    if (!doc) return null;
    const [job] = await tx
      .insert(extractionJob)
      .values({
        ownerId: scope.userId,
        documentId: doc.id,
        status: "needs_review",
        startedAt: new Date(),
        finishedAt: new Date(),
      })
      .returning({ id: extractionJob.id });
    const staged = await stageExtraction(tx, scope, job!.id, account, report);
    await tx
      .update(extractionJob)
      .set({ result: { ...report, stagingNotes: staged.notes } })
      .where(eq(extractionJob.id, job!.id));

    const rows = await tx
      .select({ kind: stagedRow.kind, matchStatus: stagedRow.matchStatus })
      .from(stagedRow)
      .where(eq(stagedRow.jobId, job!.id));
    const news = rows.some(
      (r) =>
        r.kind === "investment_transaction" && r.matchStatus !== "duplicate",
    );
    const [recorded] = await tx
      .select({ id: accountSnapshot.id })
      .from(accountSnapshot)
      .where(
        and(
          eq(accountSnapshot.accountId, account.id),
          eq(accountSnapshot.asOf, asOf),
          eq(accountSnapshot.source, "statement"),
        ),
      )
      .limit(1);
    const holdings = rows.some((r) => r.kind !== "investment_transaction");
    if (!news && (recorded || !holdings)) {
      // For example on a weekend: the same day again, and nothing traded since.
      await tx.delete(document).where(eq(document.id, doc.id));
      return null;
    }
    await replaceUnreviewed(tx, connection.id, doc.id, report.periodStart);
    return job!.id;
  });
}

/**
 * Removes earlier syncs still waiting for review, unless one lists activity from before the new
 * report begins: the new one does not have it, so it has to be reviewed on its own.
 */
async function replaceUnreviewed(
  tx: Pick<Database, "select" | "delete">,
  connectionId: string,
  documentId: string,
  periodStart: string | null,
) {
  // One that is being saved right now is locked, and left alone.
  const open = await tx
    .select({ id: extractionJob.id, documentId: extractionJob.documentId })
    .from(extractionJob)
    .innerJoin(document, eq(document.id, extractionJob.documentId))
    .where(
      and(
        eq(document.brokerConnectionId, connectionId),
        ne(document.id, documentId),
        eq(extractionJob.status, "needs_review"),
      ),
    )
    .for("update", { of: extractionJob, skipLocked: true });
  if (!open.length) return;
  const oldest = await tx
    .select({
      jobId: stagedRow.jobId,
      date: sql<string>`min(${stagedRow.data}->>'tradeDate')`,
    })
    .from(stagedRow)
    .where(
      and(
        inArray(
          stagedRow.jobId,
          open.map((job) => job.id),
        ),
        eq(stagedRow.kind, "investment_transaction"),
        ne(stagedRow.matchStatus, "duplicate"),
      ),
    )
    .groupBy(stagedRow.jobId);
  const oldestOf = new Map(oldest.map((row) => [row.jobId, row.date]));
  const covered = open.filter((job) => {
    const date = oldestOf.get(job.id);
    return !date || (periodStart !== null && date >= periodStart);
  });
  if (covered.length)
    await tx.delete(document).where(
      inArray(
        document.id,
        covered.map((job) => job.documentId),
      ),
    );
}

/** Saves a report on the owner's standing instruction, but only when nothing is in doubt. */
async function saveUndisputed(db: Database, scope: AccessScope, jobId: string) {
  const [job] = await db
    .select({ result: extractionJob.result, asOf: document.periodEnd })
    .from(extractionJob)
    .innerJoin(document, eq(document.id, extractionJob.documentId))
    .where(eq(extractionJob.id, jobId));
  const { warnings, stagingNotes } = job!.result as {
    warnings: string[];
    stagingNotes: string[];
  };
  const [doubt] = await db
    .select({ id: stagedRow.id })
    .from(stagedRow)
    .where(
      and(
        eq(stagedRow.jobId, jobId),
        eq(stagedRow.matchStatus, "possible_duplicate"),
      ),
    )
    .limit(1);
  if (doubt || warnings.length || stagingNotes.length) return;
  try {
    await commitImportJob(db, scope, { jobId, asOf: job!.asOf! });
  } catch (error) {
    // Refused, for example for a listing in another currency: it waits for a review instead.
    if (!(error instanceof TRPCError)) throw error;
  }
}

/** Syncs every connection that is due, one at a time to stay well inside the broker's limits. */
export async function syncDueConnections(
  db: Database,
  now = Date.now(),
  fetchReport: typeof fetchFlexReport = fetchFlexReport,
) {
  const due = await db
    .select({ id: brokerConnection.id, ownerId: brokerConnection.ownerId })
    .from(brokerConnection)
    .innerJoin(
      financialAccount,
      eq(financialAccount.id, brokerConnection.accountId),
    )
    .where(
      and(
        eq(brokerConnection.autoSync, true),
        eq(brokerConnection.needsAttention, false),
        isNull(financialAccount.archivedAt),
        or(
          isNull(brokerConnection.lastAttemptAt),
          lt(brokerConnection.lastAttemptAt, new Date(now - SYNC_EVERY_MS)),
        ),
      ),
    )
    .orderBy(asc(brokerConnection.lastAttemptAt));
  let synced = 0;
  for (const { id, ownerId } of due) {
    const scope = resolveAccessScope(ownerId);
    if (!(await claimSync(db, scope, id, now))) continue;
    await runSync(db, scope, id, fetchReport);
    synced++;
  }
  return synced;
}
