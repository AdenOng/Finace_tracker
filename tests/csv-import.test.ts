import { expect, test } from "bun:test";

import {
  applyMapping,
  CsvError,
  type CsvKind,
  csvMappingSchema,
  decodeCsv,
  guessMapping,
  mappingFor,
  parseCsv,
  parseCsvDate,
  parseCsvNumber,
} from "../src/lib/csv-import";
import type { AccountType } from "../src/lib/accounts";
import { buildStatementSchema } from "../src/server/modules/extraction/schemas";

function read(text: string, type: AccountType, kind?: CsvKind) {
  const rows = parseCsv(text);
  const mapping = guessMapping(rows, { type, currency: "SGD" }, kind);
  expect(csvMappingSchema.safeParse(mapping).success).toBeTrue();
  const result = applyMapping(rows, mapping, type);
  // Whatever a file holds, the result is a valid extraction for the review pipeline.
  expect(
    buildStatementSchema(["other"]).safeParse(result.extraction).success,
  ).toBeTrue();
  return { rows, mapping, ...result };
}

test("CSV text is split with quotes, separators and spreadsheet prefixes handled", () => {
  expect(parseCsv('a,"b, ""c""",d\r\n"line\nbreak",="0700",\'-5\n\n')).toEqual([
    ["a", 'b, "c"', "d"],
    ["line\nbreak", "0700", "-5"],
  ]);
  expect(parseCsv("a;b;c\n1,5;2;3\n1,7;2;3")).toHaveLength(3);
  expect(parseCsv("a;b;c\n1,5;2;3")[1]).toEqual(["1,5", "2", "3"]);
  expect(parseCsv("x\ty\n1\t2")[1]).toEqual(["1", "2"]);
  expect(parseCsv('size\n5" screen, wide\n')[1]).toEqual(['5" screen', "wide"]);
  expect(() => parseCsv(" \n\n")).toThrow(CsvError);
  expect(() => parseCsv("a,b\n".repeat(2_200))).toThrow("more than 2000 rows");
});

test("CSV files are decoded from UTF-8, UTF-16, Chinese and Western encodings", () => {
  const bytes = (...codes: number[]) => new Uint8Array(codes);
  expect(decodeCsv(new TextEncoder().encode("日期,café"))).toBe("日期,café");
  expect(decodeCsv(bytes(0xff, 0xfe, 0x41, 0, 0x2c, 0))).toBe("A,");
  // "日期,A" in GB18030 and "Café,é" in Windows-1252.
  expect(decodeCsv(bytes(0xc8, 0xd5, 0xc6, 0xda, 0x2c, 0x41))).toBe("日期,A");
  expect(
    decodeCsv(bytes(0x43, 0x61, 0x66, 0xe9, 0x2c, 0x61, 0xe9, 0x74, 0x65)),
  ).toBe("Café,aéte");
});

test("CSV dates and amounts are read in the formats banks print", () => {
  for (const [text, order, iso] of [
    ["2026-10-05", "DMY", "2026-10-05"],
    ["20261005", "DMY", "2026-10-05"],
    ["2026/10/5 14:03:22", "DMY", "2026-10-05"],
    ["2026-10-05;143000", "DMY", "2026-10-05"],
    ["05/10/2026", "DMY", "2026-10-05"],
    ["05/10/2026", "MDY", "2026-05-10"],
    ["26-10-05", "YMD", "2026-10-05"],
    ["5 Oct 26", "DMY", "2026-10-05"],
    ["05-OCT-2026", "DMY", "2026-10-05"],
    ["Oct 5, 2026", "DMY", "2026-10-05"],
    ["2026年10月5日", "DMY", "2026-10-05"],
    ["31/02/2026", "DMY", null],
    ["Total", "DMY", null],
    ["12345", "DMY", null],
  ] as const)
    expect(parseCsvDate(text, order)).toBe(iso);
  for (const [text, comma, value] of [
    ["1,234.50", false, "1234.5"],
    ["(12.00)", false, "-12"],
    ["S$ 5.10", false, "5.1"],
    ["-US$1,000", false, "-1000"],
    ["$-3", false, "-3"],
    ["12.00-", false, "-12"],
    ["30.00 DR", false, "-30"],
    ["30.00CR", false, "30"],
    ["−7.5", false, "-7.5"],
    ["1.234,50", true, "1234.5"],
    ["100 SGD", false, "100"],
    ["-", false, null],
    ["N/A", false, null],
    ["Ref 12A", false, null],
  ] as const)
    expect(parseCsvNumber(text, comma)?.toFixed() ?? null).toBe(value);
});

