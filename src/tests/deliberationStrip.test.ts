/**
 * Arc C regression: deliberation text must not reach the summarizer transcript.
 *
 * renderOne fed message bodies through verbatim, so deliberation that landed
 * in `content` (tagged <thinking>/<think>/<reasoning> blocks, or LM Studio
 * LSEP spans) contaminated every summary built from the transcript — and with
 * it the chat messages rendered from those summaries ("thinking bubble text
 * still spills into chat after a few compactions"). The output side already
 * sanitizes summaries; this closes the input side by reusing the same
 * stripDeliberationTags pass on every rendered message body.
 */
import { describe, expect, it } from "vitest";
import { renderTranscript } from "../compaction";
import type { EngineMessage } from "../sdkPort";

function msg(text: string, role: "user" | "assistant" = "assistant"): EngineMessage {
	// Minimal structural fake: renderOne only reads getRole/getText/getToolCall*.
	return {
		getRole: () => role,
		getText: () => text,
		getToolCallRequests: () => [],
		getToolCallResults: () => [],
	} as unknown as EngineMessage;
}

describe("renderTranscript deliberation stripping (arc C)", () => {
	it("strips <thinking> blocks from rendered message bodies", () => {
		const rendered = renderTranscript([
			msg("Let me plan this out first.<thinking>internal planning prose here</thinking>The answer is 42."),
		] as never);
		expect(rendered).toContain("The answer is 42.");
		expect(rendered).not.toContain("internal planning prose here");
		expect(rendered).not.toContain("<thinking>");
	});

	it("strips <think> and <reasoning> blocks too", () => {
		const rendered = renderTranscript([
			msg("<think>hmm</think>visible one"),
			msg("<reasoning>more deliberation</reasoning>visible two"),
		] as never);
		expect(rendered).toContain("visible one");
		expect(rendered).toContain("visible two");
		expect(rendered).not.toContain("hmm");
		expect(rendered).not.toContain("more deliberation");
	});

	it("strips LM Studio LSEP deliberation spans", () => {
		const rendered = renderTranscript([
			msg("keep thisLM_STUDIO_INTERNAL_LSEP_STARTdeliberationLM_STUDIO_INTERNAL_LSEP_ENDkeep that"),
		] as never);
		expect(rendered).toContain("keep this");
		expect(rendered).toContain("keep that");
		expect(rendered).not.toContain("deliberation");
		expect(rendered).not.toContain("LM_STUDIO_INTERNAL_LSEP");
	});

	it("leaves normal text and surrogate pairs untouched", () => {
		const text = "Normal reply with emoji 🤖 and CJK 中文 — no deliberation here.";
		const rendered = renderTranscript([msg(text)]);
		expect(rendered).toContain(text);
		// No dangling surrogate: the rendered body round-trips exactly.
		expect(rendered).toContain("🤖");
		expect(rendered).toContain("中文");
	});

	it("is safe on empty and whitespace-only bodies", () => {
		const rendered = renderTranscript([msg(""), msg("   ")]);
		expect(typeof rendered).toBe("string");
		expect(rendered).toContain("### assistant");
	});
});