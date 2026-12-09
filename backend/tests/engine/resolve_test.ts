import assert from "node:assert/strict";
import type { FrontendArtifact } from "../../src/contracts/artifacts.ts";
import { checkConsistency } from "../../src/engine/consistency.ts";
import type { JsonCompleter } from "../../src/engine/definition.ts";
import { ejemplo } from "../../src/engine/ejemplo.ts";
import { generateStage } from "../../src/engine/generate.ts";
import {
  describeChanges,
  groupStage,
  resolveInconsistencies,
  resolveInconsistency,
  targetStage,
} from "../../src/engine/resolve.ts";

/** IA simulada con los mismos 3 intentos que completeJson. */
function fakeAi(responses: unknown[]) {
  const errors: string[] = [];
  const prompts: string[] = [];
  const complete: JsonCompleter = (opts) => {
    prompts.push(opts.messages[0]?.content ?? "");
    for (let attempt = 0; attempt < 3; attempt++) {
      const next = responses.shift();
      if (next === undefined) break;
      try {
        return Promise.resolve(opts.validate(next));
      } catch (e) {
        errors.push((e as Error).message);
      }
    }
    return Promise.reject(new Error("respuesta inválida: " + errors.at(-1)));
  };
  return { complete, errors, prompts };
}

/** Quita la única acción que llama a un endpoint, para que quede sin pantalla. */
function sinUnEndpoint(): { fe: FrontendArtifact; endpointId: string } {
  const fe = structuredClone(ejemplo().stages.frontend!);
  const uses = new Map<string, number>();
  fe.screens.forEach((s) =>
    s.actions.forEach((a) =>
      a.endpointId && uses.set(a.endpointId, (uses.get(a.endpointId) ?? 0) + 1)
    )
  );
  const endpointId = [...uses].find(([, n]) => n === 1)![0];
  fe.screens.forEach((s) => s.actions = s.actions.filter((a) => a.endpointId !== endpointId));
  return { fe, endpointId };
}

/** Proyecto de ejemplo sin EP-2 en el backend: SCR-3 sigue llamándolo (crítica). */
function sinEp2() {
  const ctx = ejemplo();
  const ep2 = ctx.stages.backend!.endpoints.find((e) => e.id === "EP-2")!;
  ctx.stages.backend!.endpoints = ctx.stages.backend!.endpoints.filter((e) => e.id !== "EP-2");
  const inc = checkConsistency(ctx).find((i) => i.description.includes("llama a EP-2"))!;
  return { ctx, ep2, inc };
}

Deno.test("resolver: corrige una etapa ANTERIOR a la más tardía (agrega el endpoint que falta)", async () => {
  const { ctx, ep2, inc } = sinEp2();
  assert.deepEqual([...inc.stages].sort(), ["backend", "frontend"]);
  const ai = fakeAi([{
    action: "fix",
    summary: "Vuelve a agregar EP-2",
    edits: [{ stage: "backend", op: "upsert", item: ep2 }],
  }]);
  const out = await resolveInconsistency(ai.complete, { context: ctx, inconsistency: inc });
  assert.equal(out.kind, "fix");
  if (out.kind === "fix") {
    assert.deepEqual(out.changes.map((c) => c.stage), ["backend"]);
    const eps = (out.changes[0].artifact as { endpoints: { id: string }[] }).endpoints;
    assert.ok(eps.some((e) => e.id === "EP-2"));
  }
  assert.match(ai.prompts[0], /Etapa backend \(puedes cambiar\)/);
  assert.match(ai.prompts[0], /Etapa frontend \(puedes cambiar\)/);
  assert.match(ai.prompts[0], /Etapa database \(no la cambies\)/);
});

Deno.test("resolver: cambia dos etapas a la vez; si falta una, la corrección vuelve a la IA", async () => {
  const ctx = ejemplo();
  const base = ctx.stages.backend!.endpoints.find((e) => e.id === "EP-5")!;
  const nuevo = {
    ...base,
    id: "EP-8",
    path: "/rooms/archived",
    summary: "Crea una sala archivada",
  };
  const pantalla = structuredClone(
    ctx.stages.frontend!.screens.find((s) => s.actions.some((a) => a.endpointId === "EP-5"))!,
  );
  pantalla.actions.push({ label: "Archivar sala", endpointId: "EP-8" });
  const inc = {
    severity: "warning" as const,
    stages: ["backend", "frontend"] as ("backend" | "frontend")[],
    description: "[Auditor] No hay forma de archivar una sala",
  };
  const ai = fakeAi([
    // 1º intento: solo el endpoint → queda sin pantalla (inconsistencia nueva) → se rechaza.
    {
      action: "fix",
      summary: "Agrega EP-8",
      edits: [{ stage: "backend", op: "upsert", item: nuevo }],
    },
    {
      action: "fix",
      summary: "Agrega EP-8 y su botón",
      edits: [
        { stage: "backend", op: "upsert", item: nuevo },
        { stage: "frontend", op: "upsert", item: pantalla },
      ],
    },
  ]);
  const out = await resolveInconsistency(ai.complete, { context: ctx, inconsistency: inc });
  assert.match(ai.errors[0], /crea inconsistencias nuevas/);
  assert.equal(out.kind, "fix");
  if (out.kind === "fix") {
    assert.deepEqual(out.changes.map((c) => c.stage), ["backend", "frontend"]);
  }
});

