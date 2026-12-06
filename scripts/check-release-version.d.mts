export function checkReleaseVersionConsistency(
  versions: Record<string, string>,
  tag?: string,
): string[];
export function loadRepoVersions(repoRoot: string): Record<string, string>;
