import { describe, expect, it, vi } from "vitest";
import { missingAnalyticsBindings, planStagedUpgrade, releasePlatformBindings, stageReviewedUpgrade, uploadUpgradeLive, verifyUploadedCandidate, type PinnedArtifact, type ReviewedStaging } from "../src/core/stage-artifact";
import type { WorkerVersion, WorkerVersionUpload, WorkerBinding } from "../src/providers/cloudflare/client";

const sha = "d".repeat(40);
const digest = "fa997f61cc92302d061179f37a56ce171e673ac8d2d4d359800d62bb7f57d0ee";
const activeId = "023e105f-2a42-4f8b-a1c1-73f6a2a30c0f";
const stagedId = "123e105f-2a42-4f8b-a1c1-73f6a2a30c0f";
const accountId = "a".repeat(32);

function pack(): PinnedArtifact {
  const moduleContent = new TextEncoder().encode("export default {async fetch(request,env){return env.ASSETS.fetch(request)}}");
  const assetContent = new TextEncoder().encode("<!doctype html>");
  return {
    pinnedSha: sha,
    config: {
      name: "insightflare",
      mainModule: "index.js",
      compatibilityDate: "2026-03-01",
      compatibilityFlags: ["nodejs_compat"],
      migrations: [
        { tag: "v1", new_sqlite_classes: ["IngestDurableObject"] },
        { tag: "v2", new_sqlite_classes: ["DiagnosticsSampler"] },
        { tag: "v3", deleted_classes: ["DiagnosticsSampler"] }
      ],
      observedBuildVariables: ["SESSION_WINDOW_MINUTES"],
      cronTriggers: ["*/30 * * * *"]
    },
    modules: [{ name: "index.js", contentType: "application/javascript+module", content: moduleContent }],
    assets: [{ path: "index.html", contentType: "text/html", content: assetContent, hash: "a".repeat(32) }],
    summary: {
      sourceSha: sha, digest,
      moduleCount: 1, moduleBytes: moduleContent.byteLength,
      assetCount: 1, assetBytes: assetContent.byteLength,
      migrationTags: ["v1", "v2", "v3"]
    }
  };
}
function active(): WorkerVersion {
  return {
    id: activeId, migration_tag: "v1", bindings: [
      { name: "ASSETS", type: "assets" },
      { name: "DB", type: "d1", database_id: "database-old" },
      { name: "SITE_SETTINGS_KV", type: "kv_namespace", namespace_id: "b".repeat(32) },
      { name: "INGEST_DO", type: "durable_object_namespace", class_name: "IngestDurableObject" },
      { name: "DAILY_SALT_SECRET", type: "secret_text" },
      { name: "DASHBOARD_SESSION_SECRET", type: "secret_text" },
      { name: "INSIGHTFLARE_ANALYTICS_ENGINE_DISABLED", type: "plain_text", text: "true" }
    ]
  };
}
const reviewed: ReviewedStaging = {
  sourceSha: sha,
  artifactDigest: digest,
  expectedActiveVersionId: activeId,
  legacyAdoptionReviewed: true
};

