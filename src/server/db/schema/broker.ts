import {
  boolean,
  index,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

import { id, timestamps } from "./_columns";
import { user } from "./auth";
import { financialAccount } from "./finance";

export const brokerProvider = pgEnum("broker_provider", ["ibkr_flex"]);

/** A read-only link from one investment account to its broker's reporting service. */
export const brokerConnection = pgTable(
  "broker_connection",
  {
    id: id(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .unique("broker_connection_account_uq")
      .references(() => financialAccount.id, { onDelete: "cascade" }),
    provider: brokerProvider("provider").default("ibkr_flex").notNull(),
    /** AES-256-GCM encrypted (src/server/lib/secrets.ts). Never sent to the browser. */
    tokenEncrypted: text("token_encrypted").notNull(),
    queryId: text("query_id").notNull(),
    /** Fetch a report about once a day. */
    autoSync: boolean("auto_sync").default(true).notNull(),
    /** Save a report that leaves nothing to decide without waiting for a review. */
    autoSave: boolean("auto_save").default(false).notNull(),
    /** Set while a sync runs; one that is older than a few minutes lost its process. */
    syncStartedAt: timestamp("sync_started_at", { withTimezone: true }),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    lastError: text("last_error"),
    /** The error needs a new token or another query, so the daily sync waits for that. */
    needsAttention: boolean("needs_attention").default(false).notNull(),
    ...timestamps(),
  },
  (t) => [index("broker_connection_owner_idx").on(t.ownerId)],
);
