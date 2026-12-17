import type {
  AxonBpmSegment,
  AxonNote,
  AxonSpeedSegment,
  AxonTimeline,
  ParsedAxonChart,
} from "./types";

export interface BpmChangePoint {
  beat: number;
  bpm: number;
}

export interface SpeedChangePoint {
  beat: number;
  speed: number;
}

function lastAtOrBefore<T>(items: readonly T[], predicate: (item: T) => boolean): T {
  let result = items[0]!;
  for (const item of items) {
    if (!predicate(item)) break;
    result = item;
  }
  return result;
}

export function createTimeline(
  initialBpm: number,
  bpmChanges: readonly BpmChangePoint[],
  speedChanges: readonly SpeedChangePoint[],
): AxonTimeline {
  const bpmByBeat = new Map<number, number>();
  bpmByBeat.set(0, initialBpm);
  for (const change of [...bpmChanges].sort((a, b) => a.beat - b.beat)) {
    // If several BPM commands share a beat, the last one in source order wins.
    bpmByBeat.set(change.beat, change.bpm);
  }

  const bpmSegments: AxonBpmSegment[] = [];
  let previous: AxonBpmSegment | undefined;
  for (const [startBeat, bpm] of [...bpmByBeat.entries()].sort((a, b) => a[0] - b[0])) {
    const startTimeSec = previous
      ? previous.startTimeSec + ((startBeat - previous.startBeat) * 60) / previous.bpm
      : 0;
    const segment = { startBeat, startTimeSec, bpm };
    bpmSegments.push(segment);
    previous = segment;
  }

  const provisionalTimeline: AxonTimeline = { bpmSegments, speedSegments: [] };

  const speedByBeat = new Map<number, number>();
  speedByBeat.set(0, 1);
  for (const change of [...speedChanges].sort((a, b) => a.beat - b.beat)) {
    speedByBeat.set(change.beat, change.speed);
  }

  const speedSegments: AxonSpeedSegment[] = [];
  let previousSpeed: AxonSpeedSegment | undefined;
  for (const [startBeat, speed] of [...speedByBeat.entries()].sort((a, b) => a[0] - b[0])) {
    const startTimeSec = beatToTimeSec(provisionalTimeline, startBeat);
    const startScroll = previousSpeed
      ? previousSpeed.startScroll + (startTimeSec - previousSpeed.startTimeSec) * previousSpeed.speed
      : 0;
    const segment = { startBeat, startTimeSec, speed, startScroll };
    speedSegments.push(segment);
    previousSpeed = segment;
  }

  return { bpmSegments, speedSegments };
}

export function beatToTimeSec(timeline: AxonTimeline, beat: number): number {
  const segment = lastAtOrBefore(timeline.bpmSegments, (item) => item.startBeat <= beat);
  return segment.startTimeSec + ((beat - segment.startBeat) * 60) / segment.bpm;
}

export function timeSecToBeat(timeline: AxonTimeline, timeSec: number): number {
  const segment = lastAtOrBefore(timeline.bpmSegments, (item) => item.startTimeSec <= timeSec);
  return segment.startBeat + ((timeSec - segment.startTimeSec) * segment.bpm) / 60;
}

export function bpmAtBeat(timeline: AxonTimeline, beat: number): number {
  return lastAtOrBefore(timeline.bpmSegments, (item) => item.startBeat <= beat).bpm;
}

export function speedAtTimeSec(timeline: AxonTimeline, timeSec: number): number {
  return lastAtOrBefore(timeline.speedSegments, (item) => item.startTimeSec <= timeSec).speed;
}

/**
 * Scroll coordinate used for rendering.
 *
 * c-speed is a time-based multiplier over chart time, so
 * scroll position is the integral of speed over time. A note's distance from
 * the judgement line is scrollPositionAtTime(note.time) -
 * scrollPositionAtTime(currentTime), multiplied by the game's pixel scale.
 * Integrating (instead of multiplying a time difference by the current
 * speed) prevents notes from jumping when c-speed changes.
 */
export function scrollPositionAtTimeSec(timeline: AxonTimeline, timeSec: number): number {
  const segment = lastAtOrBefore(timeline.speedSegments, (item) => item.startTimeSec <= timeSec);
  return segment.startScroll + (timeSec - segment.startTimeSec) * segment.speed;
}

export function scrollPositionAtBeat(timeline: AxonTimeline, beat: number): number {
  return scrollPositionAtTimeSec(timeline, beatToTimeSec(timeline, beat));
}

export function noteScrollDistance(
  chart: ParsedAxonChart,
  note: AxonNote,
  currentChartTimeSec: number,
): number {
  return (
    scrollPositionAtTimeSec(chart.timeline, note.timeSec) -
    scrollPositionAtTimeSec(chart.timeline, currentChartTimeSec)
  );
}

export function getVisibleNotes(
  chart: ParsedAxonChart,
  currentChartTimeSec: number,
  lookAheadSec: number,
  lookBehindSec = 0.25,
): AxonNote[] {
  const from = currentChartTimeSec - lookBehindSec;
  const to = currentChartTimeSec + lookAheadSec;
  return chart.notes.filter((note) => {
    const end = note.endTimeSec ?? note.timeSec;
    return end >= from && note.timeSec <= to;
  });
}
