import { DeployError } from "../types";
import type { CloudflareClient, WorkerBinding, WorkerMigrations, WorkerVersion } from "../providers/cloudflare/client";
import { activeVersionId } from "./version-safety";

/**
 * Cloudflare refuses a version that adds a Durable Object class and binds it
 * (100123), and refuses to go back past the class migration (10210). So an
 * update first deploys a bridge: the live code unchanged, plus empty new
 * classes and the migration. The new version can then bind them, and a failed
 * update can still return to the bridge, which behaves like the old version.
 */
export interface ClassBridge {
  migrations: WorkerMigrations;
  classes: string[];
}

const MESSAGE = "InsightFlare Deploy | ";

export function planClassBridge(
  migrations: WorkerMigrations | null,
  missing: Array<{ type: string; class_name?: string }>,
  liveBindings: WorkerBinding[]
): ClassBridge | null {
  const steps = migrations?.steps ?? [];
  const deleted = new Set(steps.flatMap(step => step.deleted_classes ?? []));
  const classes = steps.flatMap(step => [...(step.new_classes ?? []), ...(step.new_sqlite_classes ?? [])])
    .filter(name => !deleted.has(name));
  if (!migrations || !missing.some(item => item.type === "durable_object_namespace" && classes.includes(item.class_name ?? ""))) return null;
  // The live code runs on after these steps, so they must not take a class away from it.
  if (steps.some(step => step.renamed_classes?.length || step.transferred_classes?.length) ||
      liveBindings.some(binding => binding.type === "durable_object_namespace" && deleted.has(binding.class_name ?? ""))) {
    throw new DeployError("UNAVAILABLE", "This installation is too old for an automatic update: the release removes a Durable Object class that is still in use.", 409);
  }
  return { migrations, classes };
}

/** Explicit exports win over `export *`, should the live code already have the class. */
export function bridgeModule(classes: string[], liveMainModule: string): string {
  const live = JSON.stringify("./" + liveMainModule);
  return [
    'import { DurableObject } from "cloudflare:workers";',
    `export * from ${live};`,
    `export { default } from ${live};`,
    ...classes.map(name => `export class ${name} extends DurableObject {}`)
  ].join("\n") + "\n";
}

export type ClassBridgeClient = Pick<CloudflareClient,
  "workerDeployments" | "workerVersionDetails" | "workerVersions" | "uploadClassBridge">;

/**
 * A classic upload copies assets and bindings from the latest upload. After a
 * failed update that is the rejected version, whose assets do not fit the live
 * code, and Cloudflare does not delete the latest version (10339).
 */
async function liveVersionIsLatest(client: ClassBridgeClient, accountId: string, scriptName: string, live: WorkerVersion): Promise<boolean> {
  if (live.number === undefined) throw new DeployError("UPSTREAM_UNAVAILABLE", "Cloudflare returned no number for the live Worker version.", 502);
  const newer = (await client.workerVersions(accountId, scriptName)).filter(item => (item.number ?? Infinity) > live.number!);
  for (const item of newer) {
    const message = (await client.workerVersionDetails(accountId, scriptName, item.id)).annotations?.["workers/message"];
    if (!message?.startsWith(MESSAGE)) {
      throw new DeployError("UNAVAILABLE", "A Worker version newer than the live one was uploaded outside InsightFlare Deploy (" + item.id + "). Put it live, then update again.", 409);
    }
  }
  return !newer.length;
}

/**
 * Returns the live bridge version, or null when an earlier rejected update
 * rules a bridge out. Safe to repeat after a lost response.
 */
export async function deployClassBridge(
  client: ClassBridgeClient, accountId: string, scriptName: string,
  bridge: ClassBridge, expectedVersionId: string, sourceSha: string
): Promise<string | null> {
  const mainModule = `insightflare-bridge-${bridge.migrations.new_tag}.js`;
  const liveVersion = async () => {
    const id = activeVersionId((await client.workerDeployments(accountId, scriptName))[0] ?? null);
    if (!id) throw new DeployError("UNAVAILABLE", "The existing Worker has no single active version.", 409);
    return client.workerVersionDetails(accountId, scriptName, id);
  };
  const isBridge = (version: WorkerVersion) =>
    version.main_module === mainModule && version.migration_tag === bridge.migrations.new_tag;

  const before = await liveVersion();
  if (isBridge(before)) return before.id;
  if (before.id !== expectedVersionId) {
    throw new DeployError("SOURCE_MOVED", "The active Worker version changed since the review.", 409);
  }
  if (!(await liveVersionIsLatest(client, accountId, scriptName, before))) return null;
  await client.uploadClassBridge(accountId, scriptName, {
    versionId: before.id, mainModule, migrations: bridge.migrations,
    wrapper: live => bridgeModule(bridge.classes, live),
    message: MESSAGE + "previous version with new Durable Object classes for " + sourceSha.slice(0, 8)
  });
  const after = await liveVersion();
  const same = (a: WorkerBinding, b: WorkerBinding) => a.name === b.name && a.type === b.type &&
    a.database_id === b.database_id && a.namespace_id === b.namespace_id && a.class_name === b.class_name && a.dataset === b.dataset;
  const lost = (before.bindings ?? []).filter(old => old.type !== "assets" && !after.bindings?.some(item => same(old, item)));
  if (!isBridge(after) || lost.length) {
    throw new DeployError("UPSTREAM_UNAVAILABLE", "The Worker could not be verified after adding the new Durable Object classes" +
      (lost.length ? ": missing " + lost.map(item => item.name).join(", ") : "") + ".", 502);
  }
  return after.id;
}
