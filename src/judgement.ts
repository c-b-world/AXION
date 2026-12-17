import { beatToTimeSec } from "./timeline";
import type { AxonNote, ParsedAxonChart } from "./types";

export type AxonJudgement = "perfect" | "great" | "good" | "bad" | "miss";

export interface AxonJudgementWindows {
  perfect: number;
  great: number;
  good: number;
  bad: number;
}

/**
 * Standard AXIØN judgement windows, confirmed on 2026-12-17.
 * Values are absolute timing tolerances in seconds.
 */
export const DEFAULT_JUDGEMENT_WINDOWS: AxonJudgementWindows = {
  perfect: 0.05,
  great: 0.1,
  good: 0.15,
  bad: 0.2,
};

export function classifyTiming(
  deltaSec: number,
  windows: AxonJudgementWindows = DEFAULT_JUDGEMENT_WINDOWS,
): AxonJudgement {
  const absolute = Math.abs(deltaSec);
  if (absolute <= windows.perfect) return "perfect";
  if (absolute <= windows.great) return "great";
  if (absolute <= windows.good) return "good";
  if (absolute <= windows.bad) return "bad";
  return "miss";
}

export interface AxonJudgeEvent {
  noteId: string;
  kind: AxonNote["kind"];
  phase: "hit" | "holdStart" | "holdTick" | "holdComplete" | "holdBroken" | "miss";
  judgement: AxonJudgement;
  deltaSec: number;
  chartTimeSec: number;
  /** Present for holdTick events; the first intermediate tick is 1. */
  tickIndex?: number;
}

export interface AxonJudgeOptions {
  /**
   * Beat interval between intermediate hold ticks. The existence of ticks is
   * decided as 0.25 beat.
   */
  holdTickIntervalBeats?: number;
  /** Seconds allowed to re-press after releasing a hold early. */
  holdReleaseGraceSec?: number;
}

export const DEFAULT_HOLD_TICK_INTERVAL_BEATS = 0.25;
export const DEFAULT_HOLD_RELEASE_GRACE_SEC = 0.2;

export interface AxonHoldTick {
  index: number;
  beat: number;
  timeSec: number;
  audioTimeSec: number;
}

export function getHoldTicks(
  chart: ParsedAxonChart,
  note: AxonNote,
  intervalBeats = DEFAULT_HOLD_TICK_INTERVAL_BEATS,
): AxonHoldTick[] {
  if (note.kind !== "hold" || note.endBeat === undefined) return [];
  if (!Number.isFinite(intervalBeats) || intervalBeats <= 0) {
    throw new RangeError("hold tick interval must be greater than 0 beats");
  }
  const ticks: AxonHoldTick[] = [];
  for (let index = 1; ; index++) {
    const beat = note.beat + index * intervalBeats;
    if (beat >= note.endBeat - 1e-9) break;
    const timeSec = beatToTimeSec(chart.timeline, beat);
    ticks.push({
      index,
      beat,
      timeSec,
      audioTimeSec: timeSec + chart.metadata.offsetSec,
    });
  }
  return ticks;
}

type NoteState = "pending" | "activeHold" | "hit" | "miss" | "broken";

interface TrackedNote {
  note: AxonNote;
  state: NoteState;
  startJudgement?: AxonJudgement;
  nextTickIndex: number;
  releasedAtSec?: number;
}

/**
 * Small judgement state machine for tap, flick, and hold notes.
 *
 * Rules:
 * - Wide notes accept any lane inside their range.
 * - The Draft 1.0 `[1d]` note is a flick note. It is judged by flick(),
 *   not by merely pressing or holding the lane. Direction is not encoded in
 *   the chart, and any flick direction is accepted.
 * - Notes may overlap an active hold. A second press in the same lane can
 *   judge such a note without releasing the hold.
 * - Hold notes have a start judgement, intermediate ticks at a fixed beat
 *   interval, and a release-timing judgement at the end. Releasing early
 *   can be recovered by re-pressing within 0.20 seconds; otherwise the
 *   hold breaks. Holding past the BAD window completes as BAD.
 */
export class AxonJudge {
  private readonly chart: ParsedAxonChart;
  private readonly tracked: TrackedNote[];
  private readonly heldSince = new Map<number, { since: number; count: number }>();
  readonly windows: AxonJudgementWindows;
  readonly holdTickIntervalBeats: number;
  readonly holdReleaseGraceSec: number;

