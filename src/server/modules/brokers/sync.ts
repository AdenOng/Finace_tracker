import "server-only";

import { TRPCError } from "@trpc/server";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  ne,
  or,
  sql,
} from "drizzle-orm";

import type { Database } from "~/server/db";
import {
  accountSnapshot,
  brokerConnection,
  document,
  extractionJob,
  financialAccount,
} from "~/server/db/schema";
import { type AccessScope, resolveAccessScope } from "~/server/lib/access";
import { decryptSecret } from "~/server/lib/secrets";
import { commitImportJob } from "~/server/modules/imports/commit";
import type { StatementExtraction } from "~/server/modules/extraction/schemas";
import { stageExtraction } from "~/server/modules/imports/stage";
import { sha256 } from "~/server/modules/imports/storage";
import {
  keepDecisions,
  replaces,
  sameHoldings,
  withLines,
} from "./earlier-reviews";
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
 * Fetches one report and stages it for review, like an uploaded statement, or saves it if the
 * owner asked for that and nothing is left to decide. Call after `claimSync`.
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
    await importReport(db, scope, connection, xml);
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

/** Stages a report as an import, unless it says nothing new. */
async function importReport(
  db: Database,
  scope: AccessScope,
  fetched: Pick<
    typeof brokerConnection.$inferSelect,
    "id" | "accountId" | "queryId"
  >,
  xml: string,
) {
  const report = readFlexReport(xml);
  const asOf = report.periodEnd!;
  await db.transaction(async (tx) => {
    const [account] = await tx
      .select({
        id: financialAccount.id,
        type: financialAccount.type,
        currency: financialAccount.currency,
        institutionId: financialAccount.institutionId,
        last4: financialAccount.last4,
      })
      .from(financialAccount)
      .where(
        and(
          eq(financialAccount.id, fetched.accountId),
          eq(financialAccount.ownerId, scope.userId),
          isNull(financialAccount.archivedAt),
        ),
      )
      .for("update");
    if (!account)
      throw new FlexServiceError("The account was archived or removed.", true);
    // Fetching can take minutes. What the owner changed meanwhile counts, up to the moment of
    // saving, so the connection stays locked until then.
    const [connection] = await tx
      .select()
      .from(brokerConnection)
      .where(
        and(
          eq(brokerConnection.id, fetched.id),
          eq(brokerConnection.ownerId, scope.userId),
        ),
      )
      .for("update");
    if (!connection) return;
    if (connection.queryId !== fetched.queryId)
      throw new FlexServiceError(
        "The query was changed while its report was being fetched. Sync again.",
      );

    // An import that is being saved right now is locked, and left alone.
    const open = await tx
      .select({ id: extractionJob.id, documentId: extractionJob.documentId })
      .from(extractionJob)
      .innerJoin(document, eq(document.id, extractionJob.documentId))
      .where(
        and(
          eq(document.brokerConnectionId, connection.id),
          eq(extractionJob.status, "needs_review"),
        ),
      )
      .for("update", { of: extractionJob, skipLocked: true });
    const earlier = await withLines(
      tx,
      (
        await tx
          .select({
            id: extractionJob.id,
            status: extractionJob.status,
            result: extractionJob.result,
            periodEnd: document.periodEnd,
          })
          .from(extractionJob)
          .innerJoin(document, eq(document.id, extractionJob.documentId))
          .where(
            and(
              eq(document.brokerConnectionId, connection.id),
              inArray(extractionJob.status, ["needs_review", "completed"]),
              or(
                eq(extractionJob.status, "needs_review"),
                report.periodStart
                  ? gte(document.periodEnd, report.periodStart)
                  : undefined,
              ),
            ),
          )
          .orderBy(desc(document.createdAt), desc(document.id))
      ).map(({ status, result, ...job }) => ({
        ...job,
        open: status === "needs_review",
        report: result as StatementExtraction,
      })),
    );

    const unconfirmed = await checkAccount(tx, connection.id, account, report);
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
    if (!doc) return;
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
    const jobId = job!.id;
    const staged = await stageExtraction(tx, scope, jobId, account, report);
    const notes = [...(unconfirmed ? [unconfirmed] : []), ...staged.notes];
    await tx
      .update(extractionJob)
      .set({ result: { ...report, stagingNotes: notes } })
      .where(eq(extractionJob.id, jobId));

    const [current] = await withLines(tx, [
      { id: jobId, open: true, periodEnd: asOf, report },
    ]);
    const { lines } = current!;
    const changed = await keepDecisions(tx, lines, earlier);

    const news = lines.some(
      (line) =>
        line.kind === "investment_transaction" &&
        line.matchStatus !== "duplicate" &&
        line.decision !== "skip",
    );
    const last = earlier.find((e) => !e.open && e.periodEnd === asOf);
    const holdings = lines.some(
      (line) => line.kind !== "investment_transaction",
    );
    if (!news && (!holdings || (last && sameHoldings(last.report, report)))) {
      // Nobody will see its warnings in a review, so they are shown on the connection.
      if (report.warnings.length)
        throw new FlexServiceError(report.warnings.join(" "));
      // For example on a weekend: the same day again, and nothing traded since.
      await tx.delete(document).where(eq(document.id, doc.id));
      return;
    }
    // One that still has something the new report leaves out has to be reviewed on its own.
    const covered = open.filter(({ id }) =>
      earlier.some((e) => e.id === id && replaces(current!, e)),
    );
    if (covered.length)
      await tx.delete(document).where(
        inArray(
          document.id,
          covered.map((e) => e.documentId),
        ),
      );

    if (
      !connection.autoSave ||
      report.warnings.length ||
      notes.length ||
      changed ||
      lines.some((line) => line.decision === "pending") ||
      (holdings && (await changedByHand(tx, connection.id, account.id, asOf)))
    )
      return;
    try {
      await commitImportJob(tx, scope, { jobId, asOf });
    } catch (error) {
      // Refused, for example for a listing in another currency: it waits for a review instead.
      if (!(error instanceof TRPCError)) throw error;
    }
  });
}

