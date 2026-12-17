import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import {
  AxonAudioPlayer,
  AxonJudge,
  AxonScoreTracker,
  classifyTiming,
  formatAxonDiagnostics,
  getHoldTicks,
  loadAxonFiles,
  loadAxonFromUrl,
  parseAxon,
  parseAxonFile,
  scrollPositionAtTimeSec,
  wideNoteRange,
  type AxonAudioContextLike,
  type AxonAudioSourceLike,
} from "../src/index";

function chart(body: string, metadata = "") {
  return parseAxon(`
title="Test"
bpm=120
song=test.ogg
off=0.250
h-key=6
diff=hard
level=12
${metadata}
##START##
${body}
##FINISH##
`, { fileName: "test.axon" });
}

describe("AXON parser", () => {
  test("parses the Draft 1.0 sample into renderable notes", async () => {
    const source = await readFile(new URL("../examples/beyond-the-axis.axon", import.meta.url), "utf8");
    const result = parseAxon(source, { fileName: "beyond-the-axis.axon" });

    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(result.chart?.metadata).toMatchObject({
      title: "Beyond the Axis",
      subtitle: "AXIØN Original",
      bpm: 180,
      difficulty: "expart",
      level: 27,
      keyCount: 6,
    });
    expect(result.chart?.measures).toHaveLength(10);
    expect(result.chart?.notes).toHaveLength(75);
    expect(result.chart?.durationBeats).toBe(38);
    expect(result.chart?.durationSec).toBeCloseTo(12.4210526316, 8);
    expect(result.chart?.events.map((event) => event.type)).toEqual([
      "bpm",
      "speed",
      "beat",
      "beat",
      "bpm",
      "speed",
    ]);
  });

  test("divides each measure equally among its slots", () => {
    const result = chart("1234,\n12345600,");
    expect(result.ok).toBe(true);
    expect(result.chart?.notes.slice(0, 4).map((note) => note.beat)).toEqual([0, 1, 2, 3]);
    expect(result.chart?.notes.slice(0, 4).map((note) => note.timeSec)).toEqual([0, 0.5, 1, 1.5]);
    expect(result.chart?.notes[4]?.beat).toBe(4);
    expect(result.chart?.notes[5]?.beat).toBe(4.5);
    // Positive off delays notes in the audio.
    expect(result.chart?.notes[0]?.audioTimeSec).toBe(0.25);
  });

  test("maps wide notes by width and starting lane", () => {
    expect(wideNoteRange("A")).toEqual({ laneStart: 0, laneEnd: 1 });
    expect(wideNoteRange("E")).toEqual({ laneStart: 4, laneEnd: 5 });
    expect(wideNoteRange("F")).toEqual({ laneStart: 0, laneEnd: 2 });
    expect(wideNoteRange("I")).toEqual({ laneStart: 3, laneEnd: 5 });
    expect(wideNoteRange("J")).toEqual({ laneStart: 0, laneEnd: 3 });
    expect(wideNoteRange("L")).toEqual({ laneStart: 2, laneEnd: 5 });
    expect(wideNoteRange("M")).toEqual({ laneStart: 0, laneEnd: 4 });
    expect(wideNoteRange("N")).toEqual({ laneStart: 1, laneEnd: 5 });
    expect(wideNoteRange("O")).toEqual({ laneStart: 0, laneEnd: 5 });

    const result = chart("[AE]O,");
    expect(result.ok).toBe(true);
    expect(result.chart?.notes.map((note) => [note.laneStart, note.laneEnd])).toEqual([
      [0, 1],
      [4, 5],
      [0, 5],
    ]);
    expect(result.chart?.notes[0]?.simultaneousGroupId).toBe("m0s0");
    expect(result.chart?.notes[1]?.simultaneousGroupId).toBe("m0s0");
  });

  test("parses simultaneous, hold, and flick notes", () => {
    const result = chart("[1s6]0[3d]0[1e6],");
    expect(result.ok).toBe(true);
    const hold = result.chart?.notes.find((note) => note.kind === "hold");
    const flick = result.chart?.notes.find((note) => note.kind === "flick");
    expect(hold).toMatchObject({ laneStart: 0, laneEnd: 0, beat: 0, endBeat: 3.2 });
    expect(flick).toMatchObject({ laneStart: 2, laneEnd: 2, beat: 1.6 });
  });

  test("applies BPM changes at a slot boundary inside a measure", () => {
    const result = chart("12##c-bpm=60##34,");
    expect(result.ok).toBe(true);
    expect(result.chart?.notes.map((note) => note.timeSec)).toEqual([0, 0.5, 1, 2]);
    expect(result.chart?.durationSec).toBe(3);
  });

  test("applies time-signature changes to following measures", () => {
    const result = chart("1234,\n##c-beat=3/4##\n123456,\n##c-beat=6/8##\n123456,");
    expect(result.ok).toBe(true);
    expect(result.chart?.measures.map((measure) => measure.durationBeats)).toEqual([4, 3, 3]);
    expect(result.chart?.measures.map((measure) => measure.slotCount)).toEqual([4, 6, 6]);
    expect(result.chart?.durationBeats).toBe(10);

    const midMeasure = chart("12##c-beat=3/4##34,");
    expect(midMeasure.ok).toBe(false);
    expect(
      midMeasure.diagnostics.some((item) => item.code === "MID_MEASURE_BEAT_CHANGE"),
    ).toBe(true);
  });

  test("integrates scroll speed so speed changes do not jump", () => {
    const result = parseAxon(`
title="Scroll"
bpm=60
song=scroll.ogg
off=0
h-key=6
diff=normal
level=5
##START##
1000,
##c-speed=2##
1000,
##FINISH##
`);
    expect(result.ok).toBe(true);
    const timeline = result.chart!.timeline;
    expect(scrollPositionAtTimeSec(timeline, 4)).toBe(4);
    expect(scrollPositionAtTimeSec(timeline, 5)).toBe(6);
    expect(scrollPositionAtTimeSec(timeline, 8)).toBe(12);
  });

  test("reports unknown commands with line, column, and a suggestion", () => {
    const result = chart("1234,\n##c-bpmm=190##\n1234,");
    expect(result.ok).toBe(false);
    expect(result.chart).toBeNull();
    const diagnostic = result.diagnostics.find((item) => item.code === "UNKNOWN_COMMAND");
    expect(diagnostic).toMatchObject({ line: 12, column: 1 });
    expect(diagnostic?.hint).toContain("c-bpm");
    expect(formatAxonDiagnostics(result.diagnostics)).toContain("AXON PARSER ERROR");
    expect(formatAxonDiagnostics(result.diagnostics)).toContain("File: test.axon");
  });

  test("rejects unclosed holds and overlapping notes", () => {
    const unclosed = chart("[1s]000,");
    expect(unclosed.diagnostics.some((item) => item.code === "UNCLOSED_HOLD")).toBe(true);

    const overlap = chart("[1A]000,");
    expect(overlap.diagnostics.some((item) => item.code === "OVERLAPPING_NOTES")).toBe(true);

    const duringHold = chart("[1s]1[1d][1e],");
    expect(duringHold.ok).toBe(true);
    expect(duringHold.chart?.notes.map((note) => note.kind)).toEqual([
      "hold",
      "tap",
      "flick",
    ]);
  });

  test("keeps Draft 1.0 difficulty spellings exact", () => {
    const result = parseAxon(`
title="Test"
bpm=120
song=test.ogg
off=0
h-key=6
diff=expert
level=12
##START##
1234,
##FINISH##
`);
    const diagnostic = result.diagnostics.find((item) => item.code === "INVALID_DIFFICULTY");
    expect(result.ok).toBe(false);
    expect(diagnostic?.hint).toContain("expart");
  });

  test("supports // comments without stripping quoted metadata", () => {
    const result = parseAxon(`
// leading comment
title="A // B" // title comment
bpm=120 // tempo
song=test.ogg
off=0
h-key=6
diff=hard
level=12
##START## // chart starts
1234, // first measure
// full-line comment
[16]000, // simultaneous
##FINISH## // done
// trailing comment
`);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(result.chart?.metadata.title).toBe("A // B");
    expect(result.chart?.notes).toHaveLength(6);
  });

  test("parses multiple difficulties by repeating diff and level", async () => {
    const source = await readFile(
      new URL("../examples/multi-difficulty.axon", import.meta.url),
      "utf8",
    );
    const result = parseAxonFile(source, { fileName: "multi-difficulty.axon" });

    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(result.file?.metadata).toMatchObject({
      title: "Beyond the Axis",
      artist: "AXIØN Sound Team",
      charter: "きなこ",
      jacket: "jacket.png",
      previewStartSec: 42.5,
      previewLengthSec: 15,
      bpm: 180,
      song: "sample.ogg",
    });
    expect(result.file?.charts.map((chart) => chart.metadata.charter)).toEqual([
      "きなこ",
      "きなこ",
      "Guest Charter",
    ]);
    expect(
      result.file?.charts.map((chart) => [
        chart.metadata.difficulty,
        chart.metadata.level,
        chart.metadata.title,
        chart.notes.length,
      ]),
    ).toEqual([
      ["eazy", 5, "Beyond the Axis", 4],
      ["hard", 18, "Beyond the Axis", 22],
      ["expart", 27, "Beyond the Axis", 38],
    ]);

    const ambiguous = parseAxon(source);
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.diagnostics.some((item) => item.code === "MULTIPLE_DIFFICULTIES")).toBe(true);

    const hard = parseAxon(source, { difficulty: "hard" });
    expect(hard.ok).toBe(true);
    expect(hard.chart?.metadata).toMatchObject({ difficulty: "hard", level: 18 });
  });

  test("rejects duplicate difficulties and repeated common metadata", () => {
    const duplicate = parseAxonFile(`
title="Test"
bpm=120
song=test.ogg
off=0
h-key=6
diff=hard
level=10
##START##
1234,
##FINISH##
diff=hard
level=12
##START##
1234,
##FINISH##
`);
    expect(duplicate.ok).toBe(false);
    expect(duplicate.diagnostics.some((item) => item.code === "DUPLICATE_DIFFICULTY")).toBe(true);

    const repeatedCommon = parseAxonFile(`
title="Test"
bpm=120
song=test.ogg
off=0
h-key=6
diff=eazy
level=5
##START##
1234,
##FINISH##
bpm=180
diff=hard
level=18
##START##
1234,
##FINISH##
`);
    expect(repeatedCommon.ok).toBe(false);
    const diagnostic = repeatedCommon.diagnostics.find(
      (item) => item.code === "COMMON_METADATA_AFTER_FIRST_CHART",
    );
    expect(diagnostic?.line).toBe(12);
  });
  test("validates optional artist, charter, jacket, and preview metadata", () => {
    const invalid = parseAxon(`
title="Test"
artist=""
charter="Charter"
jacket=../jacket.png
preview=-1,0
bpm=120
song=test.ogg
off=0
h-key=6
diff=hard
level=12
##START##
1234,
##FINISH##
`);
    expect(invalid.ok).toBe(false);
    expect(invalid.diagnostics.map((item) => item.code)).toEqual(
      expect.arrayContaining(["INVALID_ARTIST", "INVALID_JACKET_PATH", "INVALID_PREVIEW"]),
    );

    for (const level of ["0", "31", "12.5"]) {
      const result = parseAxon(`
title="Test"
bpm=120
song=test.ogg
off=0
h-key=6
diff=hard
level=${level}
##START##
1234,
##FINISH##
`);
      expect(result.ok).toBe(false);
      expect(result.diagnostics.some((item) => item.code === "INVALID_LEVEL")).toBe(true);
    }
  });
  test("allows empty measures but requires the final comma", () => {
    const emptyMeasure = chart("1234,\n,\n1234,");
    expect(emptyMeasure.ok).toBe(true);
    expect(emptyMeasure.diagnostics).toEqual([]);
    expect(emptyMeasure.chart?.measures).toHaveLength(3);
    expect(emptyMeasure.chart?.measures[1]).toMatchObject({
      startBeat: 4,
      endBeat: 8,
      slotCount: 0,
    });

    const missingFinalComma = chart("1234");
    expect(missingFinalComma.ok).toBe(false);
    expect(
      missingFinalComma.diagnostics.some((item) => item.code === "MISSING_MEASURE_COMMA"),
    ).toBe(true);
  });
});

