// src/timeline.ts
function lastAtOrBefore(items, predicate) {
  let result = items[0];
  for (const item of items) {
    if (!predicate(item))
      break;
    result = item;
  }
  return result;
}
function createTimeline(initialBpm, bpmChanges, speedChanges) {
  const bpmByBeat = new Map;
  bpmByBeat.set(0, initialBpm);
  for (const change of [...bpmChanges].sort((a, b) => a.beat - b.beat)) {
    bpmByBeat.set(change.beat, change.bpm);
  }
  const bpmSegments = [];
  let previous;
  for (const [startBeat, bpm] of [...bpmByBeat.entries()].sort((a, b) => a[0] - b[0])) {
    const startTimeSec = previous ? previous.startTimeSec + (startBeat - previous.startBeat) * 60 / previous.bpm : 0;
    const segment = { startBeat, startTimeSec, bpm };
    bpmSegments.push(segment);
    previous = segment;
  }
  const provisionalTimeline = { bpmSegments, speedSegments: [] };
  const speedByBeat = new Map;
  speedByBeat.set(0, 1);
  for (const change of [...speedChanges].sort((a, b) => a.beat - b.beat)) {
    speedByBeat.set(change.beat, change.speed);
  }
  const speedSegments = [];
  let previousSpeed;
  for (const [startBeat, speed] of [...speedByBeat.entries()].sort((a, b) => a[0] - b[0])) {
    const startTimeSec = beatToTimeSec(provisionalTimeline, startBeat);
    const startScroll = previousSpeed ? previousSpeed.startScroll + (startTimeSec - previousSpeed.startTimeSec) * previousSpeed.speed : 0;
    const segment = { startBeat, startTimeSec, speed, startScroll };
    speedSegments.push(segment);
    previousSpeed = segment;
  }
  return { bpmSegments, speedSegments };
}
function beatToTimeSec(timeline, beat) {
  const segment = lastAtOrBefore(timeline.bpmSegments, (item) => item.startBeat <= beat);
  return segment.startTimeSec + (beat - segment.startBeat) * 60 / segment.bpm;
}
function timeSecToBeat(timeline, timeSec) {
  const segment = lastAtOrBefore(timeline.bpmSegments, (item) => item.startTimeSec <= timeSec);
  return segment.startBeat + (timeSec - segment.startTimeSec) * segment.bpm / 60;
}
function bpmAtBeat(timeline, beat) {
  return lastAtOrBefore(timeline.bpmSegments, (item) => item.startBeat <= beat).bpm;
}
function speedAtTimeSec(timeline, timeSec) {
  return lastAtOrBefore(timeline.speedSegments, (item) => item.startTimeSec <= timeSec).speed;
}
function scrollPositionAtTimeSec(timeline, timeSec) {
  const segment = lastAtOrBefore(timeline.speedSegments, (item) => item.startTimeSec <= timeSec);
  return segment.startScroll + (timeSec - segment.startTimeSec) * segment.speed;
}
function scrollPositionAtBeat(timeline, beat) {
  return scrollPositionAtTimeSec(timeline, beatToTimeSec(timeline, beat));
}
function noteScrollDistance(chart, note, currentChartTimeSec) {
  return scrollPositionAtTimeSec(chart.timeline, note.timeSec) - scrollPositionAtTimeSec(chart.timeline, currentChartTimeSec);
}
function getVisibleNotes(chart, currentChartTimeSec, lookAheadSec, lookBehindSec = 0.25) {
  const from = currentChartTimeSec - lookBehindSec;
  const to = currentChartTimeSec + lookAheadSec;
  return chart.notes.filter((note) => {
    const end = note.endTimeSec ?? note.timeSec;
    return end >= from && note.timeSec <= to;
  });
}

