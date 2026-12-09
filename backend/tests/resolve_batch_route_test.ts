import assert from "node:assert/strict";
import type { BackendArtifact } from "../src/contracts/artifacts.ts";
import { ejemplo } from "../src/engine/ejemplo.ts";
import { createFakeEngine } from "../src/engine/fake.ts";
import type { Engine } from "../src/engine/types.ts";
import { buildApp, TestClient } from "./helpers/app.ts";
import { createTestDb } from "./helpers/db.ts";

Deno.test("Corregir todas: una propuesta cierra varias inconsistencias de una etapa", async (t) => {
  const db = await createTestDb();
  const engine: Engine = {
    ...createFakeEngine(),
    resolveInconsistencies: () =>
      Promise.resolve({
        kind: "fix" as const,
        changes: [{ stage: "backend" as const, artifact: ejemplo().stages.backend! }],
        summary: "Vuelve a agregar EP-2 y EP-5.",
      }),
  };
  const app = buildApp({ sql: db.sql, engine });
  const ana = new TestClient(app);
  try {
    await ana.register("ana@example.com", "Ana");
    const projectId =
      (await (await ana.post("/api/projects", { name: "Salas", initialIdea: "x" })).json()).project
        .id as string;
    const base = `/api/projects/${projectId}`;
    const stage = async (k: string) => (await (await ana.get(`${base}/stages/${k}`)).json()).stage;
    for (const k of ["definition", "database", "backend", "frontend", "architecture"]) {
      await ana.post(`${base}/stages/${k}/generate`);
      if (k === "backend") {
        const be = structuredClone(ejemplo().stages.backend!) as BackendArtifact;
        be.endpoints = be.endpoints.filter((e) => e.id !== "EP-2" && e.id !== "EP-5");
        await ana.put(`${base}/stages/backend`, {
          version: (await stage("backend")).version,
          artifact: be,
        });
      }
      await ana.post(`${base}/stages/${k}/approve`, { version: (await stage(k)).version });
    }
    const check = await (await ana.post(`${base}/consistency-check`)).json();
    const ids = check.inconsistencies
      .filter((i: { description: string }) => / llama a EP-[25],/.test(i.description))
      .map((i: { id: string }) => i.id);
    assert.equal(ids.length, 2);

    await t.step("valida la lista de ids", async () => {
      assert.equal(
        (await ana.post(`${base}/inconsistencies/resolution-batch`, { ids: [] })).status,
        422,
      );
      assert.equal(
        (await ana.post(`${base}/inconsistencies/resolution-batch`, { ids: [ids[0], ids[0]] }))
          .status,
        422,
      );
    });

    await t.step("propone y aplica una sola corrección para las dos", async () => {
      const res = await ana.post(`${base}/inconsistencies/resolution-batch`, { ids });
      assert.equal(res.status, 200);
      const { resolution } = await res.json();
      assert.equal(resolution.kind, "fix");
      assert.deepEqual([...resolution.inconsistencyIds].sort(), [...ids].sort());
      assert.deepEqual(resolution.stages[0].changes.sort(), [
        "Agrega EP-2 en endpoints",
        "Agrega EP-5 en endpoints",
      ]);

      const applied = await ana.post(`${base}/inconsistencies/resolution-batch/apply`, {
        ids,
        summary: resolution.summary,
        changes: resolution.stages.map((
          s: { stage: string; baseVersion: number; artifact: unknown },
        ) => ({
          stage: s.stage,
          version: s.baseVersion,
          artifact: s.artifact,
        })),
      });
      assert.equal(applied.status, 200);
      const body = await applied.json();
      assert.equal(body.stages[0].status, "approved");
      assert.ok(!body.inconsistencies.some((i: { id: string }) => ids.includes(i.id)));
      assert.equal((await stage("frontend")).status, "approved");
    });
  } finally {
    await db.close();
  }
});
