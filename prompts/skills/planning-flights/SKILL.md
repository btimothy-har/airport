---
name: planning-flights
description: "Use when shaping a flight plan: the controller, to say in a ticket what about a build needs care; the pilot, to choose the steps it files and to write the design file. When a design, a spec, a TLA+ model, and which review lenses"
---

# Planning a flight

A flight plan is the linear list of steps a build goes through: research, design, spec, build and review. The pilot makes the plan and files it with the `flightplan` tool (skill://flightplan says how). The plan lives in the flight and never on a ticket: the ticket says what the work is and what about it needs care. This skill says which shape fits which work, the same for both.

## The steps

Planning a flight is putting these steps together in the way that fits the scope of the build: take the ones the work calls for, more than one of a kind where the work has several parts, and leave the rest out. A plan has at least two steps. The smallest plan is a build and its review, which fits a clear change whose approach the ticket settles. A spec is recommended for every build that has behaviour to get right, but never required.

The depth of each step follows the size of the change asked for: a small change gets a short design, a spec of the cases the assignment names and their edges, and tests to match. What the assignment says needs care is where the depth goes; it does not raise it everywhere.

- **Research** when the work touches code nobody has mapped yet: what the scope touches, the contracts other code relies on, the open questions. It is not checked. Leave it out when the ticket names the files and the approach.
- **Design** when the approach is open: more than one way to build it, or a choice others will build on (an interface, a schema, a name, a rule of the store). Leave it out when the ticket or an earlier exploration settled the approach. A design names the steps that follow it, and for each build it names it gives a spec or says in a line, under Steps, why that build has none. It asks whether the change fits about three build steps of about 400 changed lines each and, when it does not, says so to the controller as a descope.
- **Spec** is recommended before a build: the discipline of designing the package the build is held to, so that you know what to build before you build it. The sheet states the behaviour as examples and rules at an interface, and a TLA+ model, where it has one, checks it. Behaviour is not only back-end work. A new operation, a rule of the store, a parser, anything with error kinds or limits has an interface; so does a view (its keys, its states and modes, its widths, its empty and its held cases), a command line, a prompt or a skill that others rely on. That a change is mostly UI, small, or already described in the ticket is no reason to leave the spec out: a ticket that states the behaviour makes the sheet short, not unnecessary. A TLA+ model is recommended in every spec, most of all where there are states and transitions, an order of events, or a rule that must hold in every state (a view's focus and modes among them); a spec that carries none says why in a line. Leave the spec out only for a part that is purely mechanical (a rename, a move, a wording fix, a setting): name the build and say why it has none, in the design under Steps, or, in a plan with no design, in one line to the controller before the first step.
- **Build** for each part that lands: it splits its change into workstreams that subagents work side by side, and a build with a spec package is held to its sheet.
- **Review** last, always, over the plan's whole change. It is not checked: it closes when the pilot ends it, and the pull request's automated check stands in for a full-suite run.

## An adversarial round on the design

Worth one when a wrong decision is expensive to undo: a store's schema or a migration, a rule other flights depend on, authentication, deleting data, anything the user called risky. During the design step the pilot dispatches one `devils-advocate` task on the design file, and answers each objection that would change a decision in the design file. A design whose choices are cheap to change later needs none.

## The design file

The design step writes the design to a file, `local://<slug>-design.md`. The file is an artifact of the flight and has no tie to omp's plan mode. It is an execution spec: someone who never saw the conversation can carry it out and check it.

Ground the problem, the current behaviour and the constraints in evidence before writing. Treat every early approach as provisional: look for evidence against it, compare the credible alternatives, then recommend one and say why. Scale the discovery to the uncertainty: do not invent alternatives, and do not prolong work whose answer is plain.

The pilot keeps the consequential trade-offs and the synthesis, and hands subagents only read-only exploration. A decision that the ticket leaves open and others build on is told to the controller, as `skill://piloting` says. If uncertainty could change the approach, investigate it, or ask the controller; do not hide an unresolved choice in the steps. Record an uncertainty the design accepts together with its contingency, and say how success will be verified. The file records the resulting design and stands without the conversation.

The file is Markdown with these eight second-level headings, in this order, and every one is present. The depth follows the change: for a fix in one file each section is a line, and for a change across the code it is in full. A section with nothing to say holds one line that says why, such as `None: no external dependencies.`

- **Objective.** One sentence that gives the outcome, specific enough that the reader knows when it is done, followed by the intended end state.
- **Findings.** The verified facts that the decisions rely on: what exists, how it behaves, the constraints and the conventions, each with its path and symbol. A fact that no decision uses is left out.
- **Approach & decisions.** The chosen design in brief, then each decision it rests on as a bullet in the form `<decision>: <why, and which alternatives were rejected and why>`. A design-level choice that the controller or the user could reject belongs here. The mechanical specifics belong under Steps. The answer to each objection of an adversarial review of the design that would change a decision is written here too.
- **Scope.** Under In, every item of the plan's scope, with the step that delivers it. Under Out, only a plausible drift, meaning an adjacent change that an implementer would likely reach for, each with its reason, as in `No X, because Y handles it`. A generic exclusion such as `no gold-plating` or `keep it simple` is never written.
- **Assumptions & contingencies.** Only the decisions that the controller or the user can override, and the external dependencies: services, access, other work and ordering. The design decisions belong under Approach & decisions and the implementation specifics under Steps. For a load-bearing assumption that may fail during the work, decide the fallback now (`if reality is X, do Y instead`) or name the point at which the pilot stops and escalates to the controller, so that the work never stalls for want of the conversation.
- **Steps.** The steps of the flight plan that follow the design, in order. Each is a chunk of behaviour, and none is grouped by file. Order them so that the tree builds and the existing tests pass after each one, and state which depend on others and which are independent. Each step gives the following. A step that writes no code, a spec for instance, gives the same for what it writes, and the review step, which has no edit to name, gives only its done-when:
  - A concrete edit: the verb, the exact target and the new behaviour, never only an area to update or handle.
  - The existing functions and utilities to reuse, with their paths. New code comes only with one line that says no equivalent exists.
  - For a new or changed symbol, with the callers that must conform to it, and for a load-bearing value (an enum member, an error or log string, a config key, a wire or JSON field): the exact signature or literal.
  - For a rename, a signature change or a removal: every call site, or the exact `grep` that returns exactly them, and the deletions. The default is a clean cutover, with no dead code and no compatibility alias.
  - The rival patterns, naming the one to copy and the one to avoid.
  - For every new path, how an empty input, a missing one, a conflict and an error are handled, or that they are not and why.
  - For a build, an estimate of the lines it adds, code and tests apart.
  - Done when: one observable check for this step.
- **Success criteria.** The observable outcomes that are true when the work is done, each checkable on its own, never `it works` or `tests pass`. They become the criteria of the steps that follow: the design reshapes those steps with `add`, `drop` and `criteria` before it ends.
- **Verification.** The end-to-end proof that covers every success criterion, with at least one check of the new behaviour: a concrete input and the observable output expected from it, and not only a build, a typecheck or the existing suite. Give the exact commands and what they need: the working directory, the environment variables, the fixtures, and any manual access to a UI or to state. Tie the checks of a risky step to that step.

Four rules hold for the whole file:

- Add no section beyond these eight.
- Do not plan a tail of mechanical cleanup: release notes, documentation updates, formatter or linter runs, removing scaffolding. Tests that define the behaviour, and the end-to-end proof, are not cleanup and stay under Verification.
- Never refer to the conversation in which the design was made (`the option we chose above`, `as discussed`), because the reader does not have it. State the choice and its reason in the file.
- Do not invent a schema, a precedence or a fallback policy that the ticket and the plan's scope do not specify, unless it is needed to prevent a concrete mistake in the implementation. Then state the decision, not an open question.

## Review lenses

The review runs `correctness` and `security`, and each lens whose condition the change meets, as skill://flight-review's lens table says; a plan's review also runs the `objectives` lens, which asks each objective once. The pilot dispatches the reviewers itself, as that skill's dispatch rules say. When the ticket names something the review must look at closely, the pilot gives it to the reviewers whose lens it fits.

## What the ticket says

The controller writes no plan in a ticket. It says, in the ticket's text, what about the work needs care: what is still open (an approach, a schema, a name others build on), where the order of events can change the outcome, what is expensive to undo, and what the review must look at closely. Two good ones:

- `The store's schema is open. Two sessions may claim at once.`
- `The approach is settled above. The new operation's errors need stating. The review must look closely at what a user installs.`

A thin one: `Be careful, do it properly.` It names nothing the pilot can act on.

## What the pilot does

- Shape the plan from this skill, so that each thing the ticket says needs care has its step: an open approach, a design; an order of events, a spec with a model; a close look, the reviewers whose lens fits it.
- Where your plan leaves one of them uncovered, tell the controller why in one line before you start the first step.
- A plan has at least two steps and ends with a review; the program refuses one that does not, at filing and at every edit.
- A design reshapes the plan with `add`, `move`, `drop` and `criteria`, never by filing again.
