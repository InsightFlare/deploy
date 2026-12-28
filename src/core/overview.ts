import { DeployError, WORKERS_DEV_REQUIRED } from "../types";
import type { Deployment } from "./plan";
import type { MainCommit } from "./source";
import type { ReleaseArtifact } from "./public-release";
import { planD1Migrations } from "./d1-migrations";
import { INSTALL_NAMES } from "./install-plan";
import { previewVersionUpgrade } from "./upgrade-versions";
import { installDatabaseReusable, type PipelineClient } from "./pipeline";
import { analyticsEngineSwitchedOff, missingAnalyticsBindings, releaseAnalyticsDatasets } from "./stage-artifact";

export interface OverviewBlocker { code: string; message: string }

/** Everything the review step shows before the user presses Install / Update. */
export interface AccountOverview {
  deployment: { kind: Deployment["kind"]; workerName: string; deployedSha: string | null };
  source: { sha: string; shortSha: string; message: string; committedAt: string | null; url: string } | null;
  release: { sha: string; artifactDigest: string } | null;
  intent: "install" | "update" | null;
  upToDate: boolean;
  missingAnalyticsBindings?: string[];
  /** Existing installations: whether Deploy can (or already did) set up the Analytics Engine reader. */
  analyticsReader?: "configured" | "missing" | "switched-off" | "not-bound";
  /** Whether the account appears to have Analytics Engine enabled (checked before anything is deployed). */
  analyticsEngine?: "enabled" | "disabled" | "unknown";
  blockers: OverviewBlocker[];
  /** Account zones for the custom-domain picker, and hostnames already routed to the Worker. */
  zones?: Array<{ id: string; name: string }>;
  /** Why the zone list could not be read (the picker then explains instead of hiding). */
  zonesError?: string;
  customDomains?: string[];
  install?: {
    workerName: string;
    database: { name: string; action: "create" | "reuse" };
    kvNamespace: { name: string; action: "create" | "reuse" };
    workersDevSubdomain: string | null;
    migrations: number;
    crons: string[];
    analyticsDatasets: string[];
  };
  update?: {
    fromSha: string | null;
    legacyAdoptionRequired: boolean;
    pendingMigrations: number;
    destructiveMigrations: boolean;
    durableObjectMigration: boolean;
  };
}

function blockerOf(error: unknown, code: string): OverviewBlocker {
  return { code, message: error instanceof Error ? error.message : "Unavailable" };
}

