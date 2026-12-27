import Decimal from "decimal.js";

import type { AssetClass } from "~/lib/accounts";
import type {
  ExtractedInvestmentTransaction,
  ExtractedPosition,
  StatementExtraction,
} from "~/server/modules/extraction/schemas";
import { childOf, parseXml, type XmlNode } from "./xml";

/** Shown to the owner as it is, so it says what to change. */
export class FlexReportError extends Error {}

type Attributes = Record<string, string>;

/** IBKR's exchange names as the MICs the rest of the app uses. */
const EXCHANGES: Record<string, string> = {
  NASDAQ: "XNAS",
  NYSE: "XNYS",
  ARCA: "ARCX",
  AMEX: "XASE",
  BATS: "BATS",
  SGX: "XSES",
  SEHK: "XHKG",
  SEHKNTL: "XSHG",
  SEHKSZSE: "XSHE",
  LSE: "XLON",
  LSEETF: "XLON",
  IBIS: "XETR",
  IBIS2: "XETR",
  AEB: "XAMS",
  SBF: "XPAR",
  EBS: "XSWX",
  TSEJ: "XTKS",
  TSE: "XTSE",
  ASX: "XASX",
  KRX: "XKRX",
  NSE: "XNSE",
};

/** "20260915", "2026-09-15" and either with a time after it. */
function dateOf(value: string | undefined) {
  if (!value) return null;
  const match = /^(\d{4})-?(\d{2})-?(\d{2})(?!\d)/.exec(value.trim());
  if (!match) {
    if (/^\d{1,2}[/-]/.test(value.trim()) || /[A-Za-z]/.test(value))
      throw new FlexReportError(
        "The query writes dates in a format that can be misread. Set its date format to yyyyMMdd.",
      );
    return null;
  }
  const iso = `${match[1]}-${match[2]}-${match[3]}`;
  return Number.isNaN(Date.parse(iso)) ? null : iso;
}

/** Null for a blank; IBKR writes thousands separators in some sections. */
function decimalOf(value: string | undefined) {
  const text = value?.replaceAll(",", "").trim();
  if (!text || !/^-?\d*\.?\d+(?:E[+-]?\d+)?$/i.test(text)) return null;
  return new Decimal(text);
}
const numberOf = (value: Decimal | null) => value?.toNumber() ?? null;
const textOf = (value: string | undefined) =>
  value?.replace(/\s+/g, " ").trim() ?? "";

/** The first of these attributes that is not blank. */
const first = (row: Attributes, ...names: string[]) =>
  names.map((name) => row[name]).find((v) => v?.trim());

/** Options and futures are quoted per unit but held per contract. */
const multiplierOf = (row: Attributes) => {
  const value = decimalOf(row.multiplier);
  return value?.gt(0) ? value : new Decimal(1);
};

function assetClassOf(row: Attributes): AssetClass {
  switch (row.assetCategory) {
    case "STK":
      return row.subCategory === "ETF" ? "etf" : "stock";
    case "FUND":
      return "fund";
    case "BOND":
    case "BILL":
      return "bond";
    case "OPT":
    case "FOP":
      return "option";
    case "CRYPTO":
      return "crypto";
    default:
      return "other";
  }
}

function readPositions(rows: Attributes[]): ExtractedPosition[] {
  const summary = rows.filter((r) => r.levelOfDetail !== "LOT");
  if (rows.length > 0 && summary.length === 0)
    throw new FlexReportError(
      "The query lists open positions lot by lot. Edit its Open Positions section and choose Summary.",
    );
  return summary.flatMap((row) => {
    const quantity = decimalOf(row.position);
    const symbol = textOf(row.symbol);
    if (!quantity || quantity.isZero() || !symbol) return [];
    const per = multiplierOf(row);
    const cost = decimalOf(row.costBasisPrice);
    return [
      {
        symbol,
        exchange: EXCHANGES[row.listingExchange?.toUpperCase() ?? ""] ?? null,
        name: textOf(row.description) || null,
        assetClass: assetClassOf(row),
        quantity: quantity.toNumber(),
        averageCost: cost?.gt(0) ? cost.times(per).toNumber() : null,
        marketPrice: numberOf(decimalOf(row.markPrice)?.times(per) ?? null),
        marketValue: numberOf(decimalOf(row.positionValue)),
        currency: row.currency ?? "",
      },
    ];
  });
}

