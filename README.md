# AXIØN .axon chart engine

AXIØN Draft 1.0 の `.axon` 譜面を読み込み、ゲーム内で描画・判定できる
データ構造へ変換する TypeScript ライブラリです。

## ブラウザで遊ぶ

GitHub Pages: https://c-b-world.github.io/AXION/

選曲画面で曲と難易度（eazy〜chaos）を選んでプレイできます。収録曲は `examples/songs/` の `.axon` 譜面で、音源はブラウザで合成されます。
自分の `.axon` 譜面と音源ファイルも読み込めます。

## 実装済み

- メタデータ解析
  - `title`, `s-title`, `artist`, `charter`, `jacket`, `preview`, `bpm`, `song`, `off`, `h-key`, `diff`, `level`
  - `preview=42.500`（開始秒）または `preview=42.500,15.000`（開始秒,長さ）
  - 難易度表記は Draft 1.0 通り `eazy / normal / hard / expart / chaos`
  - `level` は1〜30の整数
- 6Keys 譜面解析
  - `0` 空スロット、`1`-`6` 通常ノーツ
  - `A`-`O` 幅広ノーツ
  - `[16]` 同時押し
  - `[1s] ... [1e]` ホールド
  - `[1d]` フリック
  - 幅広ホールド／フリック（例: `[Ad]`, `[As] ... [Ae]`）も同じ規則で解析
- 制御命令
  - `##START##`, `##FINISH##`
  - `##c-bpm=190##`
  - `##c-speed=1.5##`
  - `##c-beat=3/4##`
- 小節内のスロット数による等分割タイミング計算
- BPM 変更を反映した beat → 秒変換
- `c-speed` を積分した、速度変更時に跳ねないスクロール座標
- Web Audio の時計を基準にした音源同期
- 1 ファイル複数難易度（`diff` / `level` と譜面ブロックの繰り返し）
- ファイル選択／URL からの譜面＋音源読み込み
- タップ／フリック／ホールドの判定ステートマシン
  - PERFECT ±0.050秒、GREAT ±0.100秒、GOOD ±0.150秒、BAD ±0.200秒
- 100万点方式のスコア／コンボ計算（`AxonScoreTracker`）
- 行・列・該当行・修正ヒント付き診断
- ブラウザで遊べる最小デモ（`demo.html`）

## 使い方

```ts
import {
  AxonAudioPlayer,
  AxonJudge,
  formatAxonDiagnostics,
  loadAxonFiles,
  noteScrollDistance,
} from "./src/index";

const loaded = await loadAxonFiles(chartFile, audioFile);

if (!loaded.chart) {
  console.error(formatAxonDiagnostics(loaded.diagnostics, chartFile.name));
} else {
  const chart = loaded.chart;
  const player = new AxonAudioPlayer();
  await player.loadArrayBuffer(loaded.audioData!);
  const judge = new AxonJudge(chart);

  await player.play(chart);

  function frame() {
    const chartTimeSec = player.getChartTimeSec();
    judge.update(chartTimeSec);

    for (const note of chart.notes) {
      const distance = noteScrollDistance(chart, note, chartTimeSec);
      const y = judgementLineY - distance * pixelsPerScrollUnit;
      const x = note.laneStart * laneWidth;
      const width = note.width * laneWidth;
      // note.kind: "tap" | "flick" | "hold"
      // hold は note.endTimeSec まで描画する
    }

    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}
```

URL から読む場合:

```ts
import { loadAxonFromUrl } from "./src/index";

const loaded = await loadAxonFromUrl(
  "https://example.com/songs/sample/sample.axon",
);
// song=sample.ogg は同じディレクトリから取得される
```

## 複数難易度

共通メタデータは先頭に1回だけ書き、難易度ごとに `diff` / `level` と
`##START##`〜`##FINISH##` を繰り返します。

```axon
title="Sample"
artist="Composer"
charter="Charter"
jacket=jacket.png
preview=42.500,15.000
bpm=180
song=sample.ogg
off=0.000
h-key=6

diff=eazy
level=5
##START##
1000,
##FINISH##

diff=hard
level=18
##START##
123456,
##FINISH##
```

