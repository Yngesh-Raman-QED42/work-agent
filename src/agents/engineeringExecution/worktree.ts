import { mkdtempSync, existsSync, mkdirSync } from 'node:fs';
import { symlink, copyFile, lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runOrThrow, run } from './shell.js';

// Flags aimed at making a throwaway install as tolerant as possible of
// real-world dependency-tree quirks (peer conflicts an already-installed
// primary checkout tolerated once, that a fresh `npm ci` re-validates and
// rejects) — safe here specifically because this never touches anything
// committed: package-lock.json isn't rewritten by `npm ci`, and the
// resulting node_modules is either the throwaway worktree's own fast path
// or a screenshot-only materialization, never part of a diff.
const PERMISSIVE_INSTALL_FLAGS = ['--no-audit', '--no-fund', '--ignore-scripts', '--legacy-peer-deps'];

/**
 * Replaces a symlinked `node_modules` (fine for tsc/eslint/vitest/build)
 * with a real, fully-materialized one. Needed only right before booting an
 * actual dev server: Turbopack (and likely other bundlers with similar
 * sandboxing) refuses to resolve a package through a symlink that leads
 * outside the project directory — "[project]/node_modules is invalid, it
 * points out of the filesystem root" — which breaks `next dev` outright,
 * even though the exact same symlink is perfectly fine for every check
 * that ran earlier. Only called lazily, right before Engineering Execution
 * boots a preview server for screenshots — paying this real-install cost
 * on every worktree, for every ticket, would defeat the entire point of
 * the fast symlink path in `ensureDependencies` below.
 */
export async function materializeRealNodeModules(worktreePath: string): Promise<void> {
  const nodeModules = join(worktreePath, 'node_modules');
  let isSymlink = false;
  try {
    isSymlink = (await lstat(nodeModules)).isSymbolicLink();
  } catch {
    // doesn't exist — treat the same as "needs a real install" below
  }
  if (existsSync(nodeModules) && !isSymlink) return; // already real

  await rm(nodeModules, { recursive: true, force: true });
  const hasLockfile = existsSync(join(worktreePath, 'package-lock.json'));
  await runOrThrow(['npm', hasLockfile ? 'ci' : 'install', ...PERMISSIVE_INSTALL_FLAGS], {
    cwd: worktreePath,
    timeoutMs: 600_000,
  });
}

/** Creates/removes an isolated `git worktree` off a repo's default branch.
 * Never touches the caller's primary checkout — that's the entire point. */
export class WorktreeManager {
  constructor(
    private repoLocalPath: string,
    private worktreesRoot: string = join(tmpdir(), 'work-agent-worktrees'),
  ) {}

  /**
   * @param opts.baseRemote The remote to base the worktree on ("origin" by
   * default; "upstream" for a fork, whose own copy of the default branch is
   * usually behind).
   * @param opts.installCommand Runs inside the new worktree instead of
   * symlinking the clone's node_modules (config.github.repoSetup), for
   * workspaces whose per-package node_modules are relative symlinks.
   */
  async create(
    nameHint: string,
    defaultBranch = 'main',
    opts: { baseRemote?: string; installCommand?: string[] } = {},
  ): Promise<string> {
    if (!existsSync(this.worktreesRoot)) mkdirSync(this.worktreesRoot, { recursive: true });
    const path = mkdtempSync(join(this.worktreesRoot, `${nameHint}-`));
    const remote = opts.baseRemote ?? 'origin';

    await runOrThrow(['git', 'fetch', remote, defaultBranch], { cwd: this.repoLocalPath, timeoutMs: 120_000 });
    await runOrThrow(['git', 'worktree', 'add', '--detach', path, `${remote}/${defaultBranch}`], {
      cwd: this.repoLocalPath,
      timeoutMs: 120_000,
    });
    await this.installDependencies(path, opts.installCommand);
    await this.copyEnvFiles(path);
    return path;
  }

