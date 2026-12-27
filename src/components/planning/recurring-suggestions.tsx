"use client";

import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Notice, Section } from "~/components/ui/panel";
import { useLocale, useT } from "~/i18n/client";
import { formatDate, formatMoney } from "~/lib/format";
import { api, type RouterOutputs } from "~/trpc/react";

export type Suggestion = RouterOutputs["planning"]["suggestions"][number];

const FEW = 6;

/** Payments and income that keep coming back, found in the ledger. Hidden when there are none. */
export function RecurringSuggestions({
  onAdd,
}: {
  onAdd: (suggestion: Suggestion) => void;
}) {
  const t = useT();
  const copy = t.planning.suggestions;
  const locale = useLocale();
  const utils = api.useUtils();
  const [all, setAll] = useState(false);
  const query = api.planning.suggestions.useQuery();
  const dismiss = api.planning.dismissSuggestion.useMutation({
    onMutate: ({ key }) =>
      utils.planning.suggestions.setData(undefined, (old) =>
        old?.filter((s) => s.key !== key),
      ),
    onSettled: () => utils.planning.suggestions.invalidate(),
  });
  // Payments that can still be planned come first.
  const list = [...(query.data ?? [])].sort(
    (a, b) => Number(a.onCard) - Number(b.onCard),
  );
  if (!list.length && !dismiss.error) return null;
  return (
    <Section
      title={copy.title}
      description={copy.description}
      amounts="cash-flow-suggestions"
    >
      {dismiss.error ? (
        <Notice tone="error" className="mb-3">
          {dismiss.error.message}
        </Notice>
      ) : null}
      <ul className="divide-line divide-y">
        {(all ? list : list.slice(0, FEW)).map((s) => (
          <li
            key={s.key}
            className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3"
          >
            <div className="min-w-0 flex-1 basis-60">
              <p className="truncate font-medium">{s.name}</p>
              <p className="text-ink-2 text-sm">
                {s.accountName} · {copy.frequencies[s.frequency]} ·{" "}
                {copy.lastPaid(formatDate(s.lastDate, locale), s.count)}
              </p>
            </div>
            <p className="text-sm">
              {s.varies ? (
                <span className="text-ink-2" title={copy.varies}>
                  {copy.about}{" "}
                </span>
              ) : null}
              <span className="sensitive figures font-mono">
                {formatMoney(s.amount, s.currency, { signed: true })}
              </span>
            </p>
            <div className="flex items-center gap-2">
              {s.onCard ? (
                <span className="text-ink-2 text-sm">{copy.onCard}</span>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  aria-label={copy.addLabel(s.name)}
                  onClick={() => onAdd(s)}
                >
                  {copy.add}
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                aria-label={copy.dismissLabel(s.name)}
                disabled={dismiss.isPending}
                onClick={() =>
                  dismiss.mutate({ accountId: s.accountId, key: s.key })
                }
              >
                {copy.dismiss}
              </Button>
            </div>
          </li>
        ))}
      </ul>
      {!all && list.length > FEW ? (
        <Button
          size="sm"
          variant="ghost"
          className="mt-2"
          onClick={() => setAll(true)}
        >
          {copy.showAll(list.length)}
        </Button>
      ) : null}
    </Section>
  );
}