describe("pure, reviewed artifact to Worker Version bridge", () => {
  it("produces a non-promoting candidate with all existing bindings and forward-only DO migrations", () => {
    const candidate = planStagedUpgrade(pack(), active(), reviewed);
    expect(candidate.canPromote).toBe(false);
    expect(candidate.reviewedSha).toBe(sha);
    expect(candidate.artifactDigest).toBe(digest);
    expect(candidate.assets).toHaveLength(1);
    expect(candidate.upload.modules).toHaveLength(1);
    expect(candidate.upload.bindings).toEqual([
      { name: "ASSETS", type: "assets" },
      { type: "inherit", name: "DB", version_id: activeId },
      { type: "inherit", name: "SITE_SETTINGS_KV", version_id: activeId },
      { type: "inherit", name: "INGEST_DO", version_id: activeId },
      { type: "inherit", name: "DAILY_SALT_SECRET", version_id: activeId },
      { type: "inherit", name: "DASHBOARD_SESSION_SECRET", version_id: activeId },
      { type: "inherit", name: "INSIGHTFLARE_ANALYTICS_ENGINE_DISABLED", version_id: activeId },
      { name: "INSIGHTFLARE_DEPLOYMENT_SHA", type: "plain_text", text: sha }
    ]);
    expect(candidate.upload.migrations).toEqual({
      old_tag: "v1", new_tag: "v3", steps: [
        { new_sqlite_classes: ["DiagnosticsSampler"] },
        { deleted_classes: ["DiagnosticsSampler"] }
      ]
    });
    expect(JSON.stringify(candidate.upload)).not.toContain("secret-value");
    expect(candidate.expectedMigrationTag).toBe("v3");
  });

  it("preserves all previous secrets when the Worker already has a managed SHA marker", () => {
    const before = active();
    before.bindings?.push({ name: "INSIGHTFLARE_DEPLOYMENT_SHA", type: "plain_text", text: "b".repeat(40) });
    const staged = planStagedUpgrade(pack(), before, reviewed);
    expect(staged.upload.bindings?.filter(binding => binding.name === "INSIGHTFLARE_DEPLOYMENT_SHA")).toEqual([
      { name: "INSIGHTFLARE_DEPLOYMENT_SHA", type: "plain_text", text: sha }
    ]);
  });

  it("does not re-apply DO migrations when active Worker is already current", () => {
    const before = active();
    before.migration_tag = "v3";
    const candidate = planStagedUpgrade(pack(), before, reviewed);
    expect(candidate.upload.migrations).toBeUndefined();
  });

  it("accepts a never-deployed version without a migration tag, but not a wrong tag", () => {
    const current = active();
    current.migration_tag = "v3";
    const noMigration = planStagedUpgrade(pack(), current, reviewed);
    const staged = (proposal: typeof noMigration): WorkerVersion => ({
      id: stagedId, annotations: { "workers/tag": sha },
      bindings: [...(proposal.upload.bindings as unknown as WorkerBinding[]).filter(b => b.type !== "inherit"),
        ...proposal.requiredExistingBindings as WorkerBinding[]]
    });
    expect(() => verifyUploadedCandidate(staged(noMigration), noMigration)).not.toThrow();
    const withMigration = planStagedUpgrade(pack(), active(), reviewed);
    expect(withMigration.upload.migrations).toBeDefined();
    // The DO migration it carries only runs at activation, which then checks the tag.
    expect(() => verifyUploadedCandidate(staged(withMigration), withMigration)).not.toThrow();
    expect(() => verifyUploadedCandidate({ ...staged(withMigration), migration_tag: "v1" }, withMigration))
      .toThrow("migration tag is v1");
    expect(() => verifyUploadedCandidate({ ...staged(withMigration), annotations: { "workers/tag": "e".repeat(40) } }, withMigration))
      .toThrow("source tag");
  });

  it.each([
    { sourceSha: "b".repeat(40) }, { artifactDigest: "b".repeat(64) },
    { expectedActiveVersionId: stagedId }, { legacyAdoptionReviewed: false }
  ])("fails closed when review differs from the artifact/active Worker", change => {
    expect(() => planStagedUpgrade(pack(), active(), { ...reviewed, ...change })).toThrow();
  });

  it("blocks a missing legacy root secret rather than generating one", () => {
    const before = active();
    before.bindings = before.bindings?.filter(binding => binding.name !== "DAILY_SALT_SECRET");
    expect(() => planStagedUpgrade(pack(), before, reviewed)).toThrow("root secret is missing");
  });

  it("blocks unknown DO migration lifecycle and mismatched resource types", () => {
    const unknown = active();
    unknown.migration_tag = "retired-tag";
    expect(() => planStagedUpgrade(pack(), unknown, reviewed)).toThrow("not present");
    const badDb = active();
    badDb.bindings = badDb.bindings?.map(binding => binding.name === "DB" ? { ...binding, type: "r2_bucket" } : binding);
    expect(() => planStagedUpgrade(pack(), badDb, reviewed)).toThrow("DB");
  });

  it("rejects changed byte counts and migration history after review", () => {
    const changed = pack();
    changed.modules[0] = { ...changed.modules[0]!, content: new Uint8Array([1, 2, 3]) };
    expect(() => planStagedUpgrade(changed, active(), reviewed)).toThrow("inventory changed");
    const changedTags = pack();
    changedTags.config.migrations.push({ tag: "v4", deleted_classes: ["SomeClass"] });
    expect(() => planStagedUpgrade(changedTags, active(), reviewed)).toThrow("migrations differ");
  });

  it("re-declares the static assets binding that Cloudflare omits from version details", () => {
    const real = active();
    real.bindings = real.bindings!.filter(binding => binding.name !== "ASSETS");
    const candidate = planStagedUpgrade(pack(), real, reviewed);
    expect(candidate.upload.bindings).toContainEqual({ type: "assets", name: "ASSETS" });
    expect(candidate.requiredExistingBindings.some(binding => binding.name === "ASSETS")).toBe(false);
  });

  it("switches Analytics Engine on for an installation deployed without it", () => {
    const enable = { accountId, datasets: [{ binding: "REQUEST_ANALYTICS", dataset: "insightflare_request_events" }] };
    const bindings = planStagedUpgrade(pack(), active(), { ...reviewed, enableAnalyticsEngine: enable }).upload.bindings ?? [];
    expect(bindings).toContainEqual({ type: "plain_text", name: "INSIGHTFLARE_ANALYTICS_ENGINE_DISABLED", text: "0" });
    expect(bindings).toContainEqual({ type: "analytics_engine", name: "REQUEST_ANALYTICS", dataset: "insightflare_request_events" });
    expect(bindings).toContainEqual({ type: "plain_text", name: "INSIGHTFLARE_AE_ACCOUNT_ID", text: accountId });
    // Without the request, the explicitly disabled fallback remains unchanged.
    const untouched = planStagedUpgrade(pack(), active(), reviewed).upload.bindings ?? [];
    expect(untouched.some(binding => binding.type === "analytics_engine")).toBe(false);
    const alreadyOn = active();
    alreadyOn.bindings = alreadyOn.bindings!.filter(binding => binding.name !== "INSIGHTFLARE_ANALYTICS_ENGINE_DISABLED");
    const kept = planStagedUpgrade(pack(), alreadyOn, { ...reviewed, enableAnalyticsEngine: enable }).upload.bindings ?? [];
    expect(kept).toContainEqual({ type: "analytics_engine", name: "REQUEST_ANALYTICS", dataset: "insightflare_request_events" });
  });
});

