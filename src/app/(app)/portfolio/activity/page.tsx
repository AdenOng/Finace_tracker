import type { Metadata } from "next";
import { z } from "zod";

import { InvestmentActivity } from "~/components/portfolio/investment-activity";
import { getT } from "~/i18n/server";
import { requireEnrolledSession } from "~/server/auth";
import { api, HydrateClient } from "~/trpc/server";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getT();
  return { title: t.portfolio.activity.title };
}

export default async function InvestmentActivityPage({
  searchParams,
}: {
  searchParams: Promise<{ broker?: string; q?: string }>;
}) {
  await requireEnrolledSession();
  const { broker, q } = await searchParams;
  const accountId = z.uuid().safeParse(broker).success ? broker : undefined;
  const search = typeof q === "string" ? q.trim().slice(0, 100) : "";
  await Promise.all([
    api.investments.returns.prefetch({ accountId }),
    api.investments.activity.prefetchInfinite({ accountId, search }),
  ]);
  return (
    <HydrateClient>
      <InvestmentActivity
        initialAccountId={accountId ?? ""}
        initialSearch={search}
      />
    </HydrateClient>
  );
}
