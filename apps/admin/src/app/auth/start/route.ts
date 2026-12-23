import { handleConsoleSignInStart } from "../../../auth";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return handleConsoleSignInStart(request);
}
