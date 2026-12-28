export interface Env {
  ASSETS: Fetcher;
  SESSIONS: DurableObjectNamespace;
  RUNS: DurableObjectNamespace;
  APP_ORIGIN: string;
  SOURCE_REPOSITORY: string;
  ENVIRONMENT?: string;
  CF_OAUTH_SCOPES: string;
  CF_OAUTH_CLIENT_ID?: string;
  CF_OAUTH_CLIENT_SECRET?: string;
  SESSION_ENCRYPTION_KEY?: string;
  /** Optional GitHub token; lifts the shared per-IP API limit (public read only, no extra permissions). */
  GITHUB_TOKEN?: string;
}

export type ApiErrorCode =
  | "NOT_CONNECTED"
  | "INVALID_ACCOUNT"
  | "UPSTREAM_UNAVAILABLE"
  | "MISCONFIGURED"
  | "INVALID_SOURCE"
  | "SOURCE_MOVED"
  | "UNAVAILABLE";

export class DeployError extends Error {
  constructor(
    public readonly code: ApiErrorCode,
    message: string,
    public readonly status = 400,
    /** Cloudflare API error code, when the failure came from the Cloudflare API. */
    public readonly cloudflareCode?: number,
    /** Fixed, non-sensitive diagnostic category (never a message or identifier). */
    public readonly reason?: string,
    public readonly upstreamStatus?: number,
    public readonly cloudflareOperation?: CloudflareOperation
  ) {
    super(message);
    this.name = "DeployError";
  }
}

const CLOUDFLARE_OPERATIONS = ["worker_list", "worker_settings", "asset_upload_session", "assets_upload",
  "worker_upload", "worker_version_upload", "schedules", "workers_subdomain", "worker_subdomain"] as const;
export type CloudflareOperation = typeof CLOUDFLARE_OPERATIONS[number];

export interface FailureDetails {
  cloudflareOperation?: string;
  cloudflareCode?: number;
  upstreamStatus?: number;
  reason?: string;
}

/** Explicit allow-list of fixed diagnostic keys, never raw upstream text or user data. */
export function safeFailureDetails(value: FailureDetails): FailureDetails {
  const reasons = new Set([
    "ADMIN_PASSWORD_INVALID", "INSTALL_INPUTS", "MANIFEST_BINDINGS", "MANIFEST_VARIABLES",
    "DO_MIGRATIONS", "CRON_LIST", "WORKER_ENTRYPOINT", "WORKER_MODULE", "WORKER_SIZE",
    "WORKER_BINDINGS", "ASSET_SET", "ASSET_PATH", "ASSET_SIZE", "ASSET_HASH_COLLISION",
    "CLOUDFLARE_API", "NETWORK", "TIMEOUT", "RELEASE_ARTIFACT", "WORKERS_DEV_REQUIRED"
  ]);
  return {
    ...(Number.isSafeInteger(value.cloudflareCode) && value.cloudflareCode! > 0 ? { cloudflareCode: value.cloudflareCode } : {}),
    ...(Number.isInteger(value.upstreamStatus) && value.upstreamStatus! >= 100 && value.upstreamStatus! <= 599 ? { upstreamStatus: value.upstreamStatus } : {}),
    ...(value.reason && reasons.has(value.reason) ? { reason: value.reason } : {}),
    ...(CLOUDFLARE_OPERATIONS.some(operation => operation === value.cloudflareOperation)
      ? { cloudflareOperation: value.cloudflareOperation } : {})
  };
}

export const WORKERS_DEV_REQUIRED = "Register a workers.dev subdomain in the Cloudflare dashboard before installing InsightFlare.";
/** Cloudflare refuses Analytics Engine bindings until the account enables Analytics Engine once. */
export const CF_ANALYTICS_ENGINE_NOT_ENABLED = 10089;
