import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const ensureMonitorRpc = defineRpc({
  name: "monitor.ensure_started",
  input: z.object({}),
  output: z.object({ started: z.boolean() }),
});

export const refreshProjectIconRpc = defineRpc({
  name: "project.refresh_icon",
  input: z.object({
    projectId: z.string().min(1).optional(),
  }),
  output: z.object({ ok: z.boolean() }),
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