function simulatedClient(options: {
  driftBeforeUpload?: boolean; driftAfterUpload?: boolean; missingSecret?: boolean;
  badTag?: boolean; badMarker?: boolean; wrongDbResource?: boolean
} = {}) {
  const operations: string[] = [];
  let deploymentReads = 0;
  const requireAccount = vi.fn(async (id: string) => {
    operations.push("authorize");
    if (id !== accountId) throw Error("unauthorized");
  });
  const workerDeployments = vi.fn(async () => {
    operations.push("read-deployments");
    deploymentReads++;
    const version = (options.driftBeforeUpload && deploymentReads === 2) ||
      (options.driftAfterUpload && deploymentReads === 3) ? stagedId : activeId;
    return [{ id: "deployment", versions: [{ version_id: version, percentage: 100 }] }];
  });
  const workerVersionDetails = vi.fn(async (_id: string, _name: string, version: string): Promise<WorkerVersion> => {
    operations.push("read-version");
    if (version === activeId) return active();
    const bindings = planStagedUpgrade(pack(), active(), reviewed).upload.bindings ?? [];
    const hydrated: WorkerBinding[] = bindings.map(binding => {
      const name = String(binding.name);
      if (binding.type !== "inherit") return { ...binding, name, type: String(binding.type) };
      const original = active().bindings?.find(old => old.name === name);
      if (!original) throw Error("missing mock binding");
      return { ...original };
    });
    return {
      id: version,
      migration_tag: "v3",
      annotations: { "workers/tag": options.badTag ? "wrong" : sha },
      bindings: options.missingSecret ? hydrated.filter(binding => binding.name !== "DAILY_SALT_SECRET") :
        options.badMarker ? hydrated.map(binding => binding.name === "INSIGHTFLARE_DEPLOYMENT_SHA" ? { ...binding, text: "c".repeat(40) } : binding) :
        options.wrongDbResource ? hydrated.map(binding => binding.name === "DB" ? { ...binding, database_id: "replaced-database" } : binding) :
        hydrated
    };
  });
  const uploadWorkerAssets = vi.fn(async () => { operations.push("upload-assets"); return "temporary-assets-jwt"; });
  const uploadWorkerVersion = vi.fn(async (_id: string, _name: string, _upload: WorkerVersionUpload) => { operations.push("stage-version"); return { id: stagedId }; });
  return { client: { requireAccount, workerDeployments, workerVersionDetails, uploadWorkerAssets, uploadWorkerVersion }, operations };
}

