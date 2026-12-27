"use client";

import Decimal from "decimal.js";
import { ArrowLeft, Search } from "lucide-react";
import Link from "next/link";
import { useDeferredValue, useState } from "react";

import { ColumnChart } from "~/components/finance/column-chart";
import { AmountsScope, AmountsToggle } from "~/components/finance/privacy";
import { activityLabels } from "~/components/imports/review/types";
import { Button } from "~/components/ui/button";
import { cardTools } from "~/components/ui/card-tools";
import { Input } from "~/components/ui/field";
import {
  CardSkeleton,
  EmptyState,
  Notice,
  PageHeader,
  Section,
} from "~/components/ui/panel";
import { Table, Td, Th, Tr } from "~/components/ui/table";
import { FilterTabs } from "~/components/ui/tabs";
import { useLocale, useT } from "~/i18n/client";
import { cn } from "~/lib/cn";
import { formatDate, formatMoney, formatQuantity } from "~/lib/format";
import { api, type RouterInputs, type RouterOutputs } from "~/trpc/react";

type Returns = RouterOutputs["investments"]["returns"];
type Kind = NonNullable<RouterInputs["investments"]["activity"]["kind"]>;
type Row = RouterOutputs["investments"]["activity"]["rows"][number];

const direction = (value: string) => {
  const amount = new Decimal(value);
  return amount.isZero()
    ? null
    : amount.isPositive()
      ? "text-gain"
      : "text-loss";
};

/** What your investments have returned, and the trades and dividends behind it. */
export function InvestmentActivity({
  initialAccountId = "",
  initialSearch = "",
}: {
  initialAccountId?: string;
  initialSearch?: string;
}) {
  const t = useT();
  const copy = t.portfolio.activity;
  const [accountId, setAccountId] = useState(initialAccountId);
  const returns = api.investments.returns.useQuery(
    { accountId: accountId || undefined },
    { placeholderData: (previous) => previous },
  );
  const data = returns.data;

  return (
    <div className="space-y-4">
      <PageHeader
        title={copy.title}
        description={copy.description}
        actions={
          <Link
            href="/portfolio"
            className="text-ink-2 hover:text-ink inline-flex min-h-10 items-center gap-1 text-sm font-semibold"
          >
            <ArrowLeft className="size-4" />
            {copy.backToPortfolio}
          </Link>
        }
      />
      {returns.error ? (
        <Notice tone="error">{returns.error.message}</Notice>
      ) : null}
      {!data && !returns.error ? (
        <CardSkeleton rows={4} label={copy.loading} />
      ) : null}
      {data && data.accounts.length > 1 ? (
        <FilterTabs
          label={t.portfolio.consolidated.filterByBroker}
          value={accountId}
          onChange={setAccountId}
          options={[
            { value: "", label: t.common.status.all },
            ...data.accounts.map((a) => ({ value: a.id, label: a.name })),
          ]}
        />
      ) : null}
      {data?.activityCount === 0 ? (
        <EmptyState
          title={copy.empty}
          action={
            <Link
              href="/imports"
              className="font-semibold underline underline-offset-4"
            >
              {copy.importStatement}
            </Link>
          }
        >
          {copy.emptyHint}
        </EmptyState>
      ) : data ? (
        <>
          <div
            className={cn(
              "space-y-4 transition-opacity",
              returns.isPlaceholderData && "opacity-60",
            )}
          >
            <ReturnsCard data={data} />
            <YearsCard data={data} />
          </div>
          <ActivityList accountId={accountId} initialSearch={initialSearch} />
        </>
      ) : null}
    </div>
  );
}

