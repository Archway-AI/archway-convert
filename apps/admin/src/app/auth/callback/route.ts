import { handleConsoleSignInCallback } from "../../../auth";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return handleConsoleSignInCallback(request);
}
