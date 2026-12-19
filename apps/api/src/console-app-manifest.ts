import { isIP } from "node:net";
import { scanForSecretsOrPii } from "@archwayai/convert-config";
import { isBlockedAddress } from "@archwayai/convert-host/sinks";

export const CONSOLE_APP_SCHEMA_ID = "archway.console-app.v1" as const;

export const APP_SLUG_RE = /^[a-z][a-z0-9_-]{1,63}$/;
const CONFIG_SCHEMA_RE = /^archway\.[a-z][a-z0-9_-]{1,47}\.config\.v[1-9]\d*$/;
const ROUTE_PATH_RE = /^\/[A-Za-z0-9._~/-]{0,127}$/;
const DEEP_LINK_KEY_RE = /^[a-z][a-z0-9_-]{0,47}$/;
const DEEP_LINK_STATIC_SEG_RE = /^[A-Za-z0-9._~-]{1,64}$/;
const DEEP_LINK_PARAM_SEG_RE = /^\{([A-Za-z][A-Za-z0-9_]{0,31})\}$/;
const DEEP_LINK_PARAM_VAL_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const LOCAL_ROLE_RE = /^[a-z][a-z0-9_:-]{0,63}$/;
const STRICT_ASCII_URL_RE = /^[\x21-\x7e]+$/;
const STRICT_HTTPS_AUTHORITY_RE = /^https:\/\/[^/:@]+(?:\/|$)/;
const STRICT_LOOPBACK_HTTP_RE =
  /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})(?:\/|$)/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
] as const;

const RESERVED_PROTO_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
]);

export const CONSOLE_APP_CATEGORIES = [
  "commerce",
  "growth",
  "data",
  "support",
  "content",
  "analytics",
  "platform",
] as const;
export type ConsoleAppCategory = (typeof CONSOLE_APP_CATEGORIES)[number];

export const CONSOLE_STORE_SCOPES = ["required", "optional", "none"] as const;
export type ConsoleStoreScope = (typeof CONSOLE_STORE_SCOPES)[number];

export const CONSOLE_ACTOR_KINDS = ["person", "agent"] as const;
export type ConsoleActorKind = (typeof CONSOLE_ACTOR_KINDS)[number];

export const CONSOLE_ORG_ROLES = ["owner", "admin", "member", "viewer"] as const;
export type ConsoleOrgRole = (typeof CONSOLE_ORG_ROLES)[number];

export type ConsoleAppTier = 1 | 2 | 3;

export interface ConsoleAppSurfaces {
  readonly studioUrl: string;
  readonly apiBaseUrl: string;
  readonly healthPath: string;
  readonly readyPath: string;
  readonly configBasePath?: string | undefined;
  readonly mcpPath?: string | undefined;
}

export interface ConsoleAppAuthContract {
  readonly mode: "oidc_jwt_v1";
  readonly actorKinds: readonly ConsoleActorKind[];
  readonly allowedRoles: readonly ConsoleOrgRole[];
  readonly roleMap?: Readonly<Partial<Record<ConsoleOrgRole, string>>> | undefined;
}

export interface ConsoleAppConfigContract {
  readonly schema: string;
  readonly supportsPlanHash: boolean;
  readonly supportsDryRun: boolean;
}

export interface ConsoleAppManifest {
  readonly schema: typeof CONSOLE_APP_SCHEMA_ID;
  readonly appSlug: string;
  readonly displayName: string;
  readonly category: ConsoleAppCategory;
  readonly tier: ConsoleAppTier;
  readonly launcherOrder?: number | undefined;
  readonly storeScope: ConsoleStoreScope;
  readonly surfaces: ConsoleAppSurfaces;
  readonly auth: ConsoleAppAuthContract;
  readonly config?: ConsoleAppConfigContract | undefined;
  readonly deepLinks?: Readonly<Record<string, string>> | undefined;
  readonly pairedApps?: readonly string[] | undefined;
}

export interface ConsoleAppValidationIssue {
  readonly path: string;
  readonly message: string;
}

