import type { Context, Hono } from "hono";
import { STAGE_ORDER, type StageKind } from "../contracts/artifacts.ts";
import type { Sql } from "../db/client.ts";
import { isUuid, type ProjectEnv, requireProjectRole } from "../auth/roles.ts";
import { readJsonObject, Validator } from "../http/body.ts";
import { ApiError } from "../http/errors.ts";
import { auditRepo } from "../repositories/audit.ts";
import { buildProjectContext } from "../repositories/context.ts";
import { DOCUMENT_KINDS, type DocumentKind, documentsRepo } from "../repositories/documents.ts";
import { inconsistenciesRepo } from "../repositories/inconsistencies.ts";
import { questionsRepo } from "../repositories/questions.ts";
import { stagesRepo } from "../repositories/stages.ts";
import { inTransaction } from "../repositories/tx.ts";
import {
  checkResolution,
  describeChanges,
  isLaterStage,
  LATER_STAGES,
  type LaterStage,
  PARSERS,
} from "../engine/resolve.ts";
import { runAgent } from "../agents/tracker.ts";
import type { StageDeps } from "./stages.ts";

/** Las etapas con contenido; `review` no se aprueba para generar documentos. */
const CONTENT_STAGES = STAGE_ORDER.filter((k) => k !== "review");

const FILE_NAMES: Record<DocumentKind, string> = {
  product_spec: "especificacion-producto",
  architecture: "arquitectura",
};

export interface Pending {
  unapprovedStages: StageKind[];
  blockingQuestions: { id: string; stageKind: StageKind; text: string }[];
  criticalInconsistencies: { id: string; stages: StageKind[]; description: string }[];
}

/** Lo que impide generar los documentos finales. Vacío en las tres listas = se puede. */
export async function computePending(sql: Sql, projectId: string): Promise<Pending> {
  const stages = await stagesRepo(sql).list(projectId);
  const blocking = await questionsRepo(sql).openBlocking(projectId);
  const open = await inconsistenciesRepo(sql).list(projectId, "open");
  return {
    unapprovedStages: CONTENT_STAGES.filter((k) =>
      stages.find((s) => s.kind === k)?.status !== "approved"
    ),
    blockingQuestions: blocking.map((q) => ({ id: q.id, stageKind: q.stageKind, text: q.text })),
    criticalInconsistencies: open
      .filter((i) => i.severity === "critical")
      .map((i) => ({ id: i.id, stages: i.stages, description: i.description })),
  };
}

export const hasPending = (p: Pending) =>
  p.unapprovedStages.length + p.blockingQuestions.length + p.criticalInconsistencies.length > 0;

/** Corre el validador del motor y guarda el resultado. */
async function runConsistencyCheck(deps: StageDeps, projectId: string, userId: string) {
  const context = await buildProjectContext(deps.sql, projectId);
  const found = deps.engine.checkConsistency(context);
  return await inTransaction(deps.sql, async (tx) => {
    const result = await inconsistenciesRepo(tx).sync(projectId, found);
    await auditRepo(tx).log({
      projectId,
      userId,
      action: "consistency.checked",
      entityType: "project",
      entityId: projectId,
      detail: { found: found.length, ...result },
    });
    return result;
  });
}