Deno.test("resolver: rechaza ediciones a etapas no involucradas o a elementos inexistentes", async () => {
  const { ctx, ep2, inc } = sinEp2();
  const ai = fakeAi([
    {
      action: "fix",
      summary: "x",
      edits: [{ stage: "database", op: "set", field: "relationships", value: [] }],
    },
    { action: "fix", summary: "x", edits: [{ stage: "backend", op: "remove", id: "EP-77" }] },
    { action: "fix", summary: "ok", edits: [{ stage: "backend", op: "upsert", item: ep2 }] },
  ]);
  const out = await resolveInconsistency(ai.complete, { context: ctx, inconsistency: inc });
  assert.match(ai.errors[0], /stage debe ser uno de: backend, frontend/);
  assert.match(ai.errors[1], /no existe endpoint EP-77/);
  assert.equal(out.kind, "fix");
});

Deno.test("resolver: si hace falta cambiar la definición, devuelve manual sin tocar etapas", async () => {
  const { ctx, inc } = sinEp2();
  const ai = fakeAi([{ action: "manual", stage: "definition", explanation: "Falta un rol." }]);
  const out = await resolveInconsistency(ai.complete, { context: ctx, inconsistency: inc });
  assert.deepEqual(out, { kind: "manual", stage: "definition", explanation: "Falta un rol." });

  const soloDef = {
    severity: "warning" as const,
    stages: ["definition" as const],
    description: "x",
  };
  const sinIa = fakeAi([]);
  const out2 = await resolveInconsistency(sinIa.complete, { context: ctx, inconsistency: soloDef });
  assert.equal(out2.kind, "manual");
  assert.equal(sinIa.prompts.length, 0, "no llama a la IA");
  assert.equal(targetStage(inc), "frontend");
});

Deno.test("describeChanges lista lo agregado, modificado y quitado por id", () => {
  const before = {
    screens: [{ id: "SCR-1", name: "A" }, { id: "SCR-2", name: "B" }],
    entryScreenId: "SCR-1",
  };
  const after = {
    screens: [{ id: "SCR-1", name: "A2" }, { id: "SCR-3", name: "C" }],
    entryScreenId: "SCR-1",
  };
  assert.deepEqual(describeChanges(before, after), [
    "Modifica SCR-1 en screens",
    "Agrega SCR-3 en screens",
    "Quita SCR-2 de screens",
  ]);
});

Deno.test("prevención: una advertencia arreglable en la etapa se devuelve a la IA antes de aceptarla", async () => {
  const { fe } = sinUnEndpoint();
  const ctx = ejemplo();
  delete ctx.stages.frontend;
  delete ctx.stages.architecture;
  const ai = fakeAi([
    { artifact: fe, questions: [] },
    { artifact: ejemplo().stages.frontend, questions: [] },
  ]);
  const out = await generateStage(ai.complete, { context: ctx, stage: "frontend" });
  assert.match(ai.errors[0], /advertencias que puedes resolver/);
  assert.equal(JSON.stringify(out.artifact), JSON.stringify(ejemplo().stages.frontend));
});

Deno.test("prevención: en el último intento se acepta con la advertencia, para no trabar", async () => {
  const { fe } = sinUnEndpoint();
  const ctx = ejemplo();
  delete ctx.stages.frontend;
  delete ctx.stages.architecture;
  const r = { artifact: fe, questions: [] };
  const ai = fakeAi([r, r, r]);
  const out = await generateStage(ai.complete, { context: ctx, stage: "frontend" });
  assert.equal(ai.errors.length, 2);
  assert.ok(out.artifact);
});

Deno.test("describeChanges no marca cambios por el orden de las claves (jsonb)", () => {
  const before = { endpoints: [{ id: "EP-1", path: "/a", method: "GET" }] };
  const after = {
    endpoints: [{ method: "GET", id: "EP-1", path: "/a" }, { id: "EP-2", path: "/b" }],
  };
  assert.deepEqual(describeChanges(before, after), ["Agrega EP-2 en endpoints"]);
});

Deno.test("resolver en lote: una corrección cierra varias inconsistencias; si deja una, vuelve a la IA", async () => {
  const ctx = ejemplo();
  const ep2 = ctx.stages.backend!.endpoints.find((e) => e.id === "EP-2")!;
  const ep5 = ctx.stages.backend!.endpoints.find((e) => e.id === "EP-5")!;
  ctx.stages.backend!.endpoints = ctx.stages.backend!.endpoints.filter((e) =>
    e.id !== "EP-2" && e.id !== "EP-5"
  );
  const incs = checkConsistency(ctx).filter((i) => / llama a EP-[25],/.test(i.description));
  assert.equal(incs.length, 2);
  assert.ok(incs.every((i) => groupStage(i) === "backend"), "se agrupan en Backend");

  const ai = fakeAi([
    { action: "fix", summary: "solo EP-2", edits: [{ stage: "backend", op: "upsert", item: ep2 }] },
    {
      action: "fix",
      summary: "EP-2 y EP-5",
      edits: [
        { stage: "backend", op: "upsert", item: ep2 },
        { stage: "backend", op: "upsert", item: ep5 },
      ],
    },
  ]);
  const out = await resolveInconsistencies(ai.complete, { context: ctx, inconsistencies: incs });
  assert.match(ai.errors[0], /sigue presente/);
  assert.match(ai.prompts[0], /2 inconsistencias a resolver/);
  assert.equal(out.kind, "fix");
  if (out.kind === "fix") assert.deepEqual(out.changes.map((c) => c.stage), ["backend"]);
});
