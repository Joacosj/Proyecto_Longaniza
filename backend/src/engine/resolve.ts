/**
 * "Resolver con IA": propone el cambio mínimo para cerrar una inconsistencia, en una o varias
 * etapas a la vez (por ejemplo, agregar un endpoint en el backend y su botón en una pantalla).
 *
 * Reglas:
 * - Puede cambiar cualquier etapa involucrada con contenido, aunque ya esté aprobada: la
 *   corrección solo se guarda cuando el usuario la revisa y la aplica.
 * - La definición del producto no se cambia aquí: decisiones de producto se toman conversando
 *   en la etapa 1 (resultado "manual").
 * - La IA no reescribe etapas completas: devuelve ediciones puntuales (agregar o reemplazar un
 *   endpoint, una tabla o una pantalla; quitar uno; cambiar un campo). Así la respuesta es
 *   corta aunque el proyecto sea grande y no se toca nada más.
 * - La IA propone; el código decide. Una propuesta solo se acepta si cada etapa cambiada sigue
 *   siendo válida, la inconsistencia desaparece y no aparece ninguna nueva (`checkResolution`).
 */
import {
  type ArchitectureTemplate,
  type ArtifactByStage,
  STAGE_ORDER,
  type StageKind,
} from "../contracts/artifacts.ts";
import { ARCHITECTURES } from "./architectures.ts";
import { checkConsistency } from "./consistency.ts";
import type { JsonCompleter } from "./definition.ts";
import { stageSystemPrompt } from "./prompts/stages.ts";
import type { GeneratableStage, Inconsistency, ProjectContext } from "./types.ts";
import {
  obj,
  oneOf,
  parseArchitectureArtifact,
  parseBackendArtifact,
  parseDatabaseArtifact,
  parseFrontendArtifact,
  str,
} from "./validate.ts";

export type LaterStage = Exclude<GeneratableStage, "definition">;

export const PARSERS: { [K in LaterStage]: (v: unknown, path: string) => ArtifactByStage[K] } = {
  database: parseDatabaseArtifact,
  backend: parseBackendArtifact,
  frontend: parseFrontendArtifact,
  architecture: parseArchitectureArtifact,
};

export const LATER_STAGES: readonly LaterStage[] = [
  "database",
  "backend",
  "frontend",
  "architecture",
];

export const isLaterStage = (k: unknown): k is LaterStage =>
  typeof k === "string" && (LATER_STAGES as readonly string[]).includes(k);

/** Colección principal de cada etapa y el campo que identifica a sus elementos. */
const COLLECTION: Partial<Record<LaterStage, { field: string; key: string; label: string }>> = {
  database: { field: "entities", key: "name", label: "tabla" },
  backend: { field: "endpoints", key: "id", label: "endpoint" },
  frontend: { field: "screens", key: "id", label: "pantalla" },
};

/** Campos de primer nivel que se pueden reemplazar con "set", por etapa. */
const SETTABLE: Record<LaterStage, string[]> = {
  database: ["entities", "relationships"],
  backend: ["overview", "auth", "endpoints"],
  frontend: ["screens", "navigation", "featuresWithoutScreen", "entryScreenId"],
  architecture: [
    "selectedKey",
    "justification",
    "discarded",
    "stack",
    "deployment",
    "observability",
    "auth",
  ],
};

export interface StageChange {
  stage: LaterStage;
  artifact: ArtifactByStage[LaterStage];
}

export type ResolveResult =
  | { kind: "fix"; changes: StageChange[]; summary: string }
  | { kind: "manual"; stage: StageKind | null; explanation: string };

const keyOf = (i: Inconsistency) =>
  `${i.severity}|${[...i.stages].sort().join(",")}|${i.description}`;

/** La etapa más tardía de las involucradas (se usa para mensajes y orden). */
export function targetStage(inc: Inconsistency): StageKind | undefined {
  return [...inc.stages].sort((a, b) => STAGE_ORDER.indexOf(b) - STAGE_ORDER.indexOf(a))[0];
}

/** Etapas que el resolvedor puede cambiar: las involucradas, sin la definición, con contenido. */
export function editableStages(
  context: ProjectContext,
  incs: Inconsistency | Inconsistency[],
): LaterStage[] {
  const list = Array.isArray(incs) ? incs : [incs];
  return LATER_STAGES.filter((s) => list.some((i) => i.stages.includes(s)) && context.stages[s]);
}

