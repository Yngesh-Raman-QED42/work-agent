import { describe, expect, it } from 'vitest';
import { issueToTask, parseGitHubIssueRef } from '../../../src/integrations/github/issueDetail.js';
import { AutonomyPolicy } from '../../../src/agents/engineeringExecution/policy.js';
import type { WorkAgentConfig } from '../../../src/config/index.js';

function config(githubIssueProjects?: string[]): WorkAgentConfig {
  return {
    jira: { myProjects: [], ignoredKeys: [] },
    github: {
      approvedRepos: ['shadcn-ui/ui'],
      repoMap: { SHADCN: 'shadcn-ui/ui', UNLSD: 'unicef/LearningSkillsAndDataFE' },
      repoLocalPaths: {},
      repoDefaultBranches: {},
      previewRecipes: {},
      githubIssueProjects,
    },
    slack: { relevantChannels: [] },
    engineeringExecution: { openPrAsDraft: true },
    communication: { autoSendRoutine: false },
    dashboard: { terminalOs: 'ubuntu' as const },
  };
}

const expected = { key: 'SHADCN-1234', project: 'SHADCN', repo: 'shadcn-ui/ui', number: 1234 };

describe('parseGitHubIssueRef', () => {
  it('accepts the key, owner/repo#N and the issue URL, all as the same ticket', () => {
    const c = config(['SHADCN']);
    expect(parseGitHubIssueRef(c, 'SHADCN-1234')).toEqual(expected);
    expect(parseGitHubIssueRef(c, 'shadcn-ui/ui#1234')).toEqual(expected);
    expect(parseGitHubIssueRef(c, 'https://github.com/shadcn-ui/ui/issues/1234')).toEqual(expected);
    expect(parseGitHubIssueRef(c, 'https://github.com/Shadcn-UI/ui/issues/1234#issuecomment-1')).toEqual(expected);
    expect(parseGitHubIssueRef(c, 'shadcn-1234')).toEqual(expected);
  });

  it('leaves Jira keys and unconfigured repos alone, so they go to Jira as before', () => {
    expect(parseGitHubIssueRef(config(['SHADCN']), 'UNLSD-12')).toBeNull();
    expect(parseGitHubIssueRef(config(['SHADCN']), 'other/repo#5')).toBeNull();
    expect(parseGitHubIssueRef(config(['SHADCN']), 'https://github.com/shadcn-ui/ui/pull/5')).toBeNull();
    expect(parseGitHubIssueRef(config(), 'SHADCN-1234')).toBeNull();
    expect(parseGitHubIssueRef(config(['NOPE']), 'NOPE-1')).toBeNull(); // listed but not mapped
  });
});

describe('issueToTask', () => {
  const ref = { key: 'SHADCN-7', project: 'SHADCN', repo: 'shadcn-ui/ui', number: 7 };
  const issue = {
    number: 7,
    title: 'Select closes on scroll',
    body: 'Opening the select and scrolling the page closes it immediately on iOS Safari. '.repeat(2),
    state: 'OPEN',
    url: 'https://github.com/shadcn-ui/ui/issues/7',
    labels: [{ name: 'bug' }, { name: 'area: select' }],
    comments: [{ author: { login: 'someone' }, body: 'same here' }, { author: null, body: 'deleted user' }],
  };

  it('maps an open issue to an eligible To Do task marked as a GitHub issue', () => {
    const task = issueToTask(ref, issue);
    expect(task).toMatchObject({
      key: 'SHADCN-7',
      project: 'SHADCN',
      summary: 'Select closes on scroll',
      issueType: 'Bug',
      status: 'To Do',
      priority: 'Medium',
      source: 'github',
      issueNumber: 7,
    });
    expect(task.description).toContain('Labels: bug, area: select');
    expect(task.comments).toEqual([
      { author: 'someone', body: 'same here' },
      { author: 'ghost', body: 'deleted user' },
    ]);
    expect(new AutonomyPolicy().isEligible(task).eligible).toBe(true);
  });

  it('reads a bug from an issue-template title prefix when there is no label', () => {
    expect(issueToTask(ref, { ...issue, title: '[bug]: Select closes on scroll', labels: [] }).issueType).toBe('Bug');
  });

  it('a closed issue is not eligible, and an unlabelled one is a Task', () => {
    const task = issueToTask(ref, { ...issue, state: 'CLOSED', labels: [] });
    expect(task.issueType).toBe('Task');
    expect(new AutonomyPolicy().isEligible(task).eligible).toBe(false);
  });
});
