-- paperclip:migration-compat online_compatible: adds nullable owner_user_id text column to goals without lock hazard
ALTER TABLE "goals" ADD COLUMN "owner_user_id" text;
