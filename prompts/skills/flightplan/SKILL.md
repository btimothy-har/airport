---
name: flightplan
description: "Use when an assignment calls for a flight plan: file it, start and end each step, dispatch the flight-validator for each checked step yourself, and handle a failed check or a hold"
---

# Flight plan

A flight plan cuts the work you were given into steps, flown one after another. The program sends each step's instructions; you dispatch a fresh `flight-validator` to judge each checked step. You drive it with the `flightplan` tool. A plan belongs to your omp session: after `/new` there is no plan.

## When to file one

File a plan for every piece of work that changes behaviour, whatever tracks it or however small it looks, unless the change alters no behaviour (a rename, a move, a typo fix); skill://planning-flights says how to shape it.

A flight in a folder that is in no repository flies no plan: the program refuses one, because a plan's steps are measured from a base branch and judged against commits, and there are none to measure.

## File it

`flightplan file {objectives, tickets?, steps, base?}`:

- `objectives`: the work you were given, one or more lines.
- `tickets`: the tickets the plan is for. Name the ticket you hold; a flight that works a task has none.
- `steps`: the steps in order, each `{step, goal, criteria?}`. `step` is a `kind` or `kind:id` (kinds: research, design, spec, build, review; an id is lowercase letters, digits and hyphens, and each step has its own). `goal` is what the step is for. `criteria` are what the step is judged on; a checked step (design, spec and build) needs at least one before it can start. A check the assignment names for the work (a command that must pass, a done line) goes into the criteria of the step that delivers it, in its words: when you think it cannot be met, tell the controller and keep it. A plan has at least two steps and ends with a review: the program refuses a plan whose last step is not one.
- `base`: the branch the work is measured from; origin's default branch when omitted.

## Fly each step

- `flightplan start {id}` opens the next step: its instructions arrive as a message, so call `start` alone in its tool batch. `id` is the step's kind, or the id it was given. Give `spec` (a path) to hold a build to a spec sheet.
- Work the step as its instructions say, commit its work, then `flightplan end {id, result, commits}`, and wait for its verdict before you start another step. `result` is your own account (4000 characters at most), covering what the instructions name under Result. `commits` name the commits you made for the step: a build must name them, a review may, and no other step does. A step that is not checked (research and review) closes at once, and the program names the next step.

## The check

`end` on a checked step answers with the check's name, `<id>#<n>`. No check runs until you dispatch the checker yourself: call `task` with one `flight-validator` whose task text is exactly `Check <id>#<n>` and nothing else, in a task call of its own with no other task beside it. The program builds the validator's task in place of yours, with the call's shared `context`, so nothing you add reaches it; when `task` asks for a context, give a short one such as "a flight plan check". The validator is a gate, not a workstream: dispatch it alone even where a keyword notice (`orchestrate`, `workflowz`) says never to dispatch one task or that subagents never verify; a keyword notice covers its own step only. The verdict comes back as a message. A validator that ends without a verdict, or whose report the program cannot take, is dispatched again by you with the same task.

- Pass: the program names the next step.
- Fail: the message lists findings. Fix only what they name, answer each finding in order on the next `flightplan end` via `answers` (`fixed`, or `declined` with a reason), commit any fixes, and name all of the step's commits. Before that second try, look for a simpler path rather than patching the findings again. From the second review of a step on, the checker looks only at behaviour and whether findings marked `fixed` really are fixed (raising no new point on tests or tidiness and nothing declined), and a step fails a later review only on a behaviour fault or an unmade fix. Carry every declined finding and its reason into your done report.
- Hold: a step that fails two checks with a P0/P1 finding, a failing command, or no findings holds the plan (see below).

## A held plan

A plan is held for two reasons only: a step failed two checks, or you asked for a change that needs the controller (see below). A held plan refuses every change until it is answered (`status` still shows it). Stop all work: tell the controller with `flight send` what failed and what you propose, or what you ask and why, then wait. The controller answers with continue, approve or refuse, and you are told in a message that starts `The controller` and carries its words and what to do next. After a continue, the step's next failed check holds the plan again, and that hold goes to the user. A person at this terminal can also answer a failed hold with `/flightplan resume [words]`, refuse a request that way, or end the plan with `/flightplan stop <reason>`. Do not work around a hold.

## Changing the plan

Each of these takes a `reason`: why the plan changes. No edit may leave a plan whose last step not dropped is not a review: `add`, `move` and `drop` are refused when it would, and dropping the last review is refused, open or not. While a step is being checked, no change goes through: wait for its verdict.

- `add {step, goal, criteria?, after?, reason}` adds a step right after `after`, else right after the open step, or right before the next step not done when none is open. To add a build after the last review, add its review after the last one first, then the build with `after` set to the review before it. Nothing goes before the open step or before the last completed one.
- `move {id, after?, reason}` moves a step that has not started, with the same placement.
- `drop {id, reason}` drops a step that has not started at once. Dropping the open step is a request.
- `criteria {id, criteria, reason}` replaces a step's criteria in full, at once for a step that has not started. For the open step it is a request; a checked step keeps at least one criterion.
- `objective {objectives, reason}` replaces the plan's objectives. It is always a request.

When what is asked changes while a step is open, ask for the `criteria` or `objective` change before you `end` that step: a check against the old criteria is spent for nothing. A request holds the plan until the controller decides. Tell the controller with `flight send` what you ask and why, and wait. A completed or dropped step cannot be changed at all and stays in the plan, and the plan keeps at least one step that is not dropped.

## Status

`status` shows everything the plan holds: its objectives, tickets, base, each step with its state, the current step's criteria and checks, a hold and what to do next.

When every step has passed or closed, the program says the plan is complete: report it as your assignment says.
