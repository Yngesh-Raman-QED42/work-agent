import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestDb, type TestDbHandle } from '../../src/test-utils/db.js';
import { runExecution, startExecution, finishExecution } from '../../src/agents/engineeringExecution/runbook.js';
import { AutonomyPolicy } from '../../src/agents/engineeringExecution/policy.js';
import { MockClaudeCodeRunner } from '../../src/agents/engineeringExecution/claudeRunner.js';
import { MockGitOps } from '../../src/agents/engineeringExecution/gitOps.js';
import { MockPullRequestCreator } from '../../src/agents/engineeringExecution/prOps.js';
import { WorktreeManager } from '../../src/agents/engineeringExecution/worktree.js';
import { DEFAULT_GATE_CONFIG } from '../../src/agents/engineeringExecution/gate.js';
import { MockScreenshotCapture, SCREENSHOT_STEPS_PATH } from '../../src/agents/engineeringExecution/screenshot.js';
import { MockJiraIssueUpdater } from '../../src/integrations/jira/issueUpdater.js';
import { MockFigmaClient } from '../../src/integrations/figma/client.js';
import { FIGMA_REFERENCE_DIR } from '../../src/agents/engineeringExecution/figmaReference.js';
import { CODE_REVIEW_PATH } from '../../src/agents/engineeringExecution/codeReview.js';
import { readExecutionState } from '../../src/agents/engineeringExecution/executionState.js';
import { IN_PROGRESS_STATUS_CANDIDATES, IN_REVIEW_STATUS_CANDIDATES } from '../../src/agents/engineeringExecution/runbook.js';
import type { TaskContext } from '../../src/agents/engineeringExecution/models.js';
import type { WorkAgentConfig } from '../../src/config/index.js';
import { AuditLog } from '../../src/pipeline/audit.js';
import { ApprovalsStore } from '../../src/shared/approvals.js';

const NOOP_CHECKS: Array<[string, string[]]> = [['noop', ['true']]];

function makeTask(key = 'PROJ-1', overrides: Partial<TaskContext> = {}): TaskContext {
  return {
    key,
    project: 'PROJ',
    summary: 'Fix a thing',
    description: 'd'.repeat(200),
    issueType: 'Task',
    status: 'To Do',
    priority: 'Medium',
    url: `http://x/${key}`,
    comments: [],
    ...overrides,
  };
}

function configWithRepo(previewRecipe: 'none' | 'explicit' | 'disabled' = 'none', repoLocalPath = '/does/not/matter/for/fake/worktrees'): WorkAgentConfig {
  const previewRecipes: WorkAgentConfig['github']['previewRecipes'] =
    previewRecipe === 'explicit'
      ? { 'org/repo': { startCommand: ['node', '-e', ''], port: 4321, readyPath: '/', readyTimeoutMs: 5000, env: {} } }
      : previewRecipe === 'disabled'
        ? { 'org/repo': false }
        : {};
  return {
    jira: { myProjects: [], ignoredKeys: [] },
    github: {
      approvedRepos: ['org/repo'],
      repoMap: { PROJ: 'org/repo' },
      repoLocalPaths: { 'org/repo': repoLocalPath },
      repoDefaultBranches: {},
      previewRecipes,
    },
    slack: { relevantChannels: [] },
    engineeringExecution: { openPrAsDraft: true },
    communication: { autoSendRoutine: false },
    dashboard: { terminalOs: 'ubuntu' as const },
  };
}

function writeReviewRecord(worktree: string, record: unknown) {
  mkdirSync(join(worktree, '.work-agent'), { recursive: true });
  writeFileSync(join(worktree, CODE_REVIEW_PATH), JSON.stringify(record));
}

class FakeWorktreeManager extends WorktreeManager {
  created: string[] = [];
  constructor() {
    super('unused');
  }
  override async create(nameHint: string): Promise<string> {
    const path = mkdtempSync(join(tmpdir(), `${nameHint}-`));
    this.created.push(path);
    // Stands in for the implementer having run /code-review (prompt step 4).
    writeReviewRecord(path, { findings: [] });
    return path;
  }
  override async remove(path: string): Promise<void> {
    rmSync(path, { recursive: true, force: true });
  }
}

let handle: TestDbHandle | null = null;
const cleanupPaths: string[] = [];
afterEach(async () => {
  await handle?.close();
  handle = null;
  for (const p of cleanupPaths.splice(0)) rmSync(p, { recursive: true, force: true });
});

