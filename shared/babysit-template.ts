export interface BabysitTemplateContext {
  readonly prNumber: number;
  readonly prUrl: string;
  readonly repo: string;
  readonly baseBranch: string;
  readonly feedback: string;
  readonly defaultMessage: string;
}

const TEMPLATE_PLACEHOLDER_RE = /\{\{\s*(prNumber|prUrl|repo|baseBranch|feedback|default)\s*\}\}/g;
const REVIEW_CONTENT_PLACEHOLDER_RE = /\{\{\s*(feedback|default)\s*\}\}/;
const REBASE_EXPLICIT_PLACEHOLDER_RE = /\{\{\s*(prNumber|prUrl|repo|baseBranch|default)\s*\}\}/;

export const BABYSIT_REVIEW_PLACEHOLDERS_HINT =
  "Optional custom instructions or template. Placeholders: {{prNumber}}, {{prUrl}}, {{repo}}, {{baseBranch}}, {{feedback}}, {{default}}. Leave empty for the built-in format. If {{feedback}} and {{default}} are omitted, the review comments are appended automatically.";

export const BABYSIT_REBASE_PLACEHOLDERS_HINT =
  "Optional custom instructions or template for merge conflicts. Placeholders: {{prNumber}}, {{prUrl}}, {{repo}}, {{baseBranch}}, {{default}}. Leave empty for the built-in format. If no placeholders are used, the conflict notice is appended automatically.";

export function interpolateBabysitTemplate(
  template: string,
  context: BabysitTemplateContext,
): string {
  const values: Record<string, string> = {
    prNumber: String(context.prNumber),
    prUrl: context.prUrl,
    repo: context.repo,
    baseBranch: context.baseBranch,
    feedback: context.feedback,
    default: context.defaultMessage,
  };
  return template.replace(TEMPLATE_PLACEHOLDER_RE, (_match, key: string) => values[key] ?? "");
}

export function renderBabysitReviewSection(
  template: string | null | undefined,
  context: BabysitTemplateContext,
): string {
  const trimmed = template?.trim() ?? "";
  if (!trimmed) return context.defaultMessage;
  const rendered = interpolateBabysitTemplate(trimmed, context).trim();
  if (!rendered) return context.defaultMessage;
  if (REVIEW_CONTENT_PLACEHOLDER_RE.test(trimmed)) {
    return rendered;
  }
  return `${rendered}\n\n${context.defaultMessage}`;
}

export function renderBabysitRebaseSection(
  template: string | null | undefined,
  context: BabysitTemplateContext,
): string {
  const trimmed = template?.trim() ?? "";
  if (!trimmed) return context.defaultMessage;
  const rendered = interpolateBabysitTemplate(trimmed, context).trim();
  if (!rendered) return context.defaultMessage;
  if (REBASE_EXPLICIT_PLACEHOLDER_RE.test(trimmed)) {
    return rendered;
  }
  return `${rendered}\n\n${context.defaultMessage}`;
}

export function buildSampleBabysitReviewPreview(template: string | null | undefined): string {
  const feedback = [
    "- **@reviewer** requested changes:",
    "  > Please handle empty inputs.",
    "- **@reviewer** commented on `src/app.ts:42`:",
    "  > Guard against null here.",
  ].join("\n");
  const defaultMessage = `PR #42 received new review feedback (https://github.com/org/repo/pull/42):\n\n${feedback}`;
  return renderBabysitReviewSection(template, {
    prNumber: 42,
    prUrl: "https://github.com/org/repo/pull/42",
    repo: "org/repo",
    baseBranch: "main",
    feedback,
    defaultMessage,
  });
}

export function buildSampleBabysitRebasePreview(template: string | null | undefined): string {
  const defaultMessage =
    "PR #42 has merge conflicts with `main` and needs a rebase (https://github.com/org/repo/pull/42).";
  return renderBabysitRebaseSection(template, {
    prNumber: 42,
    prUrl: "https://github.com/org/repo/pull/42",
    repo: "org/repo",
    baseBranch: "main",
    feedback: "",
    defaultMessage,
  });
}
