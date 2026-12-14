CREATE TABLE "org_team_responsibilities" (
	"company_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"responsibility_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "org_team_responsibilities" ADD CONSTRAINT "org_team_responsibilities_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_team_responsibilities" ADD CONSTRAINT "org_team_responsibilities_team_id_org_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."org_teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_team_responsibilities" ADD CONSTRAINT "org_team_responsibilities_responsibility_id_responsibilities_id_fk" FOREIGN KEY ("responsibility_id") REFERENCES "public"."responsibilities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "org_team_responsibilities_team_responsibility_uq" ON "org_team_responsibilities" USING btree ("team_id","responsibility_id");--> statement-breakpoint
CREATE INDEX "org_team_responsibilities_company_idx" ON "org_team_responsibilities" USING btree ("company_id");