describe('startExecution / finishExecution (the split exec-start / exec-finish uses)', () => {
  it('startExecution alone produces everything exec-finish needs, without touching git/tests/PRs at all', async () => {
    handle = await createTestDb();
    const started = await startExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
    });
    expect(started.status).toBe('started');
    expect(started.task?.key).toBe('PROJ-1');
    expect(started.repo?.localPath).toBe('/does/not/matter/for/fake/worktrees');
    expect(started.worktreePath).toBeTruthy();
    expect(started.prompt).toContain('PROJ-1');
    expect(started.startedAt).toBeInstanceOf(Date);
    // The common case — no Figma link in the ticket — leaves the prompt
    // completely unaffected by this feature existing.
    expect(started.prompt).not.toContain('Figma');
  });

  it('a ticket with a linked Figma design gets a pre-rendered reference saved into its own worktree, named and listed in the prompt', async () => {
    handle = await createTestDb();
    const task = makeTask('PROJ-1', { description: 'd'.repeat(200) + ' See https://figma.com/design/ABC/x?node-id=1-1' });
    const figmaClient = new MockFigmaClient({ 'ABC:1:1': { name: 'Homepage / Desktop', pngBytes: Buffer.from([1, 2, 3]) } });

    const started = await startExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [task],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      figmaClientFactory: () => figmaClient,
    });

    expect(started.status).toBe('started');
    expect(started.prompt).toContain('Homepage / Desktop');
    expect(started.prompt).toContain(FIGMA_REFERENCE_DIR);
    expect(existsSync(join(started.worktreePath!, FIGMA_REFERENCE_DIR, 'figma-1-homepage-desktop.png'))).toBe(true);
  });

  describe('backend sync (github.backendSync)', () => {
    function configWithBackendSync(onFailure: 'warn' | 'stop' = 'warn'): WorkAgentConfig {
      const config = configWithRepo();
      config.github.backendSync = {
        'org/repo': { command: ['/path/to/update-backend.sh', '--quick'], cwd: '/backend', timeoutMs: 1234, onFailure, description: 'CMS backend' },
      };
      return config;
    }

    it('runs the configured command before the worktree is created, with its cwd and timeout', async () => {
      handle = await createTestDb();
      const order: string[] = [];
      const calls: Array<{ cmd: string[]; opts: { cwd?: string; timeoutMs?: number } }> = [];
      const wt = new FakeWorktreeManager();
      const realCreate = wt.create.bind(wt);
      wt.create = async (hint: string) => {
        order.push('worktree');
        return realCreate(hint);
      };
      const progress: string[] = [];
      const started = await startExecution({
        db: handle.db,
        config: configWithBackendSync(),
        candidates: [makeTask()],
        policy: new AutonomyPolicy(),
        worktreeManagerFactory: () => wt,
        onProgress: (m) => progress.push(m),
        backendSyncRunner: async (cmd, opts) => {
          order.push('backend');
          calls.push({ cmd, opts });
          return { command: cmd.join(' '), code: 0, output: 'pulled abc -> def\nOK - backend up' };
        },
      });
      expect(started.status).toBe('started');
      expect(order).toEqual(['backend', 'worktree']);
      expect(calls).toEqual([{ cmd: ['/path/to/update-backend.sh', '--quick'], opts: { cwd: '/backend', timeoutMs: 1234 } }]);
      expect(started.backendSync).toEqual({ ok: true, outputTail: 'pulled abc -> def\nOK - backend up' });
      expect(progress.some((m) => m.includes('Local CMS backend is up to date'))).toBe(true);
    });

    it('does nothing for a repo without an entry', async () => {
      handle = await createTestDb();
      let ran = false;
      const started = await startExecution({
        db: handle.db,
        config: configWithRepo(),
        candidates: [makeTask()],
        policy: new AutonomyPolicy(),
        worktreeManagerFactory: () => new FakeWorktreeManager(),
        backendSyncRunner: async (cmd) => {
          ran = true;
          return { command: cmd.join(' '), code: 0, output: '' };
        },
      });
      expect(started.status).toBe('started');
      expect(ran).toBe(false);
      expect(started.backendSync).toBeUndefined();
    });

    it('never runs for a ticket that is not eligible', async () => {
      handle = await createTestDb();
      let ran = false;
      await startExecution({
        db: handle.db,
        config: configWithBackendSync(),
        candidates: [makeTask('PROJ-1', { issueType: 'Epic' })],
        policy: new AutonomyPolicy(),
        worktreeManagerFactory: () => new FakeWorktreeManager(),
        backendSyncRunner: async (cmd) => {
          ran = true;
          return { command: cmd.join(' '), code: 0, output: '' };
        },
      });
      expect(ran).toBe(false);
    });

    it('onFailure "warn" reports the failure and still starts the task', async () => {
      handle = await createTestDb();
      const progress: string[] = [];
      const started = await startExecution({
        db: handle.db,
        config: configWithBackendSync('warn'),
        candidates: [makeTask()],
        policy: new AutonomyPolicy(),
        worktreeManagerFactory: () => new FakeWorktreeManager(),
        onProgress: (m) => progress.push(m),
        backendSyncRunner: async (cmd) => ({ command: cmd.join(' '), code: 1, output: 'FAILED: repo has local changes' }),
      });
      expect(started.status).toBe('started');
      expect(started.worktreePath).toBeTruthy();
      expect(started.backendSync).toEqual({ ok: false, outputTail: 'FAILED: repo has local changes' });
      expect(progress.some((m) => m.startsWith('WARNING') && m.includes('FAILED: repo has local changes'))).toBe(true);
    });

    it('onFailure "stop" does not start the task: no worktree, no Jira transition', async () => {
      handle = await createTestDb();
      const wt = new FakeWorktreeManager();
      const issueUpdater = new MockJiraIssueUpdater({ 'PROJ-1': 'In Progress' });
      const started = await startExecution({
        db: handle.db,
        config: configWithBackendSync('stop'),
        candidates: [makeTask()],
        policy: new AutonomyPolicy(),
        worktreeManagerFactory: () => wt,
        getIssueUpdater: () => issueUpdater,
        backendSyncRunner: async (cmd) => ({ command: cmd.join(' '), code: 1, output: 'FAILED: Docker is not running' }),
      });
      expect(started.status).toBe('stopped_backend_sync');
      expect(started.reasons[0]).toContain('FAILED: Docker is not running');
      expect(started.worktreePath).toBeUndefined();
      expect(wt.created).toEqual([]);
      expect(issueUpdater.transitionAttempts).toEqual([]);
    });
  });

  it('removes screenshot branches of merged PRs at exec-start, and a cleanup failure never blocks the task', async () => {
    handle = await createTestDb();
    const deleted: string[] = [];
    const started = await startExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      assetBranchGitHub: {
        listBranches: async (_r, prefix) => (prefix === 'pr-assets/' ? ['pr-assets/old'] : []),
        listPrs: async () => [{ number: 3, state: 'MERGED', body: 'https://github.com/org/repo/raw/pr-assets/old/a.png' }],
        deleteBranch: async (_r, b) => {
          deleted.push(b);
        },
      },
    });
    expect(started.status).toBe('started');
    expect(deleted).toEqual(['pr-assets/old']);

    const second = await startExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask('PROJ-2')],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      assetBranchGitHub: {
        listBranches: () => Promise.reject(new Error('GitHub is down')),
        listPrs: async () => [],
        deleteBranch: async () => {},
      },
    });
    expect(second.status).toBe('started');
  });

  it('startExecution reports no_eligible_task exactly like runExecution does, with no worktree created', async () => {
    handle = await createTestDb();
    const started = await startExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask('PROJ-1', { issueType: 'Epic' })],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
    });
    expect(started.status).toBe('no_eligible_task');
    expect(started.worktreePath).toBeUndefined();
    // The actual reason it was refused, not a generic "policy said no" —
    // this is what exec-start prints, and it used to say nothing useful.
    expect(started.reasons).toEqual(['issue type Epic is not eligible for autonomous execution']);
  });

  it('gives the specific reason a ticket was refused (e.g. already In Progress), not a generic "no candidate satisfied the policy"', async () => {
    handle = await createTestDb();
    const started = await startExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask('PROJ-1', { status: 'In Progress' })],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
    });
    expect(started.status).toBe('no_eligible_task');
    expect(started.reasons[0]).toMatch(/^status In Progress is not eligible/);
    expect(started.reasons[0]).not.toContain('PROJ-1:'); // single candidate — no need to prefix the key
  });

  it('startExecution moves the ticket to whatever "in progress"-equivalent status the workflow actually offers', async () => {
    handle = await createTestDb();
    const issueUpdater = new MockJiraIssueUpdater({ 'PROJ-1': 'In Development' }); // not the first candidate — proves it isn't hardcoded to one name
    await startExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      getIssueUpdater: () => issueUpdater,
    });
    expect(issueUpdater.transitionAttempts).toEqual([{ key: 'PROJ-1', candidates: IN_PROGRESS_STATUS_CANDIDATES }]);
  });

  it('a Jira status-transition failure at start never stops the worktree that already exists', async () => {
    handle = await createTestDb();
    const failingUpdater = {
      transitionToStatus: () => Promise.reject(new Error('Jira is down')),
      addComment: () => Promise.resolve(),
      updateDescription: () => Promise.resolve(),
    };
    const started = await startExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      getIssueUpdater: () => failingUpdater,
    });
    expect(started.status).toBe('started');
    expect(started.worktreePath).toBeTruthy();
  });

  it('finishExecution posts a comment with the PR link and moves the ticket to whatever "in review"-equivalent status is available', async () => {
    handle = await createTestDb();
    const issueUpdater = new MockJiraIssueUpdater({ 'PROJ-1': 'Code Review' });
    const started = await startExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
    });
    const result = await finishExecution({
      db: handle.db,
      config: configWithRepo(),
      task: started.task!,
      repo: started.repo!,
      worktreePath: started.worktreePath!,
      startedAt: started.startedAt!,
      outcome: { success: true, summary: 'fixed the overlapping labels' },
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      checkCommands: NOOP_CHECKS,
      getIssueUpdater: () => issueUpdater,
    });

    expect(result.status).toBe('opened_pr');
    expect(issueUpdater.comments).toHaveLength(1);
    expect(issueUpdater.comments[0]!.text).toContain('fixed the overlapping labels');
    expect(issueUpdater.comments[0]!.links[0]!.url).toBe(result.prUrl);
    expect(issueUpdater.transitionAttempts).toEqual([{ key: 'PROJ-1', candidates: IN_REVIEW_STATUS_CANDIDATES }]);
  });

  it('a Jira comment/transition failure at finish never undoes the already-opened PR', async () => {
    handle = await createTestDb();
    const failingUpdater = {
      addComment: () => Promise.reject(new Error('Jira is down')),
      transitionToStatus: () => Promise.reject(new Error('Jira is down')),
      updateDescription: () => Promise.resolve(),
    };
    const started = await startExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
    });
    const result = await finishExecution({
      db: handle.db,
      config: configWithRepo(),
      task: started.task!,
      repo: started.repo!,
      worktreePath: started.worktreePath!,
      startedAt: started.startedAt!,
      outcome: { success: true, summary: 'fixed it' },
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      checkCommands: NOOP_CHECKS,
      getIssueUpdater: () => failingUpdater,
    });
    expect(result.status).toBe('opened_pr');
    expect(result.prUrl).toBeTruthy();
  });

  it('startExecution also moves every sub-task of a story to "in progress," not just the story itself', async () => {
    handle = await createTestDb();
    const issueUpdater = new MockJiraIssueUpdater({ 'QED42OPSIN-96': 'In Progress', 'QED42OPSIN-101': 'In Progress', 'QED42OPSIN-102': 'In Progress' });
    const story = makeTask('QED42OPSIN-96', {
      issueType: 'User Story',
      subtasks: [makeTask('QED42OPSIN-101'), makeTask('QED42OPSIN-102')],
    });
    await startExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [story],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      getIssueUpdater: () => issueUpdater,
    });
    expect(issueUpdater.transitionAttempts).toEqual([
      { key: 'QED42OPSIN-96', candidates: IN_PROGRESS_STATUS_CANDIDATES },
      { key: 'QED42OPSIN-101', candidates: IN_PROGRESS_STATUS_CANDIDATES },
      { key: 'QED42OPSIN-102', candidates: IN_PROGRESS_STATUS_CANDIDATES },
    ]);
  });

  it('finishExecution comments on and transitions every sub-task of a story, and the PR body names them all', async () => {
    handle = await createTestDb();
    const issueUpdater = new MockJiraIssueUpdater();
    const story = makeTask('QED42OPSIN-96', {
      issueType: 'User Story',
      summary: 'Utilization dashboard',
      subtasks: [
        makeTask('QED42OPSIN-101', { url: 'http://x/QED42OPSIN-101' }),
        makeTask('QED42OPSIN-102', { url: 'http://x/QED42OPSIN-102' }),
      ],
    });
    const started = await startExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [story],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
    });
    const prCreator = new MockPullRequestCreator();
    const result = await finishExecution({
      db: handle.db,
      config: configWithRepo(),
      task: started.task!,
      repo: started.repo!,
      worktreePath: started.worktreePath!,
      startedAt: started.startedAt!,
      outcome: { success: true, summary: 'built the dashboard query, endpoint, and UI' },
      gitOps: new MockGitOps(),
      prCreator,
      checkCommands: NOOP_CHECKS,
      getIssueUpdater: () => issueUpdater,
    });

    expect(result.status).toBe('opened_pr');
    // One branch/PR for the whole story — the branch name comes from the
    // story's own key exactly like a plain ticket's would.
    expect(result.branch).toBe('work-agent/qed42opsin-96');

    const subtaskComments = issueUpdater.comments.filter((c) => c.key === 'QED42OPSIN-101' || c.key === 'QED42OPSIN-102');
    expect(subtaskComments).toHaveLength(2);
    expect(subtaskComments.every((c) => c.links[0]!.url === result.prUrl)).toBe(true);
    expect(issueUpdater.transitionAttempts).toContainEqual({ key: 'QED42OPSIN-101', candidates: IN_REVIEW_STATUS_CANDIDATES });
    expect(issueUpdater.transitionAttempts).toContainEqual({ key: 'QED42OPSIN-102', candidates: IN_REVIEW_STATUS_CANDIDATES });

    const createdPr = prCreator.calls[0]!;
    expect(createdPr.body).toContain('**Covers sub-tasks:**');
    expect(createdPr.body).toContain('QED42OPSIN-101');
    expect(createdPr.body).toContain('QED42OPSIN-102');
  });

  it('one sub-task\'s Jira comment/transition failure never blocks the others or the already-opened PR', async () => {
    handle = await createTestDb();
    const issueUpdater = new MockJiraIssueUpdater();
    const originalAddComment = issueUpdater.addComment.bind(issueUpdater);
    issueUpdater.addComment = (key: string, text: string, links?: Array<{ label: string; url: string }>) => {
      if (key === 'QED42OPSIN-101') return Promise.reject(new Error('Jira is down for this one'));
      return originalAddComment(key, text, links);
    };
    const story = makeTask('QED42OPSIN-96', {
      issueType: 'User Story',
      subtasks: [makeTask('QED42OPSIN-101'), makeTask('QED42OPSIN-102')],
    });
    const started = await startExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [story],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
    });
    const result = await finishExecution({
      db: handle.db,
      config: configWithRepo(),
      task: started.task!,
      repo: started.repo!,
      worktreePath: started.worktreePath!,
      startedAt: started.startedAt!,
      outcome: { success: true, summary: 'done' },
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      checkCommands: NOOP_CHECKS,
      getIssueUpdater: () => issueUpdater,
    });

    expect(result.status).toBe('opened_pr');
    expect(result.prUrl).toBeTruthy();
    // The other sub-task's comment still went through despite the first one failing.
    expect(issueUpdater.comments.some((c) => c.key === 'QED42OPSIN-102')).toBe(true);
  });

  it('finishExecution alone, given a real outcome, completes the pipeline the same way runExecution\'s second half does', async () => {
    handle = await createTestDb();
    const started = await startExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
    });
    expect(started.status).toBe('started');

    const result = await finishExecution({
      db: handle.db,
      config: configWithRepo(),
      task: started.task!,
      repo: started.repo!,
      worktreePath: started.worktreePath!,
      startedAt: started.startedAt!,
      outcome: { success: true, summary: 'implemented directly by a live session, no claudeRunner bridge involved' },
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      checkCommands: NOOP_CHECKS,
    });

    expect(result.status).toBe('opened_pr');
    expect(result.prUrl).toMatch(/^https:\/\/github\.com\//);
    const approval = await new ApprovalsStore(handle.db).get('exec-log-time:PROJ-1');
    expect(approval).toBeDefined();
    expect((approval!.context as { minutes: number }).minutes).toBeGreaterThan(0);
  });

  it('reports real-time progress through onProgress — a silent multi-minute run looks identical to a hang', async () => {
    handle = await createTestDb();
    const startMessages: string[] = [];
    const started = await startExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      onProgress: (m) => startMessages.push(m),
    });
    expect(startMessages.some((m) => m.includes('Evaluating ticket eligibility'))).toBe(true);
    expect(startMessages.some((m) => m.includes('Creating an isolated git worktree'))).toBe(true);
    expect(startMessages.some((m) => m.includes('Worktree ready'))).toBe(true);

    const finishMessages: string[] = [];
    const result = await finishExecution({
      db: handle.db,
      config: configWithRepo(),
      task: started.task!,
      repo: started.repo!,
      worktreePath: started.worktreePath!,
      startedAt: started.startedAt!,
      outcome: { success: true, summary: 'did the thing' },
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      checkCommands: NOOP_CHECKS,
      onProgress: (m) => finishMessages.push(m),
    });
    expect(result.status).toBe('opened_pr');
    expect(finishMessages.some((m) => m.includes('Independently re-running tests'))).toBe(true);
    expect(finishMessages.some((m) => m.startsWith('Checks:'))).toBe(true);
    expect(finishMessages.some((m) => m.startsWith('Branching, committing, and pushing'))).toBe(true);
    expect(finishMessages.some((m) => m.startsWith('PR opened:'))).toBe(true);
  });

  it('runExecution (the wrapper) produces an identical result to calling startExecution then finishExecution by hand', async () => {
    handle = await createTestDb();
    const wrapped = await runExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      claudeRunner: new MockClaudeCodeRunner(),
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      checkCommands: NOOP_CHECKS,
    });
    expect(wrapped.status).toBe('opened_pr');
    expect(wrapped.branch).toBe('work-agent/proj-1');
  });
});