  /** Checks out an EXISTING remote branch (e.g. a PR branch) directly,
   * rather than a fresh detached HEAD off the default branch — used by PR
   * Monitoring to push follow-up commits onto an already-open PR. */
  async createForBranch(
    nameHint: string,
    branchName: string,
    opts: { remote?: string; installCommand?: string[] } = {},
  ): Promise<string> {
    if (!existsSync(this.worktreesRoot)) mkdirSync(this.worktreesRoot, { recursive: true });
    const path = mkdtempSync(join(this.worktreesRoot, `${nameHint}-`));
    const remote = opts.remote ?? 'origin'; // where the PR branch lives: a fork's own remote for a fork

    await runOrThrow(['git', 'fetch', remote, branchName], { cwd: this.repoLocalPath, timeoutMs: 120_000 });
    await runOrThrow(['git', 'worktree', 'add', path, `${remote}/${branchName}`, '-B', branchName], {
      cwd: this.repoLocalPath,
      timeoutMs: 120_000,
    });
    await this.installDependencies(path, opts.installCommand);
    await this.copyEnvFiles(path);
    return path;
  }

  /** The repo's own install command when it has one (config.github.repoSetup),
   * else the shared node_modules symlink. A failed install removes the
   * half-built worktree before rethrowing, so nothing is left registered. */
  private async installDependencies(path: string, installCommand?: string[]): Promise<void> {
    if (!installCommand) {
      await this.ensureDependencies(path);
      return;
    }
    try {
      await runOrThrow(installCommand, { cwd: path, timeoutMs: 900_000 });
    } catch (err) {
      await this.remove(path);
      await rm(path, { recursive: true, force: true });
      throw new Error(`installing dependencies in the new worktree failed (${installCommand.join(' ')}); the worktree was removed.\n${String(err)}`);
    }
  }

  /**
   * `.env`/`.env.local` are gitignored the same way `node_modules` is, so a
   * fresh worktree has neither — an app that reads `DATABASE_URL` (or any
   * other runtime secret) at boot fails or errors on every request without
   * them, which looks exactly like "the dev server never became ready" from
   * the outside. Copied, not symlinked: these are small, and copying means
   * nothing an implementer's dev-server run does can ever write back into
   * the primary checkout's own `.env`.
   */
  private async copyEnvFiles(worktreePath: string): Promise<void> {
    for (const name of ['.env', '.env.local']) {
      const src = join(this.repoLocalPath, name);
      if (existsSync(src)) await copyFile(src, join(worktreePath, name));
    }
  }

  /**
   * `git worktree add` gives a fresh checkout with no `node_modules` —
   * it's gitignored, so nothing about the worktree itself provides it. Left
   * unhandled, every check (test/lint/typecheck/build) fails immediately in
   * every worktree, regardless of what the ticket's own change touches.
   *
   * Fastest, and safe: symlink the primary checkout's own `node_modules`.
   * Safe specifically because CLAUDE.md forbids the implementer from ever
   * touching lockfiles autonomously, so package.json/package-lock.json are
   * guaranteed identical between the worktree and the primary checkout —
   * there is no dependency change a symlink could paper over. Only when the
   * primary checkout has never been installed at all does this fall back to
   * a real (slower) install inside the worktree itself.
   */
  private async ensureDependencies(worktreePath: string): Promise<void> {
    const sharedModules = join(this.repoLocalPath, 'node_modules');
    if (!existsSync(join(this.repoLocalPath, 'package.json'))) return; // not a Node project — nothing to do
    if (existsSync(sharedModules)) {
      await symlink(sharedModules, join(worktreePath, 'node_modules'), 'dir');
      return;
    }
    const hasLockfile = existsSync(join(this.repoLocalPath, 'package-lock.json'));
    await runOrThrow(['npm', hasLockfile ? 'ci' : 'install', ...PERMISSIVE_INSTALL_FLAGS], {
      cwd: worktreePath,
      timeoutMs: 600_000,
    });
  }

  async remove(path: string): Promise<void> {
    await run(['git', 'worktree', 'remove', '--force', path], { cwd: this.repoLocalPath, timeoutMs: 60_000 });
  }
}