test("bank exports with a preamble, debit and credit columns and coded references are read", () => {
  const { mapping, extraction, problems, total } = read(
    `Account Details For:,Everyday 123-4-5
Statement as at:,05 Oct 2026
Available Balance:,"1,000.00"

Transaction Date,Reference,Debit Amount,Credit Amount,Transaction Ref1,Transaction Ref2
05 Oct 2026,ICT, 120.50, ,FAST PAYMENT,TO JOHN
04 Oct 2026,POS,8.90, ,KOPITIAM,
04 Oct 2026,POS,8.90, ,KOPITIAM,
03 Oct 2026,SAL, ,"4,500.00",EXAMPLE CORP,
Total,,138.30,"4,500.00",,
`,
    "savings",
  );
  expect(mapping).toMatchObject({
    headerRow: 4,
    columns: [
      "date",
      "description",
      "debit",
      "credit",
      "description",
      "description",
    ],
    invertAmounts: false,
  });
  expect(
    extraction.transactions.map((t) => [t.date, t.description, t.amount]),
  ).toEqual([
    ["2026-10-05", "ICT FAST PAYMENT TO JOHN", -120.5],
    ["2026-10-04", "POS KOPITIAM", -8.9],
    ["2026-10-04", "POS KOPITIAM", -8.9],
    ["2026-10-03", "SAL EXAMPLE CORP", 4500],
  ]);
  expect(extraction).toMatchObject({
    periodStart: "2026-10-03",
    periodEnd: "2026-10-05",
    openingBalance: null,
    closingBalance: null,
  });
  // The totals line is reported, not silently swallowed.
  expect(problems).toEqual([{ line: 10, reason: "date" }]);
  expect(total).toBe(5);
});

test("a running balance gives opening and closing balances only when every line follows", () => {
  const file = (last: string) => `Date,Description,Amount,Balance
01/10/2026,BALANCE B/F,,100.00
01/10/2026,COFFEE,-5.00,95.00
02/10/2026,LONG TRANSFER NAME,+10.00,105.00
,CONTINUED ON THIS LINE,,
13/10/2026,RENT,-50.00,${last}
`;
  const good = read(file("55.00"), "checking");
  expect(good.extraction).toMatchObject({
    openingBalance: 100,
    closingBalance: 55,
  });
  expect(good.extraction.transactions[1]!.description).toBe(
    "LONG TRANSFER NAME CONTINUED ON THIS LINE",
  );
  expect(read(file("54.00"), "checking").extraction.closingBalance).toBeNull();
});

test("card exports that print purchases as positive are turned around", () => {
  const card = read(
    `Date,Merchant Name,Amount (SGD),Balance
2026-10-03,PAYMENT THANK YOU,-300.00,45.40
2026-10-02,FAIRPRICE,40.00,345.40
2026-10-01,GRAB,5.40,305.40
`,
    "credit_card",
  );
  expect(card.mapping.invertAmounts).toBeTrue();
  expect(card.extraction.transactions.map((t) => t.amount)).toEqual([
    300, -40, -5.4,
  ]);
  // Newest first, with the amount owed as a positive balance.
  expect(card.extraction).toMatchObject({
    documentType: "card_statement",
    openingBalance: -300,
    openingBalanceDirection: "owed",
    closingBalance: -45.4,
    closingBalanceDirection: "owed",
  });
  // The same amount twice on one day could be a debt going up or a credit going down.
  const sameDay = (second: string) =>
    read(
      `Date,Description,Amount,Balance
2026-10-01,Cafe,-10,110
2026-10-01,Cafe,${second}
`,
      "credit_card",
    ).extraction.closingBalance;
  expect(sameDay("-10,120")).toBeNull();
  expect(sameDay("-20,130")).toBe(-130);
  const marked = read(
    "Date,Details,Amount,DR/CR\n2026-10-01,A,5,DR\n2026-10-02,B,7,CR\n",
    "credit_card",
  );
  expect(marked.extraction.transactions.map((t) => t.amount)).toEqual([-5, 7]);
});

