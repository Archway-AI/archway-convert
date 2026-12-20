import { NextResponse, type NextRequest } from "next/server";
import { parseEmbeddedMode } from "./chrome";
import { EMBED_QUERY_HEADER } from "./embed-header";

/** Forwards `?embedded=1` to the root layout as a trusted header; presentation only. */
export function proxy(request: NextRequest) {
  const headers = new Headers(request.headers);
  headers.delete(EMBED_QUERY_HEADER);
  if (parseEmbeddedMode({ searchEmbedded: request.nextUrl.searchParams.get("embedded") }))
    headers.set(EMBED_QUERY_HEADER, "1");
  return NextResponse.next({ request: { headers } });
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|icon\\.svg|favicon\\.ico).*)"],
};
