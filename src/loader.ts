import { parseAxonFile } from "./parser";
import type {
  AxonDiagnostic,
  AxonParseOptions,
  ParsedAxonChart,
  ParsedAxonFile,
} from "./types";

export interface AxonFileLike {
  name: string;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface LoadedAxonChart {
  ok: boolean;
  /** Selected difficulty, or the first chart when none was requested. */
  chart: ParsedAxonChart | null;
  /** Every difficulty in the file. */
  charts: readonly ParsedAxonChart[];
  file: ParsedAxonFile | null;
  diagnostics: readonly AxonDiagnostic[];
  audioData: ArrayBuffer | null;
  audioUrl: string | null;
  /** Resolved jacket URL for URL loading; null for local file loading. */
  jacketUrl: string | null;
}

function selectChart(
  file: ParsedAxonFile | null,
  options: AxonParseOptions,
  diagnostics: AxonDiagnostic[],
  fileName: string,
): ParsedAxonChart | null {
  if (!file) return null;
  if (!options.difficulty) return file.charts[0] ?? null;
  const chart = file.charts.find(
    (candidate) => candidate.metadata.difficulty === options.difficulty,
  );
  if (chart) return chart;
  diagnostics.push({
    severity: "error",
    code: "DIFFICULTY_NOT_FOUND",
    message: `Difficulty ${options.difficulty} is not in this file.`,
    fileName,
    line: 1,
    column: 1,
    hint: `Available difficulties: ${file.charts
      .map((candidate) => candidate.metadata.difficulty)
      .join(", ")}`,
  });
  return null;
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

export async function loadAxonFiles(
  chartFile: AxonFileLike,
  audioFile?: AxonFileLike,
  options: AxonParseOptions = {},
): Promise<LoadedAxonChart> {
  const text = await chartFile.text();
  const result = parseAxonFile(text, {
    ...options,
    fileName: options.fileName ?? chartFile.name,
  });
  const diagnostics = [...result.diagnostics];
  const chart = selectChart(result.file, options, diagnostics, chartFile.name);
  let audioData: ArrayBuffer | null = null;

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
        hint: "The selected audio will still be used; check that it is the intended song.",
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
    jacketUrl: null,
  };
}

export interface LoadAxonUrlOptions extends AxonParseOptions {
  loadAudio?: boolean;
  fetchFn?: typeof fetch;
}

/**
 * Loads a chart and its sibling audio file over HTTP(S).
 * The song path is confined to the chart's directory and origin.
 */
export async function loadAxonFromUrl(
  chartUrl: string | URL,
  options: LoadAxonUrlOptions = {},
): Promise<LoadedAxonChart> {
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
    fileName: options.fileName ?? baseName(url.pathname),
  });
  const diagnostics = [...result.diagnostics];
  const chart = selectChart(result.file, options, diagnostics, baseName(url.pathname));
  let audioData: ArrayBuffer | null = null;
  let audioUrl: string | null = null;
  let jacketUrl: string | null = null;

  if (result.file?.metadata.jacket) {
    const resolvedJacket = new URL(result.file.metadata.jacket, url);
    const chartDirectory = url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1);
    if (
      resolvedJacket.origin === url.origin &&
      resolvedJacket.pathname.startsWith(chartDirectory)
    ) {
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
        column: 1,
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
          column: 1,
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
            column: 1,
          });
        } else {
          audioData = await audioResponse.arrayBuffer();
        }
      }
    }
  }

  return {
    ok:
      result.ok &&
      chart !== null &&
      !diagnostics.some((diagnostic) => diagnostic.severity === "error"),
    chart,
    charts: result.file?.charts ?? [],
    file: result.file,
    diagnostics,
    audioData,
    audioUrl,
    jacketUrl,
  };
}
