/**
 * Reads bank and broker CSV exports without AI. The browser uses it to preview a mapping and the
 * server to stage the rows, so both always agree. Nothing here writes data: the result has the
 * same shape as an AI extraction and goes through the same review.
 */
import Decimal from "decimal.js";
import { z } from "zod";

import type {
  ExtractedInvestmentTransaction,
  ExtractedPosition,
  ExtractedTransaction,
  StatementExtraction,
} from "~/server/modules/extraction/schemas";

import { holdsSecurities, type AccountType } from "./accounts";

export const MAX_CSV_BYTES = 2 * 1024 * 1024;
export const MAX_CSV_ROWS = 2000;
const MAX_COLUMNS = 60;

export const csvKinds = ["transactions", "trades", "holdings"] as const;
export type CsvKind = (typeof csvKinds)[number];

export const csvFields = [
  "ignore",
  "date",
  "postedDate",
  "settleDate",
  "description",
  "merchant",
  "amount",
  "debit",
  "credit",
  "direction",
  "balance",
  "currency",
  "reference",
  "type",
  "symbol",
  "exchange",
  "quantity",
  "price",
  "averageCost",
  "value",
  "fees",
] as const;
export type CsvField = (typeof csvFields)[number];

/** What each column can mean, per kind of file, in the order offered. */
export const fieldsFor: Record<CsvKind, readonly CsvField[]> = {
  transactions: [
    "ignore",
    "date",
    "postedDate",
    "description",
    "merchant",
    "amount",
    "debit",
    "credit",
    "direction",
    "balance",
    "currency",
    "reference",
  ],
  trades: [
    "ignore",
    "date",
    "settleDate",
    "type",
    "symbol",
    "description",
    "quantity",
    "price",
    "amount",
    "fees",
    "currency",
    "reference",
  ],
  holdings: [
    "ignore",
    "symbol",
    "description",
    "exchange",
    "quantity",
    "averageCost",
    "price",
    "value",
    "currency",
  ],
};
/** Fields that several columns may share: text is joined, fees are added up. */
export const repeatableFields: ReadonlySet<CsvField> = new Set([
  "ignore",
  "description",
  "fees",
]);

export const csvMappingSchema = z.object({
  kind: z.enum(csvKinds),
  /** Line of the file (from 0) holding the column names; -1 when there are none. */
  headerRow: z.number().int().min(-1).max(200),
  /** The column names when the mapping was made, so it is only reused for the same layout. */
  header: z.array(z.string().max(200)).max(MAX_COLUMNS),
  columns: z.array(z.enum(csvFields)).min(1).max(MAX_COLUMNS),
  dateOrder: z.enum(["DMY", "MDY", "YMD"]),
  decimalComma: z.boolean(),
  /** The file prints money out as positive, as many card exports do. */
  invertAmounts: z.boolean(),
  /** Used for rows without a currency of their own. */
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/),
});
export type CsvMapping = z.infer<typeof csvMappingSchema>;

export type CsvProblem = {
  /** Line in the file, from 1. */
  line: number;
  reason: "date" | "amount" | "symbol" | "quantity";
};

export class CsvError extends Error {
  constructor(readonly code: "empty" | "too_many_rows" | "too_large") {
    super(
      {
        empty: "This CSV file has no rows.",
        too_many_rows: `This CSV file has more than ${MAX_CSV_ROWS} rows. Export a shorter period and import it in parts.`,
        too_large: "CSV files can be up to 2 MB.",
      }[code],
    );
    this.name = "CsvError";
  }
}

/* -------------------------------------------------------------------------- */
/* Reading the file                                                           */
/* -------------------------------------------------------------------------- */

/** UTF-8 or UTF-16, falling back to the legacy encodings of Chinese and Western bank exports. */
export function decodeCsv(data: Uint8Array): string {
  if (data[0] === 0xff && data[1] === 0xfe)
    return new TextDecoder("utf-16le").decode(data);
  if (data[0] === 0xfe && data[1] === 0xff)
    return new TextDecoder("utf-16be").decode(data);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    // Chinese text is runs of high bytes; accented letters mostly stand alone.
    let high = 0;
    let paired = 0;
    for (let i = 0; i < data.length; i++) {
      if (data[i]! < 0x80) continue;
      high++;
      if ((data[i - 1] ?? 0) >= 0x80 || (data[i + 1] ?? 0) >= 0x80) paired++;
    }
    if (paired / high > 0.8) {
      try {
        return new TextDecoder("gb18030", { fatal: true }).decode(data);
      } catch {
        // Not Chinese after all.
      }
    }
    return new TextDecoder("windows-1252").decode(data);
  }
}

