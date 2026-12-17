CREATE TABLE "max_updates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"dedupe_key" text,
	"update_type" text NOT NULL,
	"chat_id" text NOT NULL,
	"chat_type" text,
	"chat_title" text,
	"sender_name" text,
	"sender_id" text,
	"message_id" text,
	"text" text,
	"kind" text NOT NULL,
	"status" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "max_updates_connectionId_dedupeKey_unique" UNIQUE("connection_id","dedupe_key")
);
--> statement-breakpoint
-- The new check allows all the old one did: a version running beside this one writes none of the new tables or the
-- new column, and the previous version never writes 'max_root_ca'.
-- deploy-safe: the check is widened, never narrowed
ALTER TABLE "instance_secrets" DROP CONSTRAINT "instance_secrets_name";--> statement-breakpoint
ALTER TABLE "connector_connections" ADD COLUMN "account_name" text;--> statement-breakpoint
ALTER TABLE "connector_connections" ADD COLUMN "account_avatar_url" text;--> statement-breakpoint
ALTER TABLE "connector_connections" ADD COLUMN "poll_cursor" text;--> statement-breakpoint
ALTER TABLE "max_updates" ADD CONSTRAINT "max_updates_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "max_updates" ADD CONSTRAINT "max_updates_connection_id_connector_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connector_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "max_updates_connection_id_chat_id_received_at_index" ON "max_updates" USING btree ("connection_id","chat_id","received_at");--> statement-breakpoint
CREATE INDEX "max_updates_received_at_index" ON "max_updates" USING btree ("received_at");--> statement-breakpoint
ALTER TABLE "instance_secrets" ADD CONSTRAINT "instance_secrets_name" CHECK ("instance_secrets"."name" in ('typesafe', 'giphy', 'speech', 'github_app', 'max_root_ca'));