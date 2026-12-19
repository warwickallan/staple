-- paperclip:migration-compat online_compatible: adds new phone_devices and phone_request_replays tables without modifying existing tables
CREATE TABLE "phone_devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"approval_id" uuid,
	"device_name" text NOT NULL,
	"public_key" text NOT NULL,
	"public_key_fingerprint" text NOT NULL,
	"decide_key" text NOT NULL,
	"decide_key_fingerprint" text NOT NULL,
	"paired_by_user_id" text,
	"revoked_at" timestamp with time zone,
	"revoked_by_user_id" text,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "phone_request_replays" (
	"replay_key" text PRIMARY KEY NOT NULL,
	"device_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "phone_devices" ADD CONSTRAINT "phone_devices_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "phone_devices" ADD CONSTRAINT "phone_devices_approval_id_approvals_id_fk" FOREIGN KEY ("approval_id") REFERENCES "public"."approvals"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "phone_request_replays" ADD CONSTRAINT "phone_request_replays_device_id_phone_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."phone_devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "phone_devices_company_idx" ON "phone_devices" USING btree ("company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "phone_devices_approval_uq" ON "phone_devices" USING btree ("approval_id");--> statement-breakpoint
CREATE INDEX "phone_request_replays_expires_at_idx" ON "phone_request_replays" USING btree ("expires_at");