const activity = (
  row: Attributes,
  date: string,
  values: Partial<ExtractedInvestmentTransaction> &
    Pick<ExtractedInvestmentTransaction, "type" | "amount">,
): ExtractedInvestmentTransaction => ({
  reference: null,
  tradeDate: date,
  settleDate: null,
  symbol: textOf(row.symbol) || null,
  quantity: null,
  price: null,
  fees: null,
  currency: row.currency ?? "",
  description: textOf(row.description) || null,
  ...values,
});

function readTrades(rows: Attributes[]) {
  const executions = rows.filter((r) => r.levelOfDetail === "EXECUTION");
  // Without executions the orders carry the same totals; other levels only repeat them.
  const list = executions.length
    ? executions
    : rows.filter((r) => !r.levelOfDetail || r.levelOfDetail === "ORDER");
  return list.flatMap((row) => {
    const date = dateOf(first(row, "tradeDate", "dateTime"));
    if (!date) return [];
    const charges = (decimalOf(row.ibCommission) ?? new Decimal(0)).plus(
      decimalOf(row.taxes) ?? 0,
    );
    const net =
      decimalOf(row.netCash) ??
      decimalOf(row.proceeds)?.plus(charges) ??
      new Decimal(0);
    const reference = textOf(row.tradeID) || textOf(row.transactionID) || null;
    const settleDate = dateOf(row.settleDateTarget);
    // A currency conversion moves cash between two balances; it is not a holding.
    if (row.assetCategory === "CASH")
      return [
        activity(row, date, {
          type: "fx",
          amount: (decimalOf(row.proceeds) ?? net).toNumber(),
          symbol: null,
          fees: charges.isZero() ? null : charges.abs().toNumber(),
          reference,
          settleDate,
          description: [
            textOf(row.symbol),
            textOf(row.quantity),
            row.tradePrice ? `@ ${textOf(row.tradePrice)}` : "",
          ]
            .filter(Boolean)
            .join(" "),
        }),
      ];
    const side = row.buySell?.toUpperCase() ?? "";
    return [
      activity(row, date, {
        // "BUY (Ca.)" and "SELL (Ca.)" undo an earlier trade.
        type:
          side === "BUY"
            ? "buy"
            : side === "SELL"
              ? "sell"
              : ("other" as const),
        amount: net.toNumber(),
        quantity: numberOf(decimalOf(row.quantity)?.abs() ?? null),
        price: numberOf(
          decimalOf(row.tradePrice)?.times(multiplierOf(row)) ?? null,
        ),
        fees: charges.isZero() ? null : charges.abs().toNumber(),
        reference,
        settleDate,
      }),
    ];
  });
}

function cashType(
  type: string,
  amount: Decimal,
): ExtractedInvestmentTransaction["type"] {
  if (/dividend/i.test(type)) return "dividend";
  if (/withholding|871\(m\)|tax/i.test(type)) return "tax";
  if (/interest/i.test(type)) return "interest";
  if (/deposit|withdrawal/i.test(type))
    return amount.isNegative() ? "withdrawal" : "deposit";
  if (/fee|commission/i.test(type)) return "fee";
  return "other";
}

function readCash(rows: Attributes[]) {
  return rows.flatMap((row) => {
    if (row.levelOfDetail && row.levelOfDetail !== "DETAIL") return [];
    const date = dateOf(first(row, "dateTime", "settleDate", "reportDate"));
    const amount = decimalOf(row.amount);
    if (!date || !amount || amount.isZero()) return [];
    return [
      activity(row, date, {
        type: cashType(row.type ?? "", amount),
        amount: amount.toNumber(),
        reference: textOf(row.transactionID) || null,
        settleDate: dateOf(row.settleDate),
        description: textOf(row.description) || textOf(row.type) || null,
      }),
    ];
  });
}