/**
 * Etapa a la que pertenece una inconsistencia para agruparlas: la más temprana involucrada sin
 * contar la definición (donde suele estar el origen: un endpoint que falta va en Backend). Las
 * que solo involucran la definición quedan en "definition".
 */
export function groupStage(inc: Inconsistency): StageKind {
  return STAGE_ORDER.find((s) => s !== "definition" && inc.stages.includes(s)) ?? "definition";
}

/**
 * ¿Reemplazar las etapas indicadas cierra `inc` sin abrir otras? Devuelve el motivo del
 * rechazo, o null si se acepta. También lo usa la ruta que aplica el cambio.
 */
export function checkResolution(
  context: ProjectContext,
  incs: Inconsistency | Inconsistency[],
  changes: { stage: LaterStage; artifact: unknown }[],
  catalog: readonly ArchitectureTemplate[] = ARCHITECTURES,
): { reason: string | null; after: Inconsistency[] } {
  const list = Array.isArray(incs) ? incs : [incs];
  const before = new Set(checkConsistency(context, catalog).map(keyOf));
  const stages = { ...context.stages };
  for (const ch of changes) (stages as Record<string, unknown>)[ch.stage] = ch.artifact;
  const after = checkConsistency({ ...context, stages }, catalog);
  const afterKeys = new Set(after.map(keyOf));
  const still = list.filter((inc) => afterKeys.has(keyOf(inc)));
  if (still.length) {
    return {
      reason: `la inconsistencia sigue presente: ${still.map((i) => i.description).join(" ")}`,
      after,
    };
  }
  const fresh = after.filter((i) => !before.has(keyOf(i)));
  if (fresh.length) {
    return {
      reason: "el cambio crea inconsistencias nuevas: " + fresh.map((i) => i.description).join(" "),
      after,
    };
  }
  return { reason: null, after };
}

type Edit =
  | { stage: LaterStage; op: "upsert"; item: Record<string, unknown> }
  | { stage: LaterStage; op: "remove"; id: string }
  | { stage: LaterStage; op: "set"; field: string; value: unknown };

/** Lee y valida la forma de una edición (no su contenido: eso lo hace el parser de la etapa). */
function parseEdit(v: unknown, path: string, allowed: readonly LaterStage[]): Edit {
  const o = obj(v, path);
  const stage = oneOf(o.stage, `${path}.stage`, allowed);
  const op = oneOf(o.op, `${path}.op`, ["upsert", "remove", "set"] as const);
  const coll = COLLECTION[stage];
  if (op === "upsert" || op === "remove") {
    if (!coll) {
      throw new Error(`${path}: en ${stage} no hay elementos con id; usa op "set" con un campo`);
    }
    if (op === "remove") return { stage, op, id: str(o.id, `${path}.id`) };
    const item = obj(o.item, `${path}.item`);
    str(item[coll.key], `${path}.item.${coll.key}`);
    return { stage, op, item };
  }
  const field = oneOf(o.field, `${path}.field`, SETTABLE[stage]);
  if (!("value" in o)) throw new Error(`${path}.value es obligatorio`);
  return { stage, op, field, value: o.value };
}

/** Aplica las ediciones sobre una copia de cada etapa; devuelve solo las etapas que cambian. */
export function applyEdits(
  context: ProjectContext,
  edits: Edit[],
): Map<LaterStage, Record<string, unknown>> {
  const out = new Map<LaterStage, Record<string, unknown>>();
  const current = (s: LaterStage) => {
    if (!out.has(s)) {
      out.set(s, structuredClone(context.stages[s]) as unknown as Record<string, unknown>);
    }
    return out.get(s)!;
  };
  for (const [i, e] of edits.entries()) {
    const a = current(e.stage);
    if (e.op === "set") {
      a[e.field] = e.value;
      continue;
    }
    const coll = COLLECTION[e.stage]!;
    const list = Array.isArray(a[coll.field])
      ? [...a[coll.field] as Record<string, unknown>[]]
      : [];
    if (e.op === "remove") {
      const at = list.findIndex((x) => x?.[coll.key] === e.id);
      if (at < 0) throw new Error(`edits[${i}]: no existe ${coll.label} ${e.id} en ${e.stage}`);
      list.splice(at, 1);
    } else {
      const id = e.item[coll.key];
      const at = list.findIndex((x) => x?.[coll.key] === id);
      if (at >= 0) list[at] = e.item;
      else list.push(e.item);
    }
    a[coll.field] = list;
  }
  // Una etapa "editada" que quedó igual no cuenta como cambio.
  for (const [s, a] of out) {
    if (canonical(a) === canonical(context.stages[s])) out.delete(s);
  }
  return out;
}

