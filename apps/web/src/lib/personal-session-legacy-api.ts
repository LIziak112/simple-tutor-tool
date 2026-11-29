import { defaultClientServices } from "@/portals/clients/default-services";

/** Legacy import seam retained for tests and unmigrated portal call sites. */
export const registerPersonalApi = defaultClientServices.registerPersonalApi;
export const loginPersonalApi = defaultClientServices.loginPersonalApi;
export const checkPersonalSessionApi = defaultClientServices.checkPersonalSessionApi;
export const logoutPersonalApi = defaultClientServices.logoutPersonalApi;
