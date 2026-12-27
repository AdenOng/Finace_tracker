import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";

import type { Database } from "../src/server/db";
import * as schema from "../src/server/db/schema";
import {
  FlexReportError,
  readFlexReport,
} from "../src/server/modules/brokers/flex";
import {
  fetchFlexReport,
  FlexServiceError,
} from "../src/server/modules/brokers/flex-client";
import { parseXml } from "../src/server/modules/brokers/xml";
import {
  alice,
  bank,
  bob,
  broker,
  contextFor,
  db,
  resolveAccessScope,
  setupFinance,
} from "./fixtures/finance";

const { brokersRouter } = await import("../src/server/api/routers/brokers");
const { importsRouter } = await import("../src/server/api/routers/imports");
const { claimSync, runSync, syncDueConnections } =
  await import("../src/server/modules/brokers/sync");

/** Synthetic report in the layout IBKR documents for Activity Flex Queries. */
const report = ({
  from = "20260901",
  to = "20260930",
  generated = "20261001;070000",
  positions = `
    <OpenPosition accountId="U0000001" currency="USD" assetCategory="STK" subCategory="COMMON" symbol="ACME" description="ACME &amp; SONS INC" multiplier="1" listingExchange="NASDAQ" position="10" markPrice="150" positionValue="1500" costBasisPrice="100.1" levelOfDetail="SUMMARY" />
    <OpenPosition accountId="U0000001" currency="USD" assetCategory="STK" symbol="ACME" listingExchange="NASDAQ" position="10" markPrice="150" costBasisPrice="100.1" levelOfDetail="LOT" />
    <OpenPosition accountId="U0000001" currency="USD" assetCategory="OPT" symbol="ACME  261218C00160000" description="ACME 18DEC26 160 C" multiplier="100" listingExchange="CBOE" position="-1" markPrice="2.5" positionValue="-250" costBasisPrice="3.1" levelOfDetail="SUMMARY" />`,
  trades = `
    <Trade currency="USD" assetCategory="STK" symbol="ACME" description="ACME &amp; SONS INC" multiplier="1" tradeID="501" tradeDate="20260903" settleDateTarget="20260904" buySell="BUY" quantity="10" tradePrice="100" proceeds="-1000" taxes="0" ibCommission="-1" netCash="-1001" levelOfDetail="EXECUTION" />
    <Trade currency="USD" assetCategory="STK" symbol="ACME" tradeDate="20260903" buySell="BUY" quantity="10" tradePrice="100" proceeds="-1000" ibCommission="-1" netCash="-1001" levelOfDetail="ORDER" />
    <Trade currency="SGD" assetCategory="CASH" symbol="USD.SGD" tradeID="502" tradeDate="20260902" buySell="BUY" quantity="2000" tradePrice="1.3" proceeds="-2600" ibCommission="-2" netCash="0" levelOfDetail="EXECUTION" />`,
  cash = `
    <CashTransaction currency="USD" symbol="ACME" description="ACME CASH DIVIDEND" dateTime="20260915;202000" settleDate="20260915" amount="5" type="Dividends" transactionID="601" levelOfDetail="DETAIL" />
    <CashTransaction currency="USD" symbol="ACME" description="ACME CASH DIVIDEND" dateTime="20260915" amount="5" type="Dividends" levelOfDetail="SUMMARY" />
    <CashTransaction currency="USD" symbol="ACME" description="ACME US TAX" dateTime="20260915;202000" amount="-1.5" type="Withholding Tax" transactionID="602" levelOfDetail="DETAIL" />
    <CashTransaction currency="SGD" description="CASH RECEIPTS" dateTime="20260901" amount="3000" type="Deposits/Withdrawals" transactionID="603" levelOfDetail="DETAIL" />`,
  sections = `
    <CashReport>
      <CashReportCurrency currency="BASE_SUMMARY" endingCash="1300" levelOfDetail="BaseCurrency" />
      <CashReportCurrency currency="USD" endingCash="998.5" levelOfDetail="Currency" />
      <CashReportCurrency currency="SGD" endingCash="0" levelOfDetail="Currency" />
    </CashReport>`,
} = {}) => `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="finfolio" type="AF">
<FlexStatements count="1">
<FlexStatement accountId="U0000001" fromDate="${from}" toDate="${to}" period="Last30CalendarDays" whenGenerated="${generated}">
  <OpenPositions>${positions}</OpenPositions>${sections}
  <Trades>${trades}</Trades>
  <CashTransactions>${cash}</CashTransactions>
</FlexStatement>
</FlexStatements>
</FlexQueryResponse>`;

