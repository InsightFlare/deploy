import { describe, expect, it, vi } from "vitest";
import { bridgeModule, deployClassBridge, planClassBridge, type ClassBridgeClient } from "../src/core/class-bridge";
import { advanceRun, createRun, retryRun } from "../src/core/pipeline";
import { CloudflareClient, type WorkerVersion } from "../src/providers/cloudflare/client";

const accountId = "a".repeat(32);
const sha = "d".repeat(40);
const id = (n: number) => `${n}23e105f-2a42-4f8b-a1c1-73f6a2a30c0f`;
const migrations = { old_tag: "v3", new_tag: "v4", steps: [{ new_sqlite_classes: ["AiUsageLedger"] }] };
const missing = [{ type: "durable_object_namespace", class_name: "AiUsageLedger" }];
const bridge = { migrations, classes: ["AiUsageLedger"] };
const bindings = [
  { name: "DB", type: "d1", database_id: "db" }, { name: "ASSETS", type: "assets" }, { name: "MAIN_SECRET", type: "secret_text" }
];

describe("planning the bridge", () => {
  it("is only needed to bind a class that the pending migrations create", () => {
    expect(planClassBridge(migrations, missing, [])).toEqual(bridge);
    expect(planClassBridge(null, missing, [])).toBeNull();
    expect(planClassBridge(migrations, [{ type: "ai" }], [])).toBeNull();
    expect(planClassBridge(migrations, [{ type: "durable_object_namespace", class_name: "Older" }], [])).toBeNull();
  });
  it("skips classes that do not survive and refuses to remove one in use", () => {
    const steps = { new_tag: "v4", steps: [{ new_sqlite_classes: ["Sampler"] }, { deleted_classes: ["Sampler"] }, { new_sqlite_classes: ["AiUsageLedger"] }] };
    expect(planClassBridge(steps, missing, [])?.classes).toEqual(["AiUsageLedger"]);
    expect(() => planClassBridge(steps, missing, [{ name: "S", type: "durable_object_namespace", class_name: "Sampler" }])).toThrow("still in use");
    expect(() => planClassBridge({ new_tag: "v4", steps: [{ renamed_classes: [{ from: "A", to: "B" }] }, ...migrations.steps] }, missing, [])).toThrow("still in use");
  });
  it("re-exports the live code and adds empty classes", () => {
    expect(bridgeModule(["AiUsageLedger"], "index.js")).toBe(`import { DurableObject } from "cloudflare:workers";
export * from "./index.js";
export { default } from "./index.js";
export class AiUsageLedger extends DurableObject {}
`);
  });
});

function worker(newer: Array<Partial<WorkerVersion>> = [], options: { loseResponse?: boolean; dropSecret?: boolean } = {}) {
  let live = 1;
  const versions = new Map<string, WorkerVersion>([[id(1), { id: id(1), number: 5, main_module: "index.js", migration_tag: "v3", bindings }]]);
  newer.forEach((item, i) => versions.set(id(i + 2), { id: id(i + 2), number: 6 + i, ...item }));
  const client = {
    workerDeployments: vi.fn(async () => [{ id: "d", strategy: "percentage" as const, versions: [{ version_id: id(live), percentage: 100 }] }]),
    workerVersionDetails: vi.fn(async (_a: string, _s: string, version: string) => versions.get(version)!),
    // The list carries no annotations.
    workerVersions: vi.fn(async () => [...versions.values()].reverse().map(({ annotations: _, ...item }) => item)),
    uploadClassBridge: vi.fn(async (_a: string, _s: string, input: { mainModule: string }) => {
      live = 9;
      versions.set(id(9), { id: id(9), number: 99, main_module: input.mainModule, migration_tag: "v4",
        bindings: options.dropSecret ? bindings.slice(0, 2) : bindings });
      if (options.loseResponse) throw new Error("lost response");
    })
  };
  return client as typeof client & ClassBridgeClient;
}
const deploy = (client: ClassBridgeClient, expected = id(1)) => deployClassBridge(client, accountId, "insightflare", bridge, expected, sha);