export type ConsoleAppValidationResult =
  | { readonly ok: true; readonly manifest: ConsoleAppManifest }
  | { readonly ok: false; readonly issues: readonly ConsoleAppValidationIssue[] };

export interface ValidateManifestOptions {
  readonly allowLoopbackHttp?: boolean | undefined;
}

const CATEGORY_SET = new Set<string>(CONSOLE_APP_CATEGORIES);
const STORE_SCOPE_SET = new Set<string>(CONSOLE_STORE_SCOPES);
const ACTOR_KIND_SET = new Set<string>(CONSOLE_ACTOR_KINDS);
const ORG_ROLE_SET = new Set<string>(CONSOLE_ORG_ROLES);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasWhatwgDotSegment(rawUrl: string): boolean {
  const schemeIdx = rawUrl.indexOf("://");
  if (schemeIdx === -1) return true;
  const pathStart = rawUrl.indexOf("/", schemeIdx + 3);
  if (pathStart === -1) return false;
  return rawUrl
    .slice(pathStart)
    .split("/")
    .some((seg) => {
      const lower = seg.toLowerCase();
      return (
        lower === "." ||
        lower === ".." ||
        lower === "%2e" ||
        lower === ".%2e" ||
        lower === "%2e." ||
        lower === "%2e%2e"
      );
    });
}

function parseStrictCanonicalHttpsUrl(
  rawUrl: string,
  options: { readonly maxLength?: number; readonly allowLoopbackHttp?: boolean } = {},
): URL | null {
  const maxLength = options.maxLength ?? 512;
  const allowLoopbackHttp = options.allowLoopbackHttp === true;
  if (
    typeof rawUrl !== "string" ||
    !rawUrl ||
    rawUrl.length > maxLength ||
    !STRICT_ASCII_URL_RE.test(rawUrl) ||
    rawUrl.includes("\\") ||
    rawUrl.includes("?") ||
    rawUrl.includes("#") ||
    hasWhatwgDotSegment(rawUrl)
  ) {
    return null;
  }

  const isHttps = STRICT_HTTPS_AUTHORITY_RE.test(rawUrl);
  const loopbackMatch = allowLoopbackHttp ? STRICT_LOOPBACK_HTTP_RE.exec(rawUrl) : null;
  if (!isHttps && !loopbackMatch) return null;
  if (loopbackMatch) {
    const portNum = Number(loopbackMatch[1]);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65_535) return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.pathname.includes("//")) return null;
  const canonical = rawUrl.endsWith("/") || parsed.pathname !== "/" ? parsed.href : parsed.origin;
  if (rawUrl !== canonical) return null;

  if (isHttps) {
    if (parsed.protocol !== "https:" || parsed.port !== "") return null;
    const bareHost = parsed.hostname.replace(/^\[|\]$/g, "");
    if (
      !bareHost ||
      bareHost.startsWith(".") ||
      bareHost.endsWith(".") ||
      bareHost.includes("..")
    ) {
      return null;
    }
    if (bareHost === "localhost" || BLOCKED_HOST_SUFFIXES.some((s) => bareHost.endsWith(s))) {
      return null;
    }
    if (isIP(bareHost) !== 0) {
      return isBlockedAddress(bareHost) ? null : parsed;
    }
    const labels = bareHost.split(".");
    if (labels.length < 2) return null;
    for (const label of labels) {
      if (label.startsWith("xn--") || !DNS_LABEL_RE.test(label)) return null;
    }
    return parsed;
  }
  if (parsed.protocol !== "http:" || parsed.port === "") return null;
  return parsed;
}

function rejectExtraKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
  issues: ConsoleAppValidationIssue[],
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      issues.push({
        path: prefix ? `${prefix}.${key}` : key,
        message: `Unexpected field "${key}".`,
      });
    }
  }
}

