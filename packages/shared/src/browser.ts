import { z } from "zod";

const ControlSchema = z
  .object({
    ref: z.uuid(),
    role: z.string().max(80),
    name: z.string().max(160),
    kind: z.enum(["click", "text", "password", "other"]),
    href: z.string().max(2048).nullable(),
  })
  .strict()
  .readonly();

/** The most tabs one run follows: the tab it started in and the tabs those opened. */
export const MAX_RUN_TABS = 6;
/** One tab of a run, numbered from 1 in the order the run met it. 1 is where it started. */
const RunTabSchema = z
  .object({
    tab: z.number().int().min(1).max(MAX_RUN_TABS),
    title: z.string().max(160),
    url: z.string().max(2048),
    current: z.boolean(),
  })
  .strict()
  .readonly();
export type RunTab = z.infer<typeof RunTabSchema>;

export const SnapshotSchema = z
  .object({
    kind: z.literal("snapshot"),
    url: z.string().max(2048),
    controls: z.array(ControlSchema).max(256).readonly(),
    truncated: z.boolean(),
    text: z.string().max(8000),
    textTruncated: z.boolean(),
    // Only once the run has more than one tab, so a one-tab run reads as before.
    tabs: z.array(RunTabSchema).min(2).max(MAX_RUN_TABS).readonly().optional(),
  })
  .strict()
  .readonly();
export type PageSnapshot = z.infer<typeof SnapshotSchema>;
