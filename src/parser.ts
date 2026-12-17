import { beatToTimeSec, createTimeline } from "./timeline";
import type {
  AxonControlEvent,
  AxonDiagnostic,
  AxonDifficulty,
  AxonFileParseResult,
  AxonMeasure,
  AxonMetadata,
  AxonNote,
  AxonParseOptions,
  AxonParseResult,
  AxonSourcePosition,
  ParsedAxonChart,
  ParsedAxonFile,
} from "./types";

const DIFFICULTIES: readonly AxonDifficulty[] = [
  "eazy",
  "normal",
  "hard",
  "expart",
  "chaos",
];

const METADATA_KEYS = [
  "title",
  "s-title",
  "artist",
  "charter",
  "jacket",
  "preview",
  "bpm",
  "song",
  "off",
  "h-key",
  "diff",
  "level",
] as const;

const COMMAND_NAMES = ["START", "FINISH", "c-bpm", "c-speed", "c-beat"] as const;

type ElementKind = "tap" | "flick" | "holdStart" | "holdEnd";

interface NoteElement {
  kind: ElementKind;
  laneStart: number;
  laneEnd: number;
  symbol: string;
  line: number;
  column: number;
}

interface Slot {
  elements: NoteElement[];
  line: number;
  column: number;
  raw: string;
}

interface DraftNote extends Omit<AxonNote, "id" | "timeSec" | "audioTimeSec"> {
  id: string;
  timeSec: number;
  audioTimeSec: number;
}

interface PendingTimedEvent {
  type: "bpm" | "speed";
  value: number;
  measureIndex: number;
  slotIndex: number;
  source: AxonSourcePosition;
  beat?: number;
}

interface PendingBeatEvent {
  numerator: number;
  denominator: number;
  measureIndex: number;
  source: AxonSourcePosition;
  beat?: number;
}

interface DraftMeasure extends Omit<AxonMeasure, "startTimeSec" | "endTimeSec"> {
  startTimeSec: number;
  endTimeSec: number;
}

/**
 * Wide-note mapping.
 *
 * The Draft 1.0 ranges contain exactly as many symbols as there are possible
 * starting lanes for each width, so symbols are assigned left to right:
 * A-E = width 2 starting at lanes 1-5, F-I = width 3 starting at lanes 1-4,
 * J-L = width 4 starting at lanes 1-3, M-N = width 5 starting at lanes 1-2,
 * and O = width 6 starting at lane 1. Returned lanes are zero-based.
 */
export function wideNoteRange(symbol: string): { laneStart: number; laneEnd: number } | null {
  if (!/^[A-O]$/.test(symbol)) return null;
  const index = symbol.charCodeAt(0) - "A".charCodeAt(0);
  if (index <= 4) return { laneStart: index, laneEnd: index + 1 };
  if (index <= 8) return { laneStart: index - 5, laneEnd: index - 3 };
  if (index <= 11) return { laneStart: index - 9, laneEnd: index - 6 };
  if (index <= 13) return { laneStart: index - 12, laneEnd: index - 8 };
  return { laneStart: 0, laneEnd: 5 };
}