function ReturnsCard({ data }: { data: Returns }) {
  const t = useT();
  const locale = useLocale();
  const copy = t.portfolio.activity;
  const money = (value: string) => (
    <span className="sensitive">
      {formatMoney(value, data.currency, { signed: true })}
    </span>
  );
  const parts = [
    {
      label: copy.unrealised,
      value: data.unrealised,
      note: data.holdings
        ? copy.heldNow(data.holdings - data.holdingsWithoutGain, data.holdings)
        : copy.noHoldings,
    },
    {
      label: copy.realised,
      value: data.sales > data.unknownSales ? data.realised : null,
      note: data.sales
        ? copy.salesNote(data.sales - data.unknownSales, data.sales)
        : copy.noSales,
    },
    {
      label: copy.income,
      value: new Decimal(data.dividends).plus(data.interest).toFixed(),
    },
    { label: copy.costs, value: data.costs, note: copy.costsNote },
  ];
  const gaps = [
    data.unknownSales ? copy.unknownSales(data.unknownSales) : null,
    data.holdingsWithoutGain
      ? copy.holdingsWithoutGain(data.holdingsWithoutGain)
      : null,
    data.unconverted.length
      ? copy.unconverted(data.unconverted.join(", "))
      : null,
  ].filter((gap) => gap !== null);

  return (
    <>
      <AmountsScope
        scope="investment-returns"
        className="card min-w-0 overflow-hidden"
      >
        <div className="ink-strip h-1.5" />
        <div className="p-5 sm:p-10">
          <div className="flex items-center justify-between gap-4">
            <p className="eyebrow">{copy.returns}</p>
            <div className={cardTools}>
              <AmountsToggle />
            </div>
          </div>
          <p
            className={cn(
              "font-poster figures mt-3 text-[clamp(36px,9vw,64px)] leading-[0.95] font-extrabold",
              direction(data.total),
            )}
          >
            {money(data.total)}
          </p>
          <p className="text-ink-2 mt-3 text-sm">{copy.allTime}</p>
        </div>
        <div className="border-line grid grid-cols-2 border-t lg:grid-cols-4">
          {parts.map((part, i) => (
            <div
              key={part.label}
              className={cn(
                "border-line min-w-0 px-5 py-4 sm:px-8 sm:py-5",
                i % 2 === 1 && "border-l",
                i === 2 && "lg:border-l",
                i > 1 && "border-t lg:border-t-0",
              )}
            >
              <p className="eyebrow">{part.label}</p>
              <p
                className={cn(
                  "font-poster figures mt-1 truncate text-[20px] leading-tight font-bold sm:text-[24px]",
                  part.value === null ? "text-ink-3" : direction(part.value),
                )}
              >
                {part.value === null ? "—" : money(part.value)}
              </p>
              {part.note ? (
                <p className="text-ink-3 text-[12px]">{part.note}</p>
              ) : null}
            </div>
          ))}
        </div>
      </AmountsScope>
      {gaps.length ? (
        <Notice tone="warn">
          <ul className="space-y-1">
            {gaps.map((gap) => (
              <li key={gap}>{gap}</li>
            ))}
          </ul>
        </Notice>
      ) : null}
      <p className="text-ink-3 text-[12px]">
        {data.since ? copy.footnote(formatDate(data.since, locale)) : null}
        {data.fxAsOf
          ? copy.fxNote(data.currency, formatDate(data.fxAsOf, locale))
          : null}
      </p>
    </>
  );
}

function YearsCard({ data }: { data: Returns }) {
  const t = useT();
  const copy = t.portfolio.activity;
  const money = (value: string) => formatMoney(value, data.currency);
  const paid = data.years.some((y) => new Decimal(y.dividends).gt(0));
  const columns = [
    ["dividends", copy.dividends],
    ["interest", copy.interest],
    ["realised", copy.realised],
    ["costs", copy.costs],
    ["total", copy.total],
  ] as const;
  return (
    <Section
      title={copy.byYear}
      description={paid ? copy.byYearDescription : undefined}
      amounts="investment-years"
    >
      {paid ? (
        <div className="mb-6">
          <ColumnChart
            label={copy.chartLabel(
              data.years[0]!.year,
              data.years.at(-1)!.year,
            )}
            columns={data.years.map((y) => ({
              key: y.year,
              short: y.year,
              label: `${copy.dividends} · ${y.year}`,
              value: Number(y.dividends),
              text: money(y.dividends),
            }))}
          />
        </div>
      ) : null}
      <Table>
        <thead>
          <tr>
            <Th>{copy.year}</Th>
            {columns.map(([key, label]) => (
              <Th key={key} className="text-right">
                {label}
              </Th>
            ))}
          </tr>
        </thead>
        <tbody>
          {[...data.years].reverse().map((y) => (
            <Tr key={y.year}>
              <Td className="figures font-semibold">{y.year}</Td>
              {columns.map(([key]) => (
                <Td
                  key={key}
                  className={cn(
                    "figures text-right whitespace-nowrap",
                    key === "total" && "font-semibold",
                  )}
                >
                  <span className="sensitive">{money(y[key])}</span>
                </Td>
              ))}
            </Tr>
          ))}
        </tbody>
      </Table>
    </Section>
  );
}