function splitCsv(text: string, delimiter: string, maxRows = Infinity) {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const endCell = () => {
    // Spreadsheet exports write ="0700" or '0700 to keep a value as text.
    row.push(
      cell
        .trim()
        .replace(/^="(.*)"$/, "$1")
        .replace(/^'(?=[=+\-@\d])/, ""),
    );
    cell = "";
  };
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (quoted) {
      if (char !== '"') cell += char;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (char === '"' && cell.trim() === "") {
      // A quote inside unquoted text (5" screen) is an ordinary character.
      quoted = true;
      cell = "";
    } else if (char === delimiter) endCell();
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") i++;
      endCell();
      rows.push(row);
      if (rows.length >= maxRows) return rows;
      row = [];
    } else cell += char;
  }
  if (cell !== "" || row.length > 0) {
    endCell();
    rows.push(row);
  }
  return rows;
}

/** Splits the text into rows of trimmed cells, working out which separator it uses. */
export function parseCsv(text: string): string[][] {
  const clean = text.replace(/^\uFEFF/, "").replace(/\u0000/g, "");
  let best = ",";
  let bestScore = 0;
  for (const delimiter of [",", ";", "\t", "|"]) {
    const widths = splitCsv(clean, delimiter, 60)
      .map((row) => row.length)
      .filter((width) => width > 1);
    // How many lines agree on a width, favouring wider tables.
    const counts = new Map<number, number>();
    for (const width of widths) counts.set(width, (counts.get(width) ?? 0) + 1);
    const score = Math.max(
      0,
      ...[...counts].map(([width, count]) => count * Math.min(width, 12)),
    );
    if (score > bestScore) {
      best = delimiter;
      bestScore = score;
    }
  }
  const rows = splitCsv(clean, best);
  while (rows.length && rows.at(-1)!.every((cell) => cell === "")) rows.pop();
  if (rows.length === 0) throw new CsvError("empty");
  // Room for the preamble some banks print above the table.
  if (rows.length > MAX_CSV_ROWS + 100) throw new CsvError("too_many_rows");
  return rows.map((row) => row.slice(0, MAX_COLUMNS));
}

/* -------------------------------------------------------------------------- */
/* Dates and numbers                                                          */
/* -------------------------------------------------------------------------- */

const MONTHS = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
];

function isoDate(year: number, month: number, day: number) {
  const full = year < 100 ? 2000 + year : year;
  if (full < 1970 || full > 2100) return null;
  const date = new Date(Date.UTC(full, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day)
    return null;
  return date.toISOString().slice(0, 10);
}

/** "05/10/2026", "5 Oct 26", "Oct 5, 2026", "20261005", "2026年10月5日", with or without a time. */
export function parseCsvDate(
  value: string,
  order: CsvMapping["dateOrder"],
): string | null {
  const text = value.trim();
  let m = /^(\d{4})(\d{2})(\d{2})(?!\d)/.exec(text);
  if (m) return isoDate(+m[1]!, +m[2]!, +m[3]!);
  m = /^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})(?!\d)/.exec(text);
  if (m) {
    return isoDate(+m[1]!, +m[2]!, +m[3]!);
  }
  m = /^(\d{1,2})[\s\-/.]*([a-z]{3,9})\.?[\s\-/.,]*(\d{4}|\d{2})(?!\d)/i.exec(
    text,
  );
  if (m) {
    const month = MONTHS.indexOf(m[2]!.slice(0, 3).toLowerCase());
    return month < 0 ? null : isoDate(+m[3]!, month + 1, +m[1]!);
  }
  m = /^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?[\s,]+(\d{4})(?!\d)/i.exec(
    text,
  );
  if (m) {
    const month = MONTHS.indexOf(m[1]!.slice(0, 3).toLowerCase());
    return month < 0 ? null : isoDate(+m[3]!, month + 1, +m[2]!);
  }
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})(?!\d)/.exec(text);
  if (!m) return null;
  const [a, b, c] = [+m[1]!, +m[2]!, +m[3]!];
  return order === "MDY"
    ? isoDate(c, a, b)
    : order === "YMD"
      ? isoDate(a, b, c)
      : isoDate(c, b, a);
}