// src/parser.ts
var DIFFICULTIES = [
  "eazy",
  "normal",
  "hard",
  "expart",
  "chaos"
];
var METADATA_KEYS = [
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
  "level"
];
var COMMAND_NAMES = ["START", "FINISH", "c-bpm", "c-speed", "c-beat"];
function wideNoteRange(symbol) {
  if (!/^[A-O]$/.test(symbol))
    return null;
  const index = symbol.charCodeAt(0) - 65;
  if (index <= 4)
    return { laneStart: index, laneEnd: index + 1 };
  if (index <= 8)
    return { laneStart: index - 5, laneEnd: index - 3 };
  if (index <= 11)
    return { laneStart: index - 9, laneEnd: index - 6 };
  if (index <= 13)
    return { laneStart: index - 12, laneEnd: index - 8 };
  return { laneStart: 0, laneEnd: 5 };
}
function levenshtein(a, b) {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1;j <= b.length; j++)
    rows[0][j] = j;
  for (let i = 1;i <= a.length; i++) {
    for (let j = 1;j <= b.length; j++) {
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return rows[a.length][b.length];
}
function suggestion(value, candidates) {
  let best;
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
function overlaps(a, b) {
  return a.laneStart <= b.laneEnd && b.laneStart <= a.laneEnd;
}
function parseQuoted(value) {
  if (!value.startsWith('"'))
    return value;
  if (value.length < 2 || !value.endsWith('"'))
    return null;
  return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}
function isSafeRelativePath(path) {
  if (!path || path.includes("://") || path.startsWith("/") || path.startsWith("\\"))
    return false;
  return !path.split(/[\\/]/).some((part) => part === ".." || part === "");
}
function stripLineComment(line, respectQuotes) {
  let inQuote = false;
  for (let i = 0;i < line.length - 1; i++) {
    const char = line[i];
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
function parseSingleAxonChart(source, options = {}) {
  if (typeof source !== "string")
    throw new TypeError("AXON source must be a string");
  const fileName = options.fileName;
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
  const maxSlots = options.maxSlots ?? 200000;
  const diagnostics = [];
  const lines = source.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/);
  const addDiagnostic = (severity, code, message, line, column = 1, hint) => {
    diagnostics.push({
      severity,
      code,
      message,
      fileName,
      line,
      column,
      sourceLine: lines[line - 1],
      hint
    });
  };
  if (new TextEncoder().encode(source).byteLength > maxBytes) {
    addDiagnostic("error", "FILE_TOO_LARGE", `Chart file exceeds the ${maxBytes}-byte safety limit.`, 1, 1, "Split the chart or raise maxBytes explicitly in the loader.");
    return { ok: false, chart: null, diagnostics };
  }
  const rawMetadata = new Map;
  const notes = [];
  const measures = [];
  const pendingTimedEvents = [];
  const pendingBeatEvents = [];
  const activeHolds = new Map;
  let state = "metadata";
  let sawStart = false;
  let sawFinish = false;
  let currentSlots = [];
  let currentMeasureIndex = 0;
  let currentBeat = 0;
  let totalSlots = 0;
  let slotLimitReported = false;
  let currentSignature = { numerator: 4, denominator: 4 };
  const parseMetadataLine = (lineText, lineNumber) => {
    const match = /^(\s*)([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*?)\s*$/.exec(lineText);
    if (!match) {
      addDiagnostic("error", "INVALID_METADATA", "Expected metadata in key=value form before ##START##.", lineNumber, 1, 'Example: title="Sample"');
      return;
    }
    const key = match[2];
    const value = match[3];
    const column = match[1].length + 1;
    if (!METADATA_KEYS.includes(key)) {
      const near = suggestion(key, METADATA_KEYS);
      addDiagnostic("error", "UNKNOWN_METADATA", `Unknown metadata key: ${key}`, lineNumber, column, near ? `Did you mean ${near}?` : `Known keys: ${METADATA_KEYS.join(", ")}`);
      return;
    }
    if (rawMetadata.has(key)) {
      addDiagnostic("error", "DUPLICATE_METADATA", `Duplicate metadata key: ${key}`, lineNumber, column);
      return;
    }
    rawMetadata.set(key, { value, line: lineNumber, column });
  };
  const symbolRange = (symbol, lineNumber, column) => {
    if (/^[1-6]$/.test(symbol)) {
      const lane = Number(symbol) - 1;
      return { laneStart: lane, laneEnd: lane };
    }
    const wide = wideNoteRange(symbol);
    if (wide)
      return wide;
    addDiagnostic("error", "UNKNOWN_NOTE_SYMBOL", `Unknown note symbol: ${symbol}`, lineNumber, column, "Use 0-6 for empty/single-lane slots or A-O for wide notes.");
    return null;
  };
  const parseBracketSlot = (content, lineNumber, column, raw) => {
    if (content.length === 0) {
      addDiagnostic("error", "EMPTY_BRACKET", "Empty [] is not a valid time slot.", lineNumber, column, "Use 0 for an empty slot.");
      return null;
    }
    if (content === "0")
      return { elements: [], line: lineNumber, column, raw };
    const elements = [];
    let i = 0;
    while (i < content.length) {
      const symbol = content[i];
      const elementColumn = column + 1 + i;
      if (symbol === "0") {
        addDiagnostic("error", "ZERO_IN_SIMULTANEOUS_GROUP", "0 cannot be combined with notes inside [].", lineNumber, elementColumn, "Remove 0; the bracket already represents one time slot.");
        i++;
        continue;
      }
      const range = symbolRange(symbol, lineNumber, elementColumn);
      if (!range) {
        i++;
        continue;
      }
      i++;
      let kind = "tap";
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
        column: elementColumn
      });
    }
    return { elements, line: lineNumber, column, raw };
  };
  const addSlot = (slot) => {
    totalSlots++;
    if (totalSlots > maxSlots && !slotLimitReported) {
      slotLimitReported = true;
      addDiagnostic("error", "TOO_MANY_SLOTS", `Chart exceeds the ${maxSlots}-slot safety limit.`, slot.line, slot.column);
    }
    currentSlots.push(slot);
  };
  const closeMeasure = (commaPosition, implicit = false) => {
    const slotCount = currentSlots.length;
    const durationBeats = currentSignature.numerator * 4 / currentSignature.denominator;
    const startBeat = currentBeat;
    const endBeat = startBeat + durationBeats;
    const measureSource = currentSlots[0] ? { line: currentSlots[0].line, column: currentSlots[0].column } : commaPosition;
    if (implicit) {
      addDiagnostic("error", "MISSING_MEASURE_COMMA", "Final measure must end with a comma before ##FINISH##.", commaPosition.line, commaPosition.column, "Add , at the end of the final measure.");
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
      source: measureSource
    });
    currentSlots.forEach((slot, slotIndex) => {
      const beat = startBeat + durationBeats * slotIndex / slotCount;
      const groupId = slot.elements.length > 1 ? `m${currentMeasureIndex}s${slotIndex}` : undefined;
      const ends = slot.elements.filter((element) => element.kind === "holdEnd");
      const startsAndTaps = slot.elements.filter((element) => element.kind !== "holdEnd");
      for (let i = 0;i < slot.elements.length; i++) {
        for (let j = i + 1;j < slot.elements.length; j++) {
          const a = slot.elements[i];
          const b = slot.elements[j];
          const endPlusNewNote = a.kind === "holdEnd" !== (b.kind === "holdEnd");
          if (overlaps(a, b) && !endPlusNewNote) {
            addDiagnostic("error", "OVERLAPPING_NOTES", `Notes ${a.symbol} and ${b.symbol} overlap in the same time slot.`, b.line, b.column, "A lane can contain only one tap, flick, or hold start at one timing.");
          }
        }
      }
      for (const element of ends) {
        const key = `${element.laneStart}-${element.laneEnd}`;
        const hold = activeHolds.get(key)?.[0];
        if (!hold) {
          addDiagnostic("error", "HOLD_END_WITHOUT_START", `Hold end ${element.symbol} has no matching hold start.`, element.line, element.column, "Start the hold earlier with the same lane or wide-note symbol plus s.");
          continue;
        }
        if (beat <= hold.beat) {
          addDiagnostic("error", "HOLD_END_NOT_AFTER_START", `Hold ${element.symbol} ends at or before its start.`, element.line, element.column);
        }
        hold.endBeat = beat;
        hold.endMeasureIndex = currentMeasureIndex;
        hold.endSlotIndex = slotIndex;
        hold.endSlotsInMeasure = slotCount;
        hold.endSimultaneousGroupId = groupId;
        hold.endSource = { line: element.line, column: element.column, symbol: element.symbol };
        const queue = activeHolds.get(key);
        queue.shift();
        if (queue.length === 0)
          activeHolds.delete(key);
      }
      for (const element of startsAndTaps) {
        const note = {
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
          source: { line: element.line, column: element.column, symbol: element.symbol }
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
        event.beat = slotCount === 0 ? startBeat : startBeat + durationBeats * event.slotIndex / slotCount;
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
  const handleCommand = (content, lineNumber, column) => {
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
        if (currentSlots.length > 0)
          closeMeasure({ line: lineNumber, column }, true);
        state = "finished";
        sawFinish = true;
      }
      return "finish";
    }
    if (state !== "chart") {
      addDiagnostic("error", "COMMAND_OUTSIDE_CHART", `Command ##${trimmed}## appears outside the chart body.`, lineNumber, column);
      return "continue";
    }
    const match = /^([A-Za-z-]+)\s*=\s*(.+)$/.exec(trimmed);
    const name = match?.[1] ?? trimmed;
    const value = match?.[2]?.trim();
    if (name === "c-bpm" || name === "c-speed") {
      const numeric = value === undefined ? Number.NaN : Number(value);
      const max = name === "c-bpm" ? 1000 : 10;
      if (!Number.isFinite(numeric) || numeric <= 0 || numeric > max) {
        addDiagnostic("error", "INVALID_COMMAND_VALUE", `##${name}=...## requires a number greater than 0 and at most ${max}.`, lineNumber, column, name === "c-bpm" ? "Example: ##c-bpm=190##" : "Example: ##c-speed=1.5##");
        return "continue";
      }
      pendingTimedEvents.push({
        type: name === "c-bpm" ? "bpm" : "speed",
        value: numeric,
        measureIndex: currentMeasureIndex,
        slotIndex: currentSlots.length,
        source: { line: lineNumber, column }
      });
      return "continue";
    }
    if (name === "c-beat") {
      const beatMatch = value ? /^(\d+)\s*\/\s*(\d+)$/.exec(value) : null;
      const numerator = beatMatch ? Number(beatMatch[1]) : Number.NaN;
      const denominator = beatMatch ? Number(beatMatch[2]) : Number.NaN;
      if (!Number.isInteger(numerator) || numerator < 1 || numerator > 32 || ![2, 4, 8, 16, 32].includes(denominator)) {
        addDiagnostic("error", "INVALID_COMMAND_VALUE", "##c-beat=...## requires a time signature such as 3/4 or 6/8.", lineNumber, column, "Example: ##c-beat=3/4##");
        return "continue";
      }
      if (currentSlots.length === 0) {
        currentSignature = { numerator, denominator };
        pendingBeatEvents.push({
          numerator,
          denominator,
          measureIndex: currentMeasureIndex,
          source: { line: lineNumber, column }
        });
      } else {
        addDiagnostic("error", "MID_MEASURE_BEAT_CHANGE", "##c-beat## is only allowed at a measure boundary.", lineNumber, column, "Move ##c-beat## before the first slot of the measure it should affect.");
      }
      return "continue";
    }
    const near = suggestion(name, COMMAND_NAMES);
    addDiagnostic("error", "UNKNOWN_COMMAND", `Unknown command: ##${trimmed}##`, lineNumber, column, near ? `Did you mean ##${near}${near.startsWith("c-") ? "=..." : ""}##?` : undefined);
    return "continue";
  };
  for (let lineIndex = 0;lineIndex < lines.length; lineIndex++) {
    const lineText = stripLineComment(lines[lineIndex], state === "metadata");
    const lineNumber = lineIndex + 1;
    const trimmed = lineText.trim();
    if (!trimmed)
      continue;
    if (state === "finished") {
      addDiagnostic("error", "CONTENT_AFTER_FINISH", "Content appears after ##FINISH##.", lineNumber, lineText.search(/\S/) + 1);
      continue;
    }
    if (state === "metadata") {
      const command = /^##(.+)##$/.exec(trimmed);
      if (command) {
        handleCommand(command[1], lineNumber, lineText.indexOf("#") + 1);
      } else {
        parseMetadataLine(lineText, lineNumber);
      }
      continue;
    }
    let i = 0;
    while (i < lineText.length) {
      const char = lineText[i];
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
          addDiagnostic("error", "INVALID_COMMAND", "Control commands must be written as ##...##.", lineNumber, column, "Example: ##c-bpm=190##");
          break;
        }
        const result = handleCommand(lineText.slice(i + 2, end), lineNumber, column);
        i = end + 2;
        if (result === "finish") {
          const rest = lineText.slice(i).trim();
          if (rest) {
            addDiagnostic("error", "CONTENT_AFTER_FINISH", "Content appears after ##FINISH##.", lineNumber, i + 1);
          }
          break;
        }
        continue;
      }
      if (char === "[") {
        const end = lineText.indexOf("]", i + 1);
        if (end < 0) {
          addDiagnostic("error", "UNCLOSED_BRACKET", "Simultaneous-note bracket [ is not closed on this line.", lineNumber, column, "Example: [16] or [1s2]");
          break;
        }
        const slot = parseBracketSlot(lineText.slice(i + 1, end), lineNumber, column, lineText.slice(i, end + 1));
        if (slot)
          addSlot(slot);
        i = end + 1;
        continue;
      }
      if (char === "0") {
        addSlot({ elements: [], line: lineNumber, column, raw: "0" });
        i++;
        continue;
      }
      if (/^[1-6]$/.test(char) || wideNoteRange(char)) {
        const range = symbolRange(char, lineNumber, column);
        addSlot({
          elements: [{ kind: "tap", ...range, symbol: char, line: lineNumber, column }],
          line: lineNumber,
          column,
          raw: char
        });
        i++;
        continue;
      }
      if (char === "s" || char === "e" || char === "d") {
        addDiagnostic("error", "SPECIAL_NOTE_OUTSIDE_BRACKET", `Special-note suffix ${char} must be inside [] with its lane symbol.`, lineNumber, column, char === "d" ? "Example: [1d]" : `Example: [1${char}]`);
        i++;
        continue;
      }
      addDiagnostic("error", "UNKNOWN_CHART_SYMBOL", `Unknown chart symbol: ${char}`, lineNumber, column, "Use 0-6, A-O, [..], commas, ##...## commands, or // comments.");
      i++;
    }
  }
  if (!sawStart) {
    addDiagnostic("error", "MISSING_START", "Missing ##START##.", 1, 1);
  }
  if (sawStart && !sawFinish) {
    addDiagnostic("error", "MISSING_FINISH", "Missing ##FINISH##.", Math.max(1, lines.length), 1, "Add ##FINISH## after the final measure.");
  }
  if (sawStart && measures.length === 0) {
    addDiagnostic("error", "EMPTY_CHART", "Chart contains no measures.", 1, 1);
  }
  for (const hold of [...activeHolds.values()].flat()) {
    addDiagnostic("error", "UNCLOSED_HOLD", `Hold ${hold.source.symbol} is never closed.`, hold.source.line, hold.source.column, "Add the same lane or wide-note symbol with e at the hold end.");
  }
  const metadataValue = (key) => rawMetadata.get(key);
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
  if (jacketEntry && (jacket === null || !isSafeRelativePath(jacket) || !/\.(png|jpe?g|webp|gif|avif)$/i.test(jacket))) {
    addDiagnostic("error", "INVALID_JACKET_PATH", "jacket must be a relative image filename without .. or a URL.", jacketEntry.line, jacketEntry.column, "Example: jacket=jacket.png");
  }
  const previewEntry = metadataValue("preview");
  const previewParts = previewEntry ? previewEntry.value.split(",").map((part) => Number(part.trim())) : [];
  const previewStartSec = previewEntry ? previewParts[0] : 0;
  const previewLengthSec = previewParts.length === 2 ? previewParts[1] : undefined;
  if (previewEntry && (previewParts.length < 1 || previewParts.length > 2 || previewParts.some((part) => !Number.isFinite(part)) || previewStartSec < 0 || previewStartSec > 3600 || previewLengthSec !== undefined && (previewLengthSec <= 0 || previewLengthSec > 300))) {
    addDiagnostic("error", "INVALID_PREVIEW", "preview must be start seconds, optionally followed by ,length seconds.", previewEntry.line, previewEntry.column, "Examples: preview=42.500 or preview=42.500,15.000");
  }
  const bpmEntry = metadataValue("bpm");
  const bpm = bpmEntry ? Number(bpmEntry.value) : Number.NaN;
  if (bpmEntry && (!Number.isFinite(bpm) || bpm <= 0 || bpm > 1000)) {
    addDiagnostic("error", "INVALID_BPM", "bpm must be a number greater than 0 and at most 1000.", bpmEntry.line, bpmEntry.column);
  }
  const songEntry = metadataValue("song");
  const song = songEntry ? parseQuoted(songEntry.value) : "";
  if (songEntry && (song === null || !isSafeRelativePath(song))) {
    addDiagnostic("error", "INVALID_SONG_PATH", "song must be a relative audio filename without .. or a URL.", songEntry.line, songEntry.column, "Example: song=sample.ogg");
  } else if (song && !/\.ogg$/i.test(song)) {
    addDiagnostic("warning", "NON_OGG_SONG", "Draft 1.0 specifies .ogg as the basic audio format.", songEntry.line, songEntry.column);
  }
  const offsetEntry = metadataValue("off");
  const offsetSec = offsetEntry ? Number(offsetEntry.value) : 0;
  if (offsetEntry && (!Number.isFinite(offsetSec) || Math.abs(offsetSec) > 60)) {
    addDiagnostic("error", "INVALID_OFFSET", "off must be a number of seconds between -60 and 60.", offsetEntry.line, offsetEntry.column);
  }
  const keyEntry = metadataValue("h-key");
  const keyCount = keyEntry ? Number(keyEntry.value) : 6;
  if (keyEntry && keyCount !== 6) {
    addDiagnostic("error", "UNSUPPORTED_KEY_COUNT", "AXIØN Draft 1.0 supports exactly h-key=6.", keyEntry.line, keyEntry.column);
  }
  const diffEntry = metadataValue("diff");
  const difficulty = diffEntry ? parseQuoted(diffEntry.value) : null;
  if (diffEntry && !DIFFICULTIES.includes(difficulty ?? "")) {
    const near = difficulty ? suggestion(difficulty, DIFFICULTIES) : undefined;
    addDiagnostic("error", "INVALID_DIFFICULTY", `diff must be one of: ${DIFFICULTIES.join(", ")}.`, diffEntry.line, diffEntry.column, near ? `Did you mean ${near}?` : "Draft 1.0 spellings eazy and expart are intentional.");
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
      addDiagnostic("warning", "COMMAND_AFTER_FINAL_MEASURE", `##c-${event.type}## after the final measure has no following notes to affect.`, event.source.line, event.source.column);
    }
  }
  for (const event of pendingBeatEvents) {
    if (event.beat === undefined) {
      event.beat = durationBeats;
      addDiagnostic("warning", "COMMAND_AFTER_FINAL_MEASURE", "##c-beat## after the final measure has no following measure to affect.", event.source.line, event.source.column);
    }
  }
  const initialBpm = Number.isFinite(bpm) && bpm > 0 ? bpm : 120;
  const timeline = createTimeline(initialBpm, pendingTimedEvents.filter((event) => event.type === "bpm").map((event) => ({ beat: event.beat, bpm: event.value })), pendingTimedEvents.filter((event) => event.type === "speed").map((event) => ({ beat: event.beat, speed: event.value })));
  const events = [
    ...pendingTimedEvents.map((event) => event.type === "bpm" ? {
      type: "bpm",
      beat: event.beat,
      timeSec: beatToTimeSec(timeline, event.beat),
      bpm: event.value,
      measureIndex: event.measureIndex,
      source: event.source
    } : {
      type: "speed",
      beat: event.beat,
      timeSec: beatToTimeSec(timeline, event.beat),
      speed: event.value,
      measureIndex: event.measureIndex,
      source: event.source
    }),
    ...pendingBeatEvents.map((event) => ({
      type: "beat",
      beat: event.beat,
      timeSec: beatToTimeSec(timeline, event.beat),
      numerator: event.numerator,
      denominator: event.denominator,
      measureIndex: event.measureIndex,
      source: event.source
    }))
  ].sort((a, b) => a.beat - b.beat || a.source.line - b.source.line || a.source.column - b.source.column);
  for (const measure of measures) {
    measure.startTimeSec = beatToTimeSec(timeline, measure.startBeat);
    measure.endTimeSec = beatToTimeSec(timeline, measure.endBeat);
  }
  const safeOffset = Number.isFinite(offsetSec) ? offsetSec : 0;
  notes.sort((a, b) => a.beat - b.beat || a.laneStart - b.laneStart || a.laneEnd - b.laneEnd || a.kind.localeCompare(b.kind));
  notes.forEach((note, index) => {
    note.id = `n${String(index + 1).padStart(4, "0")}`;
    note.timeSec = beatToTimeSec(timeline, note.beat);
    note.audioTimeSec = note.timeSec + safeOffset;
    if (note.endBeat !== undefined) {
      note.endTimeSec = beatToTimeSec(timeline, note.endBeat);
      note.endAudioTimeSec = note.endTimeSec + safeOffset;
    }
  });
  diagnostics.sort((a, b) => a.line - b.line || a.column - b.column || a.severity.localeCompare(b.severity));
  if (diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
    return { ok: false, chart: null, diagnostics };
  }
  const metadata = {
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
    difficulty,
    level,
    raw: Object.fromEntries([...rawMetadata.entries()].map(([key, entry]) => [key, entry.value]))
  };
  const chart = {
    metadata,
    notes,
    measures,
    events,
    timeline,
    durationBeats,
    durationSec: beatToTimeSec(timeline, durationBeats),
    diagnostics: diagnostics.filter((diagnostic) => diagnostic.severity === "warning")
  };
  return { ok: true, chart, diagnostics };
}
function metadataKeyAndValue(line) {
  const match = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*?)\s*$/.exec(line);
  return match ? { key: match[1], value: match[2] } : null;
}
function parseAxonFile(source, options = {}) {
  if (typeof source !== "string")
    throw new TypeError("AXON source must be a string");
  const lines = source.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/);
  const diagnostics = [];
  const addDiagnostic = (code, message, line, column = 1, hint) => {
    diagnostics.push({
      severity: "error",
      code,
      message,
      fileName: options.fileName,
      line,
      column,
      sourceLine: lines[line - 1],
      hint
    });
  };
  const headerLineIndexes = [];
  const sections = [];
  let commonLineIndexes = [];
  let pendingHeaderLineIndexes = [];
  let currentSection = null;
  let state = "header";
  for (let i = 0;i < lines.length; i++) {
    const stripped = stripLineComment(lines[i], state !== "chart");
    const trimmed = stripped.trim();
    if (state === "header") {
      if (trimmed === "##START##") {
        commonLineIndexes = headerLineIndexes.filter((lineIndex) => {
          const key = metadataKeyAndValue(stripLineComment(lines[lineIndex], true))?.key;
          return key !== "diff" && key !== "level";
        });
        const firstHeaderLineIndexes = headerLineIndexes.filter((lineIndex) => {
          const key = metadataKeyAndValue(stripLineComment(lines[lineIndex], true))?.key;
          return key === "diff" || key === "level";
        });
        currentSection = {
          headerLineIndexes: firstHeaderLineIndexes,
          startLineIndex: i,
          endLineIndex: i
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
    if (!trimmed)
      continue;
    if (trimmed === "##START##") {
      currentSection = {
        headerLineIndexes: pendingHeaderLineIndexes,
        startLineIndex: i,
        endLineIndex: i
      };
      pendingHeaderLineIndexes = [];
      state = "chart";
      continue;
    }
    const metadata = metadataKeyAndValue(stripped);
    if (metadata?.key === "diff" || metadata?.key === "level" || metadata?.key === "charter") {
      pendingHeaderLineIndexes.push(i);
    } else {
      addDiagnostic("COMMON_METADATA_AFTER_FIRST_CHART", "Only diff, level, and charter may be repeated between difficulty sections.", i + 1, stripped.search(/\S/) + 1, "Write common metadata such as title, bpm, song, and off once at the top of the file.");
    }
  }
  if (state === "chart" && currentSection) {
    currentSection.endLineIndex = lines.length - 1;
    sections.push(currentSection);
  }
  if (state === "between" && pendingHeaderLineIndexes.length > 0) {
    addDiagnostic("INCOMPLETE_CHART_SECTION", "diff/level section has no following ##START## chart.", pendingHeaderLineIndexes[0] + 1, 1, "Add ##START##, chart data, and ##FINISH## after diff and level.");
  }
  if (sections.length === 0) {
    const single = parseSingleAxonChart(source, options);
    return { ok: false, file: null, diagnostics: single.diagnostics };
  }
  const seenDifficulties = new Map;
  for (const section of sections) {
    const header = section.headerLineIndexes.map((lineIndex) => ({
      lineIndex,
      metadata: metadataKeyAndValue(stripLineComment(lines[lineIndex], true))
    }));
    const diffEntry = header.find((entry) => entry.metadata?.key === "diff");
    const levelEntry = header.find((entry) => entry.metadata?.key === "level");
    if (!diffEntry || !levelEntry) {
      addDiagnostic("MISSING_DIFFICULTY_METADATA", "Each difficulty section requires both diff and level before ##START##.", section.startLineIndex + 1, 1, "Example: diff=hard and level=18 on the lines before ##START##.");
    }
    const difficulty = diffEntry?.metadata ? parseQuoted(diffEntry.metadata.value) : null;
    if (difficulty && DIFFICULTIES.includes(difficulty)) {
      const previousLine = seenDifficulties.get(difficulty);
      if (previousLine !== undefined) {
        addDiagnostic("DUPLICATE_DIFFICULTY", `Difficulty ${difficulty} appears more than once in this file.`, diffEntry.lineIndex + 1, 1, `The first ${difficulty} section starts at line ${previousLine}.`);
      } else {
        seenDifficulties.set(difficulty, section.startLineIndex + 1);
      }
    }
  }
  const charts = [];
  for (const section of sections) {
    const rebuilt = Array.from({ length: lines.length }, () => "");
    const sectionOverridesCharter = section.headerLineIndexes.some((lineIndex) => metadataKeyAndValue(stripLineComment(lines[lineIndex], true))?.key === "charter");
    for (const lineIndex of commonLineIndexes) {
      const key = metadataKeyAndValue(stripLineComment(lines[lineIndex], true))?.key;
      if (sectionOverridesCharter && key === "charter")
        continue;
      rebuilt[lineIndex] = lines[lineIndex];
    }
    for (const lineIndex of section.headerLineIndexes)
      rebuilt[lineIndex] = lines[lineIndex];
    for (let i = section.startLineIndex;i <= section.endLineIndex; i++) {
      rebuilt[i] = lines[i];
    }
    const result = parseSingleAxonChart(rebuilt.join(`
`), options);
    for (const diagnostic of result.diagnostics) {
      if (diagnostic.code === "MISSING_METADATA" && (diagnostic.message.endsWith(": diff") || diagnostic.message.endsWith(": level"))) {
        continue;
      }
      diagnostics.push(diagnostic);
    }
    if (result.chart)
      charts.push(result.chart);
  }
  const dedupedDiagnostics = [
    ...new Map(diagnostics.map((diagnostic) => [
      [
        diagnostic.severity,
        diagnostic.code,
        diagnostic.line,
        diagnostic.column,
        diagnostic.message
      ].join("\x00"),
      diagnostic
    ])).values()
  ].sort((a, b) => a.line - b.line || a.column - b.column);
  if (dedupedDiagnostics.some((diagnostic) => diagnostic.severity === "error") || charts.length !== sections.length) {
    return { ok: false, file: null, diagnostics: dedupedDiagnostics };
  }
  const { difficulty: _difficulty, level: _level, ...metadata } = charts[0].metadata;
  const file = {
    metadata,
    charts,
    diagnostics: dedupedDiagnostics.filter((diagnostic) => diagnostic.severity === "warning")
  };
  return { ok: true, file, diagnostics: dedupedDiagnostics };
}
function parseAxon(source, options = {}) {
  const result = parseAxonFile(source, options);
  if (!result.ok || !result.file) {
    return { ok: false, chart: null, diagnostics: result.diagnostics };
  }
  if (options.difficulty) {
    const chart = result.file.charts.find((candidate) => candidate.metadata.difficulty === options.difficulty);
    if (chart)
      return { ok: true, chart, diagnostics: result.diagnostics };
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
          hint: `Available difficulties: ${result.file.charts.map((candidate) => candidate.metadata.difficulty).join(", ")}`
        }
      ]
    };
  }
  if (result.file.charts.length === 1) {
    return { ok: true, chart: result.file.charts[0], diagnostics: result.diagnostics };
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
        hint: "Use parseAxonFile(), or pass options.difficulty to parseAxon()."
      }
    ]
  };
}
function formatAxonDiagnostics(diagnostics, fallbackFileName = "chart.axon") {
  return diagnostics.map((diagnostic) => {
    const lines = [
      diagnostic.severity === "error" ? "AXON PARSER ERROR" : "AXON PARSER WARNING",
      "",
      `File: ${diagnostic.fileName ?? fallbackFileName}`,
      `Line: ${diagnostic.line}, Column: ${diagnostic.column}`,
      "",
      `Error: ${diagnostic.code}`,
      "",
      diagnostic.message
    ];
    if (diagnostic.sourceLine !== undefined) {
      lines.push("", diagnostic.sourceLine, `${" ".repeat(Math.max(0, diagnostic.column - 1))}^`);
    }
    if (diagnostic.hint)
      lines.push("", "Hint:", diagnostic.hint);
    return lines.join(`
`);
  }).join(`

`);
}
// src/judgement.ts
var DEFAULT_JUDGEMENT_WINDOWS = {
  perfect: 0.05,
  great: 0.1,
  good: 0.15,
  bad: 0.2
};
function classifyTiming(deltaSec, windows = DEFAULT_JUDGEMENT_WINDOWS) {
  const absolute = Math.abs(deltaSec);
  if (absolute <= windows.perfect)
    return "perfect";
  if (absolute <= windows.great)
    return "great";
  if (absolute <= windows.good)
    return "good";
  if (absolute <= windows.bad)
    return "bad";
  return "miss";
}
var DEFAULT_HOLD_TICK_INTERVAL_BEATS = 0.25;
var DEFAULT_HOLD_RELEASE_GRACE_SEC = 0.2;
function getHoldTicks(chart, note, intervalBeats = DEFAULT_HOLD_TICK_INTERVAL_BEATS) {
  if (note.kind !== "hold" || note.endBeat === undefined)
    return [];
  if (!Number.isFinite(intervalBeats) || intervalBeats <= 0) {
    throw new RangeError("hold tick interval must be greater than 0 beats");
  }
  const ticks = [];
  for (let index = 1;; index++) {
    const beat = note.beat + index * intervalBeats;
    if (beat >= note.endBeat - 0.000000001)
      break;
    const timeSec = beatToTimeSec(chart.timeline, beat);
    ticks.push({
      index,
      beat,
      timeSec,
      audioTimeSec: timeSec + chart.metadata.offsetSec
    });
  }
  return ticks;
}

