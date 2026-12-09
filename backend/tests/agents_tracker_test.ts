import assert from "node:assert/strict";
import { assertIdle, recentOutcomes, runAgent, runningAgents } from "../src/agents/tracker.ts";
import { ApiError } from "../src/http/errors.ts";

Deno.test("el tracker expone el target y no deja lanzar dos veces el mismo trabajo", async () => {
  const project = crypto.randomUUID();
  let finish!: () => void;
  const first = runAgent(
    project,
    { agent: "arquitecto-datos", task: "Generando", userName: "Joaco", target: "stage:database" },
    () => new Promise<string>((r) => (finish = () => r("ok"))),
  );
  assert.equal(runningAgents(project)[0].target, "stage:database");

  await assert.rejects(
    runAgent(
      project,
      { agent: "arquitecto-datos", task: "Generando", userName: "Ana", target: "stage:database" },
      () => Promise.resolve("dup"),
    ),
    (e) => e instanceof ApiError && /lo pidió Joaco/.test(e.message),
  );
  assert.throws(() => assertIdle(project, "stage:database"), ApiError);
  // Otro trabajo distinto sí puede correr a la vez.
  assert.equal(
    await runAgent(
      project,
      { agent: "disenador-api", task: "Generando", userName: "Ana", target: "stage:backend" },
      () => Promise.resolve("otro"),
    ),
    "otro",
  );

  finish();
  assert.equal(await first, "ok");
  assert.deepEqual(runningAgents(project), []);
  assertIdle(project, "stage:database");
});

Deno.test("el tracker recuerda cómo terminó cada trabajo, con el error para el usuario", async () => {
  const project = crypto.randomUUID();
  await runAgent(
    project,
    { agent: "entrevistador", task: "Generando", userName: "Joaco", target: "stage:definition" },
    () => Promise.resolve("ok"),
  );
  await assert.rejects(runAgent(
    project,
    { agent: "disenador-api", task: "Generando", userName: "Joaco", target: "stage:backend" },
    () => Promise.reject(new ApiError("INTERNAL", "La respuesta de la IA se cortó por largo.")),
  ));
  await assert.rejects(runAgent(
    project,
    { agent: "auditor", task: "Auditando", userName: "Joaco", target: "audit" },
    () => Promise.reject(new Error("detalle interno con datos")),
  ));

  const byTarget = new Map(recentOutcomes(project).map((o) => [o.target, o]));
  assert.equal(byTarget.get("stage:definition")?.ok, true);
  assert.equal(byTarget.get("stage:backend")?.ok, false);
  assert.match(byTarget.get("stage:backend")!.message!, /se cortó por largo/);
  // Un error inesperado no expone su detalle.
  assert.equal(byTarget.get("audit")?.message, "Error interno al trabajar con la IA.");
  // Pasados 15 minutos se olvidan.
  assert.deepEqual(recentOutcomes(project, Date.now() + 16 * 60_000), []);
});
