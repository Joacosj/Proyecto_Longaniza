import assert from "node:assert/strict";
import type { BackendArtifact, FrontendArtifact } from "../src/contracts/artifacts.ts";
import { ejemplo } from "../src/engine/ejemplo.ts";
import { createFakeEngine } from "../src/engine/fake.ts";
import type { Engine } from "../src/engine/types.ts";
import { buildApp, TestClient } from "./helpers/app.ts";
import { createTestDb } from "./helpers/db.ts";

/** Backend del ejemplo sin EP-2: la pantalla SCR-3 sigue llamándolo (inconsistencia crítica). */
function backendSinEp2(): BackendArtifact {
  const be = structuredClone(ejemplo().stages.backend!);
  be.endpoints = be.endpoints.filter((e) => e.id !== "EP-2");
  return be;
}

/** Frontend del ejemplo con un texto ajustado (cambio menor en una segunda etapa). */
function frontendAjustado(): FrontendArtifact {
  const fe = structuredClone(ejemplo().stages.frontend!);
  fe.screens[0].purpose += " Incluye el acceso a confirmar reservas.";
  return fe;
}

Deno.test("Resolver con IA: corrige varias etapas aprobadas y las deja aprobadas", async (t) => {
  const db = await createTestDb();
  const engine: Engine = {
    ...createFakeEngine(),
    resolveInconsistency: () =>
      Promise.resolve({
        kind: "fix" as const,
        changes: [
          { stage: "backend" as const, artifact: ejemplo().stages.backend! },
          { stage: "frontend" as const, artifact: frontendAjustado() },
        ],
        summary: "Vuelve a agregar EP-2 y menciona la acción en la pantalla.",
      }),
  };
  const app = buildApp({ sql: db.sql, engine });
  const ana = new TestClient(app);

  try {
    await ana.register("ana@example.com", "Ana");
    const created = await ana.post("/api/projects", { name: "Salas", initialIdea: "Reservas" });
    const projectId = (await created.json()).project.id as string;
    const base = `/api/projects/${projectId}`;
    const stage = async (k: string) => (await (await ana.get(`${base}/stages/${k}`)).json()).stage;
    const approve = async (k: string) => {
      const res = await ana.post(`${base}/stages/${k}/approve`, {
        version: (await stage(k)).version,
      });
      assert.equal(res.status, 200, `aprobar ${k}`);
    };

    for (const k of ["definition", "database", "backend", "frontend", "architecture"]) {
      assert.equal((await ana.post(`${base}/stages/${k}/generate`)).status, 200, `generar ${k}`);
      if (k === "backend") {
        const put = await ana.put(`${base}/stages/backend`, {
          version: (await stage("backend")).version,
          artifact: backendSinEp2(),
        });
        assert.equal(put.status, 200);
      }
      await approve(k);
    }
    const check = await (await ana.post(`${base}/consistency-check`)).json();
    const inc = check.inconsistencies.find((i: { description: string }) =>
      i.description.includes("llama a EP-2")
    );
    assert.ok(inc, "debe existir la inconsistencia crítica por EP-2");

    type Proposal = {
      kind: string;
      summary: string;
      stages: {
        stage: string;
        artifact: unknown;
        baseVersion: number;
        wasApproved: boolean;
        changes: string[];
      }[];
    };
    let proposal: Proposal;
    const changesOf = (p: Proposal) =>
      p.stages.map((s) => ({ stage: s.stage, version: s.baseVersion, artifact: s.artifact }));

    await t.step("la propuesta no guarda nada y describe los cambios por etapa", async () => {
      const res = await ana.post(`${base}/inconsistencies/${inc.id}/resolution`);
      assert.equal(res.status, 200);
      proposal = (await res.json()).resolution;
      assert.equal(proposal.kind, "fix");
      assert.deepEqual(proposal.stages.map((s) => s.stage), ["backend", "frontend"]);
      assert.ok(proposal.stages.every((s) => s.wasApproved));
      assert.ok(proposal.stages[0].changes.includes("Agrega EP-2 en endpoints"));
      assert.equal((await stage("backend")).version, proposal.stages[0].baseVersion);
    });

    await t.step("el servidor rechaza cambios que no resuelven o que no son válidos", async () => {
      const sinResolver = await ana.post(`${base}/inconsistencies/${inc.id}/resolution/apply`, {
        changes: [{
          stage: "backend",
          version: proposal.stages[0].baseVersion,
          artifact: backendSinEp2(),
        }],
      });
      assert.equal(sinResolver.status, 409);

      const invalido = await ana.post(`${base}/inconsistencies/${inc.id}/resolution/apply`, {
        changes: [{
          stage: "backend",
          version: proposal.stages[0].baseVersion,
          artifact: { endpoints: "x" },
        }],
      });
      assert.equal(invalido.status, 422);

      const definicion = await ana.post(`${base}/inconsistencies/${inc.id}/resolution/apply`, {
        changes: [{ stage: "definition", version: 1, artifact: {} }],
      });
      assert.equal(definicion.status, 422);

      const versionVieja = await ana.post(`${base}/inconsistencies/${inc.id}/resolution/apply`, {
        changes: changesOf(proposal).map((c) => ({ ...c, version: c.version - 1 })),
      });
      assert.equal(versionVieja.status, 409);
    });

    await t.step(
      "aplicar guarda las dos etapas aprobadas por Ana y la arquitectura sigue aprobada",
      async () => {
        const res = await ana.post(`${base}/inconsistencies/${inc.id}/resolution/apply`, {
          changes: changesOf(proposal),
          summary: proposal.summary,
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.deepEqual(body.stages.map((s: { kind: string }) => s.kind), ["backend", "frontend"]);
        for (const s of body.stages) {
          assert.equal(s.status, "approved");
          assert.equal(s.approvedBy.name, "Ana");
        }
        assert.equal((await stage("architecture")).status, "approved");
        assert.ok(!body.inconsistencies.some((i: { id: string }) => i.id === inc.id));
        const be = (await stage("backend")).artifact as BackendArtifact;
        assert.ok(be.endpoints.some((e) => e.id === "EP-2"));

        const audit = (await (await ana.get(`${base}/audit`)).json()).entries;
        assert.ok(JSON.stringify(audit).includes("inconsistency.ai_resolved"));
      },
    );

    await t.step("una inconsistencia ya resuelta no se vuelve a resolver", async () => {
      const res = await ana.post(`${base}/inconsistencies/${inc.id}/resolution`);
      assert.equal(res.status, 409);
    });
  } finally {
    await db.close();
  }
});
