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

/** What is held once every trade is counted; null where the records do not say. */
export type HeldNow = {
  quantity: string | null;
  /** Total cost, in `currency`. */
  cost: string | null;
  currency: string | null;
};

/**
 * Follows one listing through its trades and entries: the realised gain of every sale by average
 * cost, and what is held at the end. The broker's own average cost, from the latest entry before a
 * sale, is preferred; otherwise the cost builds up from the purchases on record. A cost is never
 * guessed: a sale of more than was known to be held, or one after a split or a transfer in (which
 * carry no cost), has no gain until an entry records a new average cost.
 */
export function followListing(
  events: ListingEvent[],
  checks: HoldingCheck[],
): { sales: Map<string, SaleResult>; held: HeldNow } {
  const sales = new Map<string, SaleResult>();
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

  // Null means unknown. The quantity can be known without its cost, never the other way around.
  let quantity: DecimalJs | null = new Decimal(0);
  let cost: DecimalJs | null = new Decimal(0);
  let currency: string | null = null;
  // Before the first entry, purchases may simply not have been imported. Sales worked out from
  // them stand only if that entry agrees with the quantity they lead to.
  let unverified: string[] | null = [];
  const lose = () => {
    quantity = null;
    cost = null;
  };
  /** Takes units out with their share of the cost; null when more leave than were held. */
  const remove = (units: DecimalJs | null) => {
    if (!units || !quantity || units.gt(quantity)) {
      lose();
      return null;
    }
    const share: DecimalJs | null = units.isZero()
      ? new Decimal(0)
      : (cost?.times(units).div(quantity) ?? null);
    quantity = quantity.minus(units);
    // Selling out starts a fresh cost for the next purchase.
    cost = quantity.isZero()
      ? new Decimal(0)
      : share && cost
        ? cost.minus(share)
        : null;
    return share;
  };

  for (const step of timeline) {
    if ("check" in step) {
      const { check } = step;
      const held = new Decimal(check.quantity);
      const agrees: boolean =
        quantity !== null && cost !== null && held.equals(quantity);
      if (unverified && !agrees) {
        for (const id of unverified) sales.get(id)!.gain = null;
      }
      unverified = null;
      if (check.averageCost !== null || held.isZero())
        cost = held.times(check.averageCost ?? 0);
      else if (!agrees || currency !== check.currency) cost = null;
      quantity = held;
      currency = held.isZero() ? null : check.currency;
      continue;
    }

    const { event } = step;
    const units = event.quantity ? new Decimal(event.quantity).abs() : null;
    switch (event.type) {
      case "buy": {
        if (!units) {
          lose();
          break;
        }
        const paid = new Decimal(event.amount).abs();
        cost =
          currency !== null && currency !== event.currency
            ? null
            : (cost?.plus(
                paid.isZero() && event.price
                  ? units.times(event.price).plus(event.fees ?? 0)
                  : paid,
              ) ?? null);
        quantity = quantity?.plus(units) ?? null;
        currency ??= event.currency;
        break;
      }
      case "sell": {
        const comparable = currency === event.currency;
        const sold = remove(units?.gt(0) ? units : null);
        sales.set(event.id, {
          currency: event.currency,
          gain:
            comparable && sold
              ? {
                  amount: new Decimal(event.amount)
                    .minus(sold)
                    .toDecimalPlaces(4)
                    .toFixed(),
                  cost: sold.toDecimalPlaces(4).toFixed(),
                }
              : null,
        });
        if (comparable && sold) unverified?.push(event.id);
        if (quantity?.isZero()) currency = null;
        break;
      }
      case "transfer_out":
        remove(units);
        if (quantity?.isZero()) currency = null;
        break;
      case "split":
      case "transfer_in":
      case "other":
        // Statements print these in too many ways to know the new quantity or its cost.
        if (event.type === "split" || units?.gt(0)) lose();
        break;
    }
  }
  return {
    sales,
    held: {
      quantity: quantity?.toFixed() ?? null,
      cost: cost?.toFixed() ?? null,
      currency,
    },
  };
}
