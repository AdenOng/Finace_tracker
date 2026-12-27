import type { AccountType } from "~/lib/accounts";
import {
  applyMapping,
  type CsvMapping,
  type CsvProblem,
  decodeCsv,
  parseCsv,
} from "~/lib/csv-import";

const REASONS: Record<CsvProblem["reason"], string> = {
  date: "no date",
  amount: "no amount",
  symbol: "no symbol",
  quantity: "no quantity",
};

/** Reads a CSV with its confirmed column mapping into the same shape an AI extraction has. */
export function readCsv(
  data: Uint8Array,
  mapping: CsvMapping,
  accountType: AccountType,
) {
  const { extraction, problems } = applyMapping(
    parseCsv(decodeCsv(data)),
    mapping,
    accountType,
  );
  const shown = problems.slice(0, 20);
  return {
    staged:
      extraction.transactions.length +
      extraction.investmentTransactions.length +
      extraction.positions.length,
    output: {
      ...extraction,
      warnings: [
        ...shown.map((p) => `Left out line ${p.line}: ${REASONS[p.reason]}.`),
        ...(problems.length > shown.length
          ? [`Left out ${problems.length - shown.length} more lines.`]
          : []),
        ...(mapping.kind === "holdings"
          ? [
              "This file lists no cash. Add the cash balance to the saved entry on the account so its total is complete.",
            ]
          : []),
      ],
    },
  };
}