先頭の `charter` は全難易度共通の既定値です。難易度ごとに譜面作者が
違う場合は、その難易度の `diff` / `level` と一緒に `charter` を書くと
その難易度だけ上書きされます。

全難易度を読む場合は `parseAxonFile()`、1難易度だけ読む場合は
`parseAxon(source, { difficulty: "hard" })` を使います。ローダーは
`loaded.charts` に全難易度、`loaded.chart` に選択中（未指定なら最初）の
難易度を返します。サンプルは `examples/multi-difficulty.axon` です。

## ノーツデータ

各ノーツは次の情報を持ちます。

- `kind`: `tap` / `flick` / `hold`
- `laneStart`, `laneEnd`, `width`: 0 始まりのレーン範囲
- `beat`, `timeSec`, `audioTimeSec`
- ホールドのみ `endBeat`, `endTimeSec`, `endAudioTimeSec`
- `measureIndex`, `slotIndex`, `slotsInMeasure`
- `simultaneousGroupId`: 同時押しの接続線描画用
- `source.line`, `source.column`, `source.symbol`: エラー表示・エディタ連携用

## 決定済み仕様

Draft 1.0 で未確定だった点は、2026-12-17に次のように決定しています。
決定の経緯は `docs/OPEN_QUESTIONS.md` に記録しています。

1. 決定済み: 初期拍子は `4/4`。
2. 決定済み: 1 小節の長さは拍子で決まり、小節内のスロットで等分割する。
   例: 4/4 で 8 スロットなら 8 分音符刻み、3/4 で 6 スロットなら 8 分音符刻み。
3. BPM の 1 拍は四分音符として扱う。
4. 決定済み: `off` が正なら譜面の beat 0 が音源開始より後になる。
   つまり `audioTimeSec = chartTimeSec + off`。
5. 決定済み: 幅広ノーツは左から順に割り当てる。
   - `A`-`E`: 2 レーン幅、開始レーン 1-5
   - `F`-`I`: 3 レーン幅、開始レーン 1-4
   - `J`-`L`: 4 レーン幅、開始レーン 1-3
   - `M`-`N`: 5 レーン幅、開始レーン 1-2
   - `O`: 6 レーン幅
6. 決定済み: 幅広ノーツは範囲内のどれか 1 レーンで判定できる。
7. 決定済み: Draft 1.0 の `[1d]` はフリックとして扱う。押さえているだけでは
   判定されず、28px以上のスワイプが必要。方向は問わない。
8. 決定済み: ホールドには一定間隔の中間ティック判定がある。
   間隔は 0.25 拍ごと（開始・終点は除く）。
9. 決定済み: 小節途中の `c-bpm` / `c-speed` はそのスロット境界から即時有効。
10. 決定済み: `c-beat` は小節境界でのみ許可し、小節途中ではエラー。
11. 決定済み: `c-speed` は時間基準で、譜面時間に対する倍率として積分する。
12. 決定済み: `//` から行末までがコメント。引用符内の `//` は文字列として扱う。
13. 譜面構文は Draft 1.0 通り `d` のまま変更せず、内部の `kind` は
    `"flick"` として公開する。
14. 決定済み: ホールド終点で離すタイミングも判定し、途中離しは
    0.20秒以内に押し直せば継続できる。
15. 決定済み: ホールド中の別ノーツは同じレーンでも許可する。
    同時刻にレーン範囲が重なるノーツはエラー。
16. 決定済み: 判定幅は PERFECT ±0.050秒、GREAT ±0.100秒、
    GOOD ±0.150秒、BAD ±0.200秒。BADとMISSでコンボが切れる。
17. 決定済み: スコアは満点100万点。係数は PERFECT 1.0、GREAT 0.7、
    GOOD 0.4、BAD 0.1、MISS 0。ホールド開始・完了は各1、
    ティックは各0.1の重み。

## デモ

```sh
bun run demo
```

ブラウザで `http://localhost:5173/demo.html` を開き、
`examples/beyond-the-axis.axon` と任意の音源ファイルを選んでください。

PC 操作は `S D F J K L`（キー押下がフリック代わり）、スマホはタップ・長押し・
スワイプによるフリックです。

## テスト

```sh
bun test
bun run build
```

Draft 1.0 のサンプル譜面は `examples/beyond-the-axis.axon` にあります。
