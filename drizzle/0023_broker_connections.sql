CREATE TYPE "public"."broker_provider" AS ENUM('ibkr_flex');--> statement-breakpoint
CREATE TABLE "broker_connection" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" text NOT NULL,
	"account_id" uuid NOT NULL,
	"provider" "broker_provider" DEFAULT 'ibkr_flex' NOT NULL,
	"token_encrypted" text NOT NULL,
	"query_id" text NOT NULL,
	"auto_sync" boolean DEFAULT true NOT NULL,
	"auto_save" boolean DEFAULT false NOT NULL,
	"sync_started_at" timestamp with time zone,
	"last_attempt_at" timestamp with time zone,
	"last_synced_at" timestamp with time zone,
	"last_error" text,
	"needs_attention" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "broker_connection_account_uq" UNIQUE("account_id")
);
--> statement-breakpoint
ALTER TABLE "document" ADD COLUMN "broker_connection_id" uuid;--> statement-breakpoint
ALTER TABLE "broker_connection" ADD CONSTRAINT "broker_connection_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "broker_connection" ADD CONSTRAINT "broker_connection_account_id_financial_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."financial_account"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "broker_connection_owner_idx" ON "broker_connection" USING btree ("owner_id");--> statement-breakpoint
ALTER TABLE "document" ADD CONSTRAINT "document_broker_connection_id_broker_connection_id_fk" FOREIGN KEY ("broker_connection_id") REFERENCES "public"."broker_connection"("id") ON DELETE set null ON UPDATE no action;