import {
  learningEventBatchDataSchema,
  learningEventSchema,
} from "@tutor/contract";
import { z } from "zod";

export { learningEventBatchDataSchema };

export const storedOutboxEntrySchema = z
  .object({
    events: z.array(learningEventSchema),
    viewId: z.string(),
    eventIds: z.array(z.string()),
  })
  .refine((entry) => entry.events.length === entry.eventIds.length);