function validateDeepLinkTemplate(
  value: unknown,
  path: string,
  issues: ConsoleAppValidationIssue[],
): string | null {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 160 ||
    !value.startsWith("/") ||
    value.includes("//") ||
    value.includes("?") ||
    value.includes("#") ||
    value.includes("\\") ||
    value.includes("%") ||
    hasControlChar(value) ||
    (value.length > 1 && value.endsWith("/"))
  ) {
    issues.push({
      path,
      message:
        "Deep link template must be a clean root-relative path with optional {param} segments (e.g. /experiments/{id}).",
    });
    return null;
  }
  if (value === "/") return value;
  const segments = value.slice(1).split("/");
  const seenParams = new Set<string>();
  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      issues.push({ path, message: "Deep link template cannot contain dot-segments." });
      return null;
    }
    const paramMatch = DEEP_LINK_PARAM_SEG_RE.exec(seg);
    if (paramMatch) {
      const paramName = paramMatch[1]!;
      if (RESERVED_PROTO_KEYS.has(paramName)) {
        issues.push({ path, message: `Reserved deep link parameter name "{${paramName}}".` });
        return null;
      }
      if (seenParams.has(paramName)) {
        issues.push({ path, message: `Duplicate deep link parameter "{${paramName}}".` });
        return null;
      }
      seenParams.add(paramName);
      continue;
    }
    if (!DEEP_LINK_STATIC_SEG_RE.test(seg)) {
      issues.push({ path, message: `Invalid deep link path segment "${seg}".` });
      return null;
    }
  }
  return value;
}

function validateRoutePath(
  value: unknown,
  path: string,
  issues: ConsoleAppValidationIssue[],
): string {
  if (
    typeof value !== "string" ||
    !ROUTE_PATH_RE.test(value) ||
    value.includes("//") ||
    (value.length > 1 && value.endsWith("/")) ||
    value.split("/").some((s) => s === "." || s === "..")
  ) {
    issues.push({
      path,
      message: "Must be a clean root-relative URL path without trailing slash (e.g. /ready).",
    });
    return "";
  }
  return value;
}

function normalizeEndpoint(
  value: unknown,
  path: string,
  allowLoopbackHttp: boolean,
  issues: ConsoleAppValidationIssue[],
): string {
  if (typeof value !== "string") {
    issues.push({ path, message: "Must be a canonical HTTPS URL string." });
    return "";
  }
  const parsed = parseStrictCanonicalHttpsUrl(value, { maxLength: 512, allowLoopbackHttp });
  if (!parsed) {
    issues.push({
      path,
      message:
        "Must be a canonical public HTTPS URL without query, fragment, userinfo, or dot-segments.",
    });
    return "";
  }
  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  return trimmedPath ? `${parsed.origin}${trimmedPath}` : parsed.origin;
}

/**
 * Validates a static `archway.console-app.v1` app descriptor fail-closed with zero unknown fields,
 * zero store-runtime metadata leakage, and zero embedded secrets or PII.
 */
