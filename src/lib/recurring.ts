import Decimal from "decimal.js";

import { addDays, occurrenceDates } from "~/lib/cash-flow";

export type RecurringFrequency = "weekly" | "monthly" | "yearly";

export type LedgerRow = {
  id: string;
  accountId: string;
  currency: string;
  postedDate: string;
  amount: string;
  merchant: string | null;
  description: string;
};

export type RecurringSeries = {
  /** Stays the same as new payments arrive, so a dismissal keeps applying. */
  key: string;
  merchantKey: string;
  /** The payee's payments were told apart by amount: it charges for several things. */
  oneOfSeveral: boolean;
  accountId: string;
  currency: string;
  name: string;
  frequency: RecurringFrequency;
  /** Signed. The latest amount, or the average of the last three when it varies. */
  amount: string;
  varies: boolean;
  count: number;
  lastDate: string;
  /** The first date on or after today that the pattern leads to. */
  nextDate: string;
  transactionIds: string[];
};

/** The part of a payee that stays the same between payments: no references, dates or card digits. */
export function merchantKey(text: string) {
  const plain = text
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  const words = plain.split(" ").filter((word) => !/\d/.test(word));
  return (words.join(" ") || plain).slice(0, 200);
}

const dayOf = (date: string) => Date.parse(`${date}T00:00:00Z`) / 86_400_000;

/**
 * `gap` is the days allowed between payments, stricter when amounts differ; `count` how many
 * payments it takes to call it a pattern. Weekly spending with changing amounts is mostly
 * shopping, so it never counts.
 */
const patterns = [
  {
    frequency: "weekly",
    days: 7,
    fixed: { gap: [6, 8], count: 4 },
    varying: null,
  },
  {
    frequency: "monthly",
    days: 31,
    fixed: { gap: [24, 38], count: 3 },
    varying: { gap: [26, 35], count: 4 },
  },
  {
    frequency: "yearly",
    days: 366,
    fixed: { gap: [350, 380], count: 2 },
    varying: { gap: [355, 375], count: 3 },
  },
] as const;

const close = (a: Decimal, b: Decimal) =>
  a.minus(b).abs().lte(Decimal.max(a.abs(), b.abs()).times(0.25));

function detect(rows: LedgerRow[]) {
  const gaps = rows
    .slice(1)
    .map((row, i) => dayOf(row.postedDate) - dayOf(rows[i]!.postedDate));
  const amounts = rows.map((row) => new Decimal(row.amount));
  // A price change now and then is still a fixed payment; a bill that differs every time is not.
  const changes = amounts.slice(1).filter((a, i) => !a.equals(amounts[i]!));
  const fixed =
    changes.length <= Math.floor((rows.length - 1) / 3) ||
    (rows.length === 2 && close(amounts[0]!, amounts[1]!));
  for (const pattern of patterns) {
    const rule = fixed ? pattern.fixed : pattern.varying;
    if (!rule || rows.length < rule.count) continue;
    const [least, most] = rule.gap;
    const odd = gaps.filter((gap) => gap < least || gap > most);
    // A statement that was never imported leaves a gap of two periods; one in four may be missing.
    if (
      odd.length <= Math.floor(gaps.length / 4) &&
      odd.every((gap) => gap >= 2 * least && gap <= 2 * most)
    )
      return { ...pattern, fixed };
  }
  return null;
}

/**
 * Payments that keep coming back: same account, currency, direction and payee, at a weekly,
 * monthly or yearly rhythm. Series that have clearly stopped are left out. `today` and the latest
 * recorded date of each account decide what has stopped, because statements arrive late.
 */
