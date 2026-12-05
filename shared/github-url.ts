export interface ParsedGitHubTarget {
  kind: "pr" | "issue";
  host: string;
  owner: string;
  repo: string;
  number: number;
  url: string;
}

export interface ParsedGitHubRemote {
  host: string;
  owner: string;
  repo: string;
}

const GITHUB_URL_RE =
  /^https:\/\/([a-z0-9.-]+)\/([a-z0-9_-]+)\/([a-z0-9_.-]+)\/(pull|issues)\/(\d+)\/?(?:[?#][^\s]*)?$/i;

const MAX_ISSUE_NUMBER = 2_147_483_647;

/**
 * Parse a GitHub pull request or issue URL into a normalized target.
 * Supports github.com as well as GitHub Enterprise hostnames.
 */
export function parseGitHubUrl(input: string): ParsedGitHubTarget | null {
  const match = GITHUB_URL_RE.exec(input.trim());
  if (!match) return null;
  const [, rawHost, rawOwner, rawRepo, rawSegment, rawNumber] = match;
  if (!rawHost || !rawOwner || !rawRepo || !rawSegment || !rawNumber) return null;

  const host = rawHost.toLowerCase().replace(/\.$/, "");
  const owner = rawOwner.toLowerCase();
  const repo = rawRepo.toLowerCase();
  if (!host || repo === "." || repo === "..") return null;

  const number = Number(rawNumber);
  if (!Number.isInteger(number) || number < 1 || number > MAX_ISSUE_NUMBER) return null;

  const kind: "pr" | "issue" = rawSegment.toLowerCase() === "pull" ? "pr" : "issue";
  const segment = kind === "pr" ? "pull" : "issues";
  return {
    kind,
    host,
    owner,
    repo,
    number,
    url: `https://${host}/${owner}/${repo}/${segment}/${number}`,
  };
}

/**
 * Parse a git remote URL (HTTPS, ssh://, or SCP-style git@host:owner/repo.git)
 * into `{ host, owner, repo }`.
 */
export function parseGitHubRemoteUrl(remoteUrl: string): ParsedGitHubRemote | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;

  // SCP-style: git@github.com:owner/repo.git
  const scpMatch = /^(?:[^@\s]+@)?([a-z0-9.-]+):([a-z0-9_-]+)\/([a-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
    trimmed,
  );
  if (scpMatch) {
    const [, rawHost, rawOwner, rawRepo] = scpMatch;
    if (rawHost && rawOwner && rawRepo && rawRepo !== "." && rawRepo !== "..") {
      return {
        host: rawHost.toLowerCase().replace(/\.$/, ""),
        owner: rawOwner.toLowerCase(),
        repo: rawRepo.toLowerCase(),
      };
    }
  }

  // URL-style: https://github.com/owner/repo(.git) or ssh://git@github.com/owner/repo(.git)
  const urlMatch =
    /^(?:https?|ssh):\/\/(?:[^@/\s]+@)?([a-z0-9.-]+)(?::\d+)?\/([a-z0-9_-]+)\/([a-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
      trimmed,
    );
  if (urlMatch) {
    const [, rawHost, rawOwner, rawRepo] = urlMatch;
    if (rawHost && rawOwner && rawRepo && rawRepo !== "." && rawRepo !== "..") {
      return {
        host: rawHost.toLowerCase().replace(/\.$/, ""),
        owner: rawOwner.toLowerCase(),
        repo: rawRepo.toLowerCase(),
      };
    }
  }

  return null;
}

export function formatGitHubTargetShort(target: Pick<ParsedGitHubTarget, "kind" | "number">): string {
  return target.kind === "pr" ? `PR #${target.number}` : `Issue #${target.number}`;
}