test("files without column names and with decimal commas are read by their contents", () => {
  const plain = read(
    "13/10/2026;CARD PURCHASE BAKERY;-1.234,50\n14/10/2026;REFUND SHOP;7,00\n",
    "checking",
  );
  expect(plain.mapping).toMatchObject({
    headerRow: -1,
    decimalComma: true,
    columns: ["date", "description", "amount"],
  });
  expect(plain.extraction.transactions.map((t) => t.amount)).toEqual([
    -1234.5, 7,
  ]);
  expect(
    read(
      "交易日期,摘要,支出金额,收入金额,账户余额\n2026-10-01,超市,20.00,,80.00\n",
      "savings",
    ).extraction,
  ).toMatchObject({ openingBalance: 100, closingBalance: 80 });
});

test("broker activity gets signed cash amounts, fees and trade types", () => {
  const { mapping, extraction, problems } = read(
    `Trade Date,Settlement Date,Action,Symbol,Quantity,Price,Amount,Commission,GST,Currency,Order No
01/10/2026,03/10/2026,Buy,d05,100,40.00,"4,000.00",10.00,0.90,SGD,A1
13/10/2026,15/10/2026,Sell,AAPL,-5,200.00,999.00,1.00,,USD,A2
14/10/2026,,Dividend,D05,,,54.00,,,SGD,A3
14/10/2026,,Withholding Tax,AAPL,,,2.50,,,USD,A4
15/10/2026,,Stock Split,AAPL,20,,,,,USD,A5
16/10/2026,,Buy,XYZ,,,,,,USD,A6
`,
    "brokerage",
  );
  expect(mapping.kind).toBe("trades");
  expect(
    extraction.investmentTransactions.map((t) => [
      t.type,
      t.symbol,
      t.quantity,
      t.amount,
      t.fees,
      t.currency,
    ]),
  ).toEqual([
    // Printed before fees, so they are added to the cash that left.
    ["buy", "D05", 100, -4010.9, 10.9, "SGD"],
    // Already net of the commission.
    ["sell", "AAPL", 5, 999, 1, "USD"],
    ["dividend", "D05", null, 54, null, "SGD"],
    ["tax", "AAPL", null, -2.5, null, "USD"],
    ["split", "AAPL", 20, 0, null, "USD"],
  ]);
  expect(problems).toEqual([{ line: 7, reason: "amount" }]);
});

test("holdings lists are told apart from trades and skip totals", () => {
  const { mapping, extraction } = read(
    `Stock Code,Stock Name,Holdings,Average Cost,Last Price,Market Value,Currency
D05,DBS Group,100,35.5,41.2,"4,120.00",SGD
="0700",Tencent,200,300,410,"82,000.00",HKD
,Total,,,,"86,120.00",
`,
    "brokerage",
  );
  expect(mapping.kind).toBe("holdings");
  expect(extraction.positions).toMatchObject([
    { symbol: "D05", quantity: 100, averageCost: 35.5, marketPrice: 41.2 },
    { symbol: "0700", quantity: 200, marketValue: 82_000, currency: "HKD" },
  ]);
  expect(extraction.periodEnd).toBeNull();
});

test("a remembered mapping is reused only for the same columns", () => {
  const account = { type: "checking" as const, currency: "SGD" };
  const rows = parseCsv("When,What,Moved\n2026-10-01,A,5\n");
  const chosen = {
    ...guessMapping(rows, account),
    headerRow: 0,
    header: rows[0]!,
    columns: ["date", "description", "amount"] as (
      "date" | "description" | "amount"
    )[],
    invertAmounts: true,
  };
  const later = parseCsv("Exported today\nWhen,What,Moved\n2026-11-01,B,6\n");
  expect(mappingFor(later, account, chosen)).toMatchObject({
    headerRow: 1,
    invertAmounts: true,
  });
  expect(
    applyMapping(later, mappingFor(later, account, chosen), "checking")
      .extraction.transactions[0]!.amount,
  ).toBe(-6);
  expect(
    mappingFor(parseCsv("Date,Amount\n2026-11-01,6\n"), account, chosen)
      .invertAmounts,
  ).toBeFalse();
});
