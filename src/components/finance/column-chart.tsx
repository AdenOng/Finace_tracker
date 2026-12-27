"use client";

import { useState, type ReactNode } from "react";

import { compactNumber, niceTicks } from "~/lib/chart";
import { cn } from "~/lib/cn";

export type ChartColumn = {
  key: string;
  /** Axis label under the column, e.g. "Oct". */
  short: string;
  /** Full name for the tooltip and screen readers, e.g. "October 2026". */
  label: string;
  value: number;
  /** The value as text; masked with the other amounts. */
  text: string;
  /** Extra tooltip lines. */
  details?: { label: string; text: string }[];
};

/**
 * One series of columns from a zero baseline. Hover or focus a column for its exact amounts;
 * with `onSelect`, choosing one drives the rest of the page.
 */
export function ColumnChart({
  columns,
  reference,
  selectedKey,
  onSelect,
  label,
  children,
}: {
  columns: ChartColumn[];
  /** A dashed line such as an average, named at its end. */
  reference?: { label: string; value: number; text: string } | null;
  selectedKey?: string;
  onSelect?: (key: string) => void;
  label: string;
  /** The same numbers as a table, shown on request. */
  children?: ReactNode;
}) {
  const [active, setActive] = useState<string | null>(null);
  const ticks = niceTicks(
    0,
    Math.max(...columns.map((c) => c.value), reference?.value ?? 0),
  );
  const top = ticks.at(-1)!;
  const height = (value: number) => (Math.max(0, value) / top) * 100;
  const index = columns.findIndex((c) => c.key === active);
  const focus = columns[index];
  const center = ((index + 0.5) / columns.length) * 100;

  return (
    <figure>
      <div className="flex gap-3">
        <div className="figures text-ink-3 relative h-40 w-10 shrink-0 text-right text-[11px] tabular-nums">
          {ticks.map((tick) => (
            <span
              key={tick}
              className="absolute right-0 translate-y-1/2"
              style={{ bottom: `${height(tick)}%` }}
            >
              <span className="sensitive">{compactNumber.format(tick)}</span>
            </span>
          ))}
        </div>
        <div className="min-w-0 flex-1">
          <div
            role="group"
            aria-label={label}
            className="relative flex h-40"
            onPointerLeave={() => setActive(null)}
          >
            {ticks.map((tick) => (
              <div
                key={tick}
                aria-hidden="true"
                className="bg-line absolute inset-x-0 h-px"
                style={{ bottom: `${height(tick)}%` }}
              />
            ))}
            {columns.map((column) => (
              <button
                key={column.key}
                type="button"
                aria-label={column.label}
                aria-pressed={onSelect ? column.key === selectedKey : undefined}
                onClick={() => {
                  setActive(column.key);
                  onSelect?.(column.key);
                }}
                onPointerEnter={() => setActive(column.key)}
                onFocus={() => setActive(column.key)}
                onBlur={() => setActive(null)}
                className={cn(
                  "group relative flex h-full min-w-0 flex-1 items-end justify-center px-px focus-visible:outline-offset-0",
                  !onSelect && "cursor-default",
                )}
              >
                <span
                  className={cn(
                    "w-full max-w-6 rounded-t bg-[var(--color-art-cobalt)] transition-opacity",
                    active && active !== column.key && "opacity-55",
                  )}
                  style={{
                    height: `${height(column.value)}%`,
                    // A tiny amount still shows that something was there.
                    minHeight: column.value > 0 ? 2 : 0,
                  }}
                />
              </button>
            ))}
            {reference ? (
              <div
                className="pointer-events-none absolute inset-x-0"
                style={{ bottom: `${height(reference.value)}%` }}
              >
                <div
                  aria-hidden="true"
                  className="h-[1.5px] w-full bg-[repeating-linear-gradient(90deg,var(--color-ink-2)_0_6px,transparent_6px_10px)]"
                />
                <span className="bg-surface text-ink-2 absolute right-0 bottom-1 rounded px-1 text-[11px] font-medium">
                  {reference.label}{" "}
                  <span className="figures sensitive">{reference.text}</span>
                </span>
              </div>
            ) : null}
            {focus ? (
              <div
                role="status"
                className={cn(
                  "card pointer-events-none absolute top-0 z-10 w-max max-w-60 px-3 py-2 text-[12px] shadow-lg",
                  center > 55
                    ? "-translate-x-[calc(100%+16px)]"
                    : "translate-x-4",
                )}
                style={{ left: `${center}%` }}
              >
                <p className="figures text-[14px] font-semibold">
                  <span className="sensitive">{focus.text}</span>
                </p>
                <p className="text-ink-2">{focus.label}</p>
                {focus.details?.length ? (
                  <dl className="border-line mt-1.5 space-y-0.5 border-t pt-1">
                    {focus.details.map((row) => (
                      <div
                        key={row.label}
                        className="flex justify-between gap-3"
                      >
                        <dt className="text-ink-2">{row.label}</dt>
                        <dd className="figures sensitive">{row.text}</dd>
                      </div>
                    ))}
                  </dl>
                ) : null}
              </div>
            ) : null}
          </div>
          <div aria-hidden="true" className="mt-2 flex">
            {columns.map((column) => (
              <span
                key={column.key}
                className={cn(
                  "text-ink-3 min-w-0 flex-1 truncate text-center text-[11px]",
                  column.key === selectedKey && "text-ink font-semibold",
                )}
              >
                {column.short}
              </span>
            ))}
          </div>
        </div>
      </div>
      {children}
    </figure>
  );
}