/** "1,234.50", "(12.00)", "S$ 5", "12.00-", "30.00 DR", "1.234,50" with a decimal comma. */
export function parseCsvNumber(
  value: string,
  decimalComma = false,
): Decimal | null {
  let text = value
    .trim()
    .replace(/[\u2212\u2013]/g, "-")
    .replace(/[\s\u00a0\u202f'’]/g, "");
  if (!/\d/.test(text)) return null;
  let sign = 1;
  if (/^\(.*\)$/.test(text)) {
    sign = -1;
    text = text.slice(1, -1);
  }
  if (/DR\.?$/i.test(text)) sign = -1;
  text = text
    .replace(/(CR|DR)\.?$/i, "")
    .replace(/^([+-]?)[A-Z]{0,3}[$€£¥₩₹]?/i, "$1")
    .replace(/[A-Z]{3}$/i, "");
  if (text.endsWith("-")) {
    sign = -sign;
    text = text.slice(0, -1);
  }
  text = decimalComma
    ? text.replace(/\./g, "").replace(",", ".")
    : text.replace(/,/g, "");
  if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(text)) return null;
  const number = new Decimal(text);
  return sign < 0 ? number.abs().negated() : number;
}

/* -------------------------------------------------------------------------- */
/* Guessing the mapping                                                       */
/* -------------------------------------------------------------------------- */

/** Column names, lower case without units or punctuation. The first match wins. */
const NAMES: Record<CsvKind, [CsvField, RegExp][]> = {
  transactions: [
    [
      "postedDate",
      /^(post(ed|ing)?|process(ed|ing)?|booking) date$|^(入账|记账)日期$/,
    ],
    ["date", /^((transaction|trans|txn|tran) )?date$|^(交易)?(日期|时间)$/],
    ["direction", /^(dr cr|cr dr|debit credit|credit debit|借贷(标志|方向)?)$/],
    [
      "debit",
      /^(debits?|withdrawals?|money out|paid out|payments? out|amount debited|spent|支出|借方|转出)( amount|金额|发生额)?$/,
    ],
    [
      "credit",
      /^(credits?|deposits?|money in|paid in|payments? in|amount credited|received|收入|贷方|转入)( amount|金额|发生额)?$/,
    ],
    [
      "balance",
      /^((running|ledger|account|closing|book) )?balance$|^(账户)?余额$/,
    ],
    ["currency", /^(currency|ccy|curr)( code)?$|^(货币|币种)$/],
    [
      "reference",
      /^(transaction |trans |bank )?(reference|ref|id)( ?(no|number|id))?$|^(参考|流水|交易)(编号|号)$/,
    ],
    ["merchant", /^(merchant|payee|counterparty)( name)?$|^(商户|交易对方)/],
    [
      "description",
      /^(transaction |trans )?(descriptions?|details?|narratives?|particulars|remarks?|memo|name|ref ?\d+)( ?\d+)?$|^(交易)?(摘要|描述|说明|备注)$/,
    ],
    [
      "amount",
      /^((transaction|trans|billing|billed|local|net|original) )?amount$|^(交易)?金额$/,
    ],
  ],
  trades: [
    ["settleDate", /^(settle(ment|d)?|value) date$|^(交收|结算)(日期|日)$/],
    [
      "date",
      /^((trade|transaction|trans|txn|execution|order|filled|activity) )?(date|time|date time|datetime)$|^(成交|交易)?(日期|时间)$/,
    ],
    [
      "type",
      /^((transaction|trade|activity|order) )?(type|action|side|activity)$|^buy sell$|^(买卖)?方向$|^(交易)?类型$/,
    ],
    [
      "symbol",
      /^((stock|security|instrument|ticker|counter) )?(symbol|ticker|code|instrument|counter)$|^(股票|证券)?代码$/,
    ],
    [
      "quantity",
      /^((filled|executed|trade) )?(quantity|qty|units|shares|no of (shares|units))$|^(成交)?(数量|股数)$/,
    ],
    [
      "price",
      /^((trade|execution|executed|filled|avg|average|unit|transaction) )?price( per (share|unit))?$|^(成交)?(价格|均价|价)$/,
    ],
    [
      "fees",
      /^((total|other|platform|clearing|exchange|brokerage|settlement|sec|transaction) )*(fees?|commissions?|charges?|brokerage|gst|stamp duty)( comm)?$|^(手续费|佣金|费用|平台费)$/,
    ],
    [
      "amount",
      /^((net|total|gross|settlement|transaction|trade|cash) )*(amount|proceeds|total|value|cash)$|^(成交|发生|净)?金额$/,
    ],
    ["currency", /^(currency|ccy|curr)( code)?$|^(货币|币种)$/],
    [
      "reference",
      /^((trade|order|transaction|execution|contract) )?(reference|ref|id|no|number)( ?(no|number|id))?$|^(订单|成交)(编号|号)$/,
    ],
    [
      "description",
      /^(descriptions?|details?|remarks?|name|(stock|security) name|company)$|^((股票|证券)?名称|备注)$/,
    ],
  ],
  holdings: [
    [
      "symbol",
      /^((stock|security|instrument|ticker|counter) )?(symbol|ticker|code|instrument|counter)$|^(股票|证券)?代码$/,
    ],
    ["exchange", /^(exchange|market|listing exchange|交易所|市场)$/],
    [
      "averageCost",
      /^(avg|average|unit|cost)( unit)?( cost)?( basis)?( price| per share)?$|^(平均)?成本价?$/,
    ],
    [
      "quantity",
      /^(quantity|qty|units|shares|position|holdings?|no of (shares|units))$|^(持仓)?(数量|股数)$/,
    ],
    [
      "price",
      /^((market|last|current|closing|close|unit) )?price$|^last$|^(现|市|最新|收盘)价$/,
    ],
    ["value", /^((market|current|total|position) )?value$|^(市值|持仓市值)$/],
    ["currency", /^(currency|ccy|curr)( code)?$|^(货币|币种)$/],
    [
      "description",
      /^(name|descriptions?|(stock|security|company|instrument) name|company|security)$|^(股票|证券)?名称$/,
    ],
  ],
};

const normalizeName = (name: string) =>
  name
    .toLowerCase()
    .replace(/[(（[].*?[)）\]]/g, " ")
    .replace(/[._/\\:*#&-]+/g, " ")
    .replace(/\b(sgd|usd|hkd|cny|eur|gbp|aud|jpy)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();

function nameToField(name: string, kind: CsvKind): CsvField {
  const normalized = normalizeName(name);
  return (
    NAMES[kind].find(([, pattern]) => pattern.test(normalized))?.[0] ?? "ignore"
  );
}

/** Assigns each column a field, giving single fields to the first column that claims them. */
function assignColumns(candidates: CsvField[]): CsvField[] {
  const used = new Set<CsvField>();
  return candidates.map((field) => {
    if (repeatableFields.has(field)) return field;
    if (used.has(field)) return "ignore";
    used.add(field);
    return field;
  });
}

const known = (columns: CsvField[]) =>
  new Set(columns.filter((c) => c !== "ignore")).size;

const sample = (rows: string[][], column: number) =>
  rows
    .slice(0, 200)
    .map((row) => row[column] ?? "")
    .filter((cell) => cell !== "");

function guessDateOrder(cells: string[]): CsvMapping["dateOrder"] {
  let monthFirst = false;
  for (const cell of cells) {
    const m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/.exec(cell);
    if (!m) continue;
    if (+m[1]! > 31) return "YMD";
    if (+m[1]! > 12) return "DMY";
    if (+m[2]! > 12) monthFirst = true;
  }
  // Ambiguous dates default to the day first, as in Singapore.
  return monthFirst ? "MDY" : "DMY";
}

const usesDecimalComma = (cells: string[]) =>
  cells.some((c) => /\d,\d{1,2}$/.test(c.replace(/[)\s]|[a-z]/gi, ""))) &&
  !cells.some((c) => /\d\.\d{1,2}$/.test(c.replace(/[)\s]|[a-z]/gi, "")));

const MONEY_FIELDS: ReadonlySet<CsvField> = new Set([
  "amount",
  "debit",
  "credit",
  "balance",
  "price",
  "value",
  "fees",
  "quantity",
  "averageCost",
]);

/**
 * Works out what each column means from its name, or from its contents when there are no names.
 * `kind` narrows an investment account's file; without it the closer of the two is used.
 */
export function guessMapping(
  rows: string[][],
  account: { type: AccountType; currency: string },
  kind?: CsvKind,
): CsvMapping {
  const kinds: CsvKind[] = kind
    ? [kind]
    : holdsSecurities(account.type)
      ? ["trades", "holdings"]
      : ["transactions"];
  let best = {
    kind: kinds[0]!,
    headerRow: -1,
    columns: [] as CsvField[],
    score: 0,
  };
  for (const option of kinds) {
    rows.slice(0, 40).forEach((row, index) => {
      const columns = assignColumns(row.map((c) => nameToField(c, option)));
      const required: CsvField = option === "holdings" ? "quantity" : "date";
      const score = known(columns) + (columns.includes(required) ? 0.5 : 0);
      if (known(columns) >= 2 && score > best.score)
        best = { kind: option, headerRow: index, columns, score };
    });
  }

  const data = rows.slice(best.headerRow + 1);
  const width = Math.max(1, ...data.slice(0, 200).map((row) => row.length));
  const columns = Array.from(
    { length: Math.min(MAX_COLUMNS, Math.max(width, best.columns.length)) },
    (_, i): CsvField => best.columns[i] ?? "ignore",
  );
  if (best.headerRow < 0) guessByContent(columns, data, best.kind);

  // "Transaction type" holds Debit/Credit in some bank exports.
  if (best.kind === "transactions" && !columns.includes("direction")) {
    const index = columns.findIndex((field, i) => {
      const cells = field === "ignore" ? sample(data, i) : [];
      return (
        cells.length > 0 &&
        cells.every((c) => /^(d|c|dr|cr|debit|credit)$/i.test(c))
      );
    });
    if (index >= 0 && columns.includes("amount")) columns[index] = "direction";
  }

  // A reference identifies one line. A column of repeated codes (POS, ICT) only describes it, and
  // matching on it would flag unrelated lines as duplicates.
  const reference = columns.indexOf("reference");
  if (reference >= 0) {
    const cells = sample(data, reference);
    if (new Set(cells).size < cells.length * 0.9)
      columns[reference] = "description";
  }

  const cellsOf = (...fields: CsvField[]) =>
    columns.flatMap((field, i) =>
      fields.includes(field) ? sample(data, i) : [],
    );
  const decimalComma = usesDecimalComma(
    columns.flatMap((field, i) =>
      MONEY_FIELDS.has(field) ? sample(data, i) : [],
    ),
  );
  const amounts = cellsOf("amount").flatMap((cell) => {
    const value = parseCsvNumber(cell, decimalComma);
    return value && !value.isZero() ? [value] : [];
  });
  return {
    kind: best.kind,
    headerRow: best.headerRow,
    header: best.headerRow < 0 ? [] : headerOf(rows, best.headerRow),
    columns,
    dateOrder: guessDateOrder(cellsOf("date", "postedDate", "settleDate")),
    decimalComma,
    // Card exports usually list purchases as positive amounts.
    invertAmounts:
      account.type === "credit_card" &&
      !columns.includes("direction") &&
      amounts.length > 0 &&
      amounts.filter((a) => a.isPositive()).length > amounts.length / 2,
    currency: account.currency,
  };
}

const headerOf = (rows: string[][], index: number) =>
  (rows[index] ?? []).map((cell) => cell.slice(0, 200));

function guessByContent(columns: CsvField[], data: string[][], kind: CsvKind) {
  const free = () =>
    columns.flatMap((field, i) => (field === "ignore" ? [i] : []));
  const share = (index: number, test: (cell: string) => boolean) => {
    const cells = sample(data, index);
    return cells.length ? cells.filter(test).length / cells.length : 0;
  };
  if (kind !== "holdings") {
    const date = free().find(
      (i) =>
        share(
          i,
          (c) =>
            parseCsvDate(c, "DMY") !== null || parseCsvDate(c, "MDY") !== null,
        ) > 0.8,
    );
    if (date !== undefined) columns[date] = "date";
  }
  const amount = free().find(
    (i) =>
      share(i, (c) => /[.,]\d{1,4}\)?-?$/.test(c) && !!parseCsvNumber(c)) > 0.6,
  );
  if (amount !== undefined && kind === "transactions")
    columns[amount] = "amount";
  const text = free()
    .map((i) => ({
      i,
      length: sample(data, i).reduce(
        (n, c) => n + (parseCsvNumber(c) ? 0 : c.length),
        0,
      ),
    }))
    .sort((a, b) => b.length - a.length)[0];
  if (text && text.length > 0) columns[text.i] = "description";
}

/** Keeps a remembered mapping when the file has the same columns; otherwise guesses. */
export function mappingFor(
  rows: string[][],
  account: { type: AccountType; currency: string },
  remembered?: CsvMapping | null,
): CsvMapping {
  if (remembered) {
    const same = (index: number) => {
      const header = headerOf(rows, index);
      return (
        header.length === remembered.header.length &&
        header.every((cell, i) => cell === remembered.header[i])
      );
    };
    const index =
      remembered.header.length === 0
        ? -2
        : rows.slice(0, 40).findIndex((_, i) => same(i));
    if (index >= 0) return { ...remembered, headerRow: index };
  }
  return guessMapping(rows, account);
}

/* -------------------------------------------------------------------------- */
/* Applying the mapping                                                       */
/* -------------------------------------------------------------------------- */

const TRADE_TYPES: [ExtractedInvestmentTransaction["type"], RegExp][] = [
  ["tax", /tax|withh|税/i],
  ["split", /split|拆股|合股/i],
  ["fee", /\bfees?\b|commission|charge|费/i],
  ["buy", /^(b|buy|bot|bought|purchase|reinvest.*)\b|\bbuy\b|买入|买|申购/i],
  ["sell", /^(s|sell|sld|sold|sale|redemption)\b|\bsell\b|卖出|卖|赎回/i],
  ["dividend", /div|distribution|股息|派息|分红/i],
  ["interest", /interest|利息/i],
  ["transfer_in", /transfer.?in|acats?.?in|转入/i],
  ["transfer_out", /transfer.?out|acats?.?out|转出/i],
  ["deposit", /deposit|funding|入金|存入/i],
  ["withdrawal", /withdraw|出金|取出/i],
  ["fx", /\bfx\b|forex|currency|exchange|换汇/i],
];

const tradeType = (text: string) =>
  TRADE_TYPES.find(([, pattern]) => pattern.test(text.trim()))?.[0] ?? null;

/** "D05.SI" and "700 HK" as printed; the exchange is only kept when it can be told. */
const cleanSymbol = (value: string) => value.trim().toUpperCase().slice(0, 32);

export type CsvResult = {
  extraction: StatementExtraction;
  /** Rows left out, with why. */
  problems: CsvProblem[];
  /** Rows of the file that held data. */
  total: number;
};

/** Turns the table into the same structure an AI extraction has. */
export function applyMapping(
  rows: string[][],
  mapping: CsvMapping,
  accountType: AccountType,
): CsvResult {
  const data = rows.slice(mapping.headerRow + 1);
  if (data.length > MAX_CSV_ROWS) throw new CsvError("too_many_rows");
  const indexes = new Map<CsvField, number[]>();
  mapping.columns.forEach((field, i) =>
    indexes.set(field, [...(indexes.get(field) ?? []), i]),
  );
  const cells = (row: string[], field: CsvField) =>
    (indexes.get(field) ?? []).map((i) => row[i] ?? "").filter(Boolean);
  const text = (row: string[], field: CsvField, max: number) =>
    cells(row, field).join(" ").replace(/\s+/g, " ").trim().slice(0, max) ||
    null;
  const number = (row: string[], field: CsvField) => {
    const values = cells(row, field).flatMap((cell) => {
      const value = parseCsvNumber(cell, mapping.decimalComma);
      return value ? [value] : [];
    });
    return values.length ? Decimal.sum(...values) : null;
  };
  const date = (row: string[], field: CsvField) => {
    const cell = cells(row, field)[0];
    return cell ? parseCsvDate(cell, mapping.dateOrder) : null;
  };
  const currency = (row: string[]) => {
    const code = text(row, "currency", 10)?.toUpperCase();
    return code && /^[A-Z]{3}$/.test(code) ? code : mapping.currency;
  };

  const problems: CsvProblem[] = [];
  const transactions: ExtractedTransaction[] = [];
  const balances: (Decimal | null)[] = [];
  const investmentTransactions: ExtractedInvestmentTransaction[] = [];
  const positions: ExtractedPosition[] = [];
  // Files that already sign their fees and withdrawals are taken at their word.
  const signed = data.some((row) => number(row, "amount")?.isNegative());
  let total = 0;

  data.forEach((row, index) => {
    if (row.every((cell) => cell === "")) return;
    const line = mapping.headerRow + index + 2;
    const leftOut = (reason: CsvProblem["reason"]) =>
      void problems.push({ line, reason });

    if (mapping.kind === "holdings") {
      const symbol = text(row, "symbol", 32);
      const quantity = number(row, "quantity");
      // Totals and section titles have neither.
      if (!symbol && !quantity) return;
      total++;
      if (!symbol) return leftOut("symbol");
      if (!quantity || quantity.isZero()) return leftOut("quantity");
      positions.push({
        symbol: cleanSymbol(symbol),
        exchange: text(row, "exchange", 16),
        name: text(row, "description", 200),
        assetClass: accountType === "crypto_wallet" ? "crypto" : "stock",
        quantity: quantity.toNumber(),
        averageCost: number(row, "averageCost")?.toNumber() ?? null,
        marketPrice: number(row, "price")?.toNumber() ?? null,
        marketValue: number(row, "value")?.toNumber() ?? null,
        currency: currency(row),
      });
      return;
    }

    const day = date(row, "date") ?? date(row, "postedDate");
    const description = text(row, "description", 500);

    if (mapping.kind === "trades") {
      const quantity = number(row, "quantity");
      const price = number(row, "price");
      const fees = number(row, "fees")?.abs() ?? null;
      const printed = number(row, "amount");
      if (!day && !quantity && !printed) return;
      total++;
      if (!day) return leftOut("date");
      const type =
        tradeType(text(row, "type", 100) ?? "") ??
        // Without a type column, a signed quantity tells buys from sells.
        (indexes.has("type")
          ? "other"
          : quantity && !quantity.isZero()
            ? quantity.isNegative()
              ? "sell"
              : "buy"
            : (tradeType(description ?? "") ?? "other"));
      const gross =
        quantity && price ? quantity.abs().times(price.abs()) : null;
      let amount = printed;
      if (type === "buy" || type === "sell") {
        const cost = fees ?? new Decimal(0);
        const net = gross
          ? type === "buy"
            ? gross.plus(cost)
            : gross.minus(cost)
          : null;
        // The cash that moved includes fees; some brokers print the amount before them.
        const size =
          !printed || (gross && printed.abs().minus(gross).abs().lt(0.005))
            ? net
            : printed.abs();
        amount = size ? (type === "buy" ? size.negated() : size) : null;
      } else if (
        amount &&
        !signed &&
        ["fee", "tax", "withdrawal", "transfer_out"].includes(type)
      ) {
        amount = amount.abs().negated();
      }
      if (!amount) {
        // Splits and share transfers move no cash.
        if (!["split", "transfer_in", "transfer_out"].includes(type))
          return leftOut("amount");
        amount = new Decimal(0);
      }
      const symbol = text(row, "symbol", 32);
      investmentTransactions.push({
        reference: text(row, "reference", 200),
        tradeDate: day,
        settleDate: date(row, "settleDate"),
        type,
        symbol: symbol ? cleanSymbol(symbol) : null,
        quantity: quantity?.abs().toNumber() ?? null,
        price: price?.abs().toNumber() ?? null,
        amount: amount.toDecimalPlaces(4).toNumber(),
        fees: fees?.toNumber() ?? null,
        currency: currency(row),
        description,
      });
      return;
    }

    const debit = number(row, "debit");
    const credit = number(row, "credit");
    const plain = number(row, "amount");
    let amount: Decimal | null = null;
    if (debit ?? credit) {
      amount = (credit?.abs() ?? new Decimal(0)).minus(debit?.abs() ?? 0);
    } else if (plain) {
      const direction = text(row, "direction", 20)?.toLowerCase();
      amount = /^(d|dr|debit|借|支出)/.test(direction ?? "")
        ? plain.abs().negated()
        : /^(c|cr|credit|贷|收入)/.test(direction ?? "")
          ? plain.abs()
          : mapping.invertAmounts
            ? plain.negated()
            : plain;
    }
    if (!day && !amount) {
      // Some banks wrap a long description onto the following lines.
      const previous = transactions.at(-1);
      if (previous && description && !number(row, "balance"))
        previous.description = `${previous.description} ${description}`.slice(
          0,
          500,
        );
      return;
    }
    // An opening or closing balance line has a balance and no movement.
    if (day && !amount && number(row, "balance")) return;
    total++;
    if (!day) return leftOut("date");
    if (!amount) return leftOut("amount");
    if (amount.isZero()) return;
    const merchant = text(row, "merchant", 200);
    transactions.push({
      date: day,
      postedDate: date(row, "postedDate"),
      description:
        description ?? merchant ?? text(row, "reference", 200) ?? "—",
      reference: text(row, "reference", 200),
      merchant,
      amount: amount.toDecimalPlaces(4).toNumber(),
      printedDirection: null,
      printedAmount: null,
      currency: currency(row),
      originalAmount: null,
      originalCurrency: null,
      categoryKey: null,
      isTransfer: false,
    });
    balances.push(number(row, "balance"));
  });

  const running = runningBalance(transactions, balances, accountType);
  const dates = [
    ...transactions.map((t) => t.postedDate ?? t.date),
    ...investmentTransactions.map((t) => t.tradeDate),
  ].sort();
  const direction = (balance: Decimal) =>
    accountType !== "credit_card"
      ? null
      : balance.isNegative()
        ? ("owed" as const)
        : ("credit" as const);
  const currencies = new Set(
    [...transactions, ...investmentTransactions, ...positions].map(
      (row) => row.currency,
    ),
  );
  return {
    problems,
    total,
    extraction: {
      documentType: holdsSecurities(accountType)
        ? "brokerage_statement"
        : accountType === "credit_card"
          ? "card_statement"
          : "bank_statement",
      institutionName: null,
      accountName: null,
      accountLast4: null,
      currency: currencies.size === 1 ? [...currencies][0]! : mapping.currency,
      periodStart: dates[0] ?? null,
      periodEnd: dates.at(-1) ?? null,
      openingBalance: running?.opening.toNumber() ?? null,
      openingBalanceDirection: running ? direction(running.opening) : null,
      closingBalance: running?.closing.toNumber() ?? null,
      closingBalanceDirection: running ? direction(running.closing) : null,
      paymentDueDate: null,
      transactions,
      positions,
      cashBalances: [],
      investmentTransactions,
      warnings: [],
    },
  };
}

/**
 * Opening and closing balances from a running-balance column. They are only trusted when every
 * line follows from the one before; a gap means lines are missing. The dates say whether the file
 * runs oldest or newest first. A single-day file can fit both ways, and equal amounts on a card
 * then look the same as a debt or a credit, so balances that could be read in two ways are left out.
 */
function runningBalance(
  transactions: ExtractedTransaction[],
  balances: (Decimal | null)[],
  accountType: AccountType,
) {
  const card = accountType === "credit_card";
  if (
    // One line cannot show whether a card prints what is owed as positive.
    transactions.length < (card ? 2 : 1) ||
    balances.some((b) => b === null) ||
    new Set(transactions.map((t) => t.currency)).size > 1
  )
    return null;
  const lines = transactions.map((t, i) => ({
    amount: new Decimal(t.amount),
    balance: balances[i]!,
  }));
  const dayOf = (t: ExtractedTransaction) => t.postedDate ?? t.date;
  const span = dayOf(transactions.at(-1)!).localeCompare(
    dayOf(transactions[0]!),
  );
  const oldestFirst = span >= 0 ? [lines] : [];
  const newestFirst = span <= 0 ? [[...lines].reverse()] : [];
  const readings = [...oldestFirst, ...newestFirst].flatMap((ordered) =>
    // Card exports may print what is owed as a positive balance.
    (card ? [1, -1] : [1])
      .filter((sign) =>
        ordered.every(
          (line, i) =>
            i === 0 ||
            ordered[i - 1]!.balance.times(sign)
              .plus(line.amount)
              .equals(line.balance.times(sign)),
        ),
      )
      .map((sign) => ({
        opening: ordered[0]!.balance.times(sign).minus(ordered[0]!.amount),
        closing: ordered.at(-1)!.balance.times(sign),
      })),
  );
  const [reading] = readings;
  return reading &&
    readings.every(
      (r) =>
        r.opening.equals(reading.opening) && r.closing.equals(reading.closing),
    )
    ? reading
    : null;
}