/** Revisión final, validador de consistencia y documentos, dentro de un proyecto. */
export function registerReviewRoutes(r: Hono<ProjectEnv>, deps: StageDeps) {
  r.get("/:id/review", requireProjectRole(deps, "viewer"), async (c) => {
    const projectId = c.get("projectId");
    const pending = await computePending(deps.sql, projectId);
    return c.json({
      stages: await stagesRepo(deps.sql).list(projectId),
      pending,
      canGenerateDocuments: !hasPending(pending),
      inconsistencies: await inconsistenciesRepo(deps.sql).list(projectId, "open"),
      documents: await documentsRepo(deps.sql).list(projectId),
    });
  });

  r.post("/:id/consistency-check", requireProjectRole(deps, "editor"), async (c) => {
    const projectId = c.get("projectId");
    const result = await runConsistencyCheck(deps, projectId, c.get("user").id);
    return c.json({
      ...result,
      inconsistencies: await inconsistenciesRepo(deps.sql).list(projectId, "open"),
    });
  });

  r.patch("/:id/inconsistencies/:incId", requireProjectRole(deps, "editor"), async (c) => {
    const projectId = c.get("projectId");
    const incId = c.req.param("incId");
    const body = await readJsonObject(c);
    const v = new Validator(body);
    if (body.status !== "resolved") v.fail("status", 'Debe ser "resolved"');
    v.done();

    const inconsistency = await inTransaction(deps.sql, async (tx) => {
      const repo = inconsistenciesRepo(tx);
      const inc = isUuid(incId) ? await repo.find(projectId, incId) : undefined;
      if (!inc) throw new ApiError("NOT_FOUND", "La inconsistencia no existe en este proyecto");
      if (inc.status === "resolved") return inc;
      await repo.resolve(inc.id, c.get("user").id);
      await auditRepo(tx).log({
        projectId,
        userId: c.get("user").id,
        action: "inconsistency.resolved",
        entityType: "inconsistency",
        entityId: inc.id,
        detail: { severity: inc.severity, description: inc.description },
      });
      return (await repo.find(projectId, inc.id))!;
    });

    return c.json({ inconsistency });
  });

  // ---------------------------------------------------------------- Resolver con IA
  // Una inconsistencia (…/:incId/resolution) o varias a la vez (…/resolution-batch, por ejemplo
  // todas las de una etapa). 1) La IA propone ediciones (no se guarda nada). 2) El usuario
  // revisa y aplica: cada etapa cambiada queda como versión nueva; las que estaban aprobadas
  // quedan aprobadas por este clic y las demás no pierden su aprobación.
  const propose = async (
    c: Context<ProjectEnv>,
    incs: Awaited<ReturnType<typeof findOpenInconsistency>>[],
  ) => {
    const projectId = c.get("projectId");
    const context = await buildProjectContext(deps.sql, projectId);
    const result = await runAgent(
      projectId,
      {
        agent: "resolvedor",
        task: incs.length === 1
          ? "Buscando cómo resolver una inconsistencia"
          : `Buscando cómo resolver ${incs.length} inconsistencias a la vez`,
        userName: c.get("user").name,
        target: `resolve:${incs.map((i) => i.id).sort().join(",")}`,
      },
      () =>
        incs.length === 1
          ? deps.engine.resolveInconsistency({ context, inconsistency: incs[0] })
          : deps.engine.resolveInconsistencies({ context, inconsistencies: incs }),
    );
    if (result.kind === "manual") return { resolution: result };

    const repo = stagesRepo(deps.sql);
    const stages = [];
    for (const ch of result.changes) {
      const stage = await repo.get(projectId, ch.stage);
      if (!stage) throw new ApiError("NOT_FOUND", "Etapa inexistente");
      stages.push({
        stage: ch.stage,
        artifact: ch.artifact,
        baseVersion: stage.version,
        wasApproved: stage.status === "approved",
        changes: describeChanges(stage.artifact, ch.artifact),
      });
    }
    return {
      resolution: {
        kind: "fix",
        summary: result.summary,
        stages,
        inconsistencyIds: incs.map((i) => i.id),
      },
    };
  };

  r.post(
    "/:id/inconsistencies/:incId/resolution",
    requireProjectRole(deps, "editor"),
    async (c) => {
      const inc = await findOpenInconsistency(deps.sql, c.get("projectId"), c.req.param("incId"));
      return c.json(await propose(c, [inc]));
    },
  );

  r.post(
    "/:id/inconsistencies/resolution-batch",
    requireProjectRole(deps, "editor"),
    async (c) => {
      const ids = readIds(await readJsonObject(c));
      const incs = [];
      for (const id of ids) {
        incs.push(await findOpenInconsistency(deps.sql, c.get("projectId"), id));
      }
      return c.json(await propose(c, incs));
    },
  );

  const apply = async (c: Context<ProjectEnv>, incIds: string[], body: Record<string, unknown>) => {
    const projectId = c.get("projectId");
    const userId = c.get("user").id;
    const v = new Validator(body);
    const summary = typeof body.summary === "string" ? body.summary.slice(0, 500) : "";
    const raw = Array.isArray(body.changes) ? body.changes : [];
    if (raw.length === 0 || raw.length > LATER_STAGES.length) {
      v.fail("changes", "Debe traer entre 1 y 4 etapas");
    }
    const changes: { stage: LaterStage; version: number; artifact: unknown }[] = [];
    for (const [i, ch] of raw.entries()) {
      const o = (ch ?? {}) as Record<string, unknown>;
      if (!isLaterStage(o.stage)) v.fail(`changes[${i}].stage`, "Etapa inválida");
      else if (changes.some((x) => x.stage === o.stage)) {
        v.fail(`changes[${i}].stage`, "Etapa repetida");
      }
      if (!Number.isInteger(o.version)) v.fail(`changes[${i}].version`, "Debe ser un entero");
      if (typeof o.artifact !== "object" || o.artifact === null || Array.isArray(o.artifact)) {
        v.fail(`changes[${i}].artifact`, "Debe ser un objeto JSON");
      }
      if (isLaterStage(o.stage)) {
        changes.push({ stage: o.stage, version: o.version as number, artifact: o.artifact });
      }
    }
    v.done();

    // El servidor vuelve a validar todo: no se confía en lo que manda el navegador.
    for (const ch of changes) {
      try {
        ch.artifact = PARSERS[ch.stage](ch.artifact, ch.stage);
      } catch (e) {
        throw new ApiError(
          "VALIDATION_ERROR",
          `La etapa ${ch.stage} no es válida: ${(e as Error).message}`,
        );
      }
    }

    const out = await inTransaction(deps.sql, async (tx) => {
      const incs = [];
      for (const id of incIds) incs.push(await findOpenInconsistency(tx, projectId, id));
      const stages = stagesRepo(tx);
      const current = new Map<LaterStage, NonNullable<Awaited<ReturnType<typeof stages.get>>>>();
      for (const ch of changes) {
        const stage = await stages.get(projectId, ch.stage);
        if (!stage) throw new ApiError("NOT_FOUND", "Etapa inexistente");
        if (stage.version !== ch.version) {
          throw new ApiError(
            "CONFLICT",
            `La etapa ${ch.stage} cambió desde la propuesta: vuelve a pedir la corrección`,
            { stage: ch.stage, currentVersion: stage.version },
          );
        }
        current.set(ch.stage, stage);
      }

      const context = await buildProjectContext(tx, projectId);
      const { reason, after } = checkResolution(context, incs, changes);
      if (reason) throw new ApiError("CONFLICT", `El cambio no se puede aplicar: ${reason}`);

      const saved: { stage: LaterStage; version: number; approved: boolean }[] = [];
      for (const ch of changes) {
        const stage = current.get(ch.stage)!;
        const wasApproved = stage.status === "approved";
        const s = await stages.saveArtifact({
          stageId: stage.id,
          expectedVersion: stage.version,
          artifact: ch.artifact,
          userId,
        });
        if (!s) throw new ApiError("CONFLICT", `Otra persona modificó la etapa ${ch.stage}`);
        await stages.addVersion({
          stageId: stage.id,
          version: s.version,
          artifact: ch.artifact,
          source: "ai",
          userId,
        });
        let version = s.version;
        if (wasApproved) {
          version =
            (await stages.approve({ stageId: stage.id, expectedVersion: version, userId }))!;
        }
        saved.push({ stage: ch.stage, version, approved: wasApproved });
      }
      await stages.syncProjectProgress(projectId);
      const repo = inconsistenciesRepo(tx);
      const synced = await repo.sync(projectId, after);
      // Los hallazgos del Auditor no los reporta el validador: se cierran explícitamente.
      for (const inc of incs) if (inc.source === "auditor") await repo.resolve(inc.id, userId);
      await auditRepo(tx).log({
        projectId,
        userId,
        action: "inconsistency.ai_resolved",
        entityType: "stage",
        entityId: saved.map((x) => x.stage).join(","),
        detail: {
          agent: "resolvedor",
          stages: saved,
          inconsistencies: incs.map((i) => i.description),
          summary,
          ...synced,
        },
      });
      const fresh = await Promise.all(saved.map((x) => stages.get(projectId, x.stage)));
      return {
        stages: fresh.map((st) => {
          const { id: _id, ...rest } = st!;
          return rest;
        }),
        ...synced,
      };
    });

    return {
      stages: out.stages,
      autoResolved: out.autoResolved,
      inconsistencies: await inconsistenciesRepo(deps.sql).list(projectId, "open"),
    };
  };

  r.post(
    "/:id/inconsistencies/:incId/resolution/apply",
    requireProjectRole(deps, "editor"),
    async (c) => c.json(await apply(c, [c.req.param("incId")], await readJsonObject(c))),
  );

  r.post(
    "/:id/inconsistencies/resolution-batch/apply",
    requireProjectRole(deps, "editor"),
    async (c) => {
      const body = await readJsonObject(c);
      return c.json(await apply(c, readIds(body), body));
    },
  );

  r.post("/:id/documents", requireProjectRole(deps, "editor"), async (c) => {
    const projectId = c.get("projectId");
    const userId = c.get("user").id;

    // Se valida otra vez antes de generar: el estado guardado podría estar desactualizado.
    await runConsistencyCheck(deps, projectId, userId);
    const pending = await computePending(deps.sql, projectId);
    if (hasPending(pending)) {
      throw new ApiError("CONFLICT", "Hay pendientes que impiden generar los documentos", {
        pending,
      });
    }

    const context = await buildProjectContext(deps.sql, projectId);
    let rendered: { productSpec: string; architecture: string };
    try {
      rendered = deps.engine.renderDocuments(context);
    } catch (err) {
      throw new ApiError(
        "CONFLICT",
        `El contenido de las etapas está incompleto: ${(err as Error).message}`,
      );
    }

    const version = await inTransaction(deps.sql, async (tx) => {
      const v = await documentsRepo(tx).addVersion({ projectId, userId, ...rendered });
      await tx`UPDATE projects SET status = 'generated', updated_at = now() WHERE id = ${projectId}`;
      await auditRepo(tx).log({
        projectId,
        userId,
        action: "documents.generated",
        entityType: "documents",
        entityId: String(v),
        detail: { version: v },
      });
      return v;
    });

    const documents = (await documentsRepo(deps.sql).list(projectId))
      .filter((d) => d.version === version);
    return c.json({ version, documents }, 201);
  });

  r.get("/:id/documents", requireProjectRole(deps, "viewer"), async (c) => {
    return c.json({ documents: await documentsRepo(deps.sql).list(c.get("projectId")) });
  });

  r.get("/:id/documents/:kind", requireProjectRole(deps, "viewer"), async (c) => {
    const kind = c.req.param("kind") as DocumentKind;
    if (!DOCUMENT_KINDS.includes(kind)) {
      throw new ApiError("NOT_FOUND", "Documento inexistente (product_spec o architecture)");
    }
    const versionQ = c.req.query("version");
    const version = versionQ ? Number(versionQ) : undefined;
    if (versionQ && (!Number.isInteger(version) || version! < 1)) {
      throw new ApiError("BAD_REQUEST", "Parámetro version inválido");
    }

    const doc = await documentsRepo(deps.sql).get(c.get("projectId"), kind, version);
    if (!doc) throw new ApiError("NOT_FOUND", "Aún no se ha generado ese documento");

    c.header("Content-Type", "text/markdown; charset=utf-8");
    c.header(
      "Content-Disposition",
      `attachment; filename="${FILE_NAMES[kind]}-v${doc.version}.md"`,
    );
    return c.body(doc.content);
  });
}

/** Ids de inconsistencias para una corrección en lote: entre 1 y 20, sin repetir. */
function readIds(body: Record<string, unknown>): string[] {
  const ids = Array.isArray(body.ids) ? body.ids : [];
  const v = new Validator(body);
  if (ids.length === 0 || ids.length > 20) v.fail("ids", "Debe traer entre 1 y 20 inconsistencias");
  if (ids.some((id) => typeof id !== "string" || !isUuid(id))) v.fail("ids", "Ids inválidos");
  if (new Set(ids).size !== ids.length) v.fail("ids", "Hay ids repetidos");
  v.done();
  return ids as string[];
}

async function findOpenInconsistency(sql: Sql, projectId: string, incId: string | undefined) {
  const inc = incId && isUuid(incId)
    ? await inconsistenciesRepo(sql).find(projectId, incId)
    : undefined;
  if (!inc) throw new ApiError("NOT_FOUND", "La inconsistencia no existe en este proyecto");
  if (inc.status !== "open") throw new ApiError("CONFLICT", "La inconsistencia ya está resuelta");
  return inc;
}
