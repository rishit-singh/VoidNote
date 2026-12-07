import { requirePrincipal } from "@/auth/server";
import { apiResponse } from "@/server/api";
import session from "@/server/session";

export const dynamic = "force-dynamic";

export function GET() {
  return apiResponse(async () => {
    return session.read({ principal: await requirePrincipal() });
  });
}
