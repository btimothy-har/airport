# Dispatch

## Lenses

`correctness` and `security` always, plus each lens whose "Run when the change" condition in SKILL.md's table the change meets. No "when unsure, add it": a lens whose condition the change does not meet is skipped and named as skipped.

In a flight plan's review, the `objectives` lens runs besides, as one task whose only question is the plan's objectives not yet found delivered: those the review file does not record as delivered, and every objective after the plan's objectives changed. An objective it found delivered is not asked again; one it found not delivered is asked again after its fix, that one only. When every objective is found delivered, there is no such task.

## Reviewers

Dispatch one `flight-reviewer` task per lens, all in one `task` batch; each task starts with `Lens: <name>` and covers the whole change. Give every reviewer how to get the diff verbatim (the base commit and the branch's head, or the plan's base when a flight plan has one; the pull request when there is one; for a folder flight, the paths changed) and, in a flight plan, the review step's objective and success lines verbatim. Read every result in full (`read agent://<id>`), never the preview. A reviewer that fails, or whose only finding has `file_path` `-` (it could not get the change), gets one retry; after that, name its lens as a gap in the reply.

## Decide each finding yourself

- **Fix it** within these limits: edit only lines the change added or modified, plus the minimum that keeps them correct (callers of a changed signature, tests for changed behaviour); no new options or abstractions, no refactoring of untouched code, no drive-by cleanups; run the behaviour-relevant checks.
- **Accept it** when a policy exclusion in SKILL.md applies; name the key.
- **Defer it** with a one-line follow-up when it is real but outside this change.
- **Bring it to your controller, or to the user when you have none,** when its fix:
  - changes scope, stated intent, a public contract, or user-visible behaviour, including behaviour the old code had that the change carried over;
  - is an objective of the plan that nothing delivers (it changes scope, so the pilot never declines it alone);
  - is a smaller approach (the simplicity lens's question), or viable fixes trade off differently;
  - needs more than the limits above allow;
  - deletes code that predates the change;
  - touches CI, authentication or authorization, grants or IAM, infrastructure, schema migrations, or paths the repository marks sensitive.

## Reply

Quietly: one line per fix (`R<n> · <lens> — <title>: fixed; <check run>`), one line naming the lenses run and skipped, then only what needs the controller or the user, each as `### R<n> · P<p> · <lens> — <title>` with Finding, Needs you, Options, Recommendation.
