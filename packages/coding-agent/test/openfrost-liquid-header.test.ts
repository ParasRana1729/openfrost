import { stripVTControlCharacters } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { trailPresentation } from "../src/openfrost/trail.ts";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	initTheme("dark");
});

it("changes only header colors and settles without replaying on redraw", () => {
	vi.useFakeTimers();
	vi.stubEnv("OPENFROST_REDUCED_MOTION", "0");
	initTheme("openfrost-liquid");
	const requestRender = vi.fn();
	const header = trailPresentation.header("workspace", requestRender);
	const opening = header.render(40);
	vi.advanceTimersByTime(100);
	const middle = header.render(40);
	expect(middle).not.toEqual(opening);
	expect(middle.map(stripVTControlCharacters)).toEqual(opening.map(stripVTControlCharacters));
	expect(requestRender).toHaveBeenCalled();
	vi.advanceTimersByTime(200);
	const settled = header.render(40);
	header.invalidate();
	expect(header.render(40)).toEqual(settled);
	expect(vi.getTimerCount()).toBe(0);
});

it("uses the settled highlight immediately with reduced motion", () => {
	vi.useFakeTimers();
	vi.stubEnv("OPENFROST_REDUCED_MOTION", "1");
	initTheme("openfrost-liquid");
	const requestRender = vi.fn();
	const header = trailPresentation.header("workspace", requestRender);
	const opening = header.render(40);
	vi.advanceTimersByTime(300);
	expect(header.render(40)).toEqual(opening);
	expect(requestRender).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);
});

it("keeps theme selection and a resize usable during the first highlight", () => {
	vi.useFakeTimers();
	vi.stubEnv("OPENFROST_REDUCED_MOTION", "0");
	initTheme("openfrost-dark");
	const requestRender = vi.fn();
	const header = trailPresentation.header("workspace", requestRender);
	header.render(40);
	expect(vi.getTimerCount()).toBe(0);
	initTheme("openfrost-liquid");
	header.invalidate();
	header.render(40);
	vi.advanceTimersByTime(32);
	expect(header.render(12).map(stripVTControlCharacters)).toEqual(["OpenFrost"]);
	initTheme("openfrost-dark");
	header.invalidate();
	const trail = header.render(40);
	vi.advanceTimersByTime(300);
	expect(header.render(40)).toEqual(trail);
	expect(vi.getTimerCount()).toBe(0);
});
