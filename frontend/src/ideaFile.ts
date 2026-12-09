/** Largo máximo de la idea inicial; el mismo que valida el backend (MAX_IDEA). */
export const MAX_IDEA = 150_000;

/** Archivos de texto que se pueden cargar como idea inicial. */
export const IDEA_FILE_ACCEPT = ".md,.markdown,.txt,text/markdown,text/plain";

export type IdeaFile =
  | { ok: true; text: string; title?: string }
  | { ok: false; error: string };

/**
 * Lee un .md o .txt en el navegador para usarlo como idea inicial. No se sube nada aparte: el
 * texto queda en el formulario, se puede revisar y viaja igual que si se hubiera escrito.
 */
export async function readIdeaFile(file: File): Promise<IdeaFile> {
  if (!/\.(md|markdown|txt)$/i.test(file.name)) {
    return { ok: false, error: "Solo se pueden cargar archivos .md o .txt." };
  }
  if (file.size > 2 * 1024 * 1024) {
    return { ok: false, error: "El archivo pesa más de 2 MB; no parece una idea en texto." };
  }
  const text = (await file.text()).replace(/^﻿/, "").replace(/\r\n/g, "\n").trim();
  if (!text) return { ok: false, error: "El archivo está vacío." };
  if (text.length > MAX_IDEA) {
    return {
      ok: false,
      error: `El archivo tiene ${fmt(text.length)} caracteres; el máximo es ${fmt(MAX_IDEA)}.`,
    };
  }
  return { ok: true, text, title: titleOf(text) };
}

/** Primer título "# …" del Markdown, para sugerirlo como nombre del proyecto. */
export function titleOf(text: string): string | undefined {
  const title = text.match(/^#\s+(.+)$/m)?.[1]?.replace(/[*_`]/g, "").trim();
  return title ? title.slice(0, 120) : undefined;
}

export const fmt = (n: number) => n.toLocaleString("es-CL");