class AxonJudge {
  chart;
  tracked;
  heldSince = new Map;
  windows;
  holdTickIntervalBeats;
  holdReleaseGraceSec;
  constructor(chart, windows = DEFAULT_JUDGEMENT_WINDOWS, options = {}) {
    this.chart = chart;
    this.tracked = chart.notes.map((note) => ({
      note,
      state: "pending",
      nextTickIndex: 1
    }));
    this.windows = windows;
    this.holdTickIntervalBeats = options.holdTickIntervalBeats ?? DEFAULT_HOLD_TICK_INTERVAL_BEATS;
    if (!Number.isFinite(this.holdTickIntervalBeats) || this.holdTickIntervalBeats <= 0) {
      throw new RangeError("holdTickIntervalBeats must be greater than 0");
    }
    this.holdReleaseGraceSec = options.holdReleaseGraceSec ?? DEFAULT_HOLD_RELEASE_GRACE_SEC;
    if (!Number.isFinite(this.holdReleaseGraceSec) || this.holdReleaseGraceSec < 0) {
      throw new RangeError("holdReleaseGraceSec must be at least 0");
    }
  }
  reset() {
    for (const item of this.tracked) {
      item.state = "pending";
      item.startJudgement = undefined;
      item.nextTickIndex = 1;
      item.releasedAtSec = undefined;
    }
    this.heldSince.clear();
  }
  isLaneHeld(lane) {
    return this.heldSince.has(lane);
  }
  anyLaneHeld(note) {
    let earliest;
    for (let lane = note.laneStart;lane <= note.laneEnd; lane++) {
      const held = this.heldSince.get(lane);
      if (held && (earliest === undefined || held.since < earliest))
        earliest = held.since;
    }
    return earliest;
  }
  collectHoldTicks(item, upToChartTimeSec, events) {
    if (item.state !== "activeHold" || item.note.endBeat === undefined)
      return;
    while (true) {
      const tickBeat = item.note.beat + item.nextTickIndex * this.holdTickIntervalBeats;
      if (tickBeat >= item.note.endBeat - 0.000000001)
        break;
      const tickTimeSec = beatToTimeSec(this.chart.timeline, tickBeat);
      if (tickTimeSec > upToChartTimeSec)
        break;
      const held = this.anyLaneHeld(item.note) !== undefined;
      events.push({
        noteId: item.note.id,
        kind: item.note.kind,
        phase: "holdTick",
        judgement: held ? "perfect" : "miss",
        deltaSec: 0,
        chartTimeSec: tickTimeSec,
        tickIndex: item.nextTickIndex
      });
      item.nextTickIndex++;
    }
  }
  expireHoldGraces(chartTimeSec, events) {
    for (const item of this.tracked) {
      if (item.state !== "activeHold" || item.releasedAtSec === undefined)
        continue;
      const deadline = item.releasedAtSec + this.holdReleaseGraceSec;
      if (chartTimeSec <= deadline)
        continue;
      this.collectHoldTicks(item, deadline, events);
      item.state = "broken";
      item.releasedAtSec = undefined;
      events.push({
        noteId: item.note.id,
        kind: item.note.kind,
        phase: "holdBroken",
        judgement: "miss",
        deltaSec: deadline - (item.note.endTimeSec ?? item.note.timeSec),
        chartTimeSec: deadline
      });
    }
  }
  press(lane, chartTimeSec) {
    const events = [];
    this.expireHoldGraces(chartTimeSec, events);
    for (const item of this.tracked)
      this.collectHoldTicks(item, chartTimeSec, events);
    const held = this.heldSince.get(lane);
    if (held)
      held.count++;
    else
      this.heldSince.set(lane, { since: chartTimeSec, count: 1 });
    for (const item of this.tracked) {
      if (item.state === "activeHold" && item.releasedAtSec !== undefined && lane >= item.note.laneStart && lane <= item.note.laneEnd) {
        item.releasedAtSec = undefined;
      }
    }
    const candidates = this.tracked.filter((item) => item.state === "pending" && item.note.kind !== "flick" && lane >= item.note.laneStart && lane <= item.note.laneEnd && Math.abs(chartTimeSec - item.note.timeSec) <= this.windows.bad).sort((a, b) => Math.abs(chartTimeSec - a.note.timeSec) - Math.abs(chartTimeSec - b.note.timeSec));
    const target = candidates[0];
    if (!target)
      return [...events, ...this.update(chartTimeSec)];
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
          chartTimeSec
        }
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
        chartTimeSec
      }
    ];
  }
  flick(lane, chartTimeSec) {
    const candidates = this.tracked.filter((item) => item.state === "pending" && item.note.kind === "flick" && lane >= item.note.laneStart && lane <= item.note.laneEnd && Math.abs(chartTimeSec - item.note.timeSec) <= this.windows.bad).sort((a, b) => Math.abs(chartTimeSec - a.note.timeSec) - Math.abs(chartTimeSec - b.note.timeSec));
    const target = candidates[0];
    if (!target)
      return this.update(chartTimeSec);
    const deltaSec = chartTimeSec - target.note.timeSec;
    target.state = "hit";
    return [
      {
        noteId: target.note.id,
        kind: target.note.kind,
        phase: "hit",
        judgement: classifyTiming(deltaSec, this.windows),
        deltaSec,
        chartTimeSec
      }
    ];
  }
  release(lane, chartTimeSec) {
    const events = [];
    this.expireHoldGraces(chartTimeSec, events);
    for (const item of this.tracked)
      this.collectHoldTicks(item, chartTimeSec, events);
    const held = this.heldSince.get(lane);
    if (held && held.count > 1) {
      held.count--;
      return events;
    }
    this.heldSince.delete(lane);
    for (const item of this.tracked) {
      if (item.state !== "activeHold")
        continue;
      if (this.anyLaneHeld(item.note) !== undefined)
        continue;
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
          chartTimeSec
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
          chartTimeSec
        });
      } else {
        item.releasedAtSec = chartTimeSec;
      }
    }
    return events;
  }
  setLaneHeld(lane, held, chartTimeSec) {
    return held ? this.press(lane, chartTimeSec) : this.release(lane, chartTimeSec);
  }
  update(chartTimeSec) {
    const events = [];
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
          chartTimeSec
        });
        continue;
      }
      if (item.state === "activeHold") {
        this.collectHoldTicks(item, chartTimeSec, events);
        const endTimeSec = note.endTimeSec ?? note.timeSec;
        if (item.releasedAtSec === undefined && chartTimeSec > endTimeSec + this.windows.bad && this.anyLaneHeld(note) !== undefined) {
          item.state = "hit";
          events.push({
            noteId: note.id,
            kind: note.kind,
            phase: "holdComplete",
            judgement: "bad",
            deltaSec: chartTimeSec - endTimeSec,
            chartTimeSec
          });
        } else if (item.releasedAtSec === undefined && chartTimeSec > endTimeSec + this.windows.bad) {
          item.state = "broken";
          events.push({
            noteId: note.id,
            kind: note.kind,
            phase: "holdBroken",
            judgement: "miss",
            deltaSec: chartTimeSec - endTimeSec,
            chartTimeSec
          });
        }
      }
    }
    return events;
  }
  get counts() {
    const result = {
      pending: 0,
      activeHold: 0,
      hit: 0,
      miss: 0,
      broken: 0
    };
    for (const item of this.tracked)
      result[item.state]++;
    return result;
  }
}
// src/score.ts
var AXON_MAX_SCORE = 1e6;
var DEFAULT_JUDGEMENT_FACTORS = {
  perfect: 1,
  great: 0.7,
  good: 0.4,
  bad: 0.1,
  miss: 0
};

