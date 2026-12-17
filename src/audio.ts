import type { ParsedAxonChart } from "./types";

export interface AxonAudioBufferLike {
  duration: number;
}

export interface AxonAudioSourceLike {
  buffer: AxonAudioBufferLike | null;
  connect(destination: unknown): void;
  start(when?: number, offset?: number): void;
  stop(when?: number): void;
  onended: (() => void) | null;
}

export interface AxonAudioContextLike {
  currentTime: number;
  destination: unknown;
  decodeAudioData(data: ArrayBuffer): Promise<AxonAudioBufferLike>;
  createBufferSource(): AxonAudioSourceLike;
  resume(): Promise<void>;
}

export interface AxonPlayOptions {
  /** Position in the audio file to start from. Defaults to 0. */
  audioStartTimeSec?: number;
  /** Small scheduling delay so the first frame and audio start together. */
  delaySec?: number;
  onEnded?: () => void;
}

/**
 * Web Audio clock synchronization for AXIØN.
 *
 * Chart time is derived from AudioContext.currentTime, never from
 * requestAnimationFrame timestamps or performance.now(). A positive off
 * delays the chart relative to the audio, so
 * chartTimeSec = audioTimeSec - metadata.offsetSec.
 */
export class AxonAudioPlayer {
  private context: AxonAudioContextLike | null;
  private buffer: AxonAudioBufferLike | null = null;
  private source: AxonAudioSourceLike | null = null;
  private chart: ParsedAxonChart | null = null;
  private startedAtContextTime = 0;
  private startAudioTimeSec = 0;
  private pausedAudioTimeSec = 0;
  private playing = false;
  private playbackToken = 0;

  constructor(context?: AxonAudioContextLike) {
    this.context = context ?? null;
  }

  private ensureContext(): AxonAudioContextLike {
    if (this.context) return this.context;
    const AudioContextCtor =
      globalThis.AudioContext ??
      (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextCtor) throw new Error("Web Audio is not available in this environment.");
    this.context = new AudioContextCtor() as unknown as AxonAudioContextLike;
    return this.context;
  }

  async loadArrayBuffer(data: ArrayBuffer): Promise<number> {
    const context = this.ensureContext();
    // decodeAudioData may detach the input in some browsers.
    this.buffer = await context.decodeAudioData(data.slice(0));
    return this.buffer.duration;
  }

  async loadFile(file: { arrayBuffer(): Promise<ArrayBuffer> }): Promise<number> {
    return this.loadArrayBuffer(await file.arrayBuffer());
  }

  get durationSec(): number {
    return this.buffer?.duration ?? 0;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  async play(chart: ParsedAxonChart, options: AxonPlayOptions = {}): Promise<void> {
    if (!this.buffer) throw new Error("Load audio before calling play().");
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
      if (token !== this.playbackToken) return;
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

  pause(): number {
    if (!this.playing) return this.pausedAudioTimeSec;
    this.pausedAudioTimeSec = Math.max(0, this.getAudioTimeSec());
    this.stopSource();
    this.playing = false;
    return this.pausedAudioTimeSec;
  }

  async resume(options: Omit<AxonPlayOptions, "audioStartTimeSec"> = {}): Promise<void> {
    if (!this.chart) throw new Error("No chart has been played yet.");
    await this.play(this.chart, {
      ...options,
      audioStartTimeSec: Math.min(this.pausedAudioTimeSec, Math.max(0, this.durationSec - 0.001)),
    });
  }

  async seek(audioTimeSec: number): Promise<void> {
    this.pausedAudioTimeSec = Math.max(0, Math.min(audioTimeSec, this.durationSec));
    if (this.playing && this.chart) {
      await this.play(this.chart, { audioStartTimeSec: this.pausedAudioTimeSec, delaySec: 0.02 });
    }
  }

  stop(): void {
    this.stopSource();
    this.playing = false;
    this.pausedAudioTimeSec = 0;
  }

  private stopSource(): void {
    this.playbackToken++;
    if (!this.source) return;
    this.source.onended = null;
    try {
      this.source.stop();
    } catch {
      // The source may already have ended.
    }
    this.source = null;
  }

  getAudioTimeSec(): number {
    if (!this.playing || !this.context) return this.pausedAudioTimeSec;
    return this.startAudioTimeSec + (this.context.currentTime - this.startedAtContextTime);
  }

  getChartTimeSec(): number {
    return this.getAudioTimeSec() - (this.chart?.metadata.offsetSec ?? 0);
  }
}