const RESOLVE_RULES = `
## Tarea: resolver una inconsistencia
No generes etapas desde cero. Recibes las etapas actuales y una o varias inconsistencias. Haz el
cambio MÍNIMO para resolverlas TODAS a la vez, en las etapas que haga falta (puede ser más de una: por ejemplo, un
endpoint nuevo en el backend y el botón que lo usa en una pantalla del frontend).
- Solo puedes cambiar las etapas marcadas como "puedes cambiar". Las demás son de referencia.
- No reescribas etapas completas: responde con ediciones puntuales.
  - "upsert": agrega un elemento nuevo o reemplaza uno existente con el mismo identificador.
    Envía el elemento COMPLETO, con todos sus campos, en el mismo formato de la etapa:
    database → una tabla de "entities" (se identifica por "name");
    backend → un endpoint de "endpoints" (se identifica por "id"; para uno nuevo usa el
    siguiente número libre);
    frontend → una pantalla de "screens" (se identifica por "id"; para cambiar una acción,
    reenvía la pantalla completa con la acción agregada).
  - "remove": quita un elemento por su identificador.
  - "set": reemplaza un campo de primer nivel completo (por ejemplo "relationships" o
    "navigation"), con su valor completo.
- Conserva todo lo demás tal cual: mismos ids, nombres y textos. No agregues funcionalidades
  fuera de lo necesario para resolver esta inconsistencia.
- Mantén la coherencia entre etapas: un endpoint nuevo solo usa tablas que existen (o que
  agregas en la misma respuesta) y roles de la definición; una acción de pantalla solo llama a
  endpoints que existen (o que agregas en la misma respuesta).
- Responde:
  { "action": "fix", "summary": "qué cambiaste y en qué etapas, en una o dos frases",
    "edits": [ { "stage": "backend", "op": "upsert", "item": { …endpoint completo… } },
               { "stage": "frontend", "op": "upsert", "item": { …pantalla completa… } } ] }
- Si resolverla exige cambiar la DEFINICIÓN del producto (roles, reglas o requisitos nuevos),
  no la cambies; responde:
  { "action": "manual", "stage": "definition", "explanation": "qué habría que decidir y por qué" }
`.trim();

export function resolveInconsistency(
  complete: JsonCompleter,
  input: { context: ProjectContext; inconsistency: Inconsistency },
  catalog: readonly ArchitectureTemplate[] = ARCHITECTURES,
): Promise<ResolveResult> {
  return resolveInconsistencies(
    complete,
    { context: input.context, inconsistencies: [input.inconsistency] },
    catalog,
  );
}

/**
 * Resuelve varias inconsistencias en una sola corrección (por ejemplo, todas las de una etapa).
 * Solo se acepta si TODAS desaparecen y no aparece ninguna nueva.
 */
