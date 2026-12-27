import { describe, expect, test } from "bun:test";

import { addDays } from "../src/lib/cash-flow";
import {
  type LedgerRow,
  merchantKey,
  recurringSeries,
  unplannedSeries,
} from "../src/lib/recurring";
import * as schema from "../src/server/db/schema";
import {
  alice,
  bank,
  bob,
  db,
  setupFinance,
  spendingEntry,
} from "./fixtures/finance";

let next = 0;
const row = (
  postedDate: string,
  amount: string,
  overrides: Partial<LedgerRow> = {},
): LedgerRow => ({
  id: String(++next),
  accountId: "bank",
  currency: "SGD",
  postedDate,
  amount,
  merchant: null,
  description: "NETFLIX.COM SINGAPORE",
  ...overrides,
});
const months = (amounts: string[], overrides: Partial<LedgerRow> = {}) =>
  amounts.map((amount, i) =>
    row(`2026-${String(i + 1).padStart(2, "0")}-05`, amount, overrides),
  );
const today = "2026-06-20";
const short = (rows: LedgerRow[], on = today) =>
  recurringSeries(rows, on).map((s) => [
    s.name,
    s.frequency,
    s.amount,
    s.varies,
    s.nextDate,
  ]);

describe("recurring payments", () => {
  test("payees match without their references and dates", () => {
    expect(merchantKey("SP SERVICES GIRO 48213")).toBe("sp services giro");
    expect(merchantKey("NETFLIX.COM  Singapore")).toBe("netflix com singapore");
    expect(merchantKey("工资 2026年1月")).toBe("工资");
    // Nothing but digits still identifies something.
    expect(merchantKey("7-11")).toBe("7 11");
  });

  test("finds monthly, weekly and yearly payments and income", () => {
    const amounts = Array<string>(6).fill("-19.98");
    expect(short(months(amounts))).toEqual([
      ["NETFLIX.COM SINGAPORE", "monthly", "-19.98", false, "2026-07-05"],
    ]);
    expect(
      short(
        ["2026-05-25", "2026-06-01", "2026-06-08", "2026-06-15"].map((d) =>
          row(d, "-30", { description: "PIANO LESSON" }),
        ),
      ),
    ).toEqual([["PIANO LESSON", "weekly", "-30", false, "2026-06-22"]]);
    expect(
      short([
        row("2025-02-10", "-100", { description: "DOMAIN RENEWAL" }),
        row("2026-02-11", "-108", { description: "DOMAIN RENEWAL" }),
      ]),
    ).toEqual([["DOMAIN RENEWAL", "yearly", "-108", false, "2027-02-11"]]);
    expect(
      short(months(Array<string>(6).fill("6200"), { merchant: "Employer" })),
    ).toEqual([["Employer", "monthly", "6200", false, "2026-07-05"]]);
  });

  test("a price change keeps the latest price; a varying bill shows its average", () => {
    expect(
      short(months(["-10", "-10", "-10", "-12", "-12", "-12"]))[0],
    ).toContain("-12");
    expect(
      short(
        months(["-90", "-120.5", "-101", "-99", "-130", "-101.5"], {
          description: "SP SERVICES GIRO",
        }),
      ),
    ).toEqual([["SP SERVICES GIRO", "monthly", "-110.17", true, "2026-07-05"]]);
  });

  test("several subscriptions with one payee are told apart by amount", () => {
    const apple = { description: "APPLE.COM/BILL" };
    expect(
      short([
        ...months(Array<string>(6).fill("-1.48"), apple),
        ...months(Array<string>(6).fill("-14.98"), apple).map((r) => ({
          ...r,
          postedDate: addDays(r.postedDate, 9),
        })),
      ]).map(([, , amount]) => amount),
    ).toEqual(["-1.48", "-14.98"]);
  });

  test("ordinary shopping is not recurring", () => {
    const visits = (days: number[]) =>
      days.map((d, i) =>
        row(addDays("2026-01-03", d), `-${20 + i * 7}`, {
          description: "FAIRPRICE",
        }),
      );
    expect(short(visits([0, 3, 9, 20, 27, 55, 90, 160]))).toEqual([]);
    // Every Saturday, but never the same amount.
    expect(short(visits([133, 140, 147, 154, 161, 168]))).toEqual([]);
    // Too few to call it a pattern.
    expect(short(months(["-5", "-5"]))).toEqual([]);
    // Opposite directions never add up to one payee.
    expect(short(months(["-5", "5", "-5", "5"]))).toEqual([]);
  });

  test("one missing statement is forgiven, a cancelled payment is dropped", () => {
    const list = months(Array<string>(6).fill("-8"));
    expect(short(list.filter((_, i) => i !== 2))).toHaveLength(1);
    const early = list.slice(0, 3);
    // The account goes on without it.
    expect(
      short([...early, row("2026-05-30", "-1", { description: "LUNCH" })]),
    ).toEqual([]);
    // Statements arrive late, so silence alone is not a cancellation yet.
    expect(short(early, "2026-04-30")).toHaveLength(1);
    expect(short(early, "2026-08-30")).toEqual([]);
  });

  test("a plan covers a series by name, or by amount and date", () => {
    const [series] = recurringSeries(
      months(Array<string>(6).fill("-19.98")),
      today,
    );
    const plan = {
      accountId: "bank",
      currency: "SGD",
      name: "Movies",
      amount: "-19.9800",
      startDate: "2026-08-03",
      endDate: null,
      frequency: "monthly" as const,
    };
    const isPlanned = (changes: Partial<typeof plan> = {}) =>
      unplannedSeries([series!], [{ ...plan, ...changes }]).length === 0;
    expect(isPlanned()).toBe(true);
    expect(isPlanned({ startDate: "2026-08-20" })).toBe(false);
    expect(isPlanned({ amount: "-25" })).toBe(false);
    expect(isPlanned({ name: "netflix.com singapore", amount: "-25" })).toBe(
      true,
    );
    expect(isPlanned({ amount: "19.98" })).toBe(false);
    expect(isPlanned({ accountId: "other" })).toBe(false);
  });

  test("a plan covers one of several subscriptions, the one nearest its amount", () => {
    const description = "APPLE.COM/BILL";
    const found = recurringSeries(
      ["-4", "-16", "-30"].flatMap((amount, i) =>
        months(Array<string>(6).fill(amount), { description }).map((r) => ({
          ...r,
          postedDate: addDays(r.postedDate, i * 7),
        })),
      ),
      today,
    );
    const left = (...plans: [amount: string, name?: string][]) =>
      unplannedSeries(
        found,
        plans.map(([amount, name = description]) => ({
          accountId: "bank",
          currency: "SGD",
          name,
          amount,
          startDate: "2026-07-05",
          endDate: null,
          frequency: "monthly" as const,
        })),
      ).map((s) => s.amount);
    expect(left()).toEqual(["-4", "-16", "-30"]);
    expect(left(["-4"])).toEqual(["-16", "-30"]);
    // The price went up a little since it was planned.
    expect(left(["-15"], ["-4"])).toEqual(["-30"]);
    expect(left(["-15"], ["-16"], ["-28"])).toEqual(["-4"]);
    // Nothing like any of them.
    expect(left(["-100"])).toHaveLength(3);
    // Under another name, only the same amount around the same date counts.
    expect(left(["-4", "Music"])).toEqual(["-16", "-30"]);
    expect(left(["-5", "Music"])).toHaveLength(3);
  });
});

