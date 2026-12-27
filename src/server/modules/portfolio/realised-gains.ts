import DecimalJs from "decimal.js";

import type { investmentTxnType } from "~/server/db/schema";

const Decimal = DecimalJs.clone({ precision: 60 });

/** One dated line of investment activity in a listing (one account and one security). */
export type ListingEvent = {
  id: string;
  type: (typeof investmentTxnType.enumValues)[number];
  date: string;
  quantity: string | null;
  price: string | null;
  /** Signed cash impact, fees included: negative = cash out. */
  amount: string;
  fees: string | null;
  currency: string;
};

/** What an entry (usually a statement) says was held at the end of a day; "0" when not listed. */
export type HoldingCheck = {
  asOf: string;
  quantity: string;
  averageCost: string | null;
  currency: string;
};

/** `gain` is null when the cost of what was sold is not on record. */
export type SaleResult = {
  currency: string;
  gain: { amount: string; cost: string } | null;
};

const sameDayOrder = (type: ListingEvent["type"]) => (type === "sell" ? 1 : 0);

/**
 * Realised gain of every sale in one listing, by average cost. The broker's own average cost, from
 * the latest entry before a sale, is preferred; otherwise the cost builds up from the purchases on
 * record. A cost is never guessed: a sale of more than was known to be held, or one after a split
 * or a transfer in (which carry no cost), has no gain until an entry records a new average cost.
 */
export function realisedGains(
  events: ListingEvent[],
  checks: HoldingCheck[],
): Map<string, SaleResult> {
  const results = new Map<string, SaleResult>();
  const timeline = [
    ...events.map((event) => ({ day: event.date, order: 0, event })),
    // An entry describes the end of its day, after that day's trades.
    ...checks.map((check) => ({ day: check.asOf, order: 1, check })),
  ].sort(
    (a, b) =>
      a.day.localeCompare(b.day) ||
      a.order - b.order ||
      ("event" in a && "event" in b
        ? sameDayOrder(a.event.type) - sameDayOrder(b.event.type)
        : 0),
  );

  let quantity = new Decimal(0);
  let cost = new Decimal(0);
  let currency: string | null = null;
  let known = true;
  // Before the first entry, purchases may simply not have been imported. Sales worked out from
  // them stand only if that entry agrees with the quantity they lead to.
  let unverified: string[] | null = [];

  for (const step of timeline) {
    if ("check" in step) {
      const { check } = step;
      const held = new Decimal(check.quantity);
      const agrees: boolean = known && held.equals(quantity);
      if (unverified && !agrees) {
        for (const id of unverified) results.get(id)!.gain = null;
      }
      unverified = null;
      if (check.averageCost !== null || held.isZero()) {
        cost = held.times(check.averageCost ?? 0);
        known = true;
        currency = held.isZero() ? null : check.currency;
      } else {
        known = agrees && currency === check.currency;
      }
      quantity = held;
      continue;
    }

    const { event } = step;
    const units = event.quantity ? new Decimal(event.quantity).abs() : null;
    switch (event.type) {
      case "buy": {
        if (!units || (currency !== null && currency !== event.currency)) {
          known = false;
          break;
        }
        currency = event.currency;
        quantity = quantity.plus(units);
        const paid = new Decimal(event.amount).abs();
        cost = cost.plus(
          paid.isZero() && event.price
            ? units.times(event.price).plus(event.fees ?? 0)
            : paid,
        );
        break;
      }
      case "sell": {
        if (!known || !units?.gt(0) || units.gt(quantity)) {
          results.set(event.id, { currency: event.currency, gain: null });
          known = false;
          break;
        }
        const sold = cost.times(units).div(quantity);
        const comparable = currency === event.currency;
        results.set(event.id, {
          currency: event.currency,
          gain: comparable
            ? {
                amount: new Decimal(event.amount)
                  .minus(sold)
                  .toDecimalPlaces(4)
                  .toFixed(),
                cost: sold.toDecimalPlaces(4).toFixed(),
              }
            : null,
        });
        if (comparable) unverified?.push(event.id);
        quantity = quantity.minus(units);
        cost = quantity.isZero() ? new Decimal(0) : cost.minus(sold);
        if (quantity.isZero()) currency = null;
        break;
      }
      case "transfer_out":
        if (!known || !units || units.gt(quantity)) {
          known = false;
          break;
        }
        if (!units.isZero()) {
          cost = cost.minus(cost.times(units).div(quantity));
          quantity = quantity.minus(units);
          if (quantity.isZero()) currency = null;
        }
        break;
      case "split":
      case "transfer_in":
      case "other":
        // Statements print these in too many ways to know the new quantity or its cost.
        if (event.type === "split" || units?.gt(0)) known = false;
        break;
    }
  }
  return results;
}