export function recurringSeries(
  rows: LedgerRow[],
  today: string,
): RecurringSeries[] {
  const recordedThrough = new Map<string, string>();
  const groups = new Map<string, LedgerRow[]>();
  for (const row of rows) {
    const amount = new Decimal(row.amount);
    if (row.postedDate > (recordedThrough.get(row.accountId) ?? ""))
      recordedThrough.set(row.accountId, row.postedDate);
    if (amount.isZero()) continue;
    const payee = merchantKey(row.merchant ?? row.description);
    if (!payee) continue;
    const group = JSON.stringify([
      row.accountId,
      row.currency,
      amount.isPositive() ? "in" : "out",
      payee,
    ]);
    groups.set(group, [...(groups.get(group) ?? []), row]);
  }

  const found: RecurringSeries[] = [];
  const add = (
    key: string,
    payee: string,
    list: LedgerRow[],
    oneOfSeveral = false,
  ) => {
    const pattern = detect(list);
    if (!pattern) return false;
    const last = list.at(-1)!;
    const expected = addDays(last.postedDate, pattern.days);
    const grace = Math.max(7, Math.round(pattern.days / 4));
    const stopped =
      recordedThrough.get(last.accountId)! > addDays(expected, grace) ||
      today > addDays(expected, pattern.days + 45);
    // Recognised either way, so its payments are not tried again amount by amount.
    if (stopped) return true;
    const recent = list.slice(-3).map((row) => new Decimal(row.amount));
    const [nextDate] = occurrenceDates(
      {
        startDate: last.postedDate,
        endDate: null,
        frequency: pattern.frequency,
      },
      addDays(last.postedDate, 1) > today ? addDays(last.postedDate, 1) : today,
      addDays(today, 800),
    );
    found.push({
      key,
      merchantKey: payee,
      oneOfSeveral,
      accountId: last.accountId,
      currency: last.currency,
      name: (last.merchant ?? last.description).trim().slice(0, 120),
      frequency: pattern.frequency,
      amount: pattern.fixed
        ? new Decimal(last.amount).toFixed()
        : Decimal.sum(...recent)
            .div(recent.length)
            .toDecimalPlaces(2)
            .toFixed(),
      varies: !pattern.fixed,
      count: list.length,
      lastDate: last.postedDate,
      nextDate: nextDate!,
      transactionIds: list.map((row) => row.id),
    });
    return true;
  };

  for (const [key, list] of groups) {
    list.sort(
      (a, b) =>
        a.postedDate.localeCompare(b.postedDate) || a.id.localeCompare(b.id),
    );
    const payee = (JSON.parse(key) as string[])[3]!;
    if (add(key, payee, list)) continue;
    // One payee can charge for several things: try each amount on its own.
    const byAmount = new Map<string, LedgerRow[]>();
    for (const row of list) {
      const amount = new Decimal(row.amount).toFixed();
      byAmount.set(amount, [...(byAmount.get(amount) ?? []), row]);
    }
    if (byAmount.size === 1) continue;
    for (const [amount, same] of byAmount)
      add(`${key}:${amount}`, payee, same, true);
  }
  return found.sort(
    (a, b) =>
      a.nextDate.localeCompare(b.nextDate) || a.name.localeCompare(b.name),
  );
}

type Plan = {
  accountId: string;
  currency: string;
  name: string;
  amount: string;
  startDate: string;
  endDate: string | null;
  frequency: RecurringFrequency;
};

/** Whether a plan falls due around the same dates as the series. */
function sameDates(series: RecurringSeries, plan: Plan) {
  // The plan may start later than the next payment, so compare the first date they could share.
  const near = addDays(series.nextDate, -7);
  const from = plan.startDate > near ? plan.startDate : near;
  const [planned] = occurrenceDates(
    { ...plan, endDate: null },
    from,
    addDays(from, 366),
  );
  return (
    !!planned &&
    occurrenceDates(
      {
        startDate: series.lastDate,
        endDate: null,
        frequency: series.frequency,
      },
      addDays(planned, -7),
      addDays(planned, 7),
    ).length > 0
  );
}

/**
 * The series no plan covers yet. Each plan covers one series at most, so planning one of several
 * subscriptions with the same payee keeps the others on offer.
 */
export function unplannedSeries<S extends RecurringSeries>(
  found: S[],
  plans: Plan[],
): S[] {
  const left = new Set(found);
  const free = new Set(plans);
  const difference = (series: S, plan: Plan) =>
    new Decimal(series.amount).minus(plan.amount).abs();
  const samePayee = (series: S, plan: Plan) =>
    merchantKey(plan.name) === series.merchantKey;
  // From the surest sign to the weakest.
  const rules: ((series: S, plan: Plan) => boolean)[] = [
    (series, plan) =>
      samePayee(series, plan) && difference(series, plan).isZero(),
    // A changed or varying price is still the same payment. Where the payee charges for several
    // things, the amounts have to be near each other to tell which one was planned.
    (series, plan) =>
      samePayee(series, plan) &&
      plan.frequency === series.frequency &&
      (!series.oneOfSeveral ||
        close(new Decimal(series.amount), new Decimal(plan.amount))),
    // The plan may have been given another name.
    (series, plan) =>
      difference(series, plan).isZero() &&
      plan.frequency === series.frequency &&
      sameDates(series, plan),
  ];
  for (const covers of rules)
    for (const plan of free) {
      const [covered] = [...left]
        .filter(
          (series) =>
            plan.accountId === series.accountId &&
            plan.currency === series.currency &&
            new Decimal(plan.amount).isPositive() ===
              new Decimal(series.amount).isPositive() &&
            covers(series, plan),
        )
        .sort((a, b) => difference(a, plan).comparedTo(difference(b, plan)));
      if (!covered) continue;
      left.delete(covered);
      free.delete(plan);
    }
  return [...left];
}
