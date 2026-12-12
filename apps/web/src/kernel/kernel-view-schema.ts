import {
  KERNEL_ID_PATTERN,
  type ProjectedView,
  type RunId,
} from "@learning-kernel/core";
import type { PublicRunSpec, RunBootstrapData } from "@ownclass/web-sdk";
import type { ReactNode } from "react";
import { z } from "zod";

export function isProjectedViewPayload(raw: unknown): raw is ProjectedView {
  if (typeof raw !== "object" || raw === null) return false;
  const runId = Reflect.get(raw, "runId");
  return (
    typeof runId === "string" &&
    KERNEL_ID_PATTERN.test(runId) &&
    typeof Reflect.get(raw, "runCompleted") === "boolean" &&
    typeof Reflect.get(raw, "deadlinePassed") === "boolean" &&
    typeof Reflect.get(raw, "policyRevision") === "number" &&
    typeof Reflect.get(raw, "deadlineRevision") === "number"
  );
}

export const projectedViewPayloadSchema = z.custom<ProjectedView>(
  isProjectedViewPayload,
);

export interface KernelWorkspaceFrameContext {
  readonly runId: RunId;
  readonly spec: PublicRunSpec;
  readonly publicItems: ReadonlyMap<
    string,
    RunBootstrapData["publicItems"][number]
  >;
  readonly children: ReactNode;
}