describe("deploying the bridge", () => {
  it("puts the live code back with the new class", async () => {
    const client = worker();
    expect(await deploy(client)).toBe(id(9));
    expect(client.uploadClassBridge.mock.calls[0]![2]).toMatchObject({ versionId: id(1), mainModule: "insightflare-bridge-v4.js", migrations });
  });
  it("finds the bridge again when the response was lost", async () => {
    const client = worker([], { loseResponse: true });
    await expect(deploy(client)).rejects.toThrow("lost response");
    expect(await deploy(client)).toBe(id(9));
    expect(client.uploadClassBridge).toHaveBeenCalledTimes(1);
  });
  it("stops when another version went live", async () => {
    const client = worker();
    await expect(deploy(client, id(2))).rejects.toThrow("changed since the review");
    expect(client.uploadClassBridge).not.toHaveBeenCalled();
  });
  it("has no bridge when a rejected update would lend its assets", async () => {
    const client = worker([{ annotations: { "workers/message": "InsightFlare Deploy | " + sha } }]);
    expect(await deploy(client)).toBeNull();
    expect(client.uploadClassBridge).not.toHaveBeenCalled();
  });
  it("stops at a newer version that somebody else uploaded", async () => {
    const client = worker([{ annotations: { "workers/message": "InsightFlare Deploy | " + sha } }, { annotations: {} }]);
    await expect(deploy(client)).rejects.toThrow("outside InsightFlare Deploy");
    expect(client.uploadClassBridge).not.toHaveBeenCalled();
  });
  it("reports a binding that did not survive", async () => {
    await expect(deploy(worker([], { dropSecret: true }))).rejects.toThrow("missing MAIN_SECRET");
  });
});

describe("the prepare step of an update", () => {
  const start = (state: object) => {
    const run = createRun({ id: "run", intent: "update", accountId, sourceSha: sha, artifactDigest: "e".repeat(64), legacyAdoptionApproved: false, now: 0 });
    return { ...run, state, steps: run.steps.map(step => step.id === "verify" ? { ...step, status: "done" as const } : step) };
  };
  const deps = (client: ClassBridgeClient) => ({
    client: client as never, now: () => 1, adminPassword: async () => "", checkHealth: async () => true,
    loadRelease: vi.fn(async () => { throw new Error("must not be in memory with the live code"); })
  });
  it("is skipped when there is no new class", async () => {
    const client = worker();
    const next = await advanceRun(start({ previousVersionId: id(1) }), deps(client));
    expect(next.steps.find(step => step.id === "prepare")?.status).toBe("skipped");
    expect(client.uploadClassBridge).not.toHaveBeenCalled();
  });
  it("makes the bridge the version to go back to, also after a retry", async () => {
    const client = worker([], { loseResponse: true });
    const failed = await advanceRun(start({ previousVersionId: id(1), classBridge: bridge }), deps(client));
    expect(failed.failure?.step).toBe("prepare");
    const done = await advanceRun(retryRun(failed, 2), deps(client));
    expect(done.steps.find(step => step.id === "prepare")?.status).toBe("done");
    expect(done.state.previousVersionId).toBe(id(9));
  });
  it("warns when the update will have no way back", async () => {
    const client = worker([{ annotations: { "workers/message": "InsightFlare Deploy | " + sha } }]);
    const next = await advanceRun(start({ previousVersionId: id(1), classBridge: bridge }), deps(client));
    expect(next.steps.find(step => step.id === "prepare")).toMatchObject({ status: "warning", note: { code: "NO_ROLLBACK" } });
    expect(next.state).toMatchObject({ liveUpload: true, previousVersionId: id(1) });
  });
});

describe("an update without a way back", () => {
  const update = (stepId: string, state: object, client: object, healthy = true) => {
    const run = createRun({ id: "run", intent: "update", accountId, sourceSha: sha, artifactDigest: "e".repeat(64), legacyAdoptionApproved: false, now: 0 });
    return advanceRun({ ...run, state: { liveUpload: true, classBridge: bridge, ...state },
      steps: run.steps.map(step => step.id === stepId ? step : { ...step, status: "done" as const }) }, {
      client: client as never, now: () => 1, adminPassword: async () => "", checkHealth: async () => healthy,
      loadRelease: async () => ({ migrations: [], artifact: {} }) as never
    });
  };
  it("recognises its own upload when the response was lost", async () => {
    const client = {
      settings: async () => bindings,
      workerDeployments: async () => [{ id: "d", versions: [{ version_id: id(2), percentage: 100 }] }],
      workerVersionDetails: async () => ({ id: id(2), migration_tag: "v4", annotations: { "workers/tag": sha } }),
      uploadWorkerLive: vi.fn()
    };
    const next = await update("stage", { previousVersionId: id(1) }, client);
    expect(next.steps.find(step => step.id === "stage")?.status).toBe("done");
    expect(next.state.stagedVersionId).toBe(id(2));
    expect(next.state.previousVersionId).toBeUndefined();
    expect(client.uploadWorkerLive).not.toHaveBeenCalled();
  });
  it("says that a version that fails its health check stays live", async () => {
    const client = { createWorkerDeployment: vi.fn(), workerDomains: async () => [] };
    const next = await update("health", { workerUrl: "https://x.workers.dev", healthAttempts: 7 }, client, false);
    expect(next.failure).toMatchObject({ step: "health", code: "UNAVAILABLE" });
    expect(next.failure?.message).toContain("still live");
    expect(client.createWorkerDeployment).not.toHaveBeenCalled();
  });
});

