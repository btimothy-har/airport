---
name: flightplan
description: "Use when an assignment calls for a flight plan: file it, start and end each step, answer check items by id, and handle a hold"
---

# Flight plan

A flight plan cuts the work you were given into steps, flown one after another. The program owns each step's instructions, starts each check itself, and keeps the plan alive across restarts of your session (by flight). You drive it with the `flightplan` tool.

## When to file one

File a plan for every piece of work that changes behaviour, whatever tracks it or however small it looks, unless the change alters no behaviour (a rename, a move, a typo fix); skill://planning-flights says how to shape it.

A flight in a folder that is in no repository flies no plan: the program refuses one, because a plan's steps are measured from a base branch and there is none to measure from.

## File it

`flightplan file {objectives, tickets?, steps, base?}`:

- `objectives`: the work you were given, one or more lines.
- `tickets`: the tickets the plan is for. Name the ticket you hold; a flight that works a task has none.
- `steps`: the steps in order, each `{step, goal, criteria?}`. `step` is a `kind` or `kind:id` (kinds: `research`, `design`, `spec`, `build`; an id is lowercase letters, digits and hyphens, and each step has its own). `goal` is what the step is for. `criteria` are what the step is judged on; a checked step (`design`, `spec` and `build`) needs at least one before it can start. A check the assignment names for the work (a command that must pass, a done line) goes into the criteria of the step that delivers it, in its words: when you think it cannot be met, tell the controller and keep it. A plan may be a single `build`; there is no `review` step and no minimum of two steps.
- `base`: the branch the work is measured from; origin's default branch when omitted.

## Fly each step

- `flightplan start {id}` opens the next step: its instructions arrive from the program as a message, so call `start` alone in its tool batch. `id` is the step's kind, or the id it was given. Give `spec` (a path) to hold a build to a spec sheet.
- Work the step as its instructions say, then call `flightplan end {id, result}`. You do not need to commit to be checked and you name no commits. `result` is your own account (4000 characters at most), covering what the instructions name under Result. `research` is not checked and closes at once.
- On a checked step (`design`, `spec`, `build`), `flightplan end` captures the step's own change as a patch, starts the checker itself, and waits until the check finishes, returning the report as its result. You never dispatch a checker yourself. If the wait is broken (`Esc`, a lost connection), run `status`: when the step is being checked, its result arrives as a message; when status shows a check result for the step that you have not read (its last check, with the look's number), that is the result: act on it once, also when a message brings it again; when it shows neither and the step still waits for your `end` (open, or held for your answers), `end` did not reach the server: call it again. Do not edit files while a check runs: changed files discard the result and the check runs once more, and the report or the hold names them.

## The check and its items

Each step has one list of items, each with a short id (`B1`, `S1`) and its own history, in two kinds with no priority ranks:

- **Blocking** (`B…`): the step is not complete or the code does something wrong (a criterion does not hold, a test or typecheck fails, a fault in behaviour). Returned with id, title and evidence. Answer each by id with `flightplan answer`: `fixed` (with `places`, optional `reason`), `declined` (with `reason`), or `duplicate` (with `duplicate_of`).
- **Suggestion** (`S…`): the code works and could be better (at most five on the first look, none on later looks). Returned with id and title only, one line each (use `flightplan step {id}` for evidence). Answer each by id with `flightplan answer`: `actioned` (with `places`, optional `reason`), `ignored` (with `reason`), or `duplicate` (with `duplicate_of`).

Every open item must be answered before a step can close: the program refuses an `end` that leaves an item unanswered and names it. Record answers with `flightplan answer {id, answers: [{item, disposition, places?, reason?, duplicate_of?}]}` (in one call or several), then call `flightplan end {id, result}`:

- **No items:** the step closes at once.
- **Suggestions only:** answer each suggestion with `flightplan answer` and call `flightplan end`; the step closes with no second look.
- **Blocking items, looks 1 and 2:** fix what they name, record answers with `flightplan answer`, and call `flightplan end`. Every later look confirms each blocking item marked `fixed` and may raise new blocking items (a bug a fix introduced, or a fault in behaviour missed before); it never raises suggestions and raises nothing on tests or tidiness.
- **A declined blocking item (any round):** declining a blocking item (with a reason) records it on the plan; calling `flightplan end` holds for the controller, which is notified by the server. The step waits until the controller answers `approve` (the decline stands and the item is closed) or `refuse` (you must fix it).
- **Third or later look with blocking items:** if the third look (or any later one) leaves any blocking item open (still standing or newly raised), those items go to the controller first, before you act. The controller answers `continue` with a direction (you fix and another look follows, and each further look with blocking items goes to the controller the same way) or `approve` (the step ends as it is and the controller's words are recorded on the items it accepted).

The last `build` step's check covers the plan's whole change and requires the full test run. Nothing in a flight plan reviews a change through lenses; the controller's independent review of a risky change stays as it is.

## A held plan

A plan is held when: you declined a blocking item, a third or later look left blocking items, a checker failed (the hold says what happened on each try), or you asked for a plan change that needs the controller (see below). A held plan refuses every change until it is answered (`status` still shows it). Stop all work: for a plan-change request, tell the controller with `flight send` what you ask and why, and wait; for any other hold, the program notifies the controller and you simply wait. The controller answers with `continue`, `approve` or `refuse`, and you are told in a message that starts `The controller` and carries its words and what to do next. A person at this terminal can also answer a hold with `/flightplan resume [words]` or end the plan with `/flightplan stop <reason>`. Do not work around a hold.

## Changing the plan

Each of these takes a `reason`: why the plan changes. While a step is being checked, no change goes through: wait for its result.

- `step-add {step, goal, criteria?, after?, reason}` adds a step right after `after`, else right after the open step, or right before the next step not done when none is open. Nothing goes before the open step or before the last completed one.
- `step-move {id, after?, reason}` moves a step that has not started, with the same placement.
- `step-drop {id, reason}` drops a step that has not started at once. Dropping the open step is a request.
- `step-criteria {id, criteria, reason}` replaces a step's criteria in full, at once for a step that has not started. For the open step it is a request; a checked step keeps at least one criterion.
- `plan-objective {objectives, reason}` replaces the plan's objectives. It is always a request.

When what is asked changes while a step is open, ask for the `step-criteria` or `plan-objective` change before you `end` that step: a check against the old criteria is spent for nothing. A request holds the plan until the controller decides. Tell the controller with `flight send` what you ask and why, and wait. A completed or dropped step cannot be changed at all and stays in the plan, and the plan keeps at least one step that is not dropped.

## Status

`flightplan status` gives a compact overview: step states, item counts by kind and state, open items by id and title, the last check, and what to do next. When the plan is held, it shows the hold and its items in full; it omits evidence and history for all other items.

`flightplan step {id}` shows a step's goal, criteria, state, look count, result, and all items with their evidence and history, including answers with their places or reasons.

When every step has passed or closed, the program says the plan is complete: report it as your assignment says.
