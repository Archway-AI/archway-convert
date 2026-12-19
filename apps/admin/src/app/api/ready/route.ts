export function GET() {
  return Response.json(
    { status: "ready" },
    { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
  );
}
