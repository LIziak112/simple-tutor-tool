import { z } from "zod";
import { teacherMarkSchema } from "./attempt.ts";
import { selfReviewRecordSchema } from "./self-review.ts";

export const releasedKernelReviewSchema = z.record(z.string(), z.object({
  teacherMark: teacherMarkSchema.nullable(),
  teacherComment: z.string().nullable(),
  selfReview: selfReviewRecordSchema.nullable(),
  selfReviewAllowed: z.boolean(),
}).strict());