class AxonScoreTracker {
  maxScore;
  totalWeight;
  holdTickWeight;
  judgementFactors;
  earnedWeight = 0;
  currentCombo = 0;
  highestCombo = 0;
  judgementCounts = {
    perfect: 0,
    great: 0,
    good: 0,
    bad: 0,
    miss: 0
  };
  constructor(chart, options = {}) {
    this.maxScore = options.maxScore ?? AXON_MAX_SCORE;
    this.holdTickWeight = options.holdTickWeight ?? 0.1;
    this.judgementFactors = options.judgementFactors ?? DEFAULT_JUDGEMENT_FACTORS;
    const tickInterval = options.holdTickIntervalBeats ?? DEFAULT_HOLD_TICK_INTERVAL_BEATS;
    if (!Number.isFinite(this.maxScore) || this.maxScore <= 0) {
      throw new RangeError("maxScore must be greater than 0");
    }
    if (!Number.isFinite(this.holdTickWeight) || this.holdTickWeight < 0) {
      throw new RangeError("holdTickWeight must be at least 0");
    }
    this.totalWeight = chart.notes.reduce((sum, note) => {
      if (note.kind !== "hold")
        return sum + 1;
      return sum + 2 + getHoldTicks(chart, note, tickInterval).length * this.holdTickWeight;
    }, 0);
  }
  reset() {
    this.earnedWeight = 0;
    this.currentCombo = 0;
    this.highestCombo = 0;
    this.judgementCounts = { perfect: 0, great: 0, good: 0, bad: 0, miss: 0 };
  }
  apply(event) {
    this.applyAll([event]);
  }
  applyAll(events) {
    for (const event of events) {
      this.judgementCounts[event.judgement]++;
      if (event.judgement === "miss" || event.phase === "holdBroken") {
        this.currentCombo = 0;
        continue;
      }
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
  get score() {
    if (this.totalWeight === 0)
      return 0;
    return Math.min(this.maxScore, Math.floor(this.earnedWeight / this.totalWeight * this.maxScore));
  }
  get combo() {
    return this.currentCombo;
  }
  get maxCombo() {
    return this.highestCombo;
  }
  get accuracy() {
    return this.totalWeight === 0 ? 0 : this.earnedWeight / this.totalWeight;
  }
  get counts() {
    return { ...this.judgementCounts };
  }
}
// src/audio.ts
class AxonAudioPlayer {
  context;
  buffer = null;
  source = null;
  chart = null;
  startedAtContextTime = 0;
  startAudioTimeSec = 0;
  pausedAudioTimeSec = 0;
  playing = false;
  playbackToken = 0;
  constructor(context) {
    this.context = context ?? null;
  }
  ensureContext() {
    if (this.context)
      return this.context;
    const AudioContextCtor = globalThis.AudioContext ?? globalThis.webkitAudioContext;
    if (!AudioContextCtor)
      throw new Error("Web Audio is not available in this environment.");
    this.context = new AudioContextCtor;
    return this.context;
  }
  async loadArrayBuffer(data) {
    const context = this.ensureContext();
    this.buffer = await context.decodeAudioData(data.slice(0));
    return this.buffer.duration;
  }
  async loadFile(file) {
    return this.loadArrayBuffer(await file.arrayBuffer());
  }
  get durationSec() {
    return this.buffer?.duration ?? 0;
  }
  get isPlaying() {
    return this.playing;
  }
  async play(chart, options = {}) {
    if (!this.buffer)
      throw new Error("Load audio before calling play().");
    const context = this.ensureContext();
    await context.resume();
    const audioStartTimeSec = options.audioStartTimeSec ?? 0;
    if (audioStartTimeSec < 0 || audioStartTimeSec >= this.buffer.duration) {
      throw new RangeError("audioStartTimeSec is outside the audio file.");
    }
    this.stopSource();
    const token = ++this.playbackToken;
    const source = context.createBufferSource();
    source.buffer = this.buffer;
    source.connect(context.destination);
    source.onended = () => {
      if (token !== this.playbackToken)
        return;
      this.playing = false;
      this.source = null;
      this.pausedAudioTimeSec = this.buffer?.duration ?? 0;
      options.onEnded?.();
    };
    const delaySec = options.delaySec ?? 0.05;
    this.chart = chart;
    this.source = source;
    this.startAudioTimeSec = audioStartTimeSec;
    this.startedAtContextTime = context.currentTime + delaySec;
    this.playing = true;
    source.start(this.startedAtContextTime, audioStartTimeSec);
  }
  pause() {
    if (!this.playing)
      return this.pausedAudioTimeSec;
    this.pausedAudioTimeSec = Math.max(0, this.getAudioTimeSec());
    this.stopSource();
    this.playing = false;
    return this.pausedAudioTimeSec;
  }
  async resume(options = {}) {
    if (!this.chart)
      throw new Error("No chart has been played yet.");
    await this.play(this.chart, {
      ...options,
      audioStartTimeSec: Math.min(this.pausedAudioTimeSec, Math.max(0, this.durationSec - 0.001))
    });
  }
  async seek(audioTimeSec) {
    this.pausedAudioTimeSec = Math.max(0, Math.min(audioTimeSec, this.durationSec));
    if (this.playing && this.chart) {
      await this.play(this.chart, { audioStartTimeSec: this.pausedAudioTimeSec, delaySec: 0.02 });
    }
  }
  stop() {
    this.stopSource();
    this.playing = false;
    this.pausedAudioTimeSec = 0;
  }
  stopSource() {
    this.playbackToken++;
    if (!this.source)
      return;
    this.source.onended = null;
    try {
      this.source.stop();
    } catch {}
    this.source = null;
  }
  getAudioTimeSec() {
    if (!this.playing || !this.context)
      return this.pausedAudioTimeSec;
    return this.startAudioTimeSec + (this.context.currentTime - this.startedAtContextTime);
  }
  getChartTimeSec() {
    return this.getAudioTimeSec() - (this.chart?.metadata.offsetSec ?? 0);
  }
}
// src/loader.ts
function selectChart(file, options, diagnostics, fileName) {
  if (!file)
    return null;
  if (!options.difficulty)
    return file.charts[0] ?? null;
  const chart = file.charts.find((candidate) => candidate.metadata.difficulty === options.difficulty);
  if (chart)
    return chart;
  diagnostics.push({
    severity: "error",
    code: "DIFFICULTY_NOT_FOUND",
    message: `Difficulty ${options.difficulty} is not in this file.`,
    fileName,
    line: 1,
    column: 1,
    hint: `Available difficulties: ${file.charts.map((candidate) => candidate.metadata.difficulty).join(", ")}`
  });
  return null;
}
function baseName(path) {
  return path.split(/[\\/]/).pop() ?? path;
}
async function loadAxonFiles(chartFile, audioFile, options = {}) {
  const text = await chartFile.text();
  const result = parseAxonFile(text, {
    ...options,
    fileName: options.fileName ?? chartFile.name
  });
  const diagnostics = [...result.diagnostics];
  const chart = selectChart(result.file, options, diagnostics, chartFile.name);
  let audioData = null;
  if (audioFile) {
    audioData = await audioFile.arrayBuffer();
    if (result.file && baseName(result.file.metadata.song) !== audioFile.name) {
      diagnostics.push({
        severity: "warning",
        code: "AUDIO_FILENAME_MISMATCH",
        message: `Chart expects ${result.file.metadata.song}, but ${audioFile.name} was selected.`,
        fileName: chartFile.name,
        line: 1,
        column: 1,
        hint: "The selected audio will still be used; check that it is the intended song."
      });
    }
  }
  return {
    ok: result.ok && chart !== null,
    chart,
    charts: result.file?.charts ?? [],
    file: result.file,
    diagnostics,
    audioData,
    audioUrl: null,
    jacketUrl: null
  };
}
async function loadAxonFromUrl(chartUrl, options = {}) {
  const fetchFn = options.fetchFn ?? fetch;
  const url = new URL(chartUrl.toString());
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError("Only http: and https: chart URLs are supported.");
  }
  const chartResponse = await fetchFn(url);
  if (!chartResponse.ok) {
    throw new Error(`Failed to load chart: HTTP ${chartResponse.status}`);
  }
  const text = await chartResponse.text();
  const result = parseAxonFile(text, {
    ...options,
    fileName: options.fileName ?? baseName(url.pathname)
  });
  const diagnostics = [...result.diagnostics];
  const chart = selectChart(result.file, options, diagnostics, baseName(url.pathname));
  let audioData = null;
  let audioUrl = null;
  let jacketUrl = null;
  if (result.file?.metadata.jacket) {
    const resolvedJacket = new URL(result.file.metadata.jacket, url);
    const chartDirectory = url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1);
    if (resolvedJacket.origin === url.origin && resolvedJacket.pathname.startsWith(chartDirectory)) {
      jacketUrl = resolvedJacket.toString();
    }
  }
  if (result.file && (options.loadAudio ?? true)) {
    const decodedSong = decodeURIComponent(result.file.metadata.song);
    if (decodedSong.split(/[\\/]/).some((part) => part === "..")) {
      diagnostics.push({
        severity: "error",
        code: "UNSAFE_SONG_PATH",
        message: "song path escapes the chart directory.",
        fileName: baseName(url.pathname),
        line: 1,
        column: 1
      });
    } else {
      const resolved = new URL(result.file.metadata.song, url);
      const chartDirectory = url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1);
      if (resolved.origin !== url.origin || !resolved.pathname.startsWith(chartDirectory)) {
        diagnostics.push({
          severity: "error",
          code: "UNSAFE_SONG_PATH",
          message: "song must stay in the same origin and directory as the chart.",
          fileName: baseName(url.pathname),
          line: 1,
          column: 1
        });
      } else {
        audioUrl = resolved.toString();
        const audioResponse = await fetchFn(resolved);
        if (!audioResponse.ok) {
          diagnostics.push({
            severity: "error",
            code: "AUDIO_LOAD_FAILED",
            message: `Failed to load audio: HTTP ${audioResponse.status}`,
            fileName: baseName(url.pathname),
            line: 1,
            column: 1
          });
        } else {
          audioData = await audioResponse.arrayBuffer();
        }
      }
    }
  }
  return {
    ok: result.ok && chart !== null && !diagnostics.some((diagnostic) => diagnostic.severity === "error"),
    chart,
    charts: result.file?.charts ?? [],
    file: result.file,
    diagnostics,
    audioData,
    audioUrl,
    jacketUrl
  };
}
export {
  AXON_MAX_SCORE,
  AxonAudioPlayer,
  AxonJudge,
  AxonScoreTracker,
  DEFAULT_HOLD_RELEASE_GRACE_SEC,
  DEFAULT_HOLD_TICK_INTERVAL_BEATS,
  DEFAULT_JUDGEMENT_FACTORS,
  DEFAULT_JUDGEMENT_WINDOWS,
  beatToTimeSec,
  bpmAtBeat,
  classifyTiming,
  createTimeline,
  formatAxonDiagnostics,
  getHoldTicks,
  getVisibleNotes,
  loadAxonFiles,
  loadAxonFromUrl,
  noteScrollDistance,
  parseAxon,
  parseAxonFile,
  scrollPositionAtBeat,
  scrollPositionAtTimeSec,
  speedAtTimeSec,
  timeSecToBeat,
  wideNoteRange
};
