-- paperclip:migration-compat online_compatible: adds a nullable column and backfills it from the responsibility's current owner; the previous release never reads or writes the column, so it keeps working against the new schema.
ALTER TABLE "org_team_responsibilities" ADD COLUMN "linked_by_user_id" text;--> statement-breakpoint
UPDATE org_team_responsibilities otr SET linked_by_user_id = r.owner_user_id FROM responsibilities r WHERE r.id = otr.responsibility_id AND otr.linked_by_user_id IS NULL;