describe("suggestions", () => {
  setupFinance();

  test("appear until planned or dismissed, and only for their owner", async () => {
    const account = await alice.accounts.create(bank);
    const card = await alice.accounts.create({
      ...bank,
      name: "Card",
      type: "credit_card" as const,
    });
    const day = new Date().toLocaleDateString("en-CA");
    for (const [accountId, description, transfer] of [
      [account.id, "RENT", false],
      [account.id, "GYM", false],
      [card.id, "MUSIC", false],
      [account.id, "CARD PAYMENT", true],
    ] as const)
      for (const ago of [95, 65, 35, 5])
        await spendingEntry(accountId, {
          postedDate: addDays(day, -ago),
          description,
          amount: "-50",
          isTransfer: transfer,
        });

    const found = await alice.planning.suggestions();
    expect(found.map((s) => [s.name, s.accountName, s.onCard]).sort()).toEqual([
      ["GYM", "Everyday", false],
      ["MUSIC", "Card", true],
      ["RENT", "Everyday", false],
    ]);
    expect(await bob.planning.suggestions()).toEqual([]);

    const rent = found.find((s) => s.name === "RENT")!;
    await alice.planning.createSchedule({
      accountId: rent.accountId,
      name: rent.name,
      amount: rent.amount,
      frequency: rent.frequency,
      startDate: rent.nextDate,
      endDate: null,
    });
    const gym = found.find((s) => s.name === "GYM")!;
    await expect(
      bob.planning.dismissSuggestion({ accountId: account.id, key: gym.key }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await alice.planning.dismissSuggestion({
      accountId: account.id,
      key: gym.key,
    });
    await alice.planning.dismissSuggestion({
      accountId: account.id,
      key: gym.key,
    });
    expect(await db.select().from(schema.recurringDismissal)).toHaveLength(1);
    expect((await alice.planning.suggestions()).map((s) => s.name)).toEqual([
      "MUSIC",
    ]);
  });
});