  constructor(
    chart: ParsedAxonChart,
    windows: AxonJudgementWindows = DEFAULT_JUDGEMENT_WINDOWS,
    options: AxonJudgeOptions = {},
  ) {
    this.chart = chart;
    this.tracked = chart.notes.map((note) => ({
      note,
      state: "pending",
      nextTickIndex: 1,
    }));
    this.windows = windows;
    this.holdTickIntervalBeats =
      options.holdTickIntervalBeats ?? DEFAULT_HOLD_TICK_INTERVAL_BEATS;
    if (!Number.isFinite(this.holdTickIntervalBeats) || this.holdTickIntervalBeats <= 0) {
      throw new RangeError("holdTickIntervalBeats must be greater than 0");
    }
    this.holdReleaseGraceSec =
      options.holdReleaseGraceSec ?? DEFAULT_HOLD_RELEASE_GRACE_SEC;
    if (!Number.isFinite(this.holdReleaseGraceSec) || this.holdReleaseGraceSec < 0) {
      throw new RangeError("holdReleaseGraceSec must be at least 0");
    }
  }

  reset(): void {
    for (const item of this.tracked) {
      item.state = "pending";
      item.startJudgement = undefined;
      item.nextTickIndex = 1;
      item.releasedAtSec = undefined;
    }
    this.heldSince.clear();
  }

  isLaneHeld(lane: number): boolean {
    return this.heldSince.has(lane);
  }

  private anyLaneHeld(note: AxonNote): number | undefined {
    let earliest: number | undefined;
    for (let lane = note.laneStart; lane <= note.laneEnd; lane++) {
      const held = this.heldSince.get(lane);
      if (held && (earliest === undefined || held.since < earliest)) earliest = held.since;
    }
    return earliest;
  }

  private collectHoldTicks(
    item: TrackedNote,
    upToChartTimeSec: number,
    events: AxonJudgeEvent[],
  ): void {
    if (item.state !== "activeHold" || item.note.endBeat === undefined) return;
    while (true) {
      const tickBeat = item.note.beat + item.nextTickIndex * this.holdTickIntervalBeats;
      if (tickBeat >= item.note.endBeat - 1e-9) break;
      const tickTimeSec = beatToTimeSec(this.chart.timeline, tickBeat);
      if (tickTimeSec > upToChartTimeSec) break;
      const held = this.anyLaneHeld(item.note) !== undefined;
      events.push({
        noteId: item.note.id,
        kind: item.note.kind,
        phase: "holdTick",
        judgement: held ? "perfect" : "miss",
        deltaSec: 0,
        chartTimeSec: tickTimeSec,
        tickIndex: item.nextTickIndex,
      });
      item.nextTickIndex++;
    }
  }

  private expireHoldGraces(chartTimeSec: number, events: AxonJudgeEvent[]): void {
    for (const item of this.tracked) {
      if (item.state !== "activeHold" || item.releasedAtSec === undefined) continue;
      const deadline = item.releasedAtSec + this.holdReleaseGraceSec;
      if (chartTimeSec <= deadline) continue;
      this.collectHoldTicks(item, deadline, events);
      item.state = "broken";
      item.releasedAtSec = undefined;
      events.push({
        noteId: item.note.id,
        kind: item.note.kind,
        phase: "holdBroken",
        judgement: "miss",
        deltaSec: deadline - (item.note.endTimeSec ?? item.note.timeSec),
        chartTimeSec: deadline,
      });
    }
  }

  press(lane: number, chartTimeSec: number): AxonJudgeEvent[] {
    const events: AxonJudgeEvent[] = [];
    this.expireHoldGraces(chartTimeSec, events);
    // Ticks before this press use the previous held state, so ticks that
    // fell inside a release gap are misses even if the hold recovers.
    for (const item of this.tracked) this.collectHoldTicks(item, chartTimeSec, events);

    const held = this.heldSince.get(lane);
    if (held) held.count++;
    else this.heldSince.set(lane, { since: chartTimeSec, count: 1 });

    for (const item of this.tracked) {
      if (
        item.state === "activeHold" &&
        item.releasedAtSec !== undefined &&
        lane >= item.note.laneStart &&
        lane <= item.note.laneEnd
      ) {
        item.releasedAtSec = undefined;
      }
    }

    const candidates = this.tracked
      .filter(
        (item) =>
          item.state === "pending" &&
          item.note.kind !== "flick" &&
          lane >= item.note.laneStart &&
          lane <= item.note.laneEnd &&
          Math.abs(chartTimeSec - item.note.timeSec) <= this.windows.bad,
      )
      .sort(
        (a, b) =>
          Math.abs(chartTimeSec - a.note.timeSec) -
          Math.abs(chartTimeSec - b.note.timeSec),
      );

    const target = candidates[0];
    if (!target) return [...events, ...this.update(chartTimeSec)];

    const deltaSec = chartTimeSec - target.note.timeSec;
    const judgement = classifyTiming(deltaSec, this.windows);
    if (target.note.kind === "hold") {
      target.state = "activeHold";
      target.startJudgement = judgement;
      return [
        ...events,
        {
          noteId: target.note.id,
          kind: target.note.kind,
          phase: "holdStart",
          judgement,
          deltaSec,
          chartTimeSec,
        },
      ];
    }

    target.state = "hit";
    return [
      ...events,
      {
        noteId: target.note.id,
        kind: target.note.kind,
        phase: "hit",
        judgement,
        deltaSec,
        chartTimeSec,
      },
    ];
  }

