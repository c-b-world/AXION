export type AxonDifficulty = "eazy" | "normal" | "hard" | "expart" | "chaos";
export type AxonNoteKind = "tap" | "flick" | "hold";
export type AxonDiagnosticSeverity = "error" | "warning";

export interface AxonSourcePosition {
  line: number;
  column: number;
}

export interface AxonDiagnostic {
  severity: AxonDiagnosticSeverity;
  code: string;
  message: string;
  fileName?: string;
  line: number;
  column: number;
  sourceLine?: string;
  hint?: string;
}

export interface AxonMetadata {
  title: string;
  subtitle?: string;
  artist?: string;
  /** Chart author. In a multi-difficulty file this may differ per chart. */
  charter?: string;
  /** Relative jacket image path beside the chart. */
  jacket?: string;
  /** Preview start in audio seconds. Defaults to 0. */
  previewStartSec: number;
  /** Optional preview length in seconds. */
  previewLengthSec?: number;
  /** Initial BPM. One beat is treated as a quarter note. */
  bpm: number;
  song: string;
  /**
   * Sign convention: a positive offset delays chart beat 0
   * relative to the start of the audio. Therefore
   * audioTimeSec = chartTimeSec + offsetSec.
   */
  offsetSec: number;
  keyCount: 6;
  difficulty: AxonDifficulty;
  /** Integer chart level from 1 to 30. */
  level: number;
  raw: Readonly<Record<string, string>>;
}

export interface AxonNote {
  id: string;
  kind: AxonNoteKind;
  /** Zero-based inclusive lane range. Lane 0 is the leftmost lane. */
  laneStart: number;
  laneEnd: number;
  width: number;
  beat: number;
  /** Seconds from chart beat 0, excluding metadata offset. */
  timeSec: number;
  /** Seconds from the start of the audio file. */
  audioTimeSec: number;
  endBeat?: number;
  endTimeSec?: number;
  endAudioTimeSec?: number;
  measureIndex: number;
  slotIndex: number;
  slotsInMeasure: number;
  endMeasureIndex?: number;
  endSlotIndex?: number;
  endSlotsInMeasure?: number;
  simultaneousGroupId?: string;
  endSimultaneousGroupId?: string;
  source: AxonSourcePosition & { symbol: string };
  endSource?: AxonSourcePosition & { symbol: string };
}

export type AxonControlEvent =
  | {
      type: "bpm";
      beat: number;
      timeSec: number;
      bpm: number;
      measureIndex: number;
      source: AxonSourcePosition;
    }
  | {
      type: "speed";
      beat: number;
      timeSec: number;
      speed: number;
      measureIndex: number;
      source: AxonSourcePosition;
    }
  | {
      type: "beat";
      beat: number;
      timeSec: number;
      numerator: number;
      denominator: number;
      measureIndex: number;
      source: AxonSourcePosition;
    };

export interface AxonMeasure {
  index: number;
  startBeat: number;
  durationBeats: number;
  endBeat: number;
  startTimeSec: number;
  endTimeSec: number;
  beatNumerator: number;
  beatDenominator: number;
  slotCount: number;
  source: AxonSourcePosition;
}

export interface AxonBpmSegment {
  startBeat: number;
  startTimeSec: number;
  bpm: number;
}

export interface AxonSpeedSegment {
  startBeat: number;
  startTimeSec: number;
  speed: number;
  /** Integral of speed over chart time at startTimeSec. */
  startScroll: number;
}

export interface AxonTimeline {
  bpmSegments: readonly AxonBpmSegment[];
  speedSegments: readonly AxonSpeedSegment[];
}

export interface ParsedAxonChart {
  metadata: AxonMetadata;
  notes: readonly AxonNote[];
  measures: readonly AxonMeasure[];
  events: readonly AxonControlEvent[];
  timeline: AxonTimeline;
  durationBeats: number;
  durationSec: number;
  /** Warnings only. If parsing produced errors, chart is null. */
  diagnostics: readonly AxonDiagnostic[];
}

export interface AxonParseResult {
  ok: boolean;
  chart: ParsedAxonChart | null;
  diagnostics: readonly AxonDiagnostic[];
}

export type AxonSongMetadata = Omit<AxonMetadata, "difficulty" | "level">;

export interface ParsedAxonFile {
  /** Metadata shared by every difficulty in the file. */
  metadata: AxonSongMetadata;
  charts: readonly ParsedAxonChart[];
  /** Warnings only. If parsing produced errors, file is null. */
  diagnostics: readonly AxonDiagnostic[];
}

export interface AxonFileParseResult {
  ok: boolean;
  file: ParsedAxonFile | null;
  diagnostics: readonly AxonDiagnostic[];
}

export interface AxonParseOptions {
  fileName?: string;
  /** Difficulty to select when parseAxon reads a multi-difficulty file. */
  difficulty?: AxonDifficulty;
  /** Reject extremely large chart text. Defaults to 2 MiB. */
  maxBytes?: number;
  /** Reject charts with more time slots than this. Defaults to 200,000. */
  maxSlots?: number;
}