describe('runExecution', () => {
  it('happy path opens a draft PR', async () => {
    handle = await createTestDb();
    const result = await runExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      claudeRunner: new MockClaudeCodeRunner(),
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      checkCommands: NOOP_CHECKS,
    });
    expect(result.status).toBe('opened_pr');
    expect(result.prUrl).toMatch(/^https:\/\/github\.com\//);
    expect(result.branch).toBe('work-agent/proj-1');
  });

  it('opens as a draft by default', async () => {
    handle = await createTestDb();
    const prCreator = new MockPullRequestCreator();
    await runExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      claudeRunner: new MockClaudeCodeRunner(),
      gitOps: new MockGitOps(),
      prCreator,
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      checkCommands: NOOP_CHECKS,
    });
    expect(prCreator.calls[0]!.asDraft).toBe(true);
  });

  it('opens as a real, non-draft PR when config.engineeringExecution.openPrAsDraft is false', async () => {
    handle = await createTestDb();
    const config = configWithRepo();
    config.engineeringExecution.openPrAsDraft = false;
    const prCreator = new MockPullRequestCreator();
    await runExecution({
      db: handle.db,
      config,
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      claudeRunner: new MockClaudeCodeRunner(),
      gitOps: new MockGitOps(),
      prCreator,
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      checkCommands: NOOP_CHECKS,
    });
    expect(prCreator.calls[0]!.asDraft).toBe(false);
    expect(prCreator.calls[0]!.body).not.toContain('as a draft');
  });

  it('files a log_execution_time approval with real elapsed minutes on a successful run — never posts to Jira on its own', async () => {
    handle = await createTestDb();
    await runExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      claudeRunner: new MockClaudeCodeRunner(),
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      checkCommands: NOOP_CHECKS,
    });
    const store = new ApprovalsStore(handle.db);
    const approval = await store.get('exec-log-time:PROJ-1');
    expect(approval).toBeDefined();
    expect(approval!.status).toBe('pending');
    expect(approval!.action).toBe('log_execution_time');
    const context = approval!.context as { taskKey: string; minutes: number };
    expect(context.taskKey).toBe('PROJ-1');
    expect(context.minutes).toBeGreaterThan(0);
  });

  it('does not file a log_execution_time approval when the run stops before opening a PR', async () => {
    handle = await createTestDb();
    const failingRunner = new MockClaudeCodeRunner({ success: false, summary: 'stopping' });
    await runExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      claudeRunner: failingRunner,
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
    });
    expect(await new ApprovalsStore(handle.db).get('exec-log-time:PROJ-1')).toBeUndefined();
  });

  it('never attempts a screenshot when auto-detection finds nothing to work with (no real package.json at that path)', async () => {
    handle = await createTestDb();
    const capture = new MockScreenshotCapture();
    const result = await runExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      claudeRunner: new MockClaudeCodeRunner(
        { success: true, summary: 'done' },
        { relPath: SCREENSHOT_STEPS_PATH, content: JSON.stringify([{ label: 'Home page', path: '/' }]) },
      ),
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      checkCommands: NOOP_CHECKS,
      screenshotCapture: capture,
    });
    expect(result.screenshots).toEqual([]);
    expect(capture.calls).toHaveLength(0);
  });

  it('never attempts a screenshot when the repo has a preview recipe but the implementer wrote no steps file', async () => {
    handle = await createTestDb();
    const capture = new MockScreenshotCapture();
    const result = await runExecution({
      db: handle.db,
      config: configWithRepo('explicit'),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      claudeRunner: new MockClaudeCodeRunner(), // no writeFile — implementer decided nothing was UI-visible
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      checkCommands: NOOP_CHECKS,
      screenshotCapture: capture,
    });
    expect(result.screenshots).toEqual([]);
    expect(capture.calls).toHaveLength(0);
  });

  it('captures screenshots, publishes them to a standalone assets branch, embeds hosted links in the PR body — never the code diff', async () => {
    handle = await createTestDb();
    const capture = new MockScreenshotCapture({
      screenshots: [{ label: 'Home page', relativePath: '.work-agent/screenshots/1-home-page.png' }],
      gifPath: '.work-agent/screenshots/feature-in-action.gif',
    });
    const gitOps = new MockGitOps();
    const result = await runExecution({
      db: handle.db,
      config: configWithRepo('explicit'),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      claudeRunner: new MockClaudeCodeRunner(
        { success: true, summary: 'done' },
        { relPath: SCREENSHOT_STEPS_PATH, content: JSON.stringify([{ label: 'Home page', path: '/' }]) },
      ),
      gitOps,
      prCreator: {
        async createPr(_repo, _branch, _title, body) {
          expect(body).toContain('**Feature in action:**');
          // github.com/.../raw/..., not raw.githubusercontent.com — the
          // latter is a separate, cookie-less origin that 404s for anyone
          // viewing a private repo (confirmed against the real repo).
          expect(body).toContain('![feature in action](https://github.com/org/repo/raw/work-agent/screenshots/proj-1/feature-in-action.gif)');
          expect(body).toContain('**Screenshots:**');
          expect(body).toContain('![Home page](https://github.com/org/repo/raw/work-agent/screenshots/proj-1/1-home-page.png)');
          return 'https://github.com/org/repo/pull/1';
        },
      },
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      checkCommands: NOOP_CHECKS,
      screenshotCapture: capture,
    });

    expect(result.status).toBe('opened_pr');
    expect(result.screenshots).toEqual([{ label: 'Home page', relativePath: '.work-agent/screenshots/1-home-page.png' }]);
    expect(result.gifPath).toBe('.work-agent/screenshots/feature-in-action.gif');
    expect(capture.calls).toHaveLength(1);
    expect(capture.calls[0]!.steps).toEqual([{ label: 'Home page', path: '/' }]);
    // The instruction file is cleaned up before commit — it must not ship in the diff.
    expect(existsSync(join(result.worktreePath!, SCREENSHOT_STEPS_PATH))).toBe(false);
    // Nor the screenshots/GIF themselves — those went to a separate assets
    // branch, not the code branch's own commit.
    expect(existsSync(join(result.worktreePath!, '.work-agent', 'screenshots'))).toBe(false);

    const publishCall = gitOps.calls.find((c) => c[0] === 'publishAssetBranch');
    expect(publishCall).toBeTruthy();
    expect(publishCall![2]).toBe('work-agent/screenshots/proj-1');
    const files = publishCall![3] as Array<{ path: string; name: string }>;
    expect(files.map((f) => f.name).sort()).toEqual(['1-home-page.png', 'feature-in-action.gif']);
  });

  it('removes a file the dev server itself wrote as a side effect (e.g. an avatar image cache) before the commit, not just the screenshots', async () => {
    handle = await createTestDb();
    const fakeCapture = {
      calls: [] as unknown[],
      async capture(worktreePath: string) {
        // Simulates the real op-intelligence bug: hitting a page during
        // capture makes the app itself write a file that was never part
        // of the implementer's change.
        mkdirSync(join(worktreePath, 'avatars'));
        writeFileSync(join(worktreePath, 'avatars', 'user123.png'), 'not a real png');
        return { screenshots: [], gifPath: undefined };
      },
    };
    const gitOps = new MockGitOps();
    gitOps.fakeUntrackedFilesSequence = [[], ['avatars/user123.png']]; // before capture, after capture
    const result = await runExecution({
      db: handle.db,
      config: configWithRepo('explicit'),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      claudeRunner: new MockClaudeCodeRunner(
        { success: true, summary: 'done' },
        { relPath: SCREENSHOT_STEPS_PATH, content: JSON.stringify([{ label: 'Home page', path: '/' }]) },
      ),
      gitOps,
      prCreator: new MockPullRequestCreator(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      checkCommands: NOOP_CHECKS,
      screenshotCapture: fakeCapture,
    });

    expect(result.status).toBe('opened_pr');
    // git doesn't track empty directories at all, so the file being gone is
    // what actually matters for the eventual commit — an emptied-out
    // `avatars/` left behind is harmless.
    expect(existsSync(join(result.worktreePath!, 'avatars', 'user123.png'))).toBe(false);
    const audit = (await new AuditLog(handle.db).readAll()).find((e) => e.event === 'execution_dev_server_side_effects_removed');
    expect((audit!.details as { paths: string[] }).paths).toEqual(['avatars/user123.png']);
  });

  it("always removes Work Agent's own .work-agent bookkeeping (e.g. execution-state.json) before the commit, even when the repo has no preview recipe at all", async () => {
    handle = await createTestDb();
    const started = await startExecution({
      db: handle.db,
      config: configWithRepo('none'),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
    });
    expect(started.status).toBe('started');
    // Real exec-start writes exactly this file for the exec-finish handoff
    // (executionState.ts) — simulate its presence directly here.
    mkdirSync(join(started.worktreePath!, '.work-agent'), { recursive: true });
    writeFileSync(join(started.worktreePath!, '.work-agent', 'execution-state.json'), '{}');

    const result = await finishExecution({
      db: handle.db,
      config: configWithRepo('none'),
      task: started.task!,
      repo: started.repo!,
      worktreePath: started.worktreePath!,
      startedAt: started.startedAt!,
      outcome: { success: true, summary: 'did the thing' },
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      checkCommands: NOOP_CHECKS,
    });

    expect(result.status).toBe('opened_pr');
    expect(existsSync(join(started.worktreePath!, '.work-agent'))).toBe(false);
  });

  it('never attempts a screenshot when the repo explicitly opts out, even with a steps file present', async () => {
    handle = await createTestDb();
    const capture = new MockScreenshotCapture();
    const result = await runExecution({
      db: handle.db,
      config: configWithRepo('disabled'),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      claudeRunner: new MockClaudeCodeRunner(
        { success: true, summary: 'done' },
        { relPath: SCREENSHOT_STEPS_PATH, content: JSON.stringify([{ label: 'Home page', path: '/' }]) },
      ),
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      checkCommands: NOOP_CHECKS,
      screenshotCapture: capture,
    });
    expect(result.screenshots).toEqual([]);
    expect(capture.calls).toHaveLength(0);
  });

  it('auto-detects a preview recipe from the target repo\'s own package.json when nothing is configured', async () => {
    handle = await createTestDb();
    const repoDir = mkdtempSync(join(tmpdir(), 'autodetect-repo-'));
    cleanupPaths.push(repoDir);
    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ scripts: { dev: 'next dev' } }));

    const capture = new MockScreenshotCapture();
    const result = await runExecution({
      db: handle.db,
      config: configWithRepo('none', repoDir),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      claudeRunner: new MockClaudeCodeRunner(
        { success: true, summary: 'done' },
        { relPath: SCREENSHOT_STEPS_PATH, content: JSON.stringify([{ label: 'Home page', path: '/' }]) },
      ),
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      checkCommands: NOOP_CHECKS,
      screenshotCapture: capture,
    });
    expect(result.screenshots).toHaveLength(1);
    expect(capture.calls).toHaveLength(1);
    expect(capture.calls[0]!.recipe.startCommand).toEqual(['npm', 'run', 'dev']);
    expect(capture.calls[0]!.recipe.port).toBe(3000);
  });

  it('opens the PR without screenshots if capture itself throws — never blocks on a nice-to-have', async () => {
    handle = await createTestDb();
    const failingCapture = {
      calls: [] as unknown[],
      async capture(): Promise<never> {
        throw new Error('dev server never became ready');
      },
    };
    const result = await runExecution({
      db: handle.db,
      config: configWithRepo('explicit'),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      claudeRunner: new MockClaudeCodeRunner(
        { success: true, summary: 'done' },
        { relPath: SCREENSHOT_STEPS_PATH, content: JSON.stringify([{ label: 'Home page', path: '/' }]) },
      ),
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      checkCommands: NOOP_CHECKS,
      screenshotCapture: failingCapture,
    });
    expect(result.status).toBe('opened_pr');
    expect(result.screenshots).toEqual([]);
    // Not just silently empty — the CLI (see cli.ts) surfaces this to the
    // terminal instead of reporting the run as if nothing was even tried.
    expect(result.screenshotError).toContain('dev server never became ready');
    const audit = (await new AuditLog(handle.db).readAll()).map((e) => e.event);
    expect(audit).toContain('execution_screenshots_failed');
  });

  it('no eligible candidates', async () => {
    handle = await createTestDb();
    const result = await runExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask('PROJ-1', { issueType: 'Epic' })],
      policy: new AutonomyPolicy(),
      claudeRunner: new MockClaudeCodeRunner(),
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
    });
    expect(result.status).toBe('no_eligible_task');
  });

  it('unmapped project stops ambiguous and files an approval', async () => {
    handle = await createTestDb();
    const config = configWithRepo();
    config.github.repoMap = {}; // nothing mapped
    const result = await runExecution({
      db: handle.db,
      config,
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      claudeRunner: new MockClaudeCodeRunner(),
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
    });
    expect(result.status).toBe('stopped_ambiguous');
    const pending = await new ApprovalsStore(handle.db).listPending();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.reasoning).toContain('no approved/mapped repository');
  });

  it('implementation failure stops ambiguous and files an approval', async () => {
    handle = await createTestDb();
    const failingRunner = new MockClaudeCodeRunner({ success: false, summary: 'ticket is ambiguous, stopping' });
    const result = await runExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      claudeRunner: failingRunner,
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
    });
    expect(result.status).toBe('stopped_ambiguous');
    expect(await new ApprovalsStore(handle.db).listPending()).toHaveLength(1);
  });

  it('failing checks stop before any git push', async () => {
    handle = await createTestDb();
    const gitOps = new MockGitOps();
    const result = await runExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      claudeRunner: new MockClaudeCodeRunner(),
      gitOps,
      prCreator: new MockPullRequestCreator(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      checkCommands: [['test', ['false']]],
      checkRetries: 0, // a real failure, not flakiness — skip the retry delay
    });
    expect(result.status).toBe('stopped_failed_checks');
    expect(gitOps.calls.some((c) => c[0] === 'push')).toBe(false);
  });

  it('no actual changes stops ambiguous', async () => {
    handle = await createTestDb();
    const gitOps = new MockGitOps();
    gitOps.hasChanges = false;
    const result = await runExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      claudeRunner: new MockClaudeCodeRunner(),
      gitOps,
      prCreator: new MockPullRequestCreator(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      checkCommands: NOOP_CHECKS,
    });
    expect(result.status).toBe('stopped_ambiguous');
    expect(gitOps.calls.some((c) => c[0] === 'push')).toBe(false);
  });

  it('too many changed files blocks the PR', async () => {
    handle = await createTestDb();
    const bigDiff = Array.from({ length: 20 }, (_, i) => ` src/file${i}.ts | 1 +`).join('\n');
    const gitOps = new MockGitOps(bigDiff);
    const result = await runExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      claudeRunner: new MockClaudeCodeRunner(),
      gitOps,
      prCreator: new MockPullRequestCreator(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      checkCommands: NOOP_CHECKS,
      gateConfig: { ...DEFAULT_GATE_CONFIG, maxChangedFiles: 15 },
    });
    expect(result.status).toBe('stopped_failed_checks');
  });

  it('PR creator is never called on any stop path', async () => {
    handle = await createTestDb();
    const prCreator = new MockPullRequestCreator();
    await runExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask('PROJ-1', { issueType: 'Epic' })],
      policy: new AutonomyPolicy(),
      claudeRunner: new MockClaudeCodeRunner(),
      gitOps: new MockGitOps(),
      prCreator,
      worktreeManagerFactory: () => new FakeWorktreeManager(),
    });
    expect(prCreator.calls).toEqual([]);
  });

  it('audit log covers the full happy path', async () => {
    handle = await createTestDb();
    await runExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      claudeRunner: new MockClaudeCodeRunner(),
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      checkCommands: NOOP_CHECKS,
    });
    const events = (await new AuditLog(handle.db).readAll()).map((e) => e.event);
    expect(events).toEqual([
      'execution_run_started',
      'execution_candidates_evaluated',
      'execution_task_selected',
      'execution_worktree_created',
      'execution_implementation_finished',
      'execution_code_review',
      'execution_checks_run',
      'execution_gate_decision',
      'execution_pushed',
      'execution_pr_opened',
      'execution_time_pending_approval',
    ]);
  });

  it('works for a project that has never been seen before, as long as config maps it (no hardcoding anywhere in the flow)', async () => {
    handle = await createTestDb();
    const config: WorkAgentConfig = {
      jira: { myProjects: [], ignoredKeys: [] },
      github: {
        approvedRepos: ['brand-new-org/brand-new-repo'],
        repoMap: { NEWPROJ: 'brand-new-org/brand-new-repo' },
        repoLocalPaths: { 'brand-new-org/brand-new-repo': '/x' },
        repoDefaultBranches: {},
        previewRecipes: {},
      },
      slack: { relevantChannels: [] },
      engineeringExecution: { openPrAsDraft: true },
      communication: { autoSendRoutine: false },
      dashboard: { terminalOs: 'ubuntu' as const },
    };
    const result = await runExecution({
      db: handle.db,
      config,
      candidates: [makeTask('NEWPROJ-1', { project: 'NEWPROJ' })],
      policy: new AutonomyPolicy(),
      claudeRunner: new MockClaudeCodeRunner(),
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
      checkCommands: NOOP_CHECKS,
    });
    expect(result.status).toBe('opened_pr');
  });
});