export function validateConsoleAppManifest(
  input: unknown,
  options: ValidateManifestOptions = {},
): ConsoleAppValidationResult {
  const issues: ConsoleAppValidationIssue[] = [];
  if (!isPlainRecord(input)) {
    return { ok: false, issues: [{ path: "", message: "Manifest must be a JSON object." }] };
  }
  const allowLoopbackHttp = options.allowLoopbackHttp === true;
  rejectExtraKeys(
    input,
    new Set([
      "schema",
      "appSlug",
      "displayName",
      "category",
      "tier",
      "launcherOrder",
      "storeScope",
      "surfaces",
      "auth",
      "config",
      "deepLinks",
      "pairedApps",
    ]),
    "",
    issues,
  );

  if (input["schema"] !== CONSOLE_APP_SCHEMA_ID) {
    issues.push({ path: "schema", message: `schema must equal "${CONSOLE_APP_SCHEMA_ID}".` });
  }

  const appSlug = typeof input["appSlug"] === "string" ? input["appSlug"] : "";
  if (!APP_SLUG_RE.test(appSlug)) {
    issues.push({ path: "appSlug", message: "appSlug must match /^[a-z][a-z0-9_-]{1,63}$/." });
  }

  const rawDisplayName =
    typeof input["displayName"] === "string" ? input["displayName"].trim() : "";
  if (rawDisplayName.length < 1 || rawDisplayName.length > 80 || hasControlChar(rawDisplayName)) {
    issues.push({
      path: "displayName",
      message: "displayName must be 1 to 80 printable characters.",
    });
  }

  const category = typeof input["category"] === "string" ? input["category"] : "";
  if (!CATEGORY_SET.has(category)) {
    issues.push({
      path: "category",
      message: `category must be one of: ${CONSOLE_APP_CATEGORIES.join(", ")}.`,
    });
  }

  const tier = input["tier"];
  if (tier !== 1 && tier !== 2 && tier !== 3) {
    issues.push({ path: "tier", message: "tier must be 1, 2, or 3." });
  }

  let launcherOrder: number | undefined;
  if (input["launcherOrder"] !== undefined) {
    const rawOrder = input["launcherOrder"];
    if (
      typeof rawOrder !== "number" ||
      !Number.isSafeInteger(rawOrder) ||
      rawOrder < 0 ||
      rawOrder > 999
    ) {
      issues.push({
        path: "launcherOrder",
        message: "launcherOrder must be an integer between 0 and 999.",
      });
    } else {
      launcherOrder = rawOrder === 0 ? 0 : rawOrder;
    }
  }

  const storeScope = typeof input["storeScope"] === "string" ? input["storeScope"] : "";
  if (!STORE_SCOPE_SET.has(storeScope)) {
    issues.push({
      path: "storeScope",
      message: `storeScope must be one of: ${CONSOLE_STORE_SCOPES.join(", ")}.`,
    });
  }

  let surfaces: ConsoleAppSurfaces | undefined;
  const rawSurfaces = input["surfaces"];
  if (!isPlainRecord(rawSurfaces)) {
    issues.push({ path: "surfaces", message: "surfaces must be an object." });
  } else {
    rejectExtraKeys(
      rawSurfaces,
      new Set(["studioUrl", "apiBaseUrl", "healthPath", "readyPath", "configBasePath", "mcpPath"]),
      "surfaces",
      issues,
    );
    const studioUrl = normalizeEndpoint(
      rawSurfaces["studioUrl"],
      "surfaces.studioUrl",
      allowLoopbackHttp,
      issues,
    );
    const apiBaseUrl = normalizeEndpoint(
      rawSurfaces["apiBaseUrl"],
      "surfaces.apiBaseUrl",
      allowLoopbackHttp,
      issues,
    );
    const healthPath = validateRoutePath(rawSurfaces["healthPath"], "surfaces.healthPath", issues);
    const readyPath = validateRoutePath(rawSurfaces["readyPath"], "surfaces.readyPath", issues);
    const configBasePath =
      rawSurfaces["configBasePath"] !== undefined
        ? validateRoutePath(rawSurfaces["configBasePath"], "surfaces.configBasePath", issues)
        : undefined;
    const mcpPath =
      rawSurfaces["mcpPath"] !== undefined
        ? validateRoutePath(rawSurfaces["mcpPath"], "surfaces.mcpPath", issues)
        : undefined;
    surfaces = Object.freeze({
      studioUrl,
      apiBaseUrl,
      healthPath,
      readyPath,
      ...(configBasePath !== undefined ? { configBasePath } : {}),
      ...(mcpPath !== undefined ? { mcpPath } : {}),
    });
  }

  let auth: ConsoleAppAuthContract | undefined;
  const rawAuth = input["auth"];
  if (!isPlainRecord(rawAuth)) {
    issues.push({ path: "auth", message: "auth must be an object." });
  } else {
    rejectExtraKeys(
      rawAuth,
      new Set(["mode", "actorKinds", "allowedRoles", "roleMap"]),
      "auth",
      issues,
    );
    if (rawAuth["mode"] !== "oidc_jwt_v1") {
      issues.push({ path: "auth.mode", message: 'auth.mode must equal "oidc_jwt_v1".' });
    }
    const actorKinds: ConsoleActorKind[] = [];
    if (!Array.isArray(rawAuth["actorKinds"]) || rawAuth["actorKinds"].length === 0) {
      issues.push({
        path: "auth.actorKinds",
        message: "auth.actorKinds must be a non-empty array.",
      });
    } else {
      const seen = new Set<string>();
      for (let i = 0; i < rawAuth["actorKinds"].length; i += 1) {
        const entry = rawAuth["actorKinds"][i];
        if (typeof entry !== "string" || !ACTOR_KIND_SET.has(entry)) {
          issues.push({
            path: `auth.actorKinds[${i}]`,
            message: 'actorKind must be "person" or "agent".',
          });
        } else if (!seen.has(entry)) {
          seen.add(entry);
          actorKinds.push(entry as ConsoleActorKind);
        }
      }
    }

    const allowedRoles: ConsoleOrgRole[] = [];
    if (!Array.isArray(rawAuth["allowedRoles"]) || rawAuth["allowedRoles"].length === 0) {
      issues.push({
        path: "auth.allowedRoles",
        message: "auth.allowedRoles must be a non-empty array.",
      });
    } else {
      const seen = new Set<string>();
      for (let i = 0; i < rawAuth["allowedRoles"].length; i += 1) {
        const entry = rawAuth["allowedRoles"][i];
        if (typeof entry !== "string" || !ORG_ROLE_SET.has(entry)) {
          issues.push({
            path: `auth.allowedRoles[${i}]`,
            message: `allowedRole must be one of: ${CONSOLE_ORG_ROLES.join(", ")}.`,
          });
        } else if (!seen.has(entry)) {
          seen.add(entry);
          allowedRoles.push(entry as ConsoleOrgRole);
        }
      }
    }

    let roleMap: Partial<Record<ConsoleOrgRole, string>> | undefined;
    if (rawAuth["roleMap"] !== undefined) {
      if (!isPlainRecord(rawAuth["roleMap"])) {
        issues.push({ path: "auth.roleMap", message: "auth.roleMap must be an object." });
      } else {
        roleMap = {};
        const allowedSet = new Set<string>(allowedRoles);
        for (const [k, v] of Object.entries(rawAuth["roleMap"])) {
          if (!ORG_ROLE_SET.has(k)) {
            issues.push({ path: `auth.roleMap.${k}`, message: `Unknown Console role "${k}".` });
            continue;
          }
          if (!allowedSet.has(k)) {
            issues.push({
              path: `auth.roleMap.${k}`,
              message: `Role "${k}" in roleMap is not listed in auth.allowedRoles.`,
            });
            continue;
          }
          if (typeof v !== "string" || !LOCAL_ROLE_RE.test(v)) {
            issues.push({
              path: `auth.roleMap.${k}`,
              message: "Mapped local role must match /^[a-z][a-z0-9_:-]{0,63}$/.",
            });
            continue;
          }
          roleMap[k as ConsoleOrgRole] = v;
        }
        for (const role of allowedRoles) {
          if (!Object.prototype.hasOwnProperty.call(roleMap, role)) {
            issues.push({
              path: `auth.roleMap.${role}`,
              message: `Missing roleMap entry for allowed role "${role}".`,
            });
          }
        }
      }
    }

    auth = Object.freeze({
      mode: "oidc_jwt_v1" as const,
      actorKinds: Object.freeze(actorKinds),
      allowedRoles: Object.freeze(allowedRoles),
      ...(roleMap !== undefined ? { roleMap: Object.freeze(roleMap) } : {}),
    });
  }

  let config: ConsoleAppConfigContract | undefined;
  if (input["config"] !== undefined) {
    const rawConfig = input["config"];
    if (!isPlainRecord(rawConfig)) {
      issues.push({ path: "config", message: "config must be an object." });
    } else {
      rejectExtraKeys(
        rawConfig,
        new Set(["schema", "supportsPlanHash", "supportsDryRun"]),
        "config",
        issues,
      );
      const schema = typeof rawConfig["schema"] === "string" ? rawConfig["schema"] : "";
      if (!CONFIG_SCHEMA_RE.test(schema)) {
        issues.push({
          path: "config.schema",
          message: "config.schema must match archway.<app>.config.v<N>.",
        });
      }
      if (typeof rawConfig["supportsPlanHash"] !== "boolean") {
        issues.push({
          path: "config.supportsPlanHash",
          message: "supportsPlanHash must be boolean.",
        });
      }
      if (typeof rawConfig["supportsDryRun"] !== "boolean") {
        issues.push({ path: "config.supportsDryRun", message: "supportsDryRun must be boolean." });
      }
      if (surfaces && !surfaces.configBasePath) {
        issues.push({
          path: "surfaces.configBasePath",
          message: "surfaces.configBasePath is required when config is declared.",
        });
      }
      config = Object.freeze({
        schema,
        supportsPlanHash: rawConfig["supportsPlanHash"] === true,
        supportsDryRun: rawConfig["supportsDryRun"] === true,
      });
    }
  } else {
    if (tier === 2) {
      issues.push({
        path: "config",
        message: "config contract is required for tier 2 manifests.",
      });
    }
    if (surfaces?.configBasePath !== undefined) {
      issues.push({
        path: "config",
        message: "config contract is required when surfaces.configBasePath is declared.",
      });
    }
  }

  let deepLinks: Readonly<Record<string, string>> | undefined;
  if (input["deepLinks"] !== undefined) {
    const rawLinks = input["deepLinks"];
    if (!isPlainRecord(rawLinks)) {
      issues.push({ path: "deepLinks", message: "deepLinks must be an object." });
    } else {
      const entries = Object.entries(rawLinks);
      if (entries.length > 32) {
        issues.push({ path: "deepLinks", message: "deepLinks cannot exceed 32 entries." });
      } else {
        const out: Record<string, string> = {};
        for (const [k, v] of entries) {
          if (!DEEP_LINK_KEY_RE.test(k) || RESERVED_PROTO_KEYS.has(k)) {
            issues.push({
              path: `deepLinks.${k}`,
              message: "Deep link key must match /^[a-z][a-z0-9_-]{0,47}$/ and cannot be reserved.",
            });
            continue;
          }
          const validatedTemplate = validateDeepLinkTemplate(v, `deepLinks.${k}`, issues);
          if (validatedTemplate !== null) {
            out[k] = validatedTemplate;
          }
        }
        deepLinks = Object.freeze(out);
      }
    }
  }

  let pairedApps: readonly string[] | undefined;
  if (input["pairedApps"] !== undefined) {
    if (!Array.isArray(input["pairedApps"]) || input["pairedApps"].length > 16) {
      issues.push({
        path: "pairedApps",
        message: "pairedApps must be an array of up to 16 slugs.",
      });
    } else {
      const seen = new Set<string>();
      const out: string[] = [];
      for (let i = 0; i < input["pairedApps"].length; i += 1) {
        const entry = input["pairedApps"][i];
        if (typeof entry !== "string" || !APP_SLUG_RE.test(entry)) {
          issues.push({ path: `pairedApps[${i}]`, message: "Invalid paired app slug." });
        } else if (entry === appSlug) {
          issues.push({
            path: `pairedApps[${i}]`,
            message: "An app cannot list itself in pairedApps.",
          });
        } else if (!seen.has(entry)) {
          seen.add(entry);
          out.push(entry);
        }
      }
      pairedApps = Object.freeze(out);
    }
  }

  if (scanForSecretsOrPii(input).length > 0) {
    issues.push({
      path: "",
      message: "Manifest must not contain secrets, tokens, or personal data.",
    });
  }

  if (issues.length > 0 || !surfaces || !auth) {
    return { ok: false, issues: Object.freeze(issues) };
  }

  return {
    ok: true,
    manifest: Object.freeze({
      schema: CONSOLE_APP_SCHEMA_ID,
      appSlug,
      displayName: rawDisplayName,
      category: category as ConsoleAppCategory,
      tier: tier as ConsoleAppTier,
      ...(launcherOrder !== undefined ? { launcherOrder } : {}),
      storeScope: storeScope as ConsoleStoreScope,
      surfaces,
      auth,
      ...(config !== undefined ? { config } : {}),
      ...(deepLinks !== undefined ? { deepLinks } : {}),
      ...(pairedApps !== undefined ? { pairedApps } : {}),
    }),
  };
}

