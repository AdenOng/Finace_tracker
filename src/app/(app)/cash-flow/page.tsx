import { getT } from "~/i18n/server";
import type { Metadata } from "next";
import { CashFlowView } from "~/components/planning/cash-flow-view";
import { requireEnrolledSession } from "~/server/auth";
import { api, HydrateClient } from "~/trpc/server";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getT();
  return { title: t.planning.meta.title };
}

export default async function CashFlowPage() {
  await requireEnrolledSession();
  // Awaited, because the view reads it with useQuery: streaming it instead can give the browser the
  // data before React hydrates the server's loading state, which then does not match.
  await api.planning.overview.prefetch({ days: 30 });
  return (
    <HydrateClient>
      <CashFlowView />
    </HydrateClient>
  );
}
