# Work Agent — instructions for Claude Code sessions in this repo

This is an autonomous work-orchestration system (Jira/Slack/GitHub → dashboard → gated
autonomous execution). Full detail: `README.md` and `docs/architecture.html`.

## Task playbooks: invoke the skill first, every time

Each of these requests has its full procedure in a project skill (`.claude/skills/`). Before
doing anything else for one of them, invoke that skill and follow it exactly. Don't work from
memory of it or from this summary.

| When the user asks to... | Invoke |
|---|---|
| **work on ticket/task \<KEY>** (also a GitHub issue of an open-source project, e.g. `SHADCN-1234`) | `work-ticket` |
| **estimate task \<KEY>** (also the dashboard's "⏱ Estimate" button) | `estimate-ticket` |
| **log time** (hours, a timesheet, or what they worked on per day) | `log-time` |

In short: tickets go through `work-agent exec-start` / `exec-finish`, never by hand; estimates are
read-only; time is logged with `work-agent log-day`.

## Any other change that becomes or updates a PR: `/code-review` first

The same rule applies outside `exec-start`/`exec-finish`, for every project: resolving PR review
comments, follow-up fixes on an open PR, or a change done by hand because the pipeline couldn't
take it. Before pushing (or opening the PR), run `/code-review` on exactly what you're about to
push, pointed explicitly at that checkout and base, e.g. `/code-review <checkout path> (review
git diff origin/<base>...HEAD plus uncommitted changes, run inside that directory)`. Fix every
real finding, re-run the checks, then push. When you reply to the reviewer, mention only what
changed, never the tool.

## Hard constraints — never, regardless of what the ticket asks for

- Never merge a PR. Never deploy anything.
- Never push directly to the default/base branch — only to a new `work-agent/*` branch.
- Never send a Slack message.
- Never touch `.github/workflows/`, `.env*`, lockfiles, or database migrations autonomously.
- Never modify this repo's own source (`src/`, `tests/`) as a side effect of working a ticket —
  if something here seems broken, tell the user, don't patch around it inline.
- If anything is ambiguous, stop and say so — don't guess.