describe('finishExecution requires the implementer to have run /code-review', () => {
  async function startAndFinish(review: unknown | 'none') {
    handle = await createTestDb();
    const started = await startExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
    });
    const reviewFile = join(started.worktreePath!, CODE_REVIEW_PATH);
    if (review === 'none') rmSync(reviewFile, { force: true });
    else writeReviewRecord(started.worktreePath!, review);
    const gitOps = new MockGitOps();
    const prCreator = new MockPullRequestCreator();
    const result = await finishExecution({
      db: handle.db,
      config: configWithRepo(),
      task: started.task!,
      repo: started.repo!,
      worktreePath: started.worktreePath!,
      startedAt: started.startedAt!,
      outcome: { success: true, summary: 'fixed it' },
      gitOps,
      prCreator,
      checkCommands: NOOP_CHECKS,
    });
    return { result, prCreator, worktreePath: started.worktreePath! };
  }

  it('stops before checks, commits or a PR when no review was recorded, and can simply be re-run', async () => {
    const { result, prCreator, worktreePath } = await startAndFinish('none');
    expect(result.status).toBe('stopped_needs_code_review');
    expect(result.reasons[0]).toMatch(/\/code-review/);
    expect(result.checks).toEqual([]);
    expect(prCreator.calls).toHaveLength(0);
    expect(await new ApprovalsStore(handle!.db).listPending()).toEqual([]);
    expect(existsSync(worktreePath)).toBe(true); // worktree kept for the re-run
  });

  it('rejects a not_fixed finding without a reason', async () => {
    const { result } = await startAndFinish({
      findings: [{ summary: 'race in cache', outcome: 'not_fixed' }],
    });
    expect(result.status).toBe('stopped_needs_code_review');
    expect(result.reasons[0]).toMatch(/reason/);
  });

  it('opens the PR once a review is recorded, including findings left with a reason', async () => {
    const { result } = await startAndFinish({
      findings: [
        { summary: 'missing null check', outcome: 'fixed' },
        { summary: 'rename helper', outcome: 'not_fixed', reason: 'out of scope for this ticket' },
      ],
    });
    expect(result.status).toBe('opened_pr');
  });

  it('a review covers one attempt only: after a failed gate, a re-run needs a fresh review', async () => {
    handle = await createTestDb();
    const started = await startExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
    });
    const finish = (checkCommands: Array<[string, string[]]>) =>
      finishExecution({
        db: handle!.db,
        config: configWithRepo(),
        task: started.task!,
        repo: started.repo!,
        worktreePath: started.worktreePath!,
        startedAt: started.startedAt!,
        outcome: { success: true, summary: 'fixed it' },
        gitOps: new MockGitOps(),
        prCreator: new MockPullRequestCreator(),
        checkCommands,
        checkRetries: 0,
      });
    expect((await finish([['test', ['false']]])).status).toBe('stopped_failed_checks');
    expect((await finish(NOOP_CHECKS)).status).toBe('stopped_needs_code_review');
  });

  it('unattended (runExecution), a missing review is filed as an approval so the ticket does not stall', async () => {
    handle = await createTestDb();
    const result = await runExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      // A worktree where nobody recorded a review (the fake one pre-seeds it).
      worktreeManagerFactory: () =>
        new (class extends FakeWorktreeManager {
          override async create(nameHint: string): Promise<string> {
            const p = await super.create(nameHint);
            rmSync(join(p, CODE_REVIEW_PATH), { force: true });
            return p;
          }
        })(),
      claudeRunner: new MockClaudeCodeRunner(undefined, undefined, { recordsCodeReview: false }),
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      checkCommands: NOOP_CHECKS,
    });
    expect(result.status).toBe('stopped_needs_code_review');
    const pending = await new ApprovalsStore(handle.db).listPending();
    expect(pending.map((a) => a.action)).toContain('manual_review_missing_code_review');

    // The recovery the approval names works: exec-finish's state exists, and once a
    // review is recorded the re-run proceeds and settles that approval.
    const state = await readExecutionState(result.worktreePath!);
    expect(state?.task.key).toBe('PROJ-1');
    writeReviewRecord(result.worktreePath!, { findings: [] });
    const rerun = await finishExecution({
      db: handle.db,
      config: configWithRepo(),
      task: state!.task,
      repo: state!.repo,
      worktreePath: state!.worktreePath,
      startedAt: new Date(state!.startedAt),
      outcome: { success: true, summary: 'fixed it' },
      gitOps: new MockGitOps(),
      prCreator: new MockPullRequestCreator(),
      checkCommands: NOOP_CHECKS,
    });
    expect(rerun.status).toBe('opened_pr');
    const missing = await new ApprovalsStore(handle.db).get('exec-missing-review:PROJ-1');
    expect(missing?.status).toBe('approved');
  });

  it('a crash after the review gate keeps the record, so a plain re-run needs no second review', async () => {
    handle = await createTestDb();
    const started = await startExecution({
      db: handle.db,
      config: configWithRepo(),
      candidates: [makeTask()],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
    });
    const brokenGit = new MockGitOps();
    brokenGit.diffStat = async () => {
      throw new Error('git crashed');
    };
    await expect(
      finishExecution({
        db: handle.db,
        config: configWithRepo(),
        task: started.task!,
        repo: started.repo!,
        worktreePath: started.worktreePath!,
        startedAt: started.startedAt!,
        outcome: { success: true, summary: 'fixed it' },
        gitOps: brokenGit,
        prCreator: new MockPullRequestCreator(),
        checkCommands: NOOP_CHECKS,
      }),
    ).rejects.toThrow('git crashed');
    expect(existsSync(join(started.worktreePath!, CODE_REVIEW_PATH))).toBe(true);
  });

  it('rejects a whitespace-only finding summary', async () => {
    const { result } = await startAndFinish({ findings: [{ summary: '   ', outcome: 'fixed' }] });
    expect(result.status).toBe('stopped_needs_code_review');
  });
});

