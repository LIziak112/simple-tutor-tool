import { defaultClientServices } from "@/portals/clients/default-services";

/** Legacy import seam retained for tests and unmigrated portal call sites. */
export const listReviewRuns = defaultClientServices.listReviewRuns;
export const previewReviewRun = defaultClientServices.previewReviewRun;
export const createReviewRun = defaultClientServices.createReviewRun;
export const readReviewRun = defaultClientServices.readReviewRun;
export const cancelReviewRun = defaultClientServices.cancelReviewRun;
