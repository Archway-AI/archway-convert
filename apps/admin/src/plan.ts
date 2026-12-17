import {
  computeProfileDigest,
  parseConvertProfile,
  planProfileDiff,
  type ConvertProfile,
} from "@archwayai/convert-config";
import { sample } from "./sample";
import { gatewayAuthorization } from "./http";

export function review(profile: unknown, baseline: ConvertProfile = sample) {
  return planProfileDiff(baseline, profile);
}

export const DIGEST = /^[a-f0-9]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ipv4Private([a, b]: number[]) {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 168)
  );
}

/** Defense in depth against SSRF: reject loopback, link-local, metadata and private literals. */
function privateHost(hostname: string) {
  const normalized = hostname.replace(/\.+$/, "");
  if (normalized === "localhost" || normalized.endsWith(".localhost")) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(normalized))
    return ipv4Private(normalized.split(".").map(Number));
  if (!normalized.startsWith("[")) return false;
  const ip = normalized.slice(1, -1);
  const mapped = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mapped) {
    const [high, low] = [parseInt(mapped[1]!, 16), parseInt(mapped[2]!, 16)];
    return ipv4Private([high >> 8, high & 255, low >> 8, low & 255]);
  }
  return ip === "::" || ip === "::1" || /^fe[89ab]/.test(ip) || /^f[cd]/.test(ip);
}

function trustedEndpoint(value: string | undefined) {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  const trusted =
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    !privateHost(url.hostname);
  return trusted ? url.href : null;
}

export function applyEndpoint() {
  return trustedEndpoint(process.env.CONVERT_CONFIG_APPLY_URL);
}

/** The configured apps/api tenant and endpoints, or null so every write path fails closed. */
export function configApi() {
  const apply = applyEndpoint();
  const tenantId = process.env.CONVERT_TENANT_ID;
  if (!apply || !tenantId || !UUID.test(tenantId)) return null;
  const exportUrl = trustedEndpoint(
    process.env.CONVERT_CONFIG_EXPORT_URL || apply.replace(/\/apply$/, "/export"),
  );
  return { apply, export: exportUrl, tenantId: tenantId.toLowerCase() };
}

export type ConfigBaseline = {
  readonly version: number;
  readonly digest: string;
  readonly profile: ConvertProfile;
} & (
  | { readonly source: "live"; readonly applyEnabled: true }
  | { readonly source: "sample"; readonly applyEnabled: false; readonly notice?: string }
);

const preview = (notice?: string): ConfigBaseline => ({
  source: "sample",
  version: 1,
  digest: computeProfileDigest(sample),
  profile: sample,
  applyEnabled: false,
  ...(notice ? { notice } : {}),
});

/** The tenant's current profile from GET /v1/config/export, or the sample in preview. */
export async function loadConfigBaseline(authorization: string | null): Promise<ConfigBaseline> {
  const api = configApi();
  if (!api?.export) return preview();
  const token = authorization && gatewayAuthorization(new Headers({ authorization }));
  if (!token)
    return preview("Sign in through the Archway Console gateway to load the live profile.");
  try {
    const response = await fetch(`${api.export}?tenantId=${api.tenantId}`, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: { authorization: token, accept: "application/json" },
    });
    if (!response.ok) throw new Error();
    const { version, digest, profile } = await response.json();
    const parsed = parseConvertProfile(profile);
    if (Number.isSafeInteger(version) && version >= 0 && DIGEST.test(digest) && parsed.ok)
      return { source: "live", version, digest, profile: parsed.value, applyEnabled: true };
  } catch {
    // Fall through to the read-only preview.
  }
  return preview("The live profile is unavailable. Showing the sample profile.");
}
