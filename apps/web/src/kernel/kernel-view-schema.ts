import {
  KERNEL_ID_PATTERN,
  type ProjectedView,
  type RunId,
} from "@learning-kernel/core";
import type { PublicRunSpec, RunBootstrapData } from "@ownclass/web-sdk";
import type { ReactNode } from "react";
import { z } from "zod";

export function isProjectedViewPayload(raw: unknown): raw is ProjectedView {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  const runId = rec["runId"];
  return (
    typeof runId === "string" &&
    KERNEL_ID_PATTERN.test(runId) &&
    typeof rec["runCompleted"] === "boolean" &&
    typeof rec["deadlinePassed"] === "boolean" &&
    typeof rec["policyRevision"] === "number" &&
    typeof rec["deadlineRevision"] === "number"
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
