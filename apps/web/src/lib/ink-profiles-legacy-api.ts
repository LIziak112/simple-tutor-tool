import { defaultClientServices } from "@/portals/clients/default-services";

/** Legacy import seam retained for tests and unmigrated portal call sites. */
export const fetchInkProfiles = defaultClientServices.fetchInkProfiles;
export const saveInkProfileApi = defaultClientServices.saveInkProfileApi;
export const deleteInkProfileApi = defaultClientServices.deleteInkProfileApi;
