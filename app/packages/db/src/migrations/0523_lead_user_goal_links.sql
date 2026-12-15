-- paperclip:migration-compat online_compatible: adds nullable projects.lead_user_id and responsibility_links.goal_id (FK, partial unique + plain index on an empty column), and re-adds the single-target check with goal_id; existing rows keep exactly one target
ALTER TABLE "responsibility_links" DROP CONSTRAINT "responsibility_links_single_target_check";--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "lead_user_id" text;--> statement-breakpoint
ALTER TABLE "responsibility_links" ADD COLUMN "goal_id" uuid;--> statement-breakpoint
ALTER TABLE "responsibility_links" ADD CONSTRAINT "responsibility_links_goal_id_goals_id_fk" FOREIGN KEY ("goal_id") REFERENCES "public"."goals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "responsibility_links_responsibility_goal_uq" ON "responsibility_links" USING btree ("responsibility_id","goal_id") WHERE "responsibility_links"."goal_id" is not null;--> statement-breakpoint
CREATE INDEX "responsibility_links_goal_idx" ON "responsibility_links" USING btree ("goal_id");--> statement-breakpoint
ALTER TABLE "responsibility_links" ADD CONSTRAINT "responsibility_links_single_target_check" CHECK (("responsibility_links"."project_id" is not null)::int + ("responsibility_links"."issue_id" is not null)::int + ("responsibility_links"."routine_id" is not null)::int + ("responsibility_links"."skill_id" is not null)::int + ("responsibility_links"."goal_id" is not null)::int = 1);