describe("Analytics Engine binding reconciliation", () => {
  const request = { binding: "REQUEST_ANALYTICS", dataset: "insightflare_request_events" };
  const invocation = { binding: "INVOCATION_METRICS", dataset: "insightflare_invocation_metrics" };
  const reconcile = { ...reviewed, enableAnalyticsEngine: { accountId, datasets: [request, invocation] } };
  function partial() {
    const old = active();
    old.bindings = old.bindings!.filter(b => b.name !== "INSIGHTFLARE_ANALYTICS_ENGINE_DISABLED");
    old.bindings.push({ name: request.binding, dataset: request.dataset, type: "analytics_engine" });
    return old;
  }
  it("adds only the missing performance dataset and verifies the actual candidate", () => {
    const old = partial();
    const proposal = planStagedUpgrade(pack(), old, reconcile);
    expect(proposal.upload.bindings).toContainEqual({ type: "inherit", name: request.binding, version_id: activeId });
    expect(proposal.upload.bindings).toContainEqual({ type: "analytics_engine", name: invocation.binding, dataset: invocation.dataset });
    const candidate: WorkerVersion = {
      id: stagedId, annotations: { "workers/tag": sha },
      bindings: [...old.bindings!, { type: "plain_text", name: "INSIGHTFLARE_DEPLOYMENT_SHA", text: sha }]
    };
    expect(() => verifyUploadedCandidate(candidate, proposal)).toThrow(invocation.binding);
    candidate.bindings!.push({ type: "analytics_engine", name: invocation.binding, dataset: invocation.dataset });
    expect(() => verifyUploadedCandidate(candidate, proposal)).not.toThrow();
    candidate.bindings!.find(b => b.name === invocation.binding)!.dataset = "wrong";
    expect(() => verifyUploadedCandidate(candidate, proposal)).toThrow(invocation.binding);
  });
  it("keeps bindings a newer release no longer declares, without requiring or changing them", () => {
    const retired = [
      { type: "analytics_engine", name: "TRAFFIC_ANALYTICS", dataset: "insightflare_traffic_events" },
      { type: "analytics_engine", name: "EVENT_ANALYTICS", dataset: "insightflare_event_facts" }
    ];
    const old = partial();
    old.bindings!.push({ type: "analytics_engine", name: invocation.binding, dataset: invocation.dataset }, ...retired);
    const proposal = planStagedUpgrade(pack(), old, reconcile);
    for (const name of [request.binding, invocation.binding, ...retired.map(b => b.name)]) {
      expect(proposal.upload.bindings!.filter(b => b.name === name)).toEqual([{ type: "inherit", name, version_id: activeId }]);
    }
    const candidate: WorkerVersion = {
      id: stagedId, annotations: { "workers/tag": sha },
      bindings: [...old.bindings!, { type: "plain_text", name: "INSIGHTFLARE_DEPLOYMENT_SHA", text: sha }]
    };
    expect(() => verifyUploadedCandidate(candidate, proposal)).not.toThrow();
    expect(missingAnalyticsBindings(old.bindings!, reconcile.enableAnalyticsEngine.datasets)).toEqual([]);
  });
  it("adds the datasets an older release still declares when going back to it", () => {
    const old = partial();
    old.bindings!.push({ type: "analytics_engine", name: invocation.binding, dataset: invocation.dataset });
    const older = [request, invocation,
      { binding: "TRAFFIC_ANALYTICS", dataset: "insightflare_traffic_events" },
      { binding: "EVENT_ANALYTICS", dataset: "insightflare_event_facts" }];
    const bindings = planStagedUpgrade(pack(), old, { ...reviewed, enableAnalyticsEngine: { accountId, datasets: older } }).upload.bindings!;
    expect(bindings.filter(b => b.type === "analytics_engine")).toEqual([
      { type: "analytics_engine", name: "TRAFFIC_ANALYTICS", dataset: "insightflare_traffic_events" },
      { type: "analytics_engine", name: "EVENT_ANALYTICS", dataset: "insightflare_event_facts" }
    ]);
  });
  it("refuses a conflicting binding instead of replacing user resources", () => {
    const old = partial();
    old.bindings!.push({ name: invocation.binding, type: "kv_namespace" });
    expect(() => planStagedUpgrade(pack(), old, reconcile)).toThrow(invocation.binding);
  });
});

