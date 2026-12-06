import type { ApiServices } from "@/features/runtime/ports/api-services";

export interface ClientServices extends ApiServices {
  filenameFromDisposition(res: Response, fallback: string): string;
}
