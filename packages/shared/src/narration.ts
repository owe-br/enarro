import { z } from "zod";

export const NARRATION_MAX_TEXT_LENGTH = 2_000;
// Gemini's documented prebuilt voices.
export const NarrationVoiceSchema = z.enum([
  "Zephyr",
  "Puck",
  "Charon",
  "Kore",
  "Fenrir",
  "Leda",
  "Orus",
  "Aoede",
  "Callirrhoe",
  "Autonoe",
  "Enceladus",
  "Iapetus",
  "Umbriel",
  "Algieba",
  "Despina",
  "Erinome",
  "Algenib",
  "Rasalgethi",
  "Laomedeia",
  "Achernar",
  "Alnilam",
  "Schedar",
  "Gacrux",
  "Pulcherrima",
  "Achird",
  "Zubenelgenubi",
  "Vindemiatrix",
  "Sadachbia",
  "Sadaltager",
  "Sulafat",
]);
export type NarrationVoice = z.infer<typeof NarrationVoiceSchema>;
export const NarrationTextSchema = z.string().trim().min(1).max(NARRATION_MAX_TEXT_LENGTH);
