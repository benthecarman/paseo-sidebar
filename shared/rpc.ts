import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const ensureMonitorRpc = defineRpc({
  name: "monitor.ensure_started",
  input: z.object({}),
  output: z.object({ started: z.boolean() }),
});

export const ProjectIconPayloadSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("svg"), svg: z.string() }),
  z.object({ kind: z.literal("image"), dataUri: z.string() }),
]);
export type ProjectIconPayload = z.infer<typeof ProjectIconPayloadSchema>;

export const projectIconsRpc = defineRpc({
  name: "project.icons",
  input: z.object({}),
  output: z.object({
    icons: z.record(z.string(), ProjectIconPayloadSchema),
  }),
});

export const checkGitHubAuthRpc = defineRpc({
  name: "github.check_auth",
  input: z.object({
    host: z.string().default("github.com"),
  }),
  output: z.object({
    ok: z.boolean(),
    login: z.string().nullable(),
    source: z.enum(["pat", "gh", "none"]),
    rateLimitRemaining: z.number().int().nullable(),
    rateLimitResetAt: z.string().nullable(),
    error: z.string().nullable(),
  }),
});