describe("Workers AI and Durable Object bindings", () => {
  const ai = { type: "ai" as const, name: "AI" };
  const ledger = { type: "durable_object_namespace" as const, name: "AI_LEDGER_DO", class_name: "AiUsageLedger" };
  function withAi(): PinnedArtifact {
    const next = pack();
    next.config.migrations.push({ tag: "v4", new_sqlite_classes: ["AiUsageLedger"] });
    next.summary.migrationTags.push("v4");
    next.config.platformBindings = releasePlatformBindings({
      durableObjects: [{ name: "INGEST_DO", className: "IngestDurableObject" }, { name: ledger.name, className: ledger.class_name }],
      ai: ["AI"]
    });
    return next;
  }
  it("plans a bridge for a new class in the review and refuses to upload without it", () => {
    const old = { ...active(), migration_tag: "v3" };
    expect(planStagedUpgrade(withAi(), old, { ...reviewed, classBridgePending: true }).classBridge).toEqual({
      classes: ["AiUsageLedger"], migrations: { old_tag: "v3", new_tag: "v4", steps: [{ new_sqlite_classes: ["AiUsageLedger"] }] }
    });
    expect(() => planStagedUpgrade(withAi(), old, reviewed)).toThrow("not on the live Worker yet: AiUsageLedger");
  });
  it("adds what an older installation lacks", () => {
    const old = { ...active(), migration_tag: "v4" };
    const proposal = planStagedUpgrade(withAi(), old, reviewed);
    expect(proposal.classBridge).toBeNull();
    expect(proposal.upload.bindings).toContainEqual(ai);
    expect(proposal.upload.bindings).toContainEqual(ledger);
    expect(proposal.upload.bindings!.filter(b => b.name === "INGEST_DO")).toEqual([{ type: "inherit", name: "INGEST_DO", version_id: activeId }]);
    const candidate: WorkerVersion = {
      id: stagedId, annotations: { "workers/tag": sha },
      bindings: [...old.bindings!, { type: "plain_text", name: "INSIGHTFLARE_DEPLOYMENT_SHA", text: sha }, ledger]
    };
    expect(() => verifyUploadedCandidate(candidate, proposal)).toThrow("binding AI");
    candidate.bindings!.push(ai);
    expect(() => verifyUploadedCandidate(candidate, proposal)).not.toThrow();
  });
  it("inherits them once they are there", () => {
    const old = { ...active(), migration_tag: "v4" };
    old.bindings!.push(ai, ledger);
    const proposal = planStagedUpgrade(withAi(), old, reviewed);
    expect(proposal.upload.migrations).toBeUndefined();
    for (const name of ["AI", "AI_LEDGER_DO"]) {
      expect(proposal.upload.bindings!.filter(b => b.name === name)).toEqual([{ type: "inherit", name, version_id: activeId }]);
    }
  });
  it.each([
    { name: "AI", type: "plain_text", text: "mine" },
    { name: "AI_LEDGER_DO", type: "durable_object_namespace", class_name: "SomethingElse" }
  ])("refuses to replace a user's $name binding", binding => {
    const old = active();
    old.bindings!.push(binding);
    expect(() => planStagedUpgrade(withAi(), old, reviewed)).toThrow("Conflicting Worker binding " + binding.name);
  });
  describe("without a bridge", () => {
    const old = () => ({ ...active(), migration_tag: "v3" });
    function client(options: { drift?: boolean; ignored?: boolean } = {}) {
      let live = activeId;
      return {
        requireAccount: vi.fn(async () => ({})),
        workerDeployments: vi.fn(async () => [{ id: "d", versions: [{ version_id: live, percentage: 100 }] }]),
        workerVersionDetails: vi.fn(async (_a: string, _s: string, version: string): Promise<WorkerVersion> => version === activeId ? old() : {
          id: stagedId, migration_tag: "v4", annotations: { "workers/tag": sha },
          bindings: [...old().bindings!, ai, ledger, { type: "plain_text", name: "INSIGHTFLARE_DEPLOYMENT_SHA", text: sha }]
        }),
        uploadWorkerAssets: vi.fn(async () => { if (options.drift) live = stagedId; return "jwt"; }),
        uploadWorkerVersion: vi.fn(),
        uploadWorkerLive: vi.fn(async (_a: string, _s: string, _input: WorkerVersionUpload) => { if (!options.ignored) live = stagedId; })
      };
    }
    it("uploads class, migration and binding at once and verifies the live version", async () => {
      const c = client();
      expect(await uploadUpgradeLive(c, accountId, "insightflare", withAi(), reviewed)).toBe(stagedId);
      const input = c.uploadWorkerLive.mock.calls[0]![2];
      expect(input.migrations?.new_tag).toBe("v4");
      expect(input.bindings).toContainEqual(ledger);
      expect(input.assets?.jwt).toBe("jwt");
    });
    it("stops when the live version changed, and when nothing went live", async () => {
      const drifted = client({ drift: true });
      await expect(uploadUpgradeLive(drifted, accountId, "insightflare", withAi(), reviewed)).rejects.toThrow("changed since the review");
      expect(drifted.uploadWorkerLive).not.toHaveBeenCalled();
      await expect(uploadUpgradeLive(client({ ignored: true }), accountId, "insightflare", withAi(), reviewed)).rejects.toThrow("did not confirm");
    });
  });
  it("accepts releases without Workers AI and rejects malformed declarations", () => {
    expect(releasePlatformBindings({})).toEqual([]);
    for (const bad of [{ ai: "AI" }, { ai: [1] }, { ai: ["AI", "AI"] }, { durableObjects: [{ name: "X" }] }, { durableObjects: [null] }]) {
      expect(() => releasePlatformBindings(bad)).toThrow("binding manifest");
    }
  });
});