describe("the bridge upload", () => {
  const live = {
    id: id(1), main_module: "index.js", compatibility_date: "2026-03-01", compatibility_flags: ["nodejs_compat"], bindings,
    modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {}") },
      { name: "x.wasm", content_type: "application/wasm", content_base64: btoa("\u0000ÿ") }]
  };
  async function upload(version: object = live) {
    let form: FormData | undefined;
    const http = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url);
      if (init?.method === "PUT") { form = init.body as FormData; return Response.json({ success: true, result: {} }); }
      const result = path.endsWith("/settings") ? { observability: { enabled: true }, tags: ["insightflare-deploy"], limits: null, bindings: [] }
        : path.includes("include=modules") ? version : { id: "f".repeat(32), name: "insightflare" };
      return Response.json({ success: true, result });
    });
    await new CloudflareClient("t".repeat(40), http as typeof fetch).uploadClassBridge(accountId, "insightflare",
      { versionId: id(1), mainModule: "insightflare-bridge-v4.js", wrapper: main => bridgeModule(["AiUsageLedger"], main), migrations, message: "InsightFlare Deploy | x" });
    return form!;
  }
  it("keeps code, assets, bindings and Worker settings", async () => {
    const form = await upload();
    expect(JSON.parse(await (form.get("metadata") as File).text())).toEqual({
      observability: { enabled: true }, tags: ["insightflare-deploy"],
      main_module: "insightflare-bridge-v4.js", compatibility_date: "2026-03-01", compatibility_flags: ["nodejs_compat"],
      bindings: [{ type: "inherit", name: "DB" }, { type: "inherit", name: "MAIN_SECRET" }, { type: "assets", name: "ASSETS" }],
      migrations, keep_assets: true, annotations: { "workers/message": "InsightFlare Deploy | x" }
    });
    expect(await (form.get("index.js") as File).text()).toBe("export default {}");
    expect([...new Uint8Array(await (form.get("x.wasm") as File).arrayBuffer())]).toEqual([0, 255]);
    expect(await (form.get("insightflare-bridge-v4.js") as File).text()).toContain('export * from "./index.js"');
  });
  it("uploads a live version with bindings from the latest upload", async () => {
    let form: FormData | undefined;
    const http = async (url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "PUT") form = init.body as FormData;
      return Response.json({ success: true, result: String(url).endsWith("/settings") ? { logpush: false, observability: { enabled: true } } : {} });
    };
    await new CloudflareClient("t".repeat(40), http as typeof fetch).uploadWorkerLive(accountId, "insightflare", {
      mainModule: "index.js", compatibilityDate: "2026-03-01", compatibilityFlags: [], migrations,
      modules: [{ name: "index.js", contentType: "application/javascript+module", content: new Uint8Array([97]) }],
      bindings: [{ type: "inherit", name: "DB", version_id: id(1) }, { type: "ai", name: "AI" }], assets: { jwt: "jwt" },
      annotations: { "workers/commit_sha": sha, "workers/repository_url": "https://github.com/RavelloH/InsightFlare" }
    });
    expect(JSON.parse(await (form!.get("metadata") as File).text())).toMatchObject({
      logpush: false, observability: { enabled: true }, migrations, assets: { jwt: "jwt" },
      bindings: [{ type: "inherit", name: "DB" }, { type: "ai", name: "AI" }], annotations: { "workers/tag": sha }
    });
    expect(await (form!.get("index.js") as File).text()).toBe("a");
  });
  it("refuses incomplete code", async () => {
    await expect(upload({ ...live, modules: live.modules.slice(1) })).rejects.toThrow("complete code");
    await expect(upload({ ...live, modules: undefined })).rejects.toThrow("complete code");
  });
});