describe("judgement and audio synchronization", () => {
  test("uses the standard judgement windows", () => {
    expect(classifyTiming(0.05)).toBe("perfect");
    expect(classifyTiming(-0.051)).toBe("great");
    expect(classifyTiming(0.1)).toBe("great");
    expect(classifyTiming(-0.101)).toBe("good");
    expect(classifyTiming(0.15)).toBe("good");
    expect(classifyTiming(-0.151)).toBe("bad");
    expect(classifyTiming(0.2)).toBe("bad");
    expect(classifyTiming(-0.201)).toBe("miss");
  });

  test("normalizes a perfect play to 1,000,000 points", () => {
    const result = chart("1234,");
    expect(result.ok).toBe(true);
    const judge = new AxonJudge(result.chart!);
    const score = new AxonScoreTracker(result.chart!);

    score.applyAll(judge.press(0, 0.08)); // GREAT
    score.applyAll(judge.press(1, 0.5));
    score.applyAll(judge.press(2, 1));
    score.applyAll(judge.press(3, 1.5));

    expect(score.score).toBe(925_000);
    expect(score.combo).toBe(4);
    expect(score.maxCombo).toBe(4);
    expect(score.counts).toMatchObject({ perfect: 3, great: 1 });

    const badJudge = new AxonJudge(result.chart!);
    const badScore = new AxonScoreTracker(result.chart!);
    badScore.applyAll(badJudge.press(0, 0));
    badScore.applyAll(badJudge.press(1, 0.68)); // BAD
    expect(badScore.combo).toBe(0);
    badScore.applyAll(badJudge.press(2, 1));
    badScore.applyAll(badJudge.press(3, 1.5));
    expect(badScore.score).toBe(775_000);
    expect(badScore.combo).toBe(2);
    expect(badScore.maxCombo).toBe(2);

    const holdResult = chart("[1s]00[1e],");
    expect(holdResult.ok).toBe(true);
    const holdJudge = new AxonJudge(holdResult.chart!);
    const holdScore = new AxonScoreTracker(holdResult.chart!);
    holdScore.applyAll(holdJudge.press(0, 0));
    holdScore.applyAll(holdJudge.release(0, 1.5));
    expect(holdScore.score).toBe(1_000_000);
    expect(holdScore.combo).toBe(13); // start + 11 ticks + complete
  });

  test("judges tap, flick gesture, and completed hold", () => {
    const result = chart("1000,\n[3d]000,\n[1s]00[1e],");
    expect(result.ok).toBe(true);
    const judge = new AxonJudge(result.chart!);

    expect(judge.press(0, 0.01)[0]).toMatchObject({ phase: "hit", judgement: "perfect" });
    judge.release(0, 0.1);

    // [3d] is a flick at beat 4 = 2.0 sec. Pressing/holding alone must not
    // judge it; an explicit flick gesture does.
    expect(judge.press(2, 2.0)).toEqual([]);
    expect(judge.update(2.0)).toEqual([]);
    expect(judge.flick(2, 2.02)[0]).toMatchObject({ kind: "flick", judgement: "perfect" });
    judge.release(2, 2.1);

    // Hold starts at beat 8 = 4.0 sec and ends at beat 11 = 5.5 sec.
    // Tick interval is 0.25 beat, excluding start and end.
    const hold = result.chart!.notes.find((note) => note.kind === "hold")!;
    expect(getHoldTicks(result.chart!, hold).map((tick) => tick.beat)).toEqual([
      8.25, 8.5, 8.75, 9, 9.25, 9.5, 9.75, 10, 10.25, 10.5, 10.75,
    ]);
    expect(judge.press(0, 4.03)[0]).toMatchObject({ phase: "holdStart", judgement: "perfect" });
    const holdEvents = judge.update(5.5);
    expect(holdEvents.filter((event) => event.phase === "holdTick")).toHaveLength(11);
    expect(holdEvents.some((event) => event.phase === "holdComplete")).toBe(false);
    expect(judge.release(0, 5.58).at(-1)).toMatchObject({
      phase: "holdComplete",
      judgement: "great",
    });

    // Holding past the release window completes as BAD.
    const lateResult = chart("[1s]00[1e],");
    const lateJudge = new AxonJudge(lateResult.chart!);
    lateJudge.press(0, 0);
    expect(lateJudge.update(1.71).at(-1)).toMatchObject({
      phase: "holdComplete",
      judgement: "bad",
    });

    // A second press in the held lane judges a tap during the hold, and
    // releasing that second press does not break the original hold.
    const overlapResult = chart("[1s]1[1e],");
    const overlapJudge = new AxonJudge(overlapResult.chart!);
    const overlapTap = overlapResult.chart!.notes.find((note) => note.kind === "tap")!;
    const overlapHold = overlapResult.chart!.notes.find((note) => note.kind === "hold")!;
    expect(overlapJudge.press(0, 0)[0]).toMatchObject({ phase: "holdStart" });
    expect(
      overlapJudge
        .press(0, overlapTap.timeSec)
        .find((event) => event.phase === "hit"),
    ).toMatchObject({
      phase: "hit",
      judgement: "perfect",
    });
    expect(
      overlapJudge
        .release(0, overlapTap.timeSec + 0.05)
        .some((event) => event.phase === "holdBroken"),
    ).toBe(false);
    expect(overlapJudge.release(0, overlapHold.endTimeSec!).at(-1)).toMatchObject({
      phase: "holdComplete",
      judgement: "perfect",
    });

    // Re-pressing within the 0.20-second grace period recovers a hold;
    // waiting longer breaks it.
    const graceResult = chart("[1s]00[1e],");
    const graceJudge = new AxonJudge(graceResult.chart!);
    graceJudge.press(0, 0);
    expect(
      graceJudge.release(0, 0.5).some((event) => event.phase === "holdBroken"),
    ).toBe(false);
    graceJudge.press(0, 0.69);
    expect(graceJudge.release(0, 1.5).at(-1)).toMatchObject({
      phase: "holdComplete",
      judgement: "perfect",
    });

    const expiredJudge = new AxonJudge(graceResult.chart!);
    expiredJudge.press(0, 0);
    expiredJudge.release(0, 0.5);
    expect(expiredJudge.update(0.71).at(-1)).toMatchObject({
      phase: "holdBroken",
      judgement: "miss",
    });
  });

  test("derives chart time from the audio context clock and offset", async () => {
    const result = chart("1234,");
    expect(result.ok).toBe(true);

    let source: AxonAudioSourceLike | undefined;
    const context: AxonAudioContextLike = {
      currentTime: 10,
      destination: {},
      async decodeAudioData() {
        return { duration: 30 };
      },
      createBufferSource() {
        source = {
          buffer: null,
          connect() {},
          start() {},
          stop() {},
          onended: null,
        };
        return source;
      },
      async resume() {},
    };

    const player = new AxonAudioPlayer(context);
    await player.loadArrayBuffer(new ArrayBuffer(8));
    await player.play(result.chart!, { delaySec: 0.1 });
    expect(source?.buffer?.duration).toBe(30);

    context.currentTime = 11.35;
    // Audio elapsed = 1.25 sec; chart time = 1.25 - off(0.25) = 1.0 sec.
    expect(player.getAudioTimeSec()).toBeCloseTo(1.25);
    expect(player.getChartTimeSec()).toBeCloseTo(1.0);

    expect(player.pause()).toBeCloseTo(1.25);
    context.currentTime = 20;
    expect(player.getChartTimeSec()).toBeCloseTo(1.0);
  });
});