function readTransfers(rows: Attributes[]) {
  return rows.flatMap((row) => {
    const date = dateOf(first(row, "dateTime", "date", "reportDate"));
    const cash = decimalOf(row.cashTransfer) ?? new Decimal(0);
    const quantity = decimalOf(row.quantity);
    if (!date || (cash.isZero() && !quantity?.abs().gt(0))) return [];
    const out =
      row.direction?.toUpperCase() === "OUT" ||
      cash.isNegative() ||
      !!quantity?.isNegative();
    return [
      activity(row, date, {
        type: out ? "transfer_out" : "transfer_in",
        amount: (out ? cash.abs().negated() : cash.abs()).toNumber() || 0,
        quantity: quantity?.isZero() ? null : numberOf(quantity?.abs() ?? null),
        reference: textOf(row.transactionID) || null,
      }),
    ];
  });
}

function readCorporateActions(rows: Attributes[]) {
  return rows.flatMap((row) => {
    if (row.levelOfDetail && row.levelOfDetail !== "DETAIL") return [];
    const date = dateOf(first(row, "dateTime", "reportDate"));
    if (!date) return [];
    return [
      activity(row, date, {
        // Forward and reverse splits; mergers, spin-offs and the rest are too varied to label.
        type: row.type === "FS" || row.type === "RS" ? "split" : "other",
        amount: (decimalOf(row.proceeds) ?? new Decimal(0)).toNumber(),
        quantity: numberOf(decimalOf(row.quantity)),
        reference: textOf(row.transactionID) || null,
        description:
          textOf(row.actionDescription) || textOf(row.description) || null,
      }),
    ];
  });
}

/**
 * An Interactive Brokers Activity Flex Query (XML) in the shape a statement extraction has, so it
 * goes through the same staging, duplicate checks and review as any other import.
 */
export function readFlexReport(xml: string): StatementExtraction {
  let root: XmlNode;
  try {
    root = parseXml(xml);
  } catch {
    throw new FlexReportError(
      "Interactive Brokers sent something that is not a Flex report. Set the query's format to XML.",
    );
  }
  const statements = childOf(root, "FlexStatements")?.children ?? [];
  if (root.name !== "FlexQueryResponse" || statements.length === 0)
    throw new FlexReportError(
      "The report is empty. Check that it is an Activity Flex Query with at least one account.",
    );
  if (statements.length > 1)
    throw new FlexReportError(
      "The query covers several accounts. Make one query for each account and connect them separately.",
    );
  const statement = statements[0]!;
  const section = (name: string) => {
    const node = childOf(statement, name);
    return node?.children.map((child) => child.attributes);
  };
  const periodEnd = dateOf(statement.attributes.toDate);
  if (!periodEnd)
    throw new FlexReportError(
      "The report does not say which date it covers. Set the query's date format to yyyyMMdd.",
    );

  const positions = section("OpenPositions");
  const cash = section("CashReport");
  const balances = (cash ?? []).flatMap((row) => {
    const amount = decimalOf(row.endingCash);
    // BASE_SUMMARY repeats every currency converted into the base one.
    return amount && /^[A-Z]{3}$/.test(row.currency ?? "")
      ? [{ currency: row.currency!, amount: amount.toNumber(), bucket: null }]
      : [];
  });
  const held = balances.filter((b) => b.amount !== 0);
  const warnings: string[] = [];
  if (!positions)
    warnings.push(
      "The query has no Open Positions section, so holdings are not updated.",
    );
  if (!cash)
    warnings.push(
      "The query has no Cash Report section, so cash balances are not updated.",
    );
  // Holdings without cash (or the reverse) would save an entry that understates the account.
  const complete = !!positions && !!cash;
  return {
    documentType: "brokerage_statement",
    institutionName: "Interactive Brokers",
    accountName: null,
    accountLast4: statement.attributes.accountId?.slice(-4) ?? null,
    currency: held[0]?.currency ?? balances[0]?.currency ?? "USD",
    periodStart: dateOf(statement.attributes.fromDate),
    periodEnd,
    openingBalance: null,
    openingBalanceDirection: null,
    closingBalance: null,
    closingBalanceDirection: null,
    paymentDueDate: null,
    transactions: [],
    positions: complete ? readPositions(positions) : [],
    cashBalances: complete ? (held.length ? held : balances.slice(0, 1)) : [],
    investmentTransactions: [
      ...readTrades(section("Trades") ?? []),
      ...readCash(section("CashTransactions") ?? []),
      ...readTransfers(section("Transfers") ?? []),
      ...readCorporateActions(section("CorporateActions") ?? []),
    ].sort((a, b) => a.tradeDate.localeCompare(b.tradeDate)),
    warnings,
  };
}