/**
 * Resolves a declared manifest `deepLinks` entry into a canonical, traversal-safe Studio URL.
 */
export function resolveAppDeepLink(
  manifest: ConsoleAppManifest,
  linkKey: string,
  params: Readonly<Record<string, string>> = {},
  options: ValidateManifestOptions = {},
): string {
  if (!isPlainRecord(manifest)) throw new Error("Manifest must be a plain object.");
  if (!isPlainRecord(params)) throw new Error("Deep link params must be a plain object.");
  const slug = typeof manifest.appSlug === "string" ? manifest.appSlug : "unknown";
  const links = manifest.deepLinks;
  if (
    typeof linkKey !== "string" ||
    !DEEP_LINK_KEY_RE.test(linkKey) ||
    RESERVED_PROTO_KEYS.has(linkKey) ||
    !isPlainRecord(links) ||
    !Object.prototype.hasOwnProperty.call(links, linkKey)
  ) {
    throw new Error(`Unknown deep link "${linkKey}" for app "${slug}".`);
  }
  const template = links[linkKey];
  const templateIssues: ConsoleAppValidationIssue[] = [];
  if (validateDeepLinkTemplate(template, "deepLink", templateIssues) === null || !template) {
    throw new Error(`Invalid deep link template for "${linkKey}".`);
  }
  const rawStudioUrl = isPlainRecord(manifest.surfaces)
    ? manifest.surfaces["studioUrl"]
    : undefined;
  const parsedStudio =
    typeof rawStudioUrl === "string"
      ? parseStrictCanonicalHttpsUrl(rawStudioUrl, {
          maxLength: 512,
          allowLoopbackHttp: options.allowLoopbackHttp === true,
        })
      : null;
  if (!parsedStudio) throw new Error(`Invalid studioUrl on manifest "${slug}".`);
  const trimmedStudioPath = parsedStudio.pathname.replace(/\/+$/, "");
  const studioBase = trimmedStudioPath
    ? `${parsedStudio.origin}${trimmedStudioPath}`
    : parsedStudio.origin;
  if (template === "/") {
    if (Object.keys(params).length > 0) {
      throw new Error(`Unexpected deep link parameters for "${linkKey}".`);
    }
    return studioBase;
  }
  const requiredParams = new Set<string>();
  const resolvedSegments: string[] = [];
  for (const seg of template.slice(1).split("/")) {
    const paramMatch = DEEP_LINK_PARAM_SEG_RE.exec(seg);
    if (!paramMatch) {
      resolvedSegments.push(seg);
      continue;
    }
    const name = paramMatch[1]!;
    requiredParams.add(name);
    if (!Object.prototype.hasOwnProperty.call(params, name)) {
      throw new Error(`Missing deep link parameter "${name}" for "${linkKey}".`);
    }
    const val = params[name];
    if (
      typeof val !== "string" ||
      !DEEP_LINK_PARAM_VAL_RE.test(val) ||
      val === "." ||
      val === ".."
    ) {
      throw new Error(`Invalid deep link parameter value for "${name}".`);
    }
    resolvedSegments.push(encodeURIComponent(val));
  }
  for (const provided of Object.keys(params)) {
    if (!requiredParams.has(provided)) {
      throw new Error(`Unexpected deep link parameter "${provided}" for "${linkKey}".`);
    }
  }
  return `${studioBase}/${resolvedSegments.join("/")}`;
}
