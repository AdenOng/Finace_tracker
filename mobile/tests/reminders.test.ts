import { expect, test } from "bun:test";
import { billReminders, type Plan } from "../src/utils/reminders";

const accounts = [
  { id: "card", name: "Rewards card", archived: false },
  { id: "old", name: "Old card", archived: true },
  { id: "bank", name: "Everyday", archived: false },
];
const bill = (
  id: string,
  dueDate: string,
  remaining: string,
  card = "card",
) => ({
  id,
  cardAccountId: card,
  dueDate,
  remaining,
});
const payment = (
  name: string,
  dueDate: string,
  amount = "-1200.00",
  more: Partial<Plan["occurrences"][number]> = {},
) => ({
  scheduleId: name,
  accountId: "bank",
  name,
  dueDate,
  amount,
  matched: null,
  skipped: false,
  ...more,
});
const now = new Date(2026, 11, 27, 10, 0);
const list = (plan: Partial<Plan>, at = now) =>
  billReminders({ accounts, bills: [], occurrences: [], ...plan }, at).map(
    (r) => [r.id, r.at.toLocaleString("sv"), r.title],
  );

test("card bills: three days before and on the day, across a month end", () => {
  expect(list({ bills: [bill("b", "2027-01-02", "350.20")] })).toEqual([
    ["bill-b-3", "2026-12-30 09:00:00", "Rewards card bill due in 3 days"],
    ["bill-b-0", "2027-01-02 09:00:00", "Rewards card bill due today"],
  ]);
  // Only what is still ahead: 9 am today has passed.
  expect(list({ bills: [bill("b", "2026-12-27", "350.20")] })).toEqual([]);
  expect(list({ bills: [bill("b", "2026-12-29", "350.20")] })).toHaveLength(1);
});

test("paid, replaced and archived cards' bills are left out", () => {
  expect(
    list({
      bills: [
        bill("earlier", "2027-01-01", "80"),
        bill("latest", "2027-01-20", "0.00"),
        bill("archived", "2027-01-20", "10", "old"),
      ],
    }),
  ).toEqual([]);
});

test("planned payments: the day before, in date order, without income or settled ones", () => {
  expect(
    list({
      bills: [bill("b", "2027-01-05", "1")],
      occurrences: [
        payment("Rent", "2027-01-04"),
        payment("Salary", "2027-01-04", "5000.00"),
        payment("Paid", "2027-01-04", "-1", { matched: { id: "t" } }),
        payment("Skipped", "2027-01-04", "-1", { skipped: true }),
      ],
    }).map((r) => r[0]),
  ).toEqual(["bill-b-3", "plan-Rent-2027-01-04", "bill-b-0"]);
});

test("amounts never reach the lock screen", () => {
  const text = JSON.stringify(
    billReminders(
      {
        accounts,
        bills: [bill("b", "2027-01-05", "350.20")],
        occurrences: [payment("Rent", "2027-01-04")],
      },
      now,
    ),
  );
  expect(text).not.toContain("350");
  expect(text).not.toContain("1200");
});