describe("XML", () => {
  test("reads elements, attributes, text and entities", () => {
    expect(
      parseXml(
        `<?xml version="1.0"?><!-- note --><a x="1 &lt; 2" y='q'>Hi &#38; &#x4E2D;<b/></a>`,
      ),
    ).toEqual({
      name: "a",
      attributes: { x: "1 < 2", y: "q" },
      text: "Hi & 中",
      children: [{ name: "b", attributes: {}, children: [], text: "" }],
    });
  });

  test("refuses anything it would have to interpret", () => {
    for (const source of [
      "",
      "plain text",
      "<a>",
      "<a></b>",
      "<a/><b/>",
      "<a x=1/>",
      `<!DOCTYPE a [<!ENTITY e SYSTEM "file:///etc/passwd">]><a>&e;</a>`,
      "<a><![CDATA[x]]></a>",
      "<html><br></html>",
      "<a>".repeat(200),
    ])
      expect(() => parseXml(source)).toThrow();
  });
});

describe("Flex reports", () => {
  test("become the same shape as a statement", () => {
    const out = readFlexReport(report());
    expect(out).toMatchObject({
      documentType: "brokerage_statement",
      accountLast4: "0001",
      currency: "USD",
      periodStart: "2026-09-01",
      periodEnd: "2026-09-30",
      warnings: [],
      cashBalances: [{ currency: "USD", amount: 998.5 }],
    });
    expect(out.positions).toMatchObject([
      {
        symbol: "ACME",
        name: "ACME & SONS INC",
        exchange: "XNAS",
        assetClass: "stock",
        quantity: 10,
        averageCost: 100.1,
        marketValue: 1500,
      },
      {
        // Priced per share, held per contract of 100.
        symbol: "ACME 261218C00160000",
        assetClass: "option",
        quantity: -1,
        averageCost: 310,
        marketPrice: 250,
        marketValue: -250,
      },
    ]);
    expect(
      out.investmentTransactions.map((a) => [
        a.tradeDate,
        a.type,
        a.symbol,
        a.quantity,
        a.amount,
        a.fees,
        a.currency,
        a.reference,
      ]),
    ).toEqual([
      ["2026-09-01", "deposit", null, null, 3000, null, "SGD", "603"],
      ["2026-09-02", "fx", null, null, -2600, 2, "SGD", "502"],
      ["2026-09-03", "buy", "ACME", 10, -1001, 1, "USD", "501"],
      ["2026-09-15", "dividend", "ACME", null, 5, null, "USD", "601"],
      ["2026-09-15", "tax", "ACME", null, -1.5, null, "USD", "602"],
    ]);
  });

  test("an emptied account keeps a zero balance; a missing section changes nothing", () => {
    const empty = readFlexReport(
      report({
        positions: "",
        sections: `<CashReport><CashReportCurrency currency="USD" endingCash="0" /></CashReport>`,
      }),
    );
    expect(empty.positions).toEqual([]);
    expect(empty.cashBalances).toEqual([
      { currency: "USD", amount: 0, bucket: null },
    ]);
    const partial = readFlexReport(report({ sections: "" }));
    expect(partial.positions).toEqual([]);
    expect(partial.cashBalances).toEqual([]);
    expect(partial.investmentTransactions).toHaveLength(5);
    expect(partial.warnings).toHaveLength(1);
  });

  test("splits, mergers, transfers and cancelled trades never look like purchases", () => {
    const out = readFlexReport(
      report({
        trades: `<Trade currency="USD" assetCategory="STK" symbol="ACME" tradeID="9" tradeDate="2026-09-03" buySell="BUY (Ca.)" quantity="-10" tradePrice="100" netCash="1000" levelOfDetail="EXECUTION" />`,
        cash: "",
        sections: `<Transfers><Transfer currency="USD" symbol="ACME" date="20260905" direction="OUT" quantity="-3" cashTransfer="0" transactionID="7" /></Transfers>
          <CorporateActions>
            <CorporateAction currency="USD" symbol="ACME" type="FS" dateTime="20260910;202500" quantity="90" proceeds="0" transactionID="8" />
            <CorporateAction currency="USD" symbol="ACME" type="TC" reportDate="20260911" quantity="-10" proceeds="500" />
          </CorporateActions>`,
      }),
    );
    expect(
      out.investmentTransactions.map((a) => [a.type, a.quantity, a.amount]),
    ).toEqual([
      ["other", 10, 1000],
      ["transfer_out", 3, 0],
      ["split", 90, 0],
      ["other", -10, 500],
    ]);
  });

  test("queries that cannot be trusted say what to change", () => {
    const problems: [string, RegExp][] = [
      ["Not XML", /format to XML/],
      ["<FlexQueryResponse><FlexStatements/></FlexQueryResponse>", /empty/],
      [
        `<FlexQueryResponse><FlexStatements><FlexStatement toDate="20260930"/><FlexStatement toDate="20260930"/></FlexStatements></FlexQueryResponse>`,
        /several accounts/,
      ],
      [report({ to: "09/30/2026" }), /date format/],
      [
        report({
          positions: `<OpenPosition symbol="ACME" position="1" levelOfDetail="LOT" />`,
        }),
        /choose Summary/,
      ],
    ];
    for (const [xml, message] of problems) {
      expect(() => readFlexReport(xml)).toThrow(FlexReportError);
      expect(() => readFlexReport(xml)).toThrow(message);
    }
  });
});

