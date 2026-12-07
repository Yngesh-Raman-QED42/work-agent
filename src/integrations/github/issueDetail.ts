import type { WorkAgentConfig } from '../../config/index.js';
import type { TaskContext } from '../jira/detail.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Tickets for a project listed in config.github.githubIssueProjects are the
 * mapped repo's own GitHub issues. They are named like Jira keys
 * ("SHADCN-1234" = issue #1234 of repoMap.SHADCN) so everything downstream
 * that uses a ticket key (worktree names, branch names, the execution_tasks
 * row, exec-finish's lookup) works unchanged.
 */
export interface GitHubIssueRef {
  key: string; // "SHADCN-1234"
  project: string; // "SHADCN"
  repo: string; // "shadcn-ui/ui"
  number: number;
}

const KEY_RE = /^([A-Z][A-Z0-9]{1,9})-(\d+)$/i;
const SHORT_RE = /^([\w.-]+\/[\w.-]+)#(\d+)$/;
const URL_RE = /^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\/?(?:[?#].*)?$/;

/**
 * Accepts "SHADCN-1234", "shadcn-ui/ui#1234" or the issue's URL. Returns null
 * for anything that isn't a GitHub-issue ticket of a configured project (a
 * plain Jira key included), so callers fall through to Jira unchanged.
 */
export function parseGitHubIssueRef(config: WorkAgentConfig, input: string): GitHubIssueRef | null {
  const projects = config.github.githubIssueProjects ?? [];
  if (projects.length === 0) return null;
  const trimmed = input.trim();

  const keyMatch = trimmed.match(KEY_RE);
  if (keyMatch) {
    const project = keyMatch[1]!.toUpperCase();
    const repo = config.github.repoMap[project];
    if (!projects.includes(project) || !repo) return null;
    const number = Number(keyMatch[2]);
    return { key: `${project}-${number}`, project, repo, number };
  }

  const repoMatch = trimmed.match(SHORT_RE) ?? trimmed.match(URL_RE);
  if (repoMatch) {
    const repo = repoMatch[1]!.toLowerCase();
    const number = Number(repoMatch[2]);
    const project = projects.find((p) => config.github.repoMap[p]?.toLowerCase() === repo);
    if (!project) return null;
    return { key: `${project}-${number}`, project, repo: config.github.repoMap[project]!, number };
  }
  return null;
}

/** True for input shaped like a GitHub issue ("owner/repo#N" or its URL), configured or not. */
export function looksLikeGitHubIssue(input: string): boolean {
  return SHORT_RE.test(input.trim()) || URL_RE.test(input.trim());
}

export interface GitHubIssueReader {
  fetchIssueDetail(ref: GitHubIssueRef): Promise<TaskContext>;
}

interface GhIssue {
  number: number;
  title: string;
  body: string;
  state: string; // OPEN | CLOSED
  url: string;
  labels: Array<{ name: string }>;
  comments: Array<{ author: { login: string } | null; body: string }>;
}

/**
 * Maps a GitHub issue onto the TaskContext the autonomy policy and prompt
 * already understand: an open issue is "To Do" (a closed one is not eligible),
 * a "bug"-labelled issue is a Bug and anything else a Task, and the priority
 * is "Medium" because GitHub issues have none.
 */
export function issueToTask(ref: GitHubIssueRef, issue: GhIssue): TaskContext {
  const labels = issue.labels.map((l) => l.name);
  // Repos mark bugs by label, by an issue-template title prefix ("[bug]: ..."), or both.
  const isBug = labels.some((l) => /\bbug\b/i.test(l)) || /^\s*\[bug\]/i.test(issue.title);
  const labelLine = labels.length > 0 ? `\n\nLabels: ${labels.join(', ')}` : '';
  return {
    key: ref.key,
    project: ref.project,
    summary: issue.title,
    description: `${issue.body ?? ''}${labelLine}`.trim(),
    issueType: isBug ? 'Bug' : 'Task',
    status: issue.state.toUpperCase() === 'OPEN' ? 'To Do' : 'Closed',
    priority: 'Medium',
    url: issue.url,
    comments: issue.comments.map((c) => ({ author: c.author?.login ?? 'ghost', body: c.body })),
    source: 'github',
    issueNumber: issue.number,
  };
}

/** Read-only, over the already-authenticated `gh` CLI. */
export class GhCliIssueReader implements GitHubIssueReader {
  async fetchIssueDetail(ref: GitHubIssueRef): Promise<TaskContext> {
    const { stdout } = await execFileAsync(
      'gh',
      ['issue', 'view', String(ref.number), '--repo', ref.repo, '--json', 'number,title,body,state,url,labels,comments'],
      { timeout: 60_000, maxBuffer: 20 * 1024 * 1024 },
    );
    return issueToTask(ref, JSON.parse(stdout) as GhIssue);
  }
}