/**
 * Refuses a report about another account than the connected one, which a wrong Query ID would
 * bring. Without the account's last four digits, the reports the owner has saved show which one is
 * right. Returns what to check while nothing confirms it yet.
 */
async function checkAccount(
  tx: Pick<Database, "selectDistinct">,
  connectionId: string,
  account: { last4: string | null },
  report: StatementExtraction,
) {
  const digits = report.accountLast4;
  if (!digits)
    return "The report does not say which account it is for. Check that it is the right one.";
  const saved = sql<string | null>`${extractionJob.result}->>'accountLast4'`;
  const known = account.last4
    ? [account.last4]
    : (
        await tx
          .selectDistinct({ digits: saved })
          .from(extractionJob)
          .innerJoin(document, eq(document.id, extractionJob.documentId))
          .where(
            and(
              eq(document.brokerConnectionId, connectionId),
              eq(extractionJob.status, "completed"),
            ),
          )
      ).flatMap((row) => row.digits ?? []);
  if (known.includes(digits)) return null;
  if (known.length)
    throw new FlexServiceError(
      `The report is for an account ending in ${digits}, but this one ends in ${known.join(" or ")}. Use the Query ID for this account, or correct the account's last four digits.`,
      true,
    );
  return `This is the first report from the account ending in ${digits}. Check that it is the right one before you save.`;
}

/** Whether the entry a report would replace came from somewhere else, or was edited since. */
async function changedByHand(
  tx: Pick<Database, "select">,
  connectionId: string,
  accountId: string,
  asOf: string,
) {
  const [entry] = await tx
    .select({ id: accountSnapshot.id })
    .from(accountSnapshot)
    .leftJoin(document, eq(document.id, accountSnapshot.documentId))
    .where(
      and(
        eq(accountSnapshot.accountId, accountId),
        eq(accountSnapshot.asOf, asOf),
        eq(accountSnapshot.source, "statement"),
        or(
          isNull(document.brokerConnectionId),
          ne(document.brokerConnectionId, connectionId),
          sql`${accountSnapshot.updatedAt} > ${accountSnapshot.createdAt}`,
        ),
      ),
    )
    .limit(1);
  return !!entry;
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