describe("loaders", () => {
  test("loads chart/audio files and warns on filename mismatch", async () => {
    const loaded = await loadAxonFiles(
      {
        name: "test.axon",
        async text() {
          return `title="Test"\nbpm=120\nsong=expected.ogg\noff=0\nh-key=6\ndiff=hard\nlevel=1\n##START##\n1234,\n##FINISH##`;
        },
        async arrayBuffer() {
          return new ArrayBuffer(0);
        },
      },
      {
        name: "other.ogg",
        async text() {
          return "";
        },
        async arrayBuffer() {
          return new ArrayBuffer(4);
        },
      },
    );
    expect(loaded.ok).toBe(true);
    expect(loaded.audioData?.byteLength).toBe(4);
    expect(loaded.diagnostics.some((item) => item.code === "AUDIO_FILENAME_MISMATCH")).toBe(true);
  });

  test("loads sibling audio from a chart URL", async () => {
    const fetchFn = (async (input: string | URL | Request) => {
      const url = input.toString();
      if (url.endsWith("test.axon")) {
        return new Response(
          `title="Test"\nbpm=120\nsong=test.ogg\noff=0\nh-key=6\ndiff=hard\nlevel=1\n##START##\n1234,\n##FINISH##`,
        );
      }
      if (url.endsWith("test.ogg")) return new Response(new Uint8Array([1, 2, 3]));
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const loaded = await loadAxonFromUrl("https://example.com/songs/test/test.axon", { fetchFn });
    expect(loaded.ok).toBe(true);
    expect(loaded.audioUrl).toBe("https://example.com/songs/test/test.ogg");
    expect(loaded.audioData?.byteLength).toBe(3);
  });
});