  /**
   * Judge a flick gesture in a lane. The chart syntax remains `[1d]`;
   * `d` notes are exposed as kind: "flick".
   */
  flick(lane: number, chartTimeSec: number): AxonJudgeEvent[] {
    const candidates = this.tracked
      .filter(
        (item) =>
          item.state === "pending" &&
          item.note.kind === "flick" &&
          lane >= item.note.laneStart &&
          lane <= item.note.laneEnd &&
          Math.abs(chartTimeSec - item.note.timeSec) <= this.windows.bad,
      )
      .sort(
        (a, b) =>
          Math.abs(chartTimeSec - a.note.timeSec) -
          Math.abs(chartTimeSec - b.note.timeSec),
      );

    const target = candidates[0];
    if (!target) return this.update(chartTimeSec);

    const deltaSec = chartTimeSec - target.note.timeSec;
    target.state = "hit";
    return [
      {
        noteId: target.note.id,
        kind: target.note.kind,
        phase: "hit",
        judgement: classifyTiming(deltaSec, this.windows),
        deltaSec,
        chartTimeSec,
      },
    ];
  }

  release(lane: number, chartTimeSec: number): AxonJudgeEvent[] {
    const events: AxonJudgeEvent[] = [];
    this.expireHoldGraces(chartTimeSec, events);
    // Ticks up to the release instant were still held.
    for (const item of this.tracked) this.collectHoldTicks(item, chartTimeSec, events);
    const held = this.heldSince.get(lane);
    if (held && held.count > 1) {
      held.count--;
      return events;
    }
    this.heldSince.delete(lane);

    for (const item of this.tracked) {
      if (item.state !== "activeHold") continue;
      if (this.anyLaneHeld(item.note) !== undefined) continue;
      const endTimeSec = item.note.endTimeSec ?? item.note.timeSec;
      const deltaSec = chartTimeSec - endTimeSec;
      if (Math.abs(deltaSec) <= this.windows.bad) {
        item.state = "hit";
        item.releasedAtSec = undefined;
        events.push({
          noteId: item.note.id,
          kind: item.note.kind,
          phase: "holdComplete",
          judgement: classifyTiming(deltaSec, this.windows),
          deltaSec,
          chartTimeSec,
        });
      } else if (deltaSec > this.windows.bad) {
        item.state = "hit";
        item.releasedAtSec = undefined;
        events.push({
          noteId: item.note.id,
          kind: item.note.kind,
          phase: "holdComplete",
          judgement: "bad",
          deltaSec,
          chartTimeSec,
        });
      } else {
        // Early release: the player has the grace period to re-press.
        item.releasedAtSec = chartTimeSec;
      }
    }
    return events;
  }

  setLaneHeld(lane: number, held: boolean, chartTimeSec: number): AxonJudgeEvent[] {
    return held ? this.press(lane, chartTimeSec) : this.release(lane, chartTimeSec);
  }

  update(chartTimeSec: number): AxonJudgeEvent[] {
    const events: AxonJudgeEvent[] = [];
    this.expireHoldGraces(chartTimeSec, events);

    for (const item of this.tracked) {
      const { note } = item;
      if (item.state === "pending" && chartTimeSec > note.timeSec + this.windows.bad) {
        item.state = "miss";
        events.push({
          noteId: note.id,
          kind: note.kind,
          phase: "miss",
          judgement: "miss",
          deltaSec: chartTimeSec - note.timeSec,
          chartTimeSec,
        });
        continue;
      }

      if (item.state === "activeHold") {
        this.collectHoldTicks(item, chartTimeSec, events);
        const endTimeSec = note.endTimeSec ?? note.timeSec;
        if (
          item.releasedAtSec === undefined &&
          chartTimeSec > endTimeSec + this.windows.bad &&
          this.anyLaneHeld(note) !== undefined
        ) {
          // Held past the release window: complete as BAD rather than
          // leaving the hold unresolved.
          item.state = "hit";
          events.push({
            noteId: note.id,
            kind: note.kind,
            phase: "holdComplete",
            judgement: "bad",
            deltaSec: chartTimeSec - endTimeSec,
            chartTimeSec,
          });
        } else if (
          item.releasedAtSec === undefined &&
          chartTimeSec > endTimeSec + this.windows.bad
        ) {
          item.state = "broken";
          events.push({
            noteId: note.id,
            kind: note.kind,
            phase: "holdBroken",
            judgement: "miss",
            deltaSec: chartTimeSec - endTimeSec,
            chartTimeSec,
          });
        }
      }
    }

    return events;
  }

  get counts(): Record<NoteState, number> {
    const result: Record<NoteState, number> = {
      pending: 0,
      activeHold: 0,
      hit: 0,
      miss: 0,
      broken: 0,
    };
    for (const item of this.tracked) result[item.state]++;
    return result;
  }
}