function ActivityList({
  accountId,
  initialSearch,
}: {
  accountId: string;
  initialSearch: string;
}) {
  const t = useT();
  const copy = t.portfolio.activity;
  const [kind, setKind] = useState<Kind | "all">("all");
  const [search, setSearch] = useState(initialSearch);
  const query = useDeferredValue(search.trim());
  const list = api.investments.activity.useInfiniteQuery(
    {
      accountId: accountId || undefined,
      kind: kind === "all" ? undefined : kind,
      search: query,
    },
    {
      getNextPageParam: (page) => page.nextCursor ?? undefined,
      placeholderData: (previous) => previous,
    },
  );
  const rows = list.data?.pages.flatMap((page) => page.rows) ?? [];
  const kinds: (Kind | "all")[] = [
    "all",
    "trades",
    "income",
    "transfers",
    "costs",
  ];
  return (
    <Section title={copy.list} amounts="investment-activity">
      <div className="flex flex-wrap items-center gap-3">
        <FilterTabs
          label={copy.filterByType}
          value={kind}
          onChange={setKind}
          options={kinds.map((value) => ({
            value,
            label: copy.kinds[value],
          }))}
        />
        <label className="relative w-full min-w-0 sm:ml-auto sm:w-64">
          <span className="sr-only">{copy.search}</span>
          <Search
            aria-hidden="true"
            className="text-ink-3 pointer-events-none absolute top-3 left-3 size-4"
          />
          <Input
            type="search"
            value={search}
            maxLength={100}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={copy.searchPlaceholder}
            className="pl-9"
          />
        </label>
      </div>
      {list.error ? (
        <Notice tone="error" className="mt-4">
          {list.error.message}
        </Notice>
      ) : list.isLoading ? (
        <CardSkeleton rows={4} label={copy.loading} className="mt-4" />
      ) : rows.length === 0 ? (
        <div className="mt-4">
          <EmptyState title={copy.noMatches}>{copy.noMatchesHint}</EmptyState>
        </div>
      ) : (
        <ul
          className={cn(
            "divide-line mt-4 divide-y transition-opacity",
            list.isPlaceholderData && "opacity-60",
          )}
        >
          {rows.map((row) => (
            <ActivityRow key={row.id} row={row} showAccount={!accountId} />
          ))}
        </ul>
      )}
      {list.hasNextPage ? (
        <Button
          variant="secondary"
          size="sm"
          className="mt-4"
          disabled={list.isFetchingNextPage}
          onClick={() => void list.fetchNextPage()}
        >
          {list.isFetchingNextPage ? copy.loadingMore : copy.loadMore}
        </Button>
      ) : null}
    </Section>
  );
}

function ActivityRow({ row, showAccount }: { row: Row; showAccount: boolean }) {
  const t = useT();
  const locale = useLocale();
  const copy = t.portfolio.activity;
  const subject = row.symbol ?? row.description;
  const quantity = row.quantity ? new Decimal(row.quantity).abs() : null;
  const details = [
    formatDate(row.tradeDate, locale),
    showAccount ? row.accountName : null,
    quantity && !quantity.isZero()
      ? row.price
        ? copy.quantityPrice(
            formatQuantity(quantity.toFixed()),
            formatQuantity(row.price),
          )
        : copy.units(formatQuantity(quantity.toFixed()))
      : null,
  ].filter(Boolean);
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 py-3">
      <div className="min-w-0">
        <p className="truncate text-[14px] font-semibold">
          {activityLabels(t)[row.type]}
          {subject ? <span className="font-normal"> · {subject}</span> : null}
        </p>
        <p className="text-ink-3 mt-0.5 text-[12px]">{details.join(" · ")}</p>
      </div>
      <div className="text-right">
        <p className="figures font-mono text-[13px] font-semibold">
          {new Decimal(row.amount).isZero() ? (
            <span className="text-ink-3">—</span>
          ) : (
            <span className="sensitive">
              {formatMoney(row.amount, row.currency, { signed: true })}
            </span>
          )}
        </p>
        {row.type !== "sell" ? null : row.realised ? (
          <p
            className={cn(
              "figures sensitive mt-0.5 text-[12px]",
              direction(row.realised.amount),
            )}
          >
            {copy.gain(
              formatMoney(row.realised.amount, row.currency, { signed: true }),
            )}
          </p>
        ) : (
          <p className="text-ink-3 mt-0.5 text-[12px]">{copy.costUnknown}</p>
        )}
      </div>
    </li>
  );
}
