CREATE TABLE "fleet_point_credits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tracking_session_id" uuid NOT NULL,
	"character_id" text NOT NULL,
	"user_id" uuid,
	"status" text DEFAULT 'active' NOT NULL,
	"credited_seconds" integer DEFAULT 0 NOT NULL,
	"points_credited" numeric DEFAULT '0' NOT NULL,
	"credit_ordinal" integer DEFAULT 0 NOT NULL,
	"pending_ordinal" integer,
	"pending_amount" numeric,
	"pending_elapsed_seconds" integer,
	"pending_idempotency_key" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "fleet_point_credits" ADD CONSTRAINT "fleet_point_credits_tracking_session_id_fleet_tracking_sessions_id_fk" FOREIGN KEY ("tracking_session_id") REFERENCES "public"."fleet_tracking_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "fleet_point_credits_session_character_uq" ON "fleet_point_credits" USING btree ("tracking_session_id","character_id");--> statement-breakpoint
CREATE INDEX "fleet_point_credits_status_idx" ON "fleet_point_credits" USING btree ("status");--> statement-breakpoint
CREATE INDEX "fleet_point_credits_user_id_idx" ON "fleet_point_credits" USING btree ("user_id");