import { formatDate } from "./labels";

/** What the reminders need from the server's cash-flow plan. */
export type Plan = {
  accounts: { id: string; name: string; archived: boolean }[];
  bills: {
    id: string;
    cardAccountId: string;
    dueDate: string;
    remaining: string;
  }[];
  occurrences: {
    scheduleId: string;
    accountId: string;
    name: string;
    dueDate: string;
    amount: string;
    matched: unknown;
    skipped: boolean;
  }[];
};
export type Reminder = { id: string; at: Date; title: string; body: string };

const HOUR = 9;
/** Android keeps at most 500 alarms for an app; a plan never comes near this many. */
const MOST = 100;

/** 9 am on this phone, some days before a date. */
function morning(date: string, daysBefore: number) {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(year!, month! - 1, day! - daysBefore, HOUR);
}

/**
 * Reminders for unpaid card bills (three days before and on the due date) and for other planned
 * payments (the day before). They never contain amounts: a locked phone shows them to anyone.
 */
export function billReminders(plan: Plan, now: Date): Reminder[] {
  const accounts = new Map(plan.accounts.map((a) => [a.id, a]));
  const open = (id: string) => accounts.get(id)?.archived === false;
  // In statement order, so the last one per card is the one to pay: it includes any older rest.
  const latest = new Map(plan.bills.map((b) => [b.cardAccountId, b]));
  const cards = [...latest.values()]
    .filter((b) => open(b.cardAccountId) && Number(b.remaining) > 0)
    .flatMap((b) => {
      const card = accounts.get(b.cardAccountId)!.name;
      return [
        {
          id: `bill-${b.id}-3`,
          at: morning(b.dueDate, 3),
          title: `${card} bill due in 3 days`,
          body: `Pay it by ${formatDate(b.dueDate)}.`,
        },
        {
          id: `bill-${b.id}-0`,
          at: morning(b.dueDate, 0),
          title: `${card} bill due today`,
          body: "Open Finfolio to see what is left to pay.",
        },
      ];
    });
  const planned = plan.occurrences
    .filter(
      (o) =>
        open(o.accountId) &&
        !o.matched &&
        !o.skipped &&
        o.amount.startsWith("-"),
    )
    .map((o) => ({
      id: `plan-${o.scheduleId}-${o.dueDate}`,
      at: morning(o.dueDate, 1),
      title: `${o.name} is due tomorrow`,
      body: `Check that ${accounts.get(o.accountId)!.name} has enough for it.`,
    }));
  return [...cards, ...planned]
    .filter((r) => r.at > now)
    .sort((a, b) => a.at.getTime() - b.at.getTime())
    .slice(0, MOST);
}
