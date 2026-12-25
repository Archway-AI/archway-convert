import type { Context, MiddlewareHandler } from "hono";

export type FailOpenComponent =
  | "checkout_render"
  | "host_port"
  | "lead_sink"
  | "event_sink"
  | "wasm_kernel"
  | "snapshot_listen"
  | "copurchase_refresh";

export interface RouteStats {
  readonly route: string;
  readonly count: number;
  /** Responses with status >= 500. */
  readonly errorCount: number;
  readonly statusClasses: Readonly<Record<string, number>>;
  readonly sumMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
}

export interface FailOpenStat {
  readonly component: FailOpenComponent;
  readonly reason: string;
  readonly count: number;
}

export interface CacheStat {
  readonly cache: string;
  readonly hits: number;
  readonly misses: number;
}

export interface RateLimitStat {
  readonly route: string;
  readonly allowed: number;
  readonly limited: number;
}

export interface TelemetrySnapshot {
  readonly routes: readonly RouteStats[];
  readonly failOpenCounters: readonly FailOpenStat[];
  readonly cacheStats: readonly CacheStat[];
  readonly rateLimitStats: readonly RateLimitStat[];
}

export interface ConvertTelemetryOptions {
  /** Samples kept per route (default 1024). Memory is O(routes x reservoirSize). */
  readonly reservoirSize?: number;
  /** Distinct route labels before new ones fold into `other` (default 64). */
  readonly maxRoutes?: number;
}

