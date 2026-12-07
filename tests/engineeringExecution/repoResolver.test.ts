import { describe, expect, it } from 'vitest';
import { resolveRepo, prScreenshotsEnabled } from '../../src/agents/engineeringExecution/repoResolver.js';
import type { WorkAgentConfig } from '../../src/config/index.js';

function baseConfig(overrides: Partial<WorkAgentConfig['github']> = {}): WorkAgentConfig {
  return {
    jira: { myProjects: [], ignoredKeys: [] },
    github: { approvedRepos: [], repoMap: {}, repoLocalPaths: {}, repoDefaultBranches: {}, previewRecipes: {}, ...overrides },
    slack: { relevantChannels: [] },
    engineeringExecution: { openPrAsDraft: true },
    communication: { autoSendRoutine: false },
    dashboard: { terminalOs: 'ubuntu' as const },
  };
}

describe('resolveRepo', () => {
  it('resolves a fully-configured project to its repo, whatever that project happens to be', () => {
    const config = baseConfig({
      approvedRepos: ['some-org/brand-new-repo'],
      repoMap: { BRANDNEW: 'some-org/brand-new-repo' },
      repoLocalPaths: { 'some-org/brand-new-repo': '/home/user/brand-new-repo' },
    });
    const repo = resolveRepo(config, 'BRANDNEW');
    expect(repo).toEqual({
      projectKey: 'BRANDNEW',
      owner: 'some-org',
      repo: 'brand-new-repo',
      localPath: '/home/user/brand-new-repo',
      defaultBranch: 'main',
    });
  });

  it('returns null for a project with no mapping at all (never guesses)', () => {
    const config = baseConfig();
    expect(resolveRepo(config, 'UNMAPPED')).toBeNull();
  });

  it('returns null when mapped but not in approvedRepos', () => {
    const config = baseConfig({ repoMap: { PROJ: 'org/repo' }, repoLocalPaths: { 'org/repo': '/x' } });
    expect(resolveRepo(config, 'PROJ')).toBeNull();
  });

  it('returns null when approved and mapped but no local clone path is known', () => {
    const config = baseConfig({ approvedRepos: ['org/repo'], repoMap: { PROJ: 'org/repo' } });
    expect(resolveRepo(config, 'PROJ')).toBeNull();
  });

  it('honors a configured non-default default branch', () => {
    const config = baseConfig({
      approvedRepos: ['org/repo'],
      repoMap: { PROJ: 'org/repo' },
      repoLocalPaths: { 'org/repo': '/x' },
      repoDefaultBranches: { 'org/repo': 'develop' },
    });
    expect(resolveRepo(config, 'PROJ')?.defaultBranch).toBe('develop');
  });
});

describe('resolveRepo with a fork', () => {
  it('carries the fork owner and remotes from github.forks', () => {
    const config = baseConfig({
      approvedRepos: ['up/repo'],
      repoMap: { OSS: 'up/repo' },
      repoLocalPaths: { 'up/repo': '/x' },
      forks: { 'up/repo': { owner: 'me', remote: 'origin', baseRemote: 'upstream' } },
    });
    expect(resolveRepo(config, 'OSS')?.fork).toEqual({ owner: 'me', remote: 'origin', baseRemote: 'upstream' });
  });
});

describe('prScreenshotsEnabled', () => {
  const config = baseConfig({
    approvedRepos: ['up/repo', 'me/own'],
    repoMap: { OSS: 'up/repo', OWN: 'me/own' },
    repoLocalPaths: { 'up/repo': '/x', 'me/own': '/y' },
    forks: { 'up/repo': { owner: 'me', remote: 'origin', baseRemote: 'upstream' } },
  });
  it('is on for your own repos and off for a fork unless repoSetup opts in', () => {
    expect(prScreenshotsEnabled(config, resolveRepo(config, 'OWN')!)).toBe(true);
    expect(prScreenshotsEnabled(config, resolveRepo(config, 'OSS')!)).toBe(false);
    const optedIn = { ...config, github: { ...config.github, repoSetup: { 'up/repo': { prScreenshots: true } } } };
    expect(prScreenshotsEnabled(optedIn, resolveRepo(optedIn, 'OSS')!)).toBe(true);
    const optedOut = { ...config, github: { ...config.github, repoSetup: { 'me/own': { prScreenshots: false } } } };
    expect(prScreenshotsEnabled(optedOut, resolveRepo(optedOut, 'OWN')!)).toBe(false);
  });
});
