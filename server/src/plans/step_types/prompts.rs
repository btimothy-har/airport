use crate::plans::contract::{Plan, PlanStep, PlanText};
use crate::plans::step_types::EffectiveStepType;

const ADVOCATE_AGENT: &str = "devils-advocate";

pub(crate) fn render_start_prompt(
    step_type: EffectiveStepType,
    plan: &Plan,
    step: &PlanStep,
) -> String {
    let id = step.id.as_str();
    let goal = collapse_ws(&step.goal);
    let objectives = bullet_lines(&plan.objectives);
    let criteria = bullet_lines(&step.criteria);

    match step_type {
        EffectiveStepType::Research => format!(
            "\
Research step {id}. Goal: {goal}
Objectives of the plan:
{objectives}
Criteria:
{criteria}
Research only; change nothing. Map what the objectives touch: files and symbols, the contracts other code relies on,
risks and open questions. Split wide areas across read-only subagents. Write the findings to a local:// file and
name it in your reply.
When this work is done, call flightplan end {{id: \"{id}\", result: \"<…>\"}}. This step is not checked and closes immediately. Result: Where the findings file is and the two or three facts the next step depends on."
        ),
        EffectiveStepType::Design => format!(
            "\
Design step {id}. Goal: {goal}
Objectives of the plan:
{objectives}
Criteria:
{criteria}
Write the design to `local://<slug>-design.md`, in the format of skill://planning-flights under The design file,
grounding every claim in the code. Every objective gets a part of the design. Make the design thorough: every later
step is held to it.
Name the steps that follow the design, as skill://planning-flights says. A spec is recommended before a build: for
each build the design names, name the spec step that precedes it, or say in one line under Steps why that build has
none.
Before the approach is fixed, ask once whether a materially smaller change meets the objectives (an existing helper,
one layer or file fewer, a value derived instead of stored), and say under Approach & decisions which shape you took
and why. State the parts of the change and give each build step a rough size estimate of changed lines, code and tests
apart, so the program can record the estimate. There is no fixed line limit.
For a large or risky design, an adversarial round is advised: dispatch one `{ADVOCATE_AGENT}` task on the design file.
For each objection that would change a decision, change the design or write why not under Approach & decisions in
the file, naming the objection.
When the design is settled, reshape the steps that follow it with `add`, `drop` and `criteria` so they match the
design, then end this step. Each step you add gets criteria a checker can run.
When this work is done, call flightplan end {{id: \"{id}\", result: \"<…>\"}}. You do not need to commit to be checked and you do not start a checker: ending the step waits for the check and returns the report. Result: The design file's path, the chosen approach in one sentence, the decisions that constrain later steps, the steps you added, dropped or gave new criteria, and, after an adversarial round, each objection that would change a decision with the decision that answers it."
        ),
        EffectiveStepType::Spec => format!(
            "\
Spec step {id}. Goal: {goal}
Objectives of the plan:
{objectives}
Criteria:
{criteria}
Write the spec sheet for this goal to `local://<slug>-{id}.md`. The sheet is the requirement the build step
tests and implements: write no implementation and no tests, and change nothing in the repository. Every clause has
an ID, is concrete (exact values, no \"should\" or \"appropriate\") and can be observed at the Interface, so that a
test can assert it. Sections:
- Interface: names, signatures, inputs, outputs and error kinds that other code or the user sees, and nothing
  beyond.
- Examples: `E1`, `E2`, …, each Given / When / Then with exact values. Cover the edges: empty input, limits, each
  error kind.
- Rules: `R1`, `R2`, …, each a property that holds in every state, and how to observe it at the Interface. Mark a
  clause that already holds on today's code `(existing)`.
- Model: a TLA+ model is recommended in every spec, most of all where there are states and transitions, an order of
  events that can change the outcome, or a rule that must hold in every state (a view's focus and modes included).
  A TLA+ model in `local://` of what is observable at the Interface, not internals. Each invariant cites the R-id it
  checks. Give the command: TLC (`tlc` on the PATH, or `java -cp tla2tools.jar tlc2.TLC`) with `-coverage 1` and
  `-metadir` in a temporary directory; it must report no error, and no action's coverage line may read
  `: <distinct>:0` (an action that never fired). A spec with no model says in one line why (the examples and rules
  say it all, or TLC is not installed). It is a recommendation: the check never fails a sheet for having none.
- Decisions: each choice the objectives or the design left open, decided, with why. A clause that fixes internals
  beyond the Interface needs a decision here.
- Out of scope.
Name the sheet, and the model when there is one, in your reply: the build step starts with them as its spec line,
sheet first.
When this work is done, call flightplan end {{id: \"{id}\", result: \"<…>\"}}. You do not need to commit to be checked and you do not start a checker: ending the step waits for the check and returns the report. Result: The spec's paths, sheet first, what its clause IDs cover, and the TLC outcome when there is a model."
        ),
        EffectiveStepType::Build => format!(
            "\
Build step {id}. Goal: {goal}
Objectives of the plan:
{objectives}
Criteria:
{criteria}
Scope: this orchestration request is step {id} only. Other steps of the plan are their own requests and own
their own files. Its work is done when the tests for what it changed and the typecheck (or the project's
equivalent) pass. You do not need to commit to be checked: the program captures your working copy's patch when
you end the step.
How to execute it:
1. Map: list the files this step owns and split its change into workstreams, one owner per file. Deliver the
   goal with the smallest change; touch nothing else.
2. Dispatch: independent workstreams together, as one `task` batch or one workpool, whichever fits. A workstream
   that consumes another's output (types, a schema, a shared module) waits for it. Each brief is self-contained:
   files, change, acceptance. Make a change too small to brief yourself.
3. Verify: workstreams edit only. When they are in, you run the tests for what changed and the typecheck, and
   dispatch a fix for what fails. The full suite is not this step's to run unless this is the plan's last build.
Each defect this step fixes in existing code, a fix after a failed check included, gets a test, or names the
existing check (the typecheck, a linter), that fails when that fix alone is reverted; the checker reverts each fix
once, in a scratch copy, and runs that check.
When you write a test, skill://writing-tests says how.
When this work is done, call flightplan end {{id: \"{id}\", result: \"<…>\"}}. You do not start a checker: ending the step waits for the check and returns the report. Result: What changed (files or modules), how it was verified (commands and their outcome), each fix with the test that guards it, and anything left undone."
        ),
        EffectiveStepType::SpecBuild => {
            let spec = step.spec.as_deref().map(collapse_ws).unwrap_or_default();
            format!(
                "\
Build step {id}, held to a spec. Goal: {goal}
Objectives of the plan:
{objectives}
Criteria:
{criteria}
Spec:
{spec}
The spec sheet (the first file the line names) is the requirement: its clauses take the place of the step's criteria.
Always build test first. The spec sheet's Examples and Rules are your list of behaviours. Take one, write one
failing test at the Interface and see it fail for the reason you expect, make it pass with the smallest change,
tidy, take the next. Never write the list out as tests before any code. This holds over any rule in your prompt
about when to add a test. skill://writing-tests says how to write a test: read it before the first one.
Scope: this orchestration request is step {id} only. Other steps of the plan are their own requests and own
their own files. Its work is done when the tests for what it changed and the typecheck (or the project's
equivalent) pass. You do not need to commit to be checked: the program captures your working copy's patch when
you end the step.
How to execute it:
1. Map: list the files this step owns and split its change into workstreams, one owner per file. Deliver the
   goal with the smallest change; touch nothing else.
2. Dispatch: independent workstreams together, as one `task` batch or one workpool, whichever fits. A workstream
   that consumes another's output waits for it. Each brief is self-contained: files, change, acceptance, the spec
   sheet's path, the clauses the workstream owns, and the command that runs its own test file. A workstream builds
   test first too, and a subagent runs no test unless its brief tells it to. Workstreams never edit a file of the
   spec.
3. Verify: when the workstreams are in, you run the tests for what changed and the typecheck, and dispatch a fix
   for what fails. Then read the tests this step wrote as a whole and trim them. The full suite is not this step's
   to run unless this is the plan's last build.
Clauses and tests:
- Every clause ID (each `E`, each `R`) is asserted at the Interface with its exact values, by a test or by a row of
  a table; one test may assert several clauses.
- No clause ID goes into the repository: a test's name says the behaviour.
- The R-ids a Model invariant cites are driven together, in the orders the model explores, by one property test or
  table of orders.
- A clause marked `(existing)` is green from the start.
- Implement against the Interface exactly; the spec sheet's Decisions bind.
Each defect this step fixes in existing code, a fix after a failed check included, gets a test, or names the
existing check, that fails when that fix alone is reverted.
If the spec is wrong, correct it yourself and start this step again with the spec.
When this work is done, call flightplan end {{id: \"{id}\", result: \"<…>\"}}. You do not start a checker: ending the step waits for the check and returns the report. Result: What changed (files or modules), how it was verified (commands and their outcome), each fix with the test that guards it, each clause ID mapped to the test that asserts it (file, test name, and row where it is one), and anything left undone."
            )
        }
    }
}

pub(crate) fn collapse_ws(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn bullet_lines(items: &[PlanText]) -> String {
    if items.is_empty() {
        "(none)".to_string()
    } else {
        items
            .iter()
            .map(|item| format!("- {}", collapse_ws(&item.0)))
            .collect::<Vec<_>>()
            .join("\n")
    }
}
