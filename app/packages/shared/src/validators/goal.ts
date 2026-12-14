import { z } from "zod";
import { GOAL_LEVELS, GOAL_STATUSES } from "../constants.js";
import { objectWithoutDefaults } from "./partial.js";

const createGoalBaseSchema = z.object({
  title: z.string().min(1),
  description: z.string().optional().nullable(),
  level: z.enum(GOAL_LEVELS).optional().default("task"),
  status: z.enum(GOAL_STATUSES).optional().default("planned"),
  parentId: z.string().guid().optional().nullable(),
  ownerAgentId: z.string().guid().optional().nullable(),
  ownerUserId: z.string().trim().min(1).optional().nullable(),
});

function validateSingleGoalOwner(
  value: { ownerAgentId?: string | null; ownerUserId?: string | null },
  ctx: z.RefinementCtx,
) {
  if (value.ownerAgentId != null && value.ownerUserId != null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Goal can only have one accountable owner",
      path: ["ownerUserId"],
    });
  }
}

export const createGoalSchema = createGoalBaseSchema.superRefine(validateSingleGoalOwner);

export type CreateGoal = z.infer<typeof createGoalSchema>;

export const updateGoalSchema = objectWithoutDefaults(createGoalBaseSchema)
  .partial()
  .superRefine(validateSingleGoalOwner);

export type UpdateGoal = z.infer<typeof updateGoalSchema>;
