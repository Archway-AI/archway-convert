import { handleConsoleSignOut } from "../../../auth";

export const dynamic = "force-dynamic";

export function POST(request: Request) {
  return handleConsoleSignOut(request);
}