export async function resolveInconsistencies(
  complete: JsonCompleter,
  input: { context: ProjectContext; inconsistencies: Inconsistency[] },
  catalog: readonly ArchitectureTemplate[] = ARCHITECTURES,
): Promise<ResolveResult> {
  const { context, inconsistencies: incs } = input;
  const inc = incs[0];
  const editable = editableStages(context, incs);
  if (editable.length === 0) {
    const onlyDefinition = incs.every((i) => i.stages.every((s) => s === "definition"));
    return {
      kind: "manual",
      stage: onlyDefinition ? "definition" : targetStage(inc) ?? null,
      explanation: onlyDefinition
        ? "Esta inconsistencia está dentro de la definición del producto: corrígela conversando " +
          "con la IA en la etapa 1 o editándola directamente."
        : "Las etapas involucradas todavía no tienen contenido: genéralas primero.",
    };
  }

  const lines = [
    `# Proyecto: ${context.projectName}`,
    "",
    incs.length === 1
      ? "## Inconsistencia a resolver"
      : `## ${incs.length} inconsistencias a resolver en esta misma corrección (todas)`,
    ...incs.map((i, n) =>
      `${incs.length > 1 ? `${n + 1}. ` : ""}[${i.severity}] ${i.description} (etapas: ${
        i.stages.join(", ")
      })`
    ),
  ];
  for (const s of LATER_STAGES) {
    const a = context.stages[s];
    if (!a) continue;
    const mode = editable.includes(s) ? "puedes cambiar" : "no la cambies";
    lines.push("", `## Etapa ${s} (${mode})`, JSON.stringify(a));
  }
  if (context.stages.definition) {
    lines.push(
      "",
      "## Definición del producto (no la cambies)",
      JSON.stringify(context.stages.definition),
    );
  }
  if (editable.includes("architecture")) {
    lines.push("", "## Catálogo de arquitecturas base", JSON.stringify(catalog));
  }

  // Formato de cada etapa editable, para que los elementos que envíe cumplan su contrato.
  const formats = editable.map((s) => `### Formato de la etapa ${s}\n${stageSystemPrompt(s)}`)
    .join("\n\n");

  return await complete({
    // Las reglas del resolvedor van al final: mandan sobre el formato de respuesta de cada etapa.
    system:
      `${formats}\n\n${RESOLVE_RULES}\n\nIMPORTANTE: los formatos de etapa de arriba sirven ` +
      "solo para que cada elemento que envíes cumpla su contrato. NO respondas con la etapa " +
      "completa ni con { artifact, questions }: responde únicamente con el formato de ediciones.",
    messages: [{ role: "user", content: lines.join("\n") }],
    validate: (v): ResolveResult => {
      const o = obj(v, "respuesta");
      const action = oneOf(o.action, "action", ["fix", "manual"] as const);
      if (action === "manual") {
        return {
          kind: "manual",
          stage: typeof o.stage === "string" && (STAGE_ORDER as string[]).includes(o.stage)
            ? o.stage as StageKind
            : null,
          explanation: str(o.explanation, "explanation"),
        };
      }
      if (!Array.isArray(o.edits) || o.edits.length === 0) {
        throw new Error("edits debe ser una lista con al menos una edición");
      }
      if (o.edits.length > 20 + 10 * incs.length) {
        throw new Error("demasiadas ediciones: el cambio debe ser mínimo");
      }
      const edits = o.edits.map((e, i) => parseEdit(e, `edits[${i}]`, editable));
      const changed = applyEdits(context, edits);
      if (changed.size === 0) throw new Error("las ediciones no cambian ninguna etapa");
      const changes: StageChange[] = [];
      for (const s of LATER_STAGES) {
        const a = changed.get(s);
        if (a) changes.push({ stage: s, artifact: PARSERS[s](a, s) });
      }
      const { reason } = checkResolution(context, incs, changes, catalog);
      if (reason) throw new Error(reason);
      return { kind: "fix", changes, summary: str(o.summary, "summary") };
    },
  });
}

/**
 * JSON con las claves ordenadas: compara por contenido. PostgreSQL (jsonb) guarda las claves en
 * otro orden, así que comparar con JSON.stringify directo marcaría cambios que no existen.
 */
export function canonical(v: unknown): string {
  return JSON.stringify(
    v,
    (_k, x) =>
      x && typeof x === "object" && !Array.isArray(x)
        ? Object.fromEntries(
          Object.keys(x).sort().map((k) => [k, (x as Record<string, unknown>)[k]]),
        )
        : x,
  );
}

/** Lista legible de lo que cambia entre dos versiones de una etapa (por id o nombre). */
export function describeChanges(before: unknown, after: unknown): string[] {
  const b = (before ?? {}) as Record<string, unknown>;
  const a = (after ?? {}) as Record<string, unknown>;
  const label = (x: unknown) => {
    const o = x as Record<string, unknown>;
    return String(o?.id ?? o?.name ?? o?.featureId ?? "");
  };
  const out: string[] = [];
  for (const key of new Set([...Object.keys(b), ...Object.keys(a)])) {
    if (canonical(b[key]) === canonical(a[key])) continue;
    const bv = b[key], av = a[key];
    if (Array.isArray(bv) && Array.isArray(av) && [...bv, ...av].every((x) => label(x))) {
      const bm = new Map(bv.map((x) => [label(x), canonical(x)]));
      const am = new Map(av.map((x) => [label(x), canonical(x)]));
      for (const [id, val] of am) {
        if (!bm.has(id)) out.push(`Agrega ${id} en ${key}`);
        else if (bm.get(id) !== val) out.push(`Modifica ${id} en ${key}`);
      }
      for (const id of bm.keys()) if (!am.has(id)) out.push(`Quita ${id} de ${key}`);
    } else {
      out.push(`Modifica ${key}`);
    }
  }
  return out;
}