describe('a GitHub issue of a forked open-source repo (githubIssueProjects + forks + repoSetup)', () => {
  function forkConfig(): WorkAgentConfig {
    const base = configWithRepo();
    return {
      ...base,
      github: {
        ...base.github,
        repoMap: { OSS: 'org/repo' },
        githubIssueProjects: ['OSS'],
        forks: { 'org/repo': { owner: 'me', remote: 'origin', baseRemote: 'upstream' } },
        repoSetup: {
          'org/repo': {
            installCommand: ['pnpm', 'install'],
            checkCommands: [{ name: 'configured', command: ['true'] }],
            implementationNotes: 'Titles are conventional commits.',
          },
        },
      },
    };
  }
  const issue = () =>
    makeTask('OSS-42', { project: 'OSS', source: 'github', issueNumber: 42, summary: 'Select loses focus', url: 'https://github.com/org/repo/issues/42' });

  class RecordingWorktreeManager extends FakeWorktreeManager {
    opts: unknown[] = [];
    override async create(nameHint: string, _defaultBranch?: string, opts?: unknown): Promise<string> {
      this.opts.push(opts);
      return super.create(nameHint);
    }
  }

  it('starts off the upstream remote with the repo install command and its notes in the prompt, and never writes to Jira', async () => {
    handle = await createTestDb();
    const wt = new RecordingWorktreeManager();
    const issueUpdater = new MockJiraIssueUpdater({});
    const started = await startExecution({
      db: handle.db,
      config: forkConfig(),
      candidates: [issue()],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => wt,
      getIssueUpdater: () => issueUpdater,
    });

    expect(started.status).toBe('started');
    expect(started.repo!.fork).toEqual({ owner: 'me', remote: 'origin', baseRemote: 'upstream' });
    expect(wt.opts).toEqual([{ baseRemote: 'upstream', installCommand: ['pnpm', 'install'] }]);
    expect(started.prompt).toContain('GitHub issue');
    expect(started.prompt).toContain('Issue: #42');
    expect(started.prompt).toContain('Titles are conventional commits.');
    expect(issueUpdater.transitionAttempts).toEqual([]);
  });

  it('finishes on the fork: configured checks, diff against upstream, push to the fork, PR from me:<branch> that closes the issue, no Jira writes or time approval', async () => {
    handle = await createTestDb();
    const issueUpdater = new MockJiraIssueUpdater({});
    const started = await startExecution({
      db: handle.db,
      config: forkConfig(),
      candidates: [issue()],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
    });
    const gitOps = new MockGitOps();
    const prCreator = new MockPullRequestCreator();
    const result = await finishExecution({
      db: handle.db,
      config: forkConfig(),
      task: started.task!,
      repo: started.repo!,
      worktreePath: started.worktreePath!,
      startedAt: started.startedAt!,
      outcome: { success: true, summary: 'Keeps focus on the trigger when the select opens from the keyboard.' },
      gitOps,
      prCreator,
      getIssueUpdater: () => issueUpdater,
      title: 'fix(select): keep focus when opened from the keyboard',
    });

    expect(result.status).toBe('opened_pr');
    expect(result.checks.map((c) => c.name)).toEqual(['configured']);
    expect(gitOps.calls).toContainEqual(['diffStat', started.worktreePath, 'upstream/main']);
    expect(gitOps.calls).toContainEqual(['push', started.worktreePath, 'work-agent/oss-42']);
    expect(gitOps.calls).toContainEqual([
      'commitAll',
      started.worktreePath,
      'fix(select): keep focus when opened from the keyboard\n\nKeeps focus on the trigger when the select opens from the keyboard.',
    ]);
    expect(prCreator.calls).toHaveLength(1);
    expect(prCreator.calls[0]).toMatchObject({
      repo: 'org/repo',
      head: 'me:work-agent/oss-42',
      title: 'fix(select): keep focus when opened from the keyboard',
    });
    expect(prCreator.calls[0]!.body.startsWith('Closes #42\n\nKeeps focus')).toBe(true);
    expect(prCreator.calls[0]!.body).not.toContain('Checks:');
    expect(issueUpdater.comments).toEqual([]);
    expect(issueUpdater.transitionAttempts).toEqual([]);
    expect(await new ApprovalsStore(handle.db).get('exec-log-time:OSS-42')).toBeUndefined();
  });

  async function finishWithSteps(config: WorkAgentConfig) {
    handle = await createTestDb();
    config.github.previewRecipes = { 'org/repo': { startCommand: ['node', '-e', ''], port: 4321, readyPath: '/', readyTimeoutMs: 5000, env: {} } };
    const started = await startExecution({
      db: handle.db,
      config,
      candidates: [issue()],
      policy: new AutonomyPolicy(),
      worktreeManagerFactory: () => new FakeWorktreeManager(),
    });
    // As if the implementer wrote steps anyway: they must still be ignored when screenshots are off.
    writeFileSync(join(started.worktreePath!, SCREENSHOT_STEPS_PATH), JSON.stringify([{ label: 'select', path: '/' }]));
    const gitOps = new MockGitOps();
    const prCreator = new MockPullRequestCreator();
    const capture = new MockScreenshotCapture();
    await finishExecution({
      db: handle.db,
      config,
      task: started.task!,
      repo: started.repo!,
      worktreePath: started.worktreePath!,
      startedAt: started.startedAt!,
      outcome: { success: true, summary: 'done' },
      gitOps,
      prCreator,
      screenshotCapture: capture,
      title: 'fix(select): x',
    });
    return { started, gitOps, prCreator, capture };
  }

  it("a fork's PR carries no screenshots by default: no recipe in the prompt, no capture, no assets branch", async () => {
    const { started, gitOps, prCreator, capture } = await finishWithSteps(forkConfig());
    expect(started.prompt).not.toContain(SCREENSHOT_STEPS_PATH);
    expect(capture.calls).toEqual([]);
    expect(gitOps.calls.find((c) => c[0] === 'publishAssetBranch')).toBeUndefined();
    expect(prCreator.calls[0]!.body).not.toContain('Screenshots');
    expect(prCreator.calls[0]!.body).toBe('Closes #42\n\ndone\n');
  });

  it("with repoSetup.prScreenshots: true (the project's guide asks for them), screenshots go to the fork and link from the fork's own URL", async () => {
    const config = forkConfig();
    config.github.repoSetup!['org/repo']!.prScreenshots = true;
    const { started, gitOps, prCreator } = await finishWithSteps(config);
    expect(started.prompt).toContain(SCREENSHOT_STEPS_PATH);
    expect(gitOps.calls.find((c) => c[0] === 'publishAssetBranch')).toBeDefined();
    expect(prCreator.calls[0]!.body).toContain('https://github.com/me/repo/raw/work-agent/screenshots/oss-42/');
  });
});
