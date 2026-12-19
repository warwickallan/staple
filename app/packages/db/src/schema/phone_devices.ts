import { index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { approvals } from "./approvals.js";
import { companies } from "./companies.js";

export const phoneDevices = pgTable(
  "phone_devices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    approvalId: uuid("approval_id").references(() => approvals.id, { onDelete: "set null" }),
    deviceName: text("device_name").notNull(),
    publicKey: text("public_key").notNull(),
    publicKeyFingerprint: text("public_key_fingerprint").notNull(),
    decideKey: text("decide_key").notNull(),
    decideKeyFingerprint: text("decide_key_fingerprint").notNull(),
    pairedByUserId: text("paired_by_user_id"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedByUserId: text("revoked_by_user_id"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyIdx: index("phone_devices_company_idx").on(table.companyId),
    approvalUq: uniqueIndex("phone_devices_approval_uq").on(table.approvalId),
  }),
);

export const phoneRequestReplays = pgTable(
  "phone_request_replays",
  {
    replayKey: text("replay_key").primaryKey(),
    deviceId: uuid("device_id").notNull().references(() => phoneDevices.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    expiresAtIdx: index("phone_request_replays_expires_at_idx").on(table.expiresAt),
  }),
);