export async function accountOverview(input: {
  client: PipelineClient;
  accountId: string;
  observed: Deployment;
  source: MainCommit | null;
  loadLatestRelease(): Promise<ReleaseArtifact>;
}): Promise<AccountOverview> {
  const { client, accountId, observed, source } = input;
  const overview: AccountOverview = {
    deployment: { kind: observed.kind, workerName: observed.workerName, deployedSha: observed.deployedSha },
    source: source ? { sha: source.sha, shortSha: source.shortSha, message: source.message, committedAt: source.committedAt, url: source.url } : null,
    release: null,
    intent: observed.kind === "not-installed" ? "install"
      : observed.kind === "managed" || observed.kind === "legacy-candidate" ? "update" : null,
    upToDate: false,
    blockers: []
  };
  if (observed.kind === "conflict") {
    overview.blockers.push({ code: "WORKER_CONFLICT", message: "A Worker named insightflare exists but is not a recognisable InsightFlare installation." });
    return overview;
  }

  let release: ReleaseArtifact;
  try {
    release = await input.loadLatestRelease();
  } catch (error) {
    overview.blockers.push(blockerOf(error, error instanceof DeployError && error.status === 409 ? "NIGHTLY_PENDING" : "RELEASE_UNAVAILABLE"));
    return overview;
  }
  overview.release = { sha: release.release.sha, artifactDigest: release.manifest.artifactDigest };
  // Domains are optional; a failure to list them only hides the picker.
  try {
    overview.zones = await client.zones(accountId);
  } catch (error) {
    overview.zones = [];
    overview.zonesError = error instanceof Error ? error.message : "Unavailable";
  }
  overview.customDomains = observed.kind === "not-installed" ? []
    : (await client.workerDomains(accountId, observed.workerName).catch(() => [])).map(item => item.hostname);

  if (overview.intent === "install") {
    const [databases, namespaces, subdomain, analyticsEngine] = await Promise.all([
      client.d1Databases(accountId), client.kvNamespaces(accountId), client.workersSubdomain(accountId),
      client.analyticsEngineStatus(accountId)
    ]);
    overview.analyticsEngine = analyticsEngine;
    // Fresh installations use classic script upload and enable workers.dev even
    // when a custom domain is selected later. Do not provision resources first.
    if (!subdomain) overview.blockers.push({ code: "WORKERS_DEV_REQUIRED", message: WORKERS_DEV_REQUIRED });
    const database = databases.find(db => db.name === INSTALL_NAMES.database);
    if (database) {
      if (!(await installDatabaseReusable(client, accountId, database.uuid, release))) {
        overview.blockers.push({ code: "DATABASE_TAKEN", message: "A D1 database named insightflare already contains data." });
      }
    }
    const bindings = release.manifest.config.bindings as { analyticsEngine?: Array<{ dataset: string }> };
    overview.install = {
      workerName: INSTALL_NAMES.worker,
      database: { name: INSTALL_NAMES.database, action: database ? "reuse" : "create" },
      kvNamespace: {
        name: INSTALL_NAMES.kvNamespace,
        action: namespaces.some(ns => ns.title === INSTALL_NAMES.kvNamespace) ? "reuse" : "create"
      },
      workersDevSubdomain: subdomain,
      migrations: release.migrations.length,
      crons: release.manifest.config.crons ?? [],
      analyticsDatasets: (bindings.analyticsEngine ?? []).map(item => item.dataset)
    };
    return overview;
  }

  const bindings = await client.settings(accountId, observed.workerName);
  try {
    overview.missingAnalyticsBindings = missingAnalyticsBindings(bindings, releaseAnalyticsDatasets(release)).map(item => item.binding);
  } catch (error) {
    overview.blockers.push(blockerOf(error, "UPDATE_BLOCKED"));
    return overview;
  }
  if (analyticsEngineSwitchedOff(bindings)) overview.analyticsEngine = await client.analyticsEngineStatus(accountId);
  overview.analyticsReader = analyticsEngineSwitchedOff(bindings) ? "switched-off"
    : !bindings.some(binding => binding.type === "analytics_engine") ? "not-bound"
    : bindings.some(binding => binding.name === "INSIGHTFLARE_AE_API_TOKEN") ? "configured" : "missing";
  if (observed.kind === "managed" && observed.deployedSha === release.release.sha) {
    overview.upToDate = true;
    // A same-SHA repair must still preview and validate the actual update.
    if (!overview.missingAnalyticsBindings.length && !analyticsEngineSwitchedOff(bindings)) {
      overview.update = { fromSha: observed.deployedSha, legacyAdoptionRequired: false, pendingMigrations: 0,
        destructiveMigrations: false, durableObjectMigration: false };
      return overview;
    }
  }
  try {
    const preview = await previewVersionUpgrade(client, accountId, observed, release);
    const plan = await planD1Migrations(release, await client.d1MigrationSnapshot(accountId, preview.databaseId));
    overview.update = {
      fromSha: observed.deployedSha,
      legacyAdoptionRequired: preview.legacyAdoptionRequired,
      pendingMigrations: plan.pending.length,
      destructiveMigrations: plan.destructiveUpgrade,
      durableObjectMigration: preview.requiresDoMigration
    };
  } catch (error) {
    overview.blockers.push(blockerOf(error, "UPDATE_BLOCKED"));
  }
  return overview;
}