describe("non-promoting Worker stage orchestration", () => {
  it("authorizes, inspects, uploads static files, rechecks version, stages, and confirms no traffic change", async () => {
    const { client, operations } = simulatedClient();
    const result = await stageReviewedUpgrade(client, accountId, pack(), reviewed);
    expect(result).toEqual({
      stagedVersionId: stagedId,
      sourceSha: sha,
      artifactDigest: digest,
      activeVersionUnchanged: true,
      bindingsVerified: true,
      migrationTagVerified: true,
      canPromote: false
    });
    expect(operations).toEqual([
      "authorize", "read-deployments", "read-version",
      "upload-assets", "read-deployments", "stage-version", "read-deployments", "read-version"
    ]);
    expect(client.uploadWorkerVersion.mock.calls[0]?.[2]).toMatchObject({
      assets: { jwt: "temporary-assets-jwt" },
      annotations: { "workers/commit_sha": sha }
    });
  });

  it("refuses a same-size binary mutation before any Cloudflare upload", async () => {
    const altered = pack();
    const originalSize = altered.modules[0]!.content.byteLength;
    altered.modules[0]!.content[0] = 0;
    expect(altered.modules[0]!.content.byteLength).toBe(originalSize);
    const { client } = simulatedClient();
    await expect(stageReviewedUpgrade(client, accountId, altered, reviewed)).rejects.toThrow("actual build content differs");
    expect(client.uploadWorkerAssets).not.toHaveBeenCalled();
    expect(client.uploadWorkerVersion).not.toHaveBeenCalled();
  });

  it("does not stage if deployment changed during asset transfer", async () => {
    const { client } = simulatedClient({ driftBeforeUpload: true });
    await expect(stageReviewedUpgrade(client, accountId, pack(), reviewed)).rejects.toThrow("during asset transfer");
    expect(client.uploadWorkerVersion).not.toHaveBeenCalled();
  });

  it("rejects a version upload that unexpectedly altered the active deployment", async () => {
    const { client } = simulatedClient({ driftAfterUpload: true });
    await expect(stageReviewedUpgrade(client, accountId, pack(), reviewed)).rejects.toThrow("changed unexpectedly");
  });

  it.each([
    { missingSecret: true }, { badTag: true }, { badMarker: true }, { wrongDbResource: true }
  ])("rejects a staged version whose verified bindings or SHA are incomplete", async options => {
    const { client } = simulatedClient(options);
    await expect(stageReviewedUpgrade(client, accountId, pack(), reviewed)).rejects.toThrow();
  });

  it("does not stage an arbitrary Worker name", async () => {
    const { client } = simulatedClient();
    await expect(stageReviewedUpgrade(client, accountId, pack(), reviewed, "another")).rejects.toThrow("official");
    expect(client.requireAccount).not.toHaveBeenCalled();
  });
});
