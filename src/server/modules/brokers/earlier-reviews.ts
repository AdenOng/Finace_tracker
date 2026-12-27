import { and, asc, eq, inArray } from "drizzle-orm";

import type { Database } from "~/server/db";
import { stagedRow } from "~/server/db/schema";
import type { StatementExtraction } from "~/server/modules/extraction/schemas";
import { decimalString } from "~/server/modules/imports/rows";

type Queries = Pick<Database, "select" | "update">;

/** One line of a staged report, with the amount the report itself gave. */
export type ReportLine = Pick<
  typeof stagedRow.$inferSelect,
  | "id"
  | "jobId"
  | "kind"
  | "data"
  | "matchStatus"
  | "matchedRecordId"
  | "decision"
  | "committedRecordId"
> & { printed: string | null };

export type StagedReport = {
  id: string;
  open: boolean;
  periodEnd: string | null;
  report: StatementExtraction;
  lines: ReportLine[];
};

const listOf = {
  position: "positions",
  cash_balance: "cashBalances",
  investment_transaction: "investmentTransactions",
  transaction: "transactions",
} as const;

/** The staged lines of each report. Rows are stored in the order the report lists them. */
export async function withLines(
  tx: Queries,
  jobs: Omit<StagedReport, "lines">[],
): Promise<StagedReport[]> {
  const rows = jobs.length
    ? await tx
        .select({
          id: stagedRow.id,
          jobId: stagedRow.jobId,
          kind: stagedRow.kind,
          data: stagedRow.data,
          matchStatus: stagedRow.matchStatus,
          matchedRecordId: stagedRow.matchedRecordId,
          decision: stagedRow.decision,
          committedRecordId: stagedRow.committedRecordId,
        })
        .from(stagedRow)
        .where(
          inArray(
            stagedRow.jobId,
            jobs.map((job) => job.id),
          ),
        )
        .orderBy(asc(stagedRow.createdAt), asc(stagedRow.id))
    : [];
  return jobs.map((job) => {
    const own = rows.filter((row) => row.jobId === job.id);
    return {
      ...job,
      lines: own.map((row) => {
        const alike = own.filter((r) => r.kind === row.kind);
        const source = job.report[listOf[row.kind]];
        const printed =
          source.length === alike.length ? source[alike.indexOf(row)] : null;
        return {
          ...row,
          printed:
            printed && "amount" in printed
              ? decimalString(printed.amount, 4)
              : ((row.data.amount as string | undefined) ?? null),
        };
      }),
    };
  });
}

/** What makes a line the same one in two reports. A corrected trade is a different one. */
function identity({ kind, data, printed }: ReportLine) {
  const fields =
    kind === "position"
      ? [data.symbol, data.exchange, data.currency]
      : kind === "cash_balance"
        ? [data.currency]
        : [
            data.reference,
            data.tradeDate,
            data.type,
            data.symbol,
            data.quantity,
            data.price,
            data.fees,
            data.currency,
            printed,
          ];
  return JSON.stringify([kind, ...fields]);
}

/** Whether the amount was changed in the review. Holdings have none. */
const isCorrected = ({ data, printed }: ReportLine) =>
  printed !== null && data.amount !== printed;

/**
 * Applies what was already decided about the lines a new report repeats, so that a skipped trade
 * or a corrected amount does not come back every day. `earlier` is newest first; `lines` are
 * updated in place. True when the broker has changed a line that was skipped or corrected: the
 * decision was about something else then, so it has to be made again.
 */
export async function keepDecisions(
  tx: Queries,
  lines: ReportLine[],
  earlier: StagedReport[],
): Promise<boolean> {
  const known = earlier.map((job) => {
    const byIdentity = new Map<string, ReportLine[]>();
    for (const line of job.lines) {
      // Skipped only because it was saved before, which says nothing about this report.
      if (line.matchStatus === "duplicate") continue;
      const key = identity(line);
      byIdentity.set(key, [...(byIdentity.get(key) ?? []), line]);
    }
    return { open: job.open, byIdentity };
  });
  const decided = new Set<ReportLine>();
  for (const line of lines) {
    if (line.matchStatus === "duplicate") continue;
    const key = identity(line);
    const job = known.find(({ byIdentity }) => byIdentity.has(key));
    const before = job?.byIdentity.get(key)?.shift();
    if (!job || !before) continue;
    const saved =
      before.committedRecordId !== null &&
      before.committedRecordId === line.matchedRecordId;
    if (saved || before.decision === "skip") line.decision = "skip";
    else if (
      line.matchStatus === "possible_duplicate" &&
      before.matchStatus === "possible_duplicate"
    )
      line.decision = before.decision;
    const corrected =
      job.open && before.printed === line.printed && isCorrected(before);
    if (corrected) line.data = { ...line.data, amount: before.data.amount };
    if (corrected || line.decision !== "accept")
      await tx
        .update(stagedRow)
        .set({ decision: line.decision, data: line.data })
        .where(and(eq(stagedRow.id, line.id), eq(stagedRow.jobId, line.jobId)));
    // Left as it was in a review that is still open, nobody has decided anything yet.
    if (!job.open || corrected || line.decision === "skip") decided.add(line);
  }
  const touched = new Set(
    earlier
      .flatMap((job) => job.lines)
      .filter(
        (line) =>
          line.matchStatus !== "duplicate" &&
          (line.decision === "skip" || isCorrected(line)),
      )
      .map((line) => line.data.reference),
  );
  return lines.some(
    (line) =>
      line.matchStatus !== "duplicate" &&
      !decided.has(line) &&
      !!line.data.reference &&
      touched.has(line.data.reference),
  );
}

/** Whether a report leaves nothing out that an earlier, unreviewed one still has to offer. */
export function replaces(next: StagedReport, earlier: StagedReport) {
  if ((earlier.periodEnd ?? "") > (next.periodEnd ?? "")) return false;
  const holdings = ({ lines }: StagedReport) =>
    lines.some((line) => line.kind !== "investment_transaction");
  if (holdings(earlier) && !holdings(next)) return false;
  const available = [...next.lines];
  return earlier.lines
    .filter(
      (line) =>
        line.kind === "investment_transaction" &&
        line.matchStatus !== "duplicate",
    )
    .every((line) => {
      const { reference } = line.data;
      const index = available.findIndex(
        (other) =>
          other.kind === line.kind &&
          // The broker's own number also finds a trade it has corrected since.
          (reference
            ? other.data.reference === reference
            : identity(other) === identity(line)),
      );
      if (index < 0) return false;
      available.splice(index, 1);
      return true;
    });
}

/** Whether two reports say the same was held, at the same prices. */
export function sameHoldings(a: StatementExtraction, b: StatementExtraction) {
  const list = (report: StatementExtraction) =>
    JSON.stringify([
      report.positions
        .map((p) =>
          JSON.stringify([
            p.symbol,
            p.exchange,
            p.currency,
            p.quantity,
            p.averageCost,
            p.marketPrice,
            p.marketValue,
          ]),
        )
        .sort(),
      report.cashBalances
        .map((c) => JSON.stringify([c.currency, c.amount]))
        .sort(),
    ]);
  return list(a) === list(b);
}
