import { describe, expect, it } from "bun:test";
import {
  EASE_STEP_MS,
  EASED_RISE_LIMIT,
  LiveTokenFigure,
} from "@/ui/chrome/progress/live-token-figure.ts";

const AGENT = "agent-1";

describe("LiveTokenFigure", () => {
  it("shows the first reading as it is", () => {
    expect(new LiveTokenFigure().read(30_000, AGENT, 0)).toBe(30_000);
  });

  it("counts a small rise up by elapsed time, however often it is read", () => {
    const figure = new LiveTokenFigure();
    figure.read(100, null, 0);
    for (let repaint = 0; repaint < 50; repaint++) expect(figure.read(160, null, 10)).toBe(100);
    expect(figure.read(160, null, EASE_STEP_MS)).toBe(103);
    expect(figure.read(160, null, EASE_STEP_MS * 40)).toBe(160);
  });

  it("shows a rise wider than the eased limit at once", () => {
    const figure = new LiveTokenFigure();
    figure.read(30_000, AGENT, 0);
    expect(figure.read(30_001 + EASED_RISE_LIMIT, AGENT, 1)).toBe(30_001 + EASED_RISE_LIMIT);
  });

  it("stands still while its reading does", () => {
    const figure = new LiveTokenFigure();
    figure.read(60_080, AGENT, 0);
    for (let now = 0; now <= 45_000; now += 120)
      expect(figure.read(60_080, AGENT, now)).toBe(60_080);
  });

  it("shows a fall at once", () => {
    const figure = new LiveTokenFigure();
    figure.read(900, null, 0);
    expect(figure.read(400, null, 1)).toBe(400);
  });

  it("shows another thread's reading at once", () => {
    const figure = new LiveTokenFigure();
    figure.read(200, null, 0);
    expect(figure.read(450, AGENT, 1)).toBe(450);
  });

  it("shows the next reading as it is after a reset", () => {
    const figure = new LiveTokenFigure();
    figure.read(200, null, 0);
    figure.reset();
    expect(figure.read(450, null, 1)).toBe(450);
  });
});