function levenshtein(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) rows[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      rows[i]![j] = Math.min(
        rows[i - 1]![j]! + 1,
        rows[i]![j - 1]! + 1,
        rows[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return rows[a.length]![b.length]!;
}

function suggestion(value: string, candidates: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const distance = levenshtein(value, candidate);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return bestDistance <= Math.max(2, Math.floor(value.length / 3)) ? best : undefined;
}

function overlaps(
  a: { laneStart: number; laneEnd: number },
  b: { laneStart: number; laneEnd: number },
): boolean {
  return a.laneStart <= b.laneEnd && b.laneStart <= a.laneEnd;
}

function parseQuoted(value: string): string | null {
  if (!value.startsWith('"')) return value;
  if (value.length < 2 || !value.endsWith('"')) return null;
  return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

function isSafeRelativePath(path: string): boolean {
  if (!path || path.includes("://") || path.startsWith("/") || path.startsWith("\\")) return false;
  return !path.split(/[\\/]/).some((part) => part === ".." || part === "");
}

function stripLineComment(line: string, respectQuotes: boolean): string {
  let inQuote = false;
  for (let i = 0; i < line.length - 1; i++) {
    const char = line[i]!;
    if (respectQuotes && char === '"' && line[i - 1] !== "\\") {
      inQuote = !inQuote;
      continue;
    }
    if (!inQuote && char === "/" && line[i + 1] === "/") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseSingleAxonChart(source: string, options: AxonParseOptions = {}): AxonParseResult {
  if (typeof source !== "string") throw new TypeError("AXON source must be a string");

  const fileName = options.fileName;
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
  const maxSlots = options.maxSlots ?? 200_000;
  const diagnostics: AxonDiagnostic[] = [];
  const lines = source.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/);

  const addDiagnostic = (
    severity: "error" | "warning",
    code: string,
    message: string,
    line: number,
    column = 1,
    hint?: string,
  ) => {
    diagnostics.push({
      severity,
      code,
      message,
      fileName,
      line,
      column,
      sourceLine: lines[line - 1],
      hint,
    });
  };

  if (new TextEncoder().encode(source).byteLength > maxBytes) {
    addDiagnostic(
      "error",
      "FILE_TOO_LARGE",
      `Chart file exceeds the ${maxBytes}-byte safety limit.`,
      1,
      1,
      "Split the chart or raise maxBytes explicitly in the loader.",
    );
    return { ok: false, chart: null, diagnostics };
  }

  const rawMetadata = new Map<string, { value: string; line: number; column: number }>();
  const notes: DraftNote[] = [];
  const measures: DraftMeasure[] = [];
  const pendingTimedEvents: PendingTimedEvent[] = [];
  const pendingBeatEvents: PendingBeatEvent[] = [];
  const activeHolds = new Map<string, DraftNote[]>();

  let state: "metadata" | "chart" | "finished" = "metadata";
  let sawStart = false;
  let sawFinish = false;
  let currentSlots: Slot[] = [];
  let currentMeasureIndex = 0;
  let currentBeat = 0;
  let totalSlots = 0;
  let slotLimitReported = false;

  // Initial time signature is 4/4 until a c-beat command changes it.
  let currentSignature = { numerator: 4, denominator: 4 };

  const parseMetadataLine = (lineText: string, lineNumber: number) => {
    const match = /^(\s*)([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*?)\s*$/.exec(lineText);
    if (!match) {
      addDiagnostic(
        "error",
        "INVALID_METADATA",
        "Expected metadata in key=value form before ##START##.",
        lineNumber,
        1,
        'Example: title="Sample"',
      );
      return;
    }
    const key = match[2]!;
    const value = match[3]!;
    const column = match[1]!.length + 1;
    if (!(METADATA_KEYS as readonly string[]).includes(key)) {
      const near = suggestion(key, METADATA_KEYS);
      addDiagnostic(
        "error",
        "UNKNOWN_METADATA",
        `Unknown metadata key: ${key}`,
        lineNumber,
        column,
        near ? `Did you mean ${near}?` : `Known keys: ${METADATA_KEYS.join(", ")}`,
      );
      return;
    }
    if (rawMetadata.has(key)) {
      addDiagnostic("error", "DUPLICATE_METADATA", `Duplicate metadata key: ${key}`, lineNumber, column);
      return;
    }
    rawMetadata.set(key, { value, line: lineNumber, column });
  };

  const symbolRange = (
    symbol: string,
    lineNumber: number,
    column: number,
  ): { laneStart: number; laneEnd: number } | null => {
    if (/^[1-6]$/.test(symbol)) {
      const lane = Number(symbol) - 1;
      return { laneStart: lane, laneEnd: lane };
    }
    const wide = wideNoteRange(symbol);
    if (wide) return wide;
    addDiagnostic(
      "error",
      "UNKNOWN_NOTE_SYMBOL",
      `Unknown note symbol: ${symbol}`,
      lineNumber,
      column,
      "Use 0-6 for empty/single-lane slots or A-O for wide notes.",
    );
    return null;
  };

  const parseBracketSlot = (
    content: string,
    lineNumber: number,
    column: number,
    raw: string,
  ): Slot | null => {
    if (content.length === 0) {
      addDiagnostic("error", "EMPTY_BRACKET", "Empty [] is not a valid time slot.", lineNumber, column, "Use 0 for an empty slot.");
      return null;
    }
    if (content === "0") return { elements: [], line: lineNumber, column, raw };

    const elements: NoteElement[] = [];
    let i = 0;
    while (i < content.length) {
      const symbol = content[i]!;
      const elementColumn = column + 1 + i;
      if (symbol === "0") {
        addDiagnostic(
          "error",
          "ZERO_IN_SIMULTANEOUS_GROUP",
          "0 cannot be combined with notes inside [].",
          lineNumber,
          elementColumn,
          "Remove 0; the bracket already represents one time slot.",
        );
        i++;
        continue;
      }
      const range = symbolRange(symbol, lineNumber, elementColumn);
      if (!range) {
        i++;
        continue;
      }
      i++;
      let kind: ElementKind = "tap";
      const suffix = content[i];
      if (suffix === "s" || suffix === "e" || suffix === "d") {
        kind = suffix === "s" ? "holdStart" : suffix === "e" ? "holdEnd" : "flick";
        i++;
      }
      elements.push({
        kind,
        ...range,
        symbol: kind === "tap" ? symbol : `${symbol}${suffix}`,
        line: lineNumber,
        column: elementColumn,
      });
    }
    return { elements, line: lineNumber, column, raw };
  };

  const addSlot = (slot: Slot) => {
    totalSlots++;
    if (totalSlots > maxSlots && !slotLimitReported) {
      slotLimitReported = true;
      addDiagnostic(
        "error",
        "TOO_MANY_SLOTS",
        `Chart exceeds the ${maxSlots}-slot safety limit.`,
        slot.line,
        slot.column,
      );
    }
    currentSlots.push(slot);
  };

  const closeMeasure = (commaPosition: AxonSourcePosition, implicit = false) => {
    const slotCount = currentSlots.length;
    const durationBeats = (currentSignature.numerator * 4) / currentSignature.denominator;
    const startBeat = currentBeat;
    const endBeat = startBeat + durationBeats;
    const measureSource = currentSlots[0]
      ? { line: currentSlots[0].line, column: currentSlots[0].column }
      : commaPosition;

    // An empty measure (,,) is an allowed full-measure rest.
    if (implicit) {
      addDiagnostic(
        "error",
        "MISSING_MEASURE_COMMA",
        "Final measure must end with a comma before ##FINISH##.",
        commaPosition.line,
        commaPosition.column,
        "Add , at the end of the final measure.",
      );
    }

    measures.push({
      index: currentMeasureIndex,
      startBeat,
      durationBeats,
      endBeat,
      startTimeSec: 0,
      endTimeSec: 0,
      beatNumerator: currentSignature.numerator,
      beatDenominator: currentSignature.denominator,
      slotCount,
      source: measureSource,
    });

    currentSlots.forEach((slot, slotIndex) => {
      const beat = startBeat + (durationBeats * slotIndex) / slotCount;
      const groupId = slot.elements.length > 1 ? `m${currentMeasureIndex}s${slotIndex}` : undefined;
      const ends = slot.elements.filter((element) => element.kind === "holdEnd");
      const startsAndTaps = slot.elements.filter((element) => element.kind !== "holdEnd");

      for (let i = 0; i < slot.elements.length; i++) {
        for (let j = i + 1; j < slot.elements.length; j++) {
          const a = slot.elements[i]!;
          const b = slot.elements[j]!;
          const endPlusNewNote =
            (a.kind === "holdEnd") !== (b.kind === "holdEnd");
          if (overlaps(a, b) && !endPlusNewNote) {
            addDiagnostic(
              "error",
              "OVERLAPPING_NOTES",
              `Notes ${a.symbol} and ${b.symbol} overlap in the same time slot.`,
              b.line,
              b.column,
              "A lane can contain only one tap, flick, or hold start at one timing.",
            );
          }
        }
      }

      // Process hold ends first so [1e1s] can release and immediately restart.
      for (const element of ends) {
        const key = `${element.laneStart}-${element.laneEnd}`;
        const hold = activeHolds.get(key)?.[0];
        if (!hold) {
          addDiagnostic(
            "error",
            "HOLD_END_WITHOUT_START",
            `Hold end ${element.symbol} has no matching hold start.`,
            element.line,
            element.column,
            "Start the hold earlier with the same lane or wide-note symbol plus s.",
          );
          continue;
        }
        if (beat <= hold.beat) {
          addDiagnostic(
            "error",
            "HOLD_END_NOT_AFTER_START",
            `Hold ${element.symbol} ends at or before its start.`,
            element.line,
            element.column,
          );
        }
        hold.endBeat = beat;
        hold.endMeasureIndex = currentMeasureIndex;
        hold.endSlotIndex = slotIndex;
        hold.endSlotsInMeasure = slotCount;
        hold.endSimultaneousGroupId = groupId;
        hold.endSource = { line: element.line, column: element.column, symbol: element.symbol };
        const queue = activeHolds.get(key)!;
        queue.shift();
        if (queue.length === 0) activeHolds.delete(key);
      }

      for (const element of startsAndTaps) {
        // Notes may overlap an active hold, including in the same lane.
        // Same-slot overlaps above remain errors.
        const note: DraftNote = {
          id: "",
          kind: element.kind === "holdStart" ? "hold" : element.kind,
          laneStart: element.laneStart,
          laneEnd: element.laneEnd,
          width: element.laneEnd - element.laneStart + 1,
          beat,
          timeSec: 0,
          audioTimeSec: 0,
          measureIndex: currentMeasureIndex,
          slotIndex,
          slotsInMeasure: slotCount,
          simultaneousGroupId: groupId,
          source: { line: element.line, column: element.column, symbol: element.symbol },
        };
        notes.push(note);
        if (element.kind === "holdStart") {
          const key = `${element.laneStart}-${element.laneEnd}`;
          const queue = activeHolds.get(key) ?? [];
          queue.push(note);
          activeHolds.set(key, queue);
        }
      }
    });

    for (const event of pendingTimedEvents) {
      if (event.measureIndex === currentMeasureIndex && event.beat === undefined) {
        event.beat =
          slotCount === 0
            ? startBeat
            : startBeat + (durationBeats * event.slotIndex) / slotCount;
      }
    }
    for (const event of pendingBeatEvents) {
      if (event.measureIndex === currentMeasureIndex && event.beat === undefined) {
        event.beat = startBeat;
      }
    }

    currentBeat = endBeat;
    currentMeasureIndex++;
    currentSlots = [];
  };

  const handleCommand = (
    content: string,
    lineNumber: number,
    column: number,
  ): "finish" | "continue" => {
    const trimmed = content.trim();
    if (trimmed === "START") {
      if (state !== "metadata") {
        addDiagnostic("error", "DUPLICATE_START", "##START## appears more than once.", lineNumber, column);
      } else {
        state = "chart";
        sawStart = true;
      }
      return "continue";
    }
    if (trimmed === "FINISH") {
      if (state !== "chart") {
        addDiagnostic("error", "FINISH_WITHOUT_START", "##FINISH## appears before ##START##.", lineNumber, column);
      } else {
        if (currentSlots.length > 0) closeMeasure({ line: lineNumber, column }, true);
        state = "finished";
        sawFinish = true;
      }
      return "finish";
    }

    if (state !== "chart") {
      addDiagnostic(
        "error",
        "COMMAND_OUTSIDE_CHART",
        `Command ##${trimmed}## appears outside the chart body.`,
        lineNumber,
        column,
      );
      return "continue";
    }

    const match = /^([A-Za-z-]+)\s*=\s*(.+)$/.exec(trimmed);
    const name = match?.[1] ?? trimmed;
    const value = match?.[2]?.trim();

    if (name === "c-bpm" || name === "c-speed") {
      const numeric = value === undefined ? Number.NaN : Number(value);
      const max = name === "c-bpm" ? 1000 : 10;
      if (!Number.isFinite(numeric) || numeric <= 0 || numeric > max) {
        addDiagnostic(
          "error",
          "INVALID_COMMAND_VALUE",
          `##${name}=...## requires a number greater than 0 and at most ${max}.`,
          lineNumber,
          column,
          name === "c-bpm" ? "Example: ##c-bpm=190##" : "Example: ##c-speed=1.5##",
        );
        return "continue";
      }
      pendingTimedEvents.push({
        type: name === "c-bpm" ? "bpm" : "speed",
        value: numeric,
        measureIndex: currentMeasureIndex,
        slotIndex: currentSlots.length,
        source: { line: lineNumber, column },
      });
      return "continue";
    }

    if (name === "c-beat") {
      const beatMatch = value ? /^(\d+)\s*\/\s*(\d+)$/.exec(value) : null;
      const numerator = beatMatch ? Number(beatMatch[1]) : Number.NaN;
      const denominator = beatMatch ? Number(beatMatch[2]) : Number.NaN;
      if (
        !Number.isInteger(numerator) ||
        numerator < 1 ||
        numerator > 32 ||
        ![2, 4, 8, 16, 32].includes(denominator)
      ) {
        addDiagnostic(
          "error",
          "INVALID_COMMAND_VALUE",
          "##c-beat=...## requires a time signature such as 3/4 or 6/8.",
          lineNumber,
          column,
          "Example: ##c-beat=3/4##",
        );
        return "continue";
      }

      if (currentSlots.length === 0) {
        currentSignature = { numerator, denominator };
        pendingBeatEvents.push({
          numerator,
          denominator,
          measureIndex: currentMeasureIndex,
          source: { line: lineNumber, column },
        });
      } else {
        addDiagnostic(
          "error",
          "MID_MEASURE_BEAT_CHANGE",
          "##c-beat## is only allowed at a measure boundary.",
          lineNumber,
          column,
          "Move ##c-beat## before the first slot of the measure it should affect.",
        );
      }
      return "continue";
    }

    const near = suggestion(name, COMMAND_NAMES);
    addDiagnostic(
      "error",
      "UNKNOWN_COMMAND",
      `Unknown command: ##${trimmed}##`,
      lineNumber,
      column,
      near ? `Did you mean ##${near}${near.startsWith("c-") ? "=..." : ""}##?` : undefined,
    );
    return "continue";
  };

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const lineText = stripLineComment(lines[lineIndex]!, state === "metadata");
    const lineNumber = lineIndex + 1;
    const trimmed = lineText.trim();
    if (!trimmed) continue;

    if (state === "finished") {
      addDiagnostic(
        "error",
        "CONTENT_AFTER_FINISH",
        "Content appears after ##FINISH##.",
        lineNumber,
        lineText.search(/\S/) + 1,
      );
      continue;
    }

    if (state === "metadata") {
      const command = /^##(.+)##$/.exec(trimmed);
      if (command) {
        handleCommand(command[1]!, lineNumber, lineText.indexOf("#") + 1);
      } else {
        parseMetadataLine(lineText, lineNumber);
      }
      continue;
    }

    // Chart body: tokenize the whole line so measures may span lines and
    // several measures may share a line.
    let i = 0;
    while (i < lineText.length) {
      const char = lineText[i]!;
      const column = i + 1;
      if (/\s/.test(char)) {
        i++;
        continue;
      }
      if (char === ",") {
        closeMeasure({ line: lineNumber, column });
        i++;
        continue;
      }
      if (char === "#") {
        const end = lineText.indexOf("##", i + 2);
        if (!lineText.startsWith("##", i) || end < 0) {
          addDiagnostic(
            "error",
            "INVALID_COMMAND",
            "Control commands must be written as ##...##.",
            lineNumber,
            column,
            "Example: ##c-bpm=190##",
          );
          break;
        }
        const result = handleCommand(lineText.slice(i + 2, end), lineNumber, column);
        i = end + 2;
        if (result === "finish") {
          const rest = lineText.slice(i).trim();
          if (rest) {
            addDiagnostic(
              "error",
              "CONTENT_AFTER_FINISH",
              "Content appears after ##FINISH##.",
              lineNumber,
              i + 1,
            );
          }
          break;
        }
        continue;
      }
      if (char === "[") {
        const end = lineText.indexOf("]", i + 1);
        if (end < 0) {
          addDiagnostic(
            "error",
            "UNCLOSED_BRACKET",
            "Simultaneous-note bracket [ is not closed on this line.",
            lineNumber,
            column,
            "Example: [16] or [1s2]",
          );
          break;
        }
        const slot = parseBracketSlot(
          lineText.slice(i + 1, end),
          lineNumber,
          column,
          lineText.slice(i, end + 1),
        );
        if (slot) addSlot(slot);
        i = end + 1;
        continue;
      }
      if (char === "0") {
        addSlot({ elements: [], line: lineNumber, column, raw: "0" });
        i++;
        continue;
      }
      if (/^[1-6]$/.test(char) || wideNoteRange(char)) {
        const range = symbolRange(char, lineNumber, column)!;
        addSlot({
          elements: [{ kind: "tap", ...range, symbol: char, line: lineNumber, column }],
          line: lineNumber,
          column,
          raw: char,
        });
        i++;
        continue;
      }
      if (char === "s" || char === "e" || char === "d") {
        addDiagnostic(
          "error",
          "SPECIAL_NOTE_OUTSIDE_BRACKET",
          `Special-note suffix ${char} must be inside [] with its lane symbol.`,
          lineNumber,
          column,
          char === "d" ? "Example: [1d]" : `Example: [1${char}]`,
        );
        i++;
        continue;
      }
      addDiagnostic(
        "error",
        "UNKNOWN_CHART_SYMBOL",
        `Unknown chart symbol: ${char}`,
        lineNumber,
        column,
        "Use 0-6, A-O, [..], commas, ##...## commands, or // comments.",
      );
      i++;
    }
  }

  if (!sawStart) {
    addDiagnostic("error", "MISSING_START", "Missing ##START##.", 1, 1);
  }
  if (sawStart && !sawFinish) {
    addDiagnostic(
      "error",
      "MISSING_FINISH",
      "Missing ##FINISH##.",
      Math.max(1, lines.length),
      1,
      "Add ##FINISH## after the final measure.",
    );
  }
  if (sawStart && measures.length === 0) {
    addDiagnostic("error", "EMPTY_CHART", "Chart contains no measures.", 1, 1);
  }
  for (const hold of [...activeHolds.values()].flat()) {
    addDiagnostic(
      "error",
      "UNCLOSED_HOLD",
      `Hold ${hold.source.symbol} is never closed.`,
      hold.source.line,
      hold.source.column,
      "Add the same lane or wide-note symbol with e at the hold end.",
    );
  }

  // Metadata validation. Fallback values let us continue collecting chart
  // diagnostics even when metadata is invalid; the chart is still rejected.
  const metadataValue = (key: string) => rawMetadata.get(key);
  const required = ["title", "bpm", "song", "diff", "level"];
  for (const key of required) {
    if (!rawMetadata.has(key)) {
      addDiagnostic("error", "MISSING_METADATA", `Missing required metadata: ${key}`, 1, 1);
    }
  }
  if (!rawMetadata.has("off")) {
    addDiagnostic("warning", "MISSING_OFFSET", "off is missing; using 0.000.", 1, 1);
  }
  if (!rawMetadata.has("h-key")) {
    addDiagnostic("warning", "MISSING_KEY_COUNT", "h-key is missing; using 6.", 1, 1);
  }

  const titleEntry = metadataValue("title");
  const subtitleEntry = metadataValue("s-title");
  const title = titleEntry ? parseQuoted(titleEntry.value) : "";
  const subtitle = subtitleEntry ? parseQuoted(subtitleEntry.value) : undefined;
  if (titleEntry && (title === null || title.trim() === "")) {
    addDiagnostic("error", "INVALID_TITLE", "title must be a non-empty string.", titleEntry.line, titleEntry.column);
  }
  if (subtitleEntry && subtitle === null) {
    addDiagnostic("error", "INVALID_SUBTITLE", "s-title has an unterminated quoted string.", subtitleEntry.line, subtitleEntry.column);
  }

  const artistEntry = metadataValue("artist");
  const artist = artistEntry ? parseQuoted(artistEntry.value) : undefined;
  if (artistEntry && (artist === null || artist.trim() === "")) {
    addDiagnostic("error", "INVALID_ARTIST", "artist must be a non-empty string.", artistEntry.line, artistEntry.column);
  }

  const charterEntry = metadataValue("charter");
  const charter = charterEntry ? parseQuoted(charterEntry.value) : undefined;
  if (charterEntry && (charter === null || charter.trim() === "")) {
    addDiagnostic("error", "INVALID_CHARTER", "charter must be a non-empty string.", charterEntry.line, charterEntry.column);
  }

  const jacketEntry = metadataValue("jacket");
  const jacket = jacketEntry ? parseQuoted(jacketEntry.value) : undefined;
  if (
    jacketEntry &&
    (jacket === null ||
      !isSafeRelativePath(jacket) ||
      !/\.(png|jpe?g|webp|gif|avif)$/i.test(jacket))
  ) {
    addDiagnostic(
      "error",
      "INVALID_JACKET_PATH",
      "jacket must be a relative image filename without .. or a URL.",
      jacketEntry.line,
      jacketEntry.column,
      "Example: jacket=jacket.png",
    );
  }

  const previewEntry = metadataValue("preview");
  const previewParts = previewEntry
    ? previewEntry.value.split(",").map((part) => Number(part.trim()))
    : [];
  const previewStartSec = previewEntry ? previewParts[0]! : 0;
  const previewLengthSec = previewParts.length === 2 ? previewParts[1] : undefined;
  if (
    previewEntry &&
    (previewParts.length < 1 ||
      previewParts.length > 2 ||
      previewParts.some((part) => !Number.isFinite(part)) ||
      previewStartSec < 0 ||
      previewStartSec > 3600 ||
      (previewLengthSec !== undefined &&
        (previewLengthSec <= 0 || previewLengthSec > 300)))
  ) {
    addDiagnostic(
      "error",
      "INVALID_PREVIEW",
      "preview must be start seconds, optionally followed by ,length seconds.",
      previewEntry.line,
      previewEntry.column,
      "Examples: preview=42.500 or preview=42.500,15.000",
    );
  }

  const bpmEntry = metadataValue("bpm");
  const bpm = bpmEntry ? Number(bpmEntry.value) : Number.NaN;
  if (bpmEntry && (!Number.isFinite(bpm) || bpm <= 0 || bpm > 1000)) {
    addDiagnostic("error", "INVALID_BPM", "bpm must be a number greater than 0 and at most 1000.", bpmEntry.line, bpmEntry.column);
  }

  const songEntry = metadataValue("song");
  const song = songEntry ? parseQuoted(songEntry.value) : "";
  if (songEntry && (song === null || !isSafeRelativePath(song))) {
    addDiagnostic(
      "error",
      "INVALID_SONG_PATH",
      "song must be a relative audio filename without .. or a URL.",
      songEntry.line,
      songEntry.column,
      "Example: song=sample.ogg",
    );
  } else if (song && !/\.ogg$/i.test(song)) {
    addDiagnostic(
      "warning",
      "NON_OGG_SONG",
      "Draft 1.0 specifies .ogg as the basic audio format.",
      songEntry!.line,
      songEntry!.column,
    );
  }

  const offsetEntry = metadataValue("off");
  const offsetSec = offsetEntry ? Number(offsetEntry.value) : 0;
  if (offsetEntry && (!Number.isFinite(offsetSec) || Math.abs(offsetSec) > 60)) {
    addDiagnostic("error", "INVALID_OFFSET", "off must be a number of seconds between -60 and 60.", offsetEntry.line, offsetEntry.column);
  }

  const keyEntry = metadataValue("h-key");
  const keyCount = keyEntry ? Number(keyEntry.value) : 6;
  if (keyEntry && keyCount !== 6) {
    addDiagnostic(
      "error",
      "UNSUPPORTED_KEY_COUNT",
      "AXIØN Draft 1.0 supports exactly h-key=6.",
      keyEntry.line,
      keyEntry.column,
    );
  }

  const diffEntry = metadataValue("diff");
  const difficulty = diffEntry ? parseQuoted(diffEntry.value) : null;
  if (diffEntry && !(DIFFICULTIES as readonly string[]).includes(difficulty ?? "")) {
    const near = difficulty ? suggestion(difficulty, DIFFICULTIES) : undefined;
    addDiagnostic(
      "error",
      "INVALID_DIFFICULTY",
      `diff must be one of: ${DIFFICULTIES.join(", ")}.`,
      diffEntry.line,
      diffEntry.column,
      near ? `Did you mean ${near}?` : "Draft 1.0 spellings eazy and expart are intentional.",
    );
  }

  const levelEntry = metadataValue("level");
  const level = levelEntry ? Number(levelEntry.value) : Number.NaN;
  if (levelEntry && (!Number.isInteger(level) || level < 1 || level > 30)) {
    addDiagnostic("error", "INVALID_LEVEL", "level must be an integer from 1 to 30.", levelEntry.line, levelEntry.column);
  }

  const durationBeats = currentBeat;
  for (const event of pendingTimedEvents) {
    if (event.beat === undefined) {
      event.beat = durationBeats;
      addDiagnostic(
        "warning",
        "COMMAND_AFTER_FINAL_MEASURE",
        `##c-${event.type}## after the final measure has no following notes to affect.`,
        event.source.line,
        event.source.column,
      );
    }
  }
  for (const event of pendingBeatEvents) {
    if (event.beat === undefined) {
      event.beat = durationBeats;
      addDiagnostic(
        "warning",
        "COMMAND_AFTER_FINAL_MEASURE",
        "##c-beat## after the final measure has no following measure to affect.",
        event.source.line,
        event.source.column,
      );
    }
  }

  const initialBpm = Number.isFinite(bpm) && bpm > 0 ? bpm : 120;
  const timeline = createTimeline(
    initialBpm,
    pendingTimedEvents
      .filter((event) => event.type === "bpm")
      .map((event) => ({ beat: event.beat!, bpm: event.value })),
    pendingTimedEvents
      .filter((event) => event.type === "speed")
      .map((event) => ({ beat: event.beat!, speed: event.value })),
  );

  const events: AxonControlEvent[] = [
    ...pendingTimedEvents.map((event): AxonControlEvent =>
      event.type === "bpm"
        ? {
            type: "bpm",
            beat: event.beat!,
            timeSec: beatToTimeSec(timeline, event.beat!),
            bpm: event.value,
            measureIndex: event.measureIndex,
            source: event.source,
          }
        : {
            type: "speed",
            beat: event.beat!,
            timeSec: beatToTimeSec(timeline, event.beat!),
            speed: event.value,
            measureIndex: event.measureIndex,
            source: event.source,
          },
    ),
    ...pendingBeatEvents.map(
      (event): AxonControlEvent => ({
        type: "beat",
        beat: event.beat!,
        timeSec: beatToTimeSec(timeline, event.beat!),
        numerator: event.numerator,
        denominator: event.denominator,
        measureIndex: event.measureIndex,
        source: event.source,
      }),
    ),
  ].sort(
    (a, b) =>
      a.beat - b.beat || a.source.line - b.source.line || a.source.column - b.source.column,
  );

  for (const measure of measures) {
    measure.startTimeSec = beatToTimeSec(timeline, measure.startBeat);
    measure.endTimeSec = beatToTimeSec(timeline, measure.endBeat);
  }

  const safeOffset = Number.isFinite(offsetSec) ? offsetSec : 0;
  notes.sort(
    (a, b) =>
      a.beat - b.beat ||
      a.laneStart - b.laneStart ||
      a.laneEnd - b.laneEnd ||
      a.kind.localeCompare(b.kind),
  );
  notes.forEach((note, index) => {
    note.id = `n${String(index + 1).padStart(4, "0")}`;
    note.timeSec = beatToTimeSec(timeline, note.beat);
    note.audioTimeSec = note.timeSec + safeOffset;
    if (note.endBeat !== undefined) {
      note.endTimeSec = beatToTimeSec(timeline, note.endBeat);
      note.endAudioTimeSec = note.endTimeSec + safeOffset;
    }
  });

  diagnostics.sort(
    (a, b) => a.line - b.line || a.column - b.column || a.severity.localeCompare(b.severity),
  );

  if (diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
    return { ok: false, chart: null, diagnostics };
  }

  const metadata: AxonMetadata = {
    title: title ?? "",
    subtitle: subtitle ?? undefined,
    artist: artist ?? undefined,
    charter: charter ?? undefined,
    jacket: jacket ?? undefined,
    previewStartSec,
    previewLengthSec,
    bpm,
    song: song ?? "",
    offsetSec,
    keyCount: 6,
    difficulty: difficulty as AxonDifficulty,
    level,
    raw: Object.fromEntries([...rawMetadata.entries()].map(([key, entry]) => [key, entry.value])),
  };

  const chart: ParsedAxonChart = {
    metadata,
    notes,
    measures,
    events,
    timeline,
    durationBeats,
    durationSec: beatToTimeSec(timeline, durationBeats),
    diagnostics: diagnostics.filter((diagnostic) => diagnostic.severity === "warning"),
  };

  return { ok: true, chart, diagnostics };
}

interface AxonChartSection {
  headerLineIndexes: number[];
  startLineIndex: number;
  endLineIndex: number;
}

function metadataKeyAndValue(line: string): { key: string; value: string } | null {
  const match = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*?)\s*$/.exec(line);
  return match ? { key: match[1]!, value: match[2]! } : null;
}

/**
 * Parse a complete .axon file, which may contain several difficulties.
 *
 * Common metadata is written once at the top. Each difficulty then repeats
 * diff/level followed by ##START## ... ##FINISH##:
 *
 * title="Sample"
 * bpm=180
 * song=sample.ogg
 * off=0.000
 * h-key=6
 *
 * diff=eazy
 * level=5
 * ##START##
 * 1000,
 * ##FINISH##
 *
 * diff=hard
 * level=18
 * ##START##
 * 123456,
 * ##FINISH##
 */
export function parseAxonFile(
  source: string,
  options: AxonParseOptions = {},
): AxonFileParseResult {
  if (typeof source !== "string") throw new TypeError("AXON source must be a string");

  const lines = source.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/);
  const diagnostics: AxonDiagnostic[] = [];
  const addDiagnostic = (
    code: string,
    message: string,
    line: number,
    column = 1,
    hint?: string,
  ) => {
    diagnostics.push({
      severity: "error",
      code,
      message,
      fileName: options.fileName,
      line,
      column,
      sourceLine: lines[line - 1],
      hint,
    });
  };

  const headerLineIndexes: number[] = [];
  const sections: AxonChartSection[] = [];
  let commonLineIndexes: number[] = [];
  let pendingHeaderLineIndexes: number[] = [];
  let currentSection: AxonChartSection | null = null;
  let state: "header" | "chart" | "between" = "header";

  for (let i = 0; i < lines.length; i++) {
    const stripped = stripLineComment(lines[i]!, state !== "chart");
    const trimmed = stripped.trim();

    if (state === "header") {
      if (trimmed === "##START##") {
        commonLineIndexes = headerLineIndexes.filter((lineIndex) => {
          const key = metadataKeyAndValue(stripLineComment(lines[lineIndex]!, true))?.key;
          return key !== "diff" && key !== "level";
        });
        const firstHeaderLineIndexes = headerLineIndexes.filter((lineIndex) => {
          const key = metadataKeyAndValue(stripLineComment(lines[lineIndex]!, true))?.key;
          return key === "diff" || key === "level";
        });
        currentSection = {
          headerLineIndexes: firstHeaderLineIndexes,
          startLineIndex: i,
          endLineIndex: i,
        };
        state = "chart";
      } else if (trimmed) {
        headerLineIndexes.push(i);
      }
      continue;
    }

    if (state === "chart") {
      if (stripped.includes("##FINISH##") && currentSection) {
        currentSection.endLineIndex = i;
        sections.push(currentSection);
        currentSection = null;
        pendingHeaderLineIndexes = [];
        state = "between";
      }
      continue;
    }

    // Between difficulty sections, diff/level are required and charter may
    // override the common charter for that difficulty.
    if (!trimmed) continue;
    if (trimmed === "##START##") {
      currentSection = {
        headerLineIndexes: pendingHeaderLineIndexes,
        startLineIndex: i,
        endLineIndex: i,
      };
      pendingHeaderLineIndexes = [];
      state = "chart";
      continue;
    }
    const metadata = metadataKeyAndValue(stripped);
    if (
      metadata?.key === "diff" ||
      metadata?.key === "level" ||
      metadata?.key === "charter"
    ) {
      pendingHeaderLineIndexes.push(i);
    } else {
      addDiagnostic(
        "COMMON_METADATA_AFTER_FIRST_CHART",
        "Only diff, level, and charter may be repeated between difficulty sections.",
        i + 1,
        stripped.search(/\S/) + 1,
        "Write common metadata such as title, bpm, song, and off once at the top of the file.",
      );
    }
  }

  if (state === "chart" && currentSection) {
    currentSection.endLineIndex = lines.length - 1;
    sections.push(currentSection);
  }
  if (state === "between" && pendingHeaderLineIndexes.length > 0) {
    addDiagnostic(
      "INCOMPLETE_CHART_SECTION",
      "diff/level section has no following ##START## chart.",
      pendingHeaderLineIndexes[0]! + 1,
      1,
      "Add ##START##, chart data, and ##FINISH## after diff and level.",
    );
  }

  if (sections.length === 0) {
    const single = parseSingleAxonChart(source, options);
    return { ok: false, file: null, diagnostics: single.diagnostics };
  }

  const seenDifficulties = new Map<string, number>();
  for (const section of sections) {
    const header = section.headerLineIndexes.map((lineIndex) => ({
      lineIndex,
      metadata: metadataKeyAndValue(stripLineComment(lines[lineIndex]!, true)),
    }));
    const diffEntry = header.find((entry) => entry.metadata?.key === "diff");
    const levelEntry = header.find((entry) => entry.metadata?.key === "level");
    if (!diffEntry || !levelEntry) {
      addDiagnostic(
        "MISSING_DIFFICULTY_METADATA",
        "Each difficulty section requires both diff and level before ##START##.",
        section.startLineIndex + 1,
        1,
        "Example: diff=hard and level=18 on the lines before ##START##.",
      );
    }
    const difficulty = diffEntry?.metadata ? parseQuoted(diffEntry.metadata.value) : null;
    if (difficulty && (DIFFICULTIES as readonly string[]).includes(difficulty)) {
      const previousLine = seenDifficulties.get(difficulty);
      if (previousLine !== undefined) {
        addDiagnostic(
          "DUPLICATE_DIFFICULTY",
          `Difficulty ${difficulty} appears more than once in this file.`,
          diffEntry!.lineIndex + 1,
          1,
          `The first ${difficulty} section starts at line ${previousLine}.`,
        );
      } else {
        seenDifficulties.set(difficulty, section.startLineIndex + 1);
      }
    }
  }

  const charts: ParsedAxonChart[] = [];
  for (const section of sections) {
    // Rebuild a single-chart source at the original line positions so all
    // diagnostics keep their original line numbers.
    const rebuilt = Array.from({ length: lines.length }, () => "");
    const sectionOverridesCharter = section.headerLineIndexes.some(
      (lineIndex) =>
        metadataKeyAndValue(stripLineComment(lines[lineIndex]!, true))?.key === "charter",
    );
    for (const lineIndex of commonLineIndexes) {
      const key = metadataKeyAndValue(stripLineComment(lines[lineIndex]!, true))?.key;
      if (sectionOverridesCharter && key === "charter") continue;
      rebuilt[lineIndex] = lines[lineIndex]!;
    }
    for (const lineIndex of section.headerLineIndexes) rebuilt[lineIndex] = lines[lineIndex]!;
    for (let i = section.startLineIndex; i <= section.endLineIndex; i++) {
      rebuilt[i] = lines[i]!;
    }

    const result = parseSingleAxonChart(rebuilt.join("\n"), options);
    for (const diagnostic of result.diagnostics) {
      // Replaced by the section-aware diagnostic above.
      if (
        diagnostic.code === "MISSING_METADATA" &&
        (diagnostic.message.endsWith(": diff") || diagnostic.message.endsWith(": level"))
      ) {
        continue;
      }
      diagnostics.push(diagnostic);
    }
    if (result.chart) charts.push(result.chart);
  }

  const dedupedDiagnostics = [
    ...new Map(
      diagnostics.map((diagnostic) => [
        [
          diagnostic.severity,
          diagnostic.code,
          diagnostic.line,
          diagnostic.column,
          diagnostic.message,
        ].join("\u0000"),
        diagnostic,
      ]),
    ).values(),
  ].sort((a, b) => a.line - b.line || a.column - b.column);

  if (
    dedupedDiagnostics.some((diagnostic) => diagnostic.severity === "error") ||
    charts.length !== sections.length
  ) {
    return { ok: false, file: null, diagnostics: dedupedDiagnostics };
  }

  const { difficulty: _difficulty, level: _level, ...metadata } = charts[0]!.metadata;
  const file: ParsedAxonFile = {
    metadata,
    charts,
    diagnostics: dedupedDiagnostics.filter(
      (diagnostic) => diagnostic.severity === "warning",
    ),
  };
  return { ok: true, file, diagnostics: dedupedDiagnostics };
}

/**
 * Parse one chart. Single-difficulty files work as before. For a
 * multi-difficulty file, pass options.difficulty or use parseAxonFile().
 */
export function parseAxon(source: string, options: AxonParseOptions = {}): AxonParseResult {
  const result = parseAxonFile(source, options);
  if (!result.ok || !result.file) {
    return { ok: false, chart: null, diagnostics: result.diagnostics };
  }

  if (options.difficulty) {
    const chart = result.file.charts.find(
      (candidate) => candidate.metadata.difficulty === options.difficulty,
    );
    if (chart) return { ok: true, chart, diagnostics: result.diagnostics };
    return {
      ok: false,
      chart: null,
      diagnostics: [
        ...result.diagnostics,
        {
          severity: "error",
          code: "DIFFICULTY_NOT_FOUND",
          message: `Difficulty ${options.difficulty} is not in this file.`,
          fileName: options.fileName,
          line: 1,
          column: 1,
          hint: `Available difficulties: ${result.file.charts
            .map((candidate) => candidate.metadata.difficulty)
            .join(", ")}`,
        },
      ],
    };
  }

  if (result.file.charts.length === 1) {
    return { ok: true, chart: result.file.charts[0]!, diagnostics: result.diagnostics };
  }

  return {
    ok: false,
    chart: null,
    diagnostics: [
      ...result.diagnostics,
      {
        severity: "error",
        code: "MULTIPLE_DIFFICULTIES",
        message: "This .axon file contains multiple difficulties.",
        fileName: options.fileName,
        line: 1,
        column: 1,
        hint: "Use parseAxonFile(), or pass options.difficulty to parseAxon().",
      },
    ],
  };
}

export function formatAxonDiagnostics(
  diagnostics: readonly AxonDiagnostic[],
  fallbackFileName = "chart.axon",
): string {
  return diagnostics
    .map((diagnostic) => {
      const lines = [
        diagnostic.severity === "error" ? "AXON PARSER ERROR" : "AXON PARSER WARNING",
        "",
        `File: ${diagnostic.fileName ?? fallbackFileName}`,
        `Line: ${diagnostic.line}, Column: ${diagnostic.column}`,
        "",
        `Error: ${diagnostic.code}`,
        "",
        diagnostic.message,
      ];
      if (diagnostic.sourceLine !== undefined) {
        lines.push("", diagnostic.sourceLine, `${" ".repeat(Math.max(0, diagnostic.column - 1))}^`);
      }
      if (diagnostic.hint) lines.push("", "Hint:", diagnostic.hint);
      return lines.join("\n");
    })
    .join("\n\n");
}
