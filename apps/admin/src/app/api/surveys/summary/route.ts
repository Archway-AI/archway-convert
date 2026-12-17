import { proxyRead } from "../../../../live-data";

export function GET(request: Request) {
  return proxyRead("surveys/summary", request);
}
