import { sessionName } from "../../core/store/tickets/names.ts";
import { DeliveryError } from "../../core/store/deliveries.ts";
import { declinedSection, isOpen, nextText } from "../../core/store/plans.ts";
import { type Context } from "../../core/host/run.ts";
import { serverConfigOf } from "../../core/host/server-env.ts";
import { type Tower, AirportError } from "../../core/store/store.ts";
import { CONTROLLER_SENDER, continuedText, planShowText } from "../../core/format/text.ts";
import type { ProgramStore } from "../store.ts";
import { flightOf } from "./flight-state.ts";
import { checkText } from "./messages.ts";

/** What the controller asks of a flight's plan: `show` reads it, the others answer its hold, which the hold count `holds` names. */
export type PlanAsk = { op: "show" } | { op: "continue" | "approve" | "refuse"; holds: number; words: string };

/**
 * The controller reads the plan of a flight's current omp session, or answers its hold in one transaction of the plan store, which alone decides whether the answer applies (its words are checked first, as `send` checks a text): the answer applies whether or not the pilot's session is live.
 * The pilot is told after, as `send` tells it, and a message that is not taken does not undo the answer.
 */
export async function flightplan(ctx: Context, tower: Tower, store: ProgramStore, id: string, ask: PlanAsk): Promise<string> {
	const flight = flightOf(tower, id);
	const omp = (await store.sessionRow(tower.space, sessionName(tower.space, id, flight.terminal)))?.omp;
	const plan = omp ? await store.currentPlan(tower.space, omp) : undefined;
	if (!omp || !plan) throw new AirportError(`flight ${id} has no flight plan`);
	if (ask.op === "show") return planShowText(plan, ctx.now());
	if (!isOpen(plan)) throw new AirportError(nextText(plan));
	checkText(`flightplan ${ask.op}`, ask.words, { blank: ask.op !== "approve", limited: true });
	const answered = await store.actOnPlan(tower.space, omp, { action: ask.op, words: ask.words, holds: ask.holds }, ctx.now());
	if ("why" in answered) throw new AirportError(answered.why);
	const verb = { continue: "let the held step of your flight plan continue", approve: "approved your request, so the plan is now as you asked", refuse: "refused your request, so the plan stays as it was" }[ask.op];
	let told = "answered";
	try {
		await store.deliver(ctx, tower, flight, CONTROLLER_SENDER, `The controller ${verb}${ask.words === "" ? "" : `: ${ask.words}`}\nNext: ${nextText(answered.plan)}${answered.plan.state === "complete" ? declinedSection(answered.plan) : ""}`, "plan_hold");
	} catch (error) {
		if (!(error instanceof AirportError || error instanceof DeliveryError)) throw error;
		told = `answered, but flight ${id} did not take the message: tell it with flight send`;
	}
	return ask.op === "continue" ? `${told}\n${continuedText(answered.plan, plan.hold!.step!)}` : told;
}

export type PersonPlanAsk = { op: "resume"; session: string; holds: number; words: string } | { op: "stop"; session: string; reason: string };

export async function flightplanPerson(ctx: Context, store: ProgramStore, space: string, ask: PersonPlanAsk): Promise<string> {
	if (!serverConfigOf(ctx.env)) throw new AirportError("flightplan resume and stop run through the airport program only in server mode");
	if (ask.op === "resume") {
		const plan = await store.currentPlan(space, ask.session);
		if (!isOpen(plan)) throw new AirportError("no open flight plan");
		if (plan.state !== "held" || !plan.hold) throw new AirportError("the flight plan is not held");
		const action = plan.hold.reason === "failed" ? "continue" : "refuse";
		const answered = await store.actOnPlanAsPerson(space, ask.session, { do: "answer", action, words: ask.words, holds: ask.holds }, ctx.now());
		if ("why" in answered) throw new AirportError(answered.why);
		return nextText(answered.plan);
	}
	const stopped = await store.actOnPlanAsPerson(space, ask.session, { do: "stop", reason: ask.reason }, ctx.now());
	if ("why" in stopped) throw new AirportError(stopped.why);
	return "ended";
}