describe("Flex Web Service", () => {
  const TOKEN = "123456789012345678901234";
  const ok = (reference = "777") =>
    `<FlexStatementResponse timestamp="x"><Status>Success</Status><ReferenceCode>${reference}</ReferenceCode><url>https://evil.example/GetStatement</url></FlexStatementResponse>`;
  const fail = (code: string, message = "") =>
    `<FlexStatementResponse><Status>Fail</Status><ErrorCode>${code}</ErrorCode><ErrorMessage>${message}</ErrorMessage></FlexStatementResponse>`;
  const run = async (answers: (string | Error | Response)[]) => {
    const calls: { url: URL; init: RequestInit }[] = [];
    let waited = 0;
    const result = fetchFlexReport(
      { token: TOKEN, queryId: "42" },
      {
        request: async (url, init) => {
          calls.push({ url: new URL(url), init });
          const answer = answers.shift();
          if (answer instanceof Error) throw answer;
          return answer instanceof Response ? answer : new Response(answer);
        },
        sleep: async (ms) => {
          waited += ms;
        },
      },
    );
    const outcome = await result.catch((error: unknown) => error);
    return { outcome, calls, waited: () => waited };
  };

  test("asks for the report, waits until it is ready and stays on IBKR's address", async () => {
    const { outcome, calls } = await run([
      ok(),
      fail("1019"),
      fail("1018"),
      report(),
    ]);
    expect(outcome).toBe(report());
    expect(new Set(calls.map((c) => c.url.host))).toEqual(
      new Set(["ndcdyn.interactivebrokers.com"]),
    );
    expect(
      calls.map((c) => [
        c.url.pathname.split("/").at(-1),
        c.url.searchParams.get("q"),
      ]),
    ).toEqual([
      ["SendRequest", "42"],
      ["GetStatement", "777"],
      ["GetStatement", "777"],
      ["GetStatement", "777"],
    ]);
    expect(calls[0]!.init.redirect).toBe("error");
    expect(new Headers(calls[0]!.init.headers).get("user-agent")).toBe(
      "Finfolio/1.0",
    );
  });

  test("explains what to fix, and never repeats the token", async () => {
    const cases: [(string | Error | Response)[], RegExp, boolean][] = [
      [[fail("1012")], /expired/, true],
      [[fail("1015", `Token ${TOKEN} is invalid`)], /does not accept/, true],
      [[ok(), fail("1014")], /Query ID/, true],
      [[fail("9999", TOKEN)], /code 9999/, false],
      [[new Response("", { status: 503 })], /503/, false],
      [[new Error(`fetch failed: https://x/?t=${TOKEN}`)], /reached/, false],
      [["<html>Maintenance"], /could not be read/, false],
      [
        [ok(), ...Array<string>(20).fill(fail("1019"))],
        /still preparing/,
        false,
      ],
    ];
    for (const [answers, message, needsAttention] of cases) {
      const { outcome, waited } = await run(answers);
      expect(outcome).toBeInstanceOf(FlexServiceError);
      expect(outcome).toMatchObject({ needsAttention });
      const error = outcome as Error;
      expect(error.message).toMatch(message);
      expect(
        `${error.message} ${error.stack} ${String(error.cause)}`,
      ).not.toContain(TOKEN);
      expect(waited()).toBeLessThan(120_000);
    }
  });
});