export const OTHER_LABEL = "other";
const DEFAULT_RESERVOIR = 1024;
const DEFAULT_MAX_ROUTES = 64;
const MAX_REASONS_PER_COMPONENT = 16;
const MAX_CACHES = 32;
const MAX_LABEL_CHARS = 96;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const FAIL_OPEN_COMPONENTS: readonly FailOpenComponent[] = [
  "checkout_render",
  "host_port",
  "lead_sink",
  "event_sink",
  "wasm_kernel",
  "snapshot_listen",
  "copurchase_refresh",
];
const FAIL_OPEN_COMPONENT_SET: ReadonlySet<string> = new Set(FAIL_OPEN_COMPONENTS);
function isFailOpenComponent(value: string): value is FailOpenComponent {
  return FAIL_OPEN_COMPONENT_SET.has(value);
}
const ID_SEGMENT_RE = /^(?:[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{16,}|\d+)$/i;
const ROUTE_RE = /^[A-Za-z0-9/_:*.-]+$/;
const TOKEN_RE = /^[a-z0-9_]{1,48}$/;

/** Route templates only. Anything id-like collapses to `:id`, anything odd or long becomes `other`. */
export function sanitizeRouteLabel(route: string): string {
  if (route.length === 0 || route.length > MAX_LABEL_CHARS || !ROUTE_RE.test(route)) {
    return OTHER_LABEL;
  }
  return route
    .split("/")
    .map((segment) => (ID_SEGMENT_RE.test(segment) ? ":id" : segment))
    .join("/");
}

function boundedToken(value: string): string {
  const lowered = value.toLowerCase();
  return TOKEN_RE.test(lowered) ? lowered : OTHER_LABEL;
}

function statusClass(status: number): string {
  const hundreds = Math.floor(status / 100);
  return hundreds >= 1 && hundreds <= 5 ? `${hundreds}xx` : OTHER_LABEL;
}

class Reservoir {
  readonly #samples: Float64Array;
  #next = 0;
  #filled = 0;

  constructor(size: number) {
    this.#samples = new Float64Array(size);
  }

  add(value: number): void {
    this.#samples[this.#next] = value;
    this.#next = (this.#next + 1) % this.#samples.length;
    if (this.#filled < this.#samples.length) this.#filled += 1;
  }

  percentiles(fractions: readonly number[]): number[] {
    if (this.#filled === 0) return fractions.map(() => 0);
    const sorted = this.#samples.slice(0, this.#filled).toSorted();
    return fractions.map((fraction) => {
      const rank = Math.min(sorted.length, Math.max(1, Math.ceil(fraction * sorted.length)));
      return sorted[rank - 1] ?? 0;
    });
  }
}

interface RouteState {
  count: number;
  errorCount: number;
  sumMs: number;
  readonly classes: Map<string, number>;
  readonly reservoir: Reservoir;
}

const round3 = (value: number): number => Math.round(value * 1000) / 1000;

function escapeLabel(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');
}

function labels(pairs: Readonly<Record<string, string>>): string {
  const body = Object.entries(pairs)
    .map(([key, value]) => `${key}="${escapeLabel(value)}"`)
    .join(",");
  return `{${body}}`;
}

/**
 * Zero-dependency, zero-PII metrics. Every label is either a fixed enum, a sanitized route template, or a
 * capped token, so cardinality is bounded no matter what callers pass in. Nothing here ever accepts or
 * stores tenant ids, order ids, emails, tokens, headers, or bodies.
 */
export class ConvertTelemetry {
  readonly #reservoirSize: number;
  readonly #maxRoutes: number;
  readonly #routes = new Map<string, RouteState>();
  readonly #knownRoutes = new Set<string>();
  readonly #failOpen = new Map<string, number>();
  readonly #caches = new Map<string, { hits: number; misses: number }>();
  readonly #limits = new Map<string, { allowed: number; limited: number }>();

  constructor(options: ConvertTelemetryOptions = {}) {
    this.#reservoirSize = options.reservoirSize ?? DEFAULT_RESERVOIR;
    this.#maxRoutes = options.maxRoutes ?? DEFAULT_MAX_ROUTES;
    if (!Number.isInteger(this.#reservoirSize) || this.#reservoirSize < 1) {
      throw new RangeError("reservoirSize must be an integer >= 1");
    }
    if (!Number.isInteger(this.#maxRoutes) || this.#maxRoutes < 1) {
      throw new RangeError("maxRoutes must be an integer >= 1");
    }
  }

  recordHttpRequest(input: {
    route: string;
    method: string;
    status: number;
    durationMs: number;
  }): void {
    const method = input.method.toUpperCase();
    const key = `${METHODS.has(method) ? method : "OTHER"} ${this.#routeKey(input.route)}`;
    let state = this.#routes.get(key);
    if (!state) {
      state = {
        count: 0,
        errorCount: 0,
        sumMs: 0,
        classes: new Map(),
        reservoir: new Reservoir(this.#reservoirSize),
      };
      this.#routes.set(key, state);
    }
    const duration = Number.isFinite(input.durationMs) ? Math.max(0, input.durationMs) : 0;
    state.count += 1;
    if (input.status >= 500) state.errorCount += 1;
    state.sumMs += duration;
    const cls = statusClass(input.status);
    state.classes.set(cls, (state.classes.get(cls) ?? 0) + 1);
    state.reservoir.add(duration);
  }

  recordFailOpen(input: { component: FailOpenComponent; reason: string }): void {
    const component = FAIL_OPEN_COMPONENT_SET.has(input.component) ? input.component : null;
    if (component === null) return;
    let reason = boundedToken(input.reason);
    if (!this.#failOpen.has(`${component}|${reason}`)) {
      const known = [...this.#failOpen.keys()].filter((k) => k.startsWith(`${component}|`));
      if (known.length >= MAX_REASONS_PER_COMPONENT) reason = OTHER_LABEL;
    }
    const key = `${component}|${reason}`;
    this.#failOpen.set(key, (this.#failOpen.get(key) ?? 0) + 1);
  }

  recordCacheEvent(input: { cache: string; hit: boolean }): void {
    let name = boundedToken(input.cache);
    if (!this.#caches.has(name) && this.#caches.size >= MAX_CACHES) name = OTHER_LABEL;
    const stat = this.#caches.get(name) ?? { hits: 0, misses: 0 };
    if (input.hit) stat.hits += 1;
    else stat.misses += 1;
    this.#caches.set(name, stat);
  }

  recordRateLimit(input: { route: string; allowed: boolean }): void {
    const route = this.#routeKey(input.route);
    const stat = this.#limits.get(route) ?? { allowed: 0, limited: 0 };
    if (input.allowed) stat.allowed += 1;
    else stat.limited += 1;
    this.#limits.set(route, stat);
  }

  snapshot(): TelemetrySnapshot {
    const routes: RouteStats[] = [...this.#routes.entries()]
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([route, state]) => {
        const [p50, p95, p99] = state.reservoir.percentiles([0.5, 0.95, 0.99]);
        return {
          route,
          count: state.count,
          errorCount: state.errorCount,
          statusClasses: Object.fromEntries(
            [...state.classes.entries()].toSorted(([a], [b]) => a.localeCompare(b)),
          ),
          sumMs: round3(state.sumMs),
          p50Ms: round3(p50 ?? 0),
          p95Ms: round3(p95 ?? 0),
          p99Ms: round3(p99 ?? 0),
        };
      });
    return {
      routes,
      failOpenCounters: [...this.#failOpen.entries()]
        .toSorted(([a], [b]) => a.localeCompare(b))
        .flatMap(([key, count]) => {
          const [component = "", reason = ""] = key.split("|");
          return isFailOpenComponent(component) ? [{ component, reason, count }] : [];
        }),
      cacheStats: [...this.#caches.entries()]
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([cache, stat]) => ({ cache, ...stat })),
      rateLimitStats: [...this.#limits.entries()]
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([route, stat]) => ({ route, ...stat })),
    };
  }

  /** Prometheus text exposition format 0.0.4. Durations are a summary built from the sliding reservoir. */
  toPrometheusText(): string {
    const snap = this.snapshot();
    const lines: string[] = [];
    const header = (name: string, type: string, help: string): void => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    };

    header(
      "convert_http_requests_total",
      "counter",
      "HTTP requests by route, method and status class.",
    );
    for (const r of snap.routes) {
      const [method = "OTHER", route = OTHER_LABEL] = r.route.split(" ");
      for (const [cls, count] of Object.entries(r.statusClasses)) {
        lines.push(
          `convert_http_requests_total${labels({ route, method, status_class: cls })} ${count}`,
        );
      }
    }

    header(
      "convert_http_request_duration_ms",
      "summary",
      "HTTP request duration in milliseconds over a bounded sliding sample window.",
    );
    for (const r of snap.routes) {
      const [method = "OTHER", route = OTHER_LABEL] = r.route.split(" ");
      const base = { route, method };
      for (const [quantile, value] of [
        ["0.5", r.p50Ms],
        ["0.95", r.p95Ms],
        ["0.99", r.p99Ms],
      ] as const) {
        lines.push(`convert_http_request_duration_ms${labels({ ...base, quantile })} ${value}`);
      }
      lines.push(`convert_http_request_duration_ms_sum${labels(base)} ${r.sumMs}`);
      lines.push(`convert_http_request_duration_ms_count${labels(base)} ${r.count}`);
    }

    header("convert_fail_open_total", "counter", "Fail-open fallbacks by component and reason.");
    for (const f of snap.failOpenCounters) {
      lines.push(
        `convert_fail_open_total${labels({ component: f.component, reason: f.reason })} ${f.count}`,
      );
    }

    header("convert_cache_lookups_total", "counter", "Cache lookups by cache and result.");
    for (const c of snap.cacheStats) {
      lines.push(
        `convert_cache_lookups_total${labels({ cache: c.cache, result: "hit" })} ${c.hits}`,
      );
      lines.push(
        `convert_cache_lookups_total${labels({ cache: c.cache, result: "miss" })} ${c.misses}`,
      );
    }

    header("convert_rate_limit_total", "counter", "Rate limit decisions by route.");
    for (const l of snap.rateLimitStats) {
      lines.push(
        `convert_rate_limit_total${labels({ route: l.route, decision: "allowed" })} ${l.allowed}`,
      );
      lines.push(
        `convert_rate_limit_total${labels({ route: l.route, decision: "limited" })} ${l.limited}`,
      );
    }
    return `${lines.join("\n")}\n`;
  }

  #routeKey(route: string): string {
    const clean = this.#knownRoutes.has(route) ? route : sanitizeRouteLabel(route);
    if (clean === OTHER_LABEL) return clean;
    if (this.#knownRoutes.has(clean)) return clean;
    if (this.#knownRoutes.size < this.#maxRoutes) {
      this.#knownRoutes.add(clean);
      return clean;
    }
    return OTHER_LABEL;
  }
}

export interface TelemetryMiddlewareOptions {
  /** Receives one zero-PII JSON line per request. Omit to log nothing. */
  readonly onLog?: (line: string) => void;
  readonly now?: () => number;
}

export function createTelemetryMiddleware(
  telemetry: ConvertTelemetry,
  routeLabel: (c: Context) => string,
  options: TelemetryMiddlewareOptions = {},
): MiddlewareHandler {
  const now = options.now ?? (() => performance.now());
  return async (c, next) => {
    const start = now();
    let status = 500;
    try {
      await next();
      status = c.res.status;
    } finally {
      const durationMs = now() - start;
      const route = sanitizeRouteLabel(routeLabel(c));
      telemetry.recordHttpRequest({ route, method: c.req.method, status, durationMs });
      if (options.onLog) {
        try {
          options.onLog(
            JSON.stringify({
              event: "http_request",
              route,
              method: METHODS.has(c.req.method) ? c.req.method : "OTHER",
              status,
              durationMs: round3(durationMs),
            }),
          );
        } catch {
          // Optional log-sink failures must never alter the outcome of a completed request.
        }
      }
    }
  };
}
