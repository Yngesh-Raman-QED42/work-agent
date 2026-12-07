// TaskContext/JiraComment live in integrations/jira/detail.ts — Task
// Intelligence needs the same shape to hand a task to this agent, so it's
// shared rather than duplicated. Re-exported here so existing imports keep
// working.
import type { TaskContext } from '../../integrations/jira/detail.js';
export type { JiraComment, TaskContext } from '../../integrations/jira/detail.js';
export { taskFullText, isGitHubIssueTask } from '../../integrations/jira/detail.js';

export interface RepoInfo {
  projectKey: string;
  owner: string;
  repo: string;
  localPath: string;
  defaultBranch: string;
  // Set when this repo is contributed to from a fork (config.github.forks):
  // branches go to the fork, the PR goes to owner/repo from "<fork.owner>:<branch>".
  fork?: { owner: string; remote: string; baseRemote: string };
}

export function repoFullName(repo: RepoInfo): string {
  return `${repo.owner}/${repo.repo}`;
}

/** The local remote the work is based on: the upstream for a fork, else origin. */
export function baseRemote(repo: RepoInfo): string {
  return repo.fork?.baseRemote ?? 'origin';
}

/** The remote-tracking ref a change is compared against, e.g. "upstream/main". */
export function baseRef(repo: RepoInfo): string {
  return `${baseRemote(repo)}/${repo.defaultBranch}`;
}

/** The local remote work branches (and screenshot asset branches) are pushed to. */
export function pushRemote(repo: RepoInfo): string {
  return repo.fork?.remote ?? 'origin';
}

/** "owner/repo" of where pushed branches actually live: the fork, if there is one. */
export function pushRepoFullName(repo: RepoInfo): string {
  return repo.fork ? `${repo.fork.owner}/${repo.repo}` : repoFullName(repo);
}

export interface CheckResult {
  name: string; // "test" | "lint" | "typecheck" | "build"
  command: string;
  passed: boolean;
  output: string;
}

export interface GateDecision {
  proceed: boolean;
  reasons: string[];
}

export type ExecutionStatus =
  | 'opened_pr'
  | 'stopped_ambiguous'
  | 'stopped_needs_code_review'
  | 'stopped_backend_sync'
  | 'stopped_failed_checks'
  | 'no_eligible_task';

export interface ExecutionResult {
  status: ExecutionStatus;
  task?: TaskContext;
  branch?: string;
  prUrl?: string;
  checks: CheckResult[];
  reasons: string[];
  diffStat?: string;
  worktreePath?: string;
  screenshots?: import('./screenshot.js').CapturedScreenshot[];
  gifPath?: string;
  // Set only when screenshot capture was attempted and failed — never
  // blocks the PR, but must not be silently invisible either (see cli.ts).
  screenshotError?: string;
}
