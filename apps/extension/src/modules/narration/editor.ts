import { z } from "zod";
import {
  NARRATION_MAX_LINES,
  NarrationProjectSchema,
  type NarrationProject,
} from "../../shared/narration.ts";

export const EditorDraftSchema = z
  .object({
    baseRevision: z.number().int().nonnegative().nullable(),
    dirty: z.boolean(),
    project: NarrationProjectSchema,
    recovered: NarrationProjectSchema.nullable(),
  })
  .strict();

/** An explicit conflict action: keep saved lines intact and append only the other editor's text. */
export function appendDraftText(
  saved: NarrationProject,
  local: NarrationProject,
): NarrationProject {
  if (saved.recordingId !== local.recordingId || saved.language !== local.language)
    throw new Error("narration-changed");
  const additions = local.lines
    .filter((line) => line.text.trim() !== "")
    .map((line) => ({
      ...line,
      id: crypto.randomUUID(),
      startMs: null,
      audio: null,
      journalId: null,
    }));
  if (saved.lines.length + additions.length > NARRATION_MAX_LINES)
    throw new Error("narration-lines-limit");
  return NarrationProjectSchema.parse({ ...saved, lines: [...saved.lines, ...additions] });
}