describe("broker connections", () => {
  setupFinance();
  const brokers = brokersRouter.createCaller(contextFor("alice"));
  const imports = importsRouter.createCaller(contextFor("alice"));
  const scope = resolveAccessScope("alice");
  const database = db as unknown as Database;
  const TOKEN = "987654321098765432109876";
  const settings = { queryId: "42", autoSync: true, autoSave: false };
  let accountId: string;
  let id: string;

  beforeEach(async () => {
    await db
      .delete(schema.document)
      .where(eq(schema.document.ownerId, "alice"));
    ({ id: accountId } = await alice.accounts.create({
      ...broker,
      currency: "USD",
    }));
    ({ id } = await brokers.save({ ...settings, accountId, token: TOKEN }));
  });
  const sync = async (xml: string | Error) => {
    expect(await claimSync(database, scope, id)).toBe(true);
    await runSync(database, scope, id, async ({ token, queryId }) => {
      expect([token, queryId]).toEqual([TOKEN, "42"]);
      if (xml instanceof Error) throw xml;
      return xml;
    });
    return (await brokers.list())[0]!;
  };
  const jobs = async () =>
    (await imports.list()).map((j) => [j.fileName, j.status]);

  test("the token is stored encrypted and never returned", async () => {
    const [row] = await db.select().from(schema.brokerConnection);
    expect(row!.tokenEncrypted).toStartWith("v1.");
    expect(row!.tokenEncrypted).not.toContain(TOKEN);
    const listed = await brokers.list();
    expect(JSON.stringify(listed)).not.toContain("oken");
    // Other settings change without sending it again.
    await brokers.save({ ...settings, accountId, queryId: "43" });
    const [after] = await db.select().from(schema.brokerConnection);
    expect(after).toMatchObject({
      queryId: "43",
      tokenEncrypted: row!.tokenEncrypted,
    });
  });

  test("connections belong to their owner and to an investment account", async () => {
    const other = brokersRouter.createCaller(contextFor("bob"));
    expect(await other.list()).toEqual([]);
    await expect(other.remove({ id })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      other.save({ ...settings, accountId, token: TOKEN }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await claimSync(database, resolveAccessScope("bob"), id)).toBe(
      false,
    );
    const everyday = await alice.accounts.create(bank);
    await expect(
      brokers.save({ ...settings, accountId: everyday.id, token: TOKEN }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const second = await bob.accounts.create(broker);
    await expect(
      other.save({ ...settings, accountId: second.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await brokers.remove({ id });
    expect(await brokers.list()).toEqual([]);
  });

  test("a sync waits for review and saves like a statement", async () => {
    expect(await sync(report())).toMatchObject({
      lastError: null,
      syncStartedAt: null,
      needsAttention: false,
    });
    expect(await jobs()).toEqual([
      ["Interactive Brokers 2026-09-30", "needs_review"],
    ]);
    expect(await db.select().from(schema.investmentTransaction)).toHaveLength(
      0,
    );
    const [job] = await imports.list();
    expect(
      await imports.commit({ jobId: job!.id, asOf: "2026-09-30" }),
    ).toMatchObject({ holdings: 2, balances: 1, activity: 5 });

    // The same day again, with nothing new, leaves nothing to review.
    await sync(report({ generated: "20261002;070000" }));
    expect(await jobs()).toHaveLength(1);

    // The next report overlaps: only what is new is selected.
    const cash = `<CashTransaction currency="USD" symbol="ACME" description="ACME CASH DIVIDEND" dateTime="20260915;202000" settleDate="20260915" amount="5" type="Dividends" transactionID="601" levelOfDetail="DETAIL" />
      <CashTransaction currency="USD" description="USD CREDIT INT" dateTime="20261003" amount="0.4" type="Broker Interest Received" transactionID="604" levelOfDetail="DETAIL" />`;
    await sync(report({ from: "20260902", to: "20261003", cash }));
    const [latest] = await imports.list();
    const review = await imports.get({ id: latest!.id });
    expect(
      review.rows
        .filter((r) => r.kind === "investment_transaction")
        .map((r) => [r.matchStatus, r.decision]),
    ).toEqual([
      ["duplicate", "skip"],
      ["duplicate", "skip"],
      ["duplicate", "skip"],
      ["new", "accept"],
    ]);
  });

  test("a newer report replaces an unreviewed one unless older activity would be lost", async () => {
    await sync(report());
    await sync(report({ to: "20261001" }));
    expect(await jobs()).toEqual([
      ["Interactive Brokers 2026-10-01", "needs_review"],
    ]);
    // Starts after the deposit and the trades still waiting in the previous one.
    await sync(report({ from: "20260910", to: "20261010", trades: "" }));
    expect((await jobs()).map(([name]) => name)).toEqual([
      "Interactive Brokers 2026-10-10",
      "Interactive Brokers 2026-10-01",
    ]);
  });

  test("automatic saving is opt-in and stops at anything doubtful", async () => {
    await brokers.save({ ...settings, accountId, autoSave: true });
    await sync(report());
    expect(await jobs()).toEqual([
      ["Interactive Brokers 2026-09-30", "completed"],
    ]);
    expect(await db.select().from(schema.investmentTransaction)).toHaveLength(
      5,
    );
    // The dividend was corrected by the broker: same reference, another amount.
    await sync(
      report({
        to: "20261001",
        cash: `<CashTransaction currency="USD" symbol="ACME" description="ACME CASH DIVIDEND" dateTime="20260915;202000" settleDate="20260915" amount="6" type="Dividends" transactionID="601" levelOfDetail="DETAIL" />`,
      }),
    );
    expect((await jobs())[0]).toEqual([
      "Interactive Brokers 2026-10-01",
      "needs_review",
    ]);
  });

  test("failures are shown, and only lasting ones pause the daily sync", async () => {
    expect(
      await sync(
        new FlexServiceError("Interactive Brokers could not be reached."),
      ),
    ).toMatchObject({
      lastError: "Interactive Brokers could not be reached.",
      needsAttention: false,
      syncStartedAt: null,
      lastSyncedAt: null,
    });
    const tomorrow = Date.now() + 25 * 60 * 60_000;
    const due = (now: number, xml: string | Error = report()) =>
      syncDueConnections(database, now, async () => {
        if (xml instanceof Error) throw xml;
        return xml;
      });
    expect(await due(Date.now())).toBe(0);
    expect(
      await due(tomorrow, new FlexServiceError("The token has expired.", true)),
    ).toBe(1);
    expect((await brokers.list())[0]).toMatchObject({ needsAttention: true });
    expect(await due(tomorrow + 48 * 60 * 60_000)).toBe(0);
    // Saving a new token lets it try again.
    await brokers.save({ ...settings, accountId, token: TOKEN });
    expect(await due(tomorrow + 48 * 60 * 60_000)).toBe(1);
    expect((await brokers.list())[0]).toMatchObject({ lastError: null });

    await brokers.save({ ...settings, accountId, autoSync: false });
    expect(await due(tomorrow + 96 * 60 * 60_000)).toBe(0);
  });

  test("a sync cannot run twice at once, but recovers from a lost process", async () => {
    const now = Date.now();
    expect(await claimSync(database, scope, id, now)).toBe(true);
    expect(await claimSync(database, scope, id, now + 60_000)).toBe(false);
    expect(await claimSync(database, scope, id, now + 6 * 60_000)).toBe(true);
  });

  test("an unexpected failure does not leak details", async () => {
    const log = spyOn(console, "error").mockImplementation(() => undefined);
    const row = await sync(new Error(`boom ${TOKEN}`));
    expect(log.mock.calls).toEqual([
      ["[brokers] sync failed:", "Error: boom [token]"],
    ]);
    log.mockRestore();
    expect(row.lastError).toBe(
      "The report could not be read. The server log has the details.",
    );
  });
});
