import {
  DEFAULT_HOLD_TICK_INTERVAL_BEATS,
  getHoldTicks,
  type AxonJudgeEvent,
  type AxonJudgement,
} from "./judgement";
import type { ParsedAxonChart } from "./types";

export const AXON_MAX_SCORE = 1_000_000;

/**
 * Judgement factors for the normalized 1,000,000-point score,
 * confirmed on 2026-12-17.
 */
export const DEFAULT_JUDGEMENT_FACTORS: Readonly<Record<AxonJudgement, number>> = {
  perfect: 1,
  great: 0.7,
  good: 0.4,
  bad: 0.1,
  miss: 0,
};

export interface AxonScoreOptions {
  maxScore?: number;
  holdTickIntervalBeats?: number;
  /** Weight of one intermediate hold tick relative to one tap/flick. */
  holdTickWeight?: number;
  judgementFactors?: Readonly<Record<AxonJudgement, number>>;
}

/**
 * Normalized score and combo tracker.
 *
 * Every tap/flick, hold start, and hold completion has weight 1. Each
 * intermediate hold tick has a smaller configurable weight. The earned
 * weight is scaled so a perfect play is exactly 1,000,000 points.
 */
export class AxonScoreTracker {
  readonly maxScore: number;
  readonly totalWeight: number;
  private readonly holdTickWeight: number;
  private readonly judgementFactors: Readonly<Record<AxonJudgement, number>>;
  private earnedWeight = 0;
  private currentCombo = 0;
  private highestCombo = 0;
  private judgementCounts: Record<AxonJudgement, number> = {
    perfect: 0,
    great: 0,
    good: 0,
    bad: 0,
    miss: 0,
  };

  constructor(chart: ParsedAxonChart, options: AxonScoreOptions = {}) {
    this.maxScore = options.maxScore ?? AXON_MAX_SCORE;
    this.holdTickWeight = options.holdTickWeight ?? 0.1;
    this.judgementFactors = options.judgementFactors ?? DEFAULT_JUDGEMENT_FACTORS;
    const tickInterval =
      options.holdTickIntervalBeats ?? DEFAULT_HOLD_TICK_INTERVAL_BEATS;

    if (!Number.isFinite(this.maxScore) || this.maxScore <= 0) {
      throw new RangeError("maxScore must be greater than 0");
    }
    if (!Number.isFinite(this.holdTickWeight) || this.holdTickWeight < 0) {
      throw new RangeError("holdTickWeight must be at least 0");
    }

    this.totalWeight = chart.notes.reduce((sum, note) => {
      if (note.kind !== "hold") return sum + 1;
      return sum + 2 + getHoldTicks(chart, note, tickInterval).length * this.holdTickWeight;
    }, 0);
  }

  reset(): void {
    this.earnedWeight = 0;
    this.currentCombo = 0;
    this.highestCombo = 0;
    this.judgementCounts = { perfect: 0, great: 0, good: 0, bad: 0, miss: 0 };
  }

  apply(event: AxonJudgeEvent): void {
    this.applyAll([event]);
  }

  applyAll(events: readonly AxonJudgeEvent[]): void {
    for (const event of events) {
      this.judgementCounts[event.judgement]++;

      if (event.judgement === "miss" || event.phase === "holdBroken") {
        this.currentCombo = 0;
        continue;
      }

      // BAD still earns its small score factor, but breaks combo.
      if (event.judgement === "bad") {
        this.currentCombo = 0;
      } else {
        this.currentCombo++;
        this.highestCombo = Math.max(this.highestCombo, this.currentCombo);
      }

      const weight = event.phase === "holdTick" ? this.holdTickWeight : 1;
      const factor = this.judgementFactors[event.judgement];
      this.earnedWeight += weight * factor;
    }
  }

  get score(): number {
    if (this.totalWeight === 0) return 0;
    return Math.min(
      this.maxScore,
      Math.floor((this.earnedWeight / this.totalWeight) * this.maxScore),
    );
  }

  get combo(): number {
    return this.currentCombo;
  }

  get maxCombo(): number {
    return this.highestCombo;
  }

  get accuracy(): number {
    return this.totalWeight === 0 ? 0 : this.earnedWeight / this.totalWeight;
  }

  get counts(): Readonly<Record<AxonJudgement, number>> {
    return { ...this.judgementCounts };
  }
}
