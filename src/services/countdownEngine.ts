import { AudioPlayer, createAudioPlayer } from 'expo-audio';

import { CountdownConfig, CountdownDuration, CountdownState } from '../types';

export type CountdownListener = (state: CountdownState) => void;

const IDLE_STATE: CountdownState = {
  phase: 'idle',
  beatsRemaining: 0,
  totalBeats: 0,
  currentBeat: 0,
  displayValue: 0,
};

const BEATS_PER_BAR = 4;
// The count-in ticks once per second so the audible click lines up exactly with
// the on-screen number (3 → 2 → 1). One tick = one second = one click.
const TICK_MS = 1000;
const CLICK_READY_TIMEOUT_MS = TICK_MS;

interface CountIn {
  click: AudioPlayer | null;
  clickPending: boolean;
  missedClick: boolean;
  onFinished: (missedClick: boolean) => void;
}

let currentState: CountdownState = { ...IDLE_STATE };
const listeners = new Set<CountdownListener>();
let timerId: ReturnType<typeof setTimeout> | null = null;
let clickPlayer: AudioPlayer | null = null;
let cancelClickWait: (() => void) | null = null;
let startTimestamp = 0;
// Identifies the count-in currently allowed to run. `start` awaits the click
// asset before it schedules anything, so a second start (a double-tapped play,
// or a per-loop count-in landing on a manual play) — or a cancel — can arrive
// while an earlier one is suspended mid-await. Each start claims a fresh id and
// re-checks it after every await; a superseded run bails instead of scheduling
// a second tick loop over the same state, which would otherwise count down at
// double speed and fire `onFinished` twice.
let runId = 0;

function notify(state: CountdownState): void {
  for (const cb of listeners) {
    cb(state);
  }
}

// Total ticks (= seconds = clicks) for a count-in. Seconds-type durations map
// straight to seconds; bar-type durations expand to a beat per bar-quarter,
// each still a one-second tick.
export function computeTotalBeats(duration: CountdownDuration): number {
  if (duration.type === 'bars') {
    return duration.bars * BEATS_PER_BAR;
  }
  return Math.max(1, Math.round(duration.seconds));
}

function loadClick(): AudioPlayer | null {
  if (clickPlayer) return clickPlayer;
  try {
    clickPlayer = createAudioPlayer(require('../../assets/click.wav'));
  } catch {
    clickPlayer = null;
  }
  return clickPlayer;
}

function removeClick(): void {
  const target = clickPlayer;
  clickPlayer = null;
  try {
    target?.remove();
  } catch {
    // A failed player must not prevent the next count-in from trying again.
  }
}

async function waitForClick(target: AudioPlayer): Promise<boolean> {
  if (target.isLoaded) return true;

  return new Promise((resolve) => {
    let settled = false;
    const subscription = target.addListener(
      'playbackStatusUpdate',
      (status) => {
        if (status.error) finish(false);
        else if (status.isLoaded) finish(true);
      },
    );
    const timeout = setTimeout(() => finish(false), CLICK_READY_TIMEOUT_MS);
    cancelClickWait = () => finish(false);

    function finish(ready: boolean) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      cancelClickWait = null;
      resolve(ready);
      subscription.remove();
    }

    // Read again in case the player finished loading as we subscribed.
    if (target.isLoaded) finish(true);
  });
}

/**
 * Warm up the click sound ahead of time so the first beat isn't late while the
 * asset decodes. Safe to call repeatedly; a no-op once loaded.
 */
export async function preload(): Promise<void> {
  loadClick();
}

async function playClick(run: number, countIn: CountIn): Promise<void> {
  const target = countIn.click;
  if (!target) return;
  if (countIn.clickPending) {
    countIn.missedClick = true;
    return;
  }
  countIn.clickPending = true;
  const beat = currentState.currentBeat;
  try {
    await target.seekTo(0, 0, 0);
    if (run !== runId || currentState.phase !== 'counting') return;
    if (currentState.currentBeat === beat) target.play();
    else countIn.missedClick = true;
  } catch {
    countIn.missedClick = true;
  } finally {
    countIn.clickPending = false;
  }
}

// Schedule the next tick with drift correction: anchor every beat to the
// original start so accumulated setTimeout slop can't make the count-in drift.
// `run` is the id of the count-in this tick belongs to (see `runId`).
function scheduleNext(run: number, countIn: CountIn): void {
  const nextBeat = currentState.currentBeat + 1;
  const delay = Math.max(0, startTimestamp + nextBeat * TICK_MS - Date.now());
  timerId = setTimeout(() => {
    tick(run, countIn);
  }, delay);
}

function tick(run: number, countIn: CountIn): void {
  if (run !== runId) return;
  if (currentState.phase !== 'counting') return;

  // The just-elapsed second was the last one: time to play.
  if (currentState.beatsRemaining <= 1) {
    currentState = {
      phase: 'finished',
      beatsRemaining: 0,
      totalBeats: currentState.totalBeats,
      currentBeat: currentState.totalBeats,
      displayValue: 0,
    };
    notify(currentState);
    if (run === runId) {
      if (countIn.clickPending) removeClick();
      countIn.onFinished(countIn.missedClick || countIn.clickPending);
    }
    return;
  }

  const nextBeat = currentState.currentBeat + 1;
  const beatsRemaining = currentState.beatsRemaining - 1;
  currentState = {
    phase: 'counting',
    beatsRemaining,
    totalBeats: currentState.totalBeats,
    currentBeat: nextBeat,
    displayValue: beatsRemaining,
  };
  notify(currentState);

  if (run !== runId) return;
  scheduleNext(run, countIn);
  void playClick(run, countIn);
}

export async function start(
  config: CountdownConfig,
  onFinished: (missedClick: boolean) => void,
): Promise<void> {
  cancel();
  const run = ++runId;

  if (!config.enabled) {
    onFinished(false);
    return;
  }

  const totalBeats = computeTotalBeats(config.duration);

  const countIn: CountIn = {
    click: null,
    clickPending: false,
    missedClick: false,
    onFinished,
  };
  if (config.mode === 'metronome') {
    const target = loadClick();
    const ready = target
      ? await waitForClick(target).catch(() => false)
      : false;
    if (run !== runId) return;
    countIn.click = ready ? target : null;
    countIn.missedClick = !ready;
    if (!ready) removeClick();
  }

  startTimestamp = Date.now();
  currentState = {
    phase: 'counting',
    beatsRemaining: totalBeats,
    totalBeats,
    currentBeat: 0,
    displayValue: totalBeats,
  };
  notify(currentState);

  // Click on the very first second (the downbeat) so there's an immediate beat
  // instead of a silent gap before the first tick.
  if (run !== runId) return;
  scheduleNext(run, countIn);
  void playClick(run, countIn);
}

export function cancel(): void {
  // Retire the current run so a `start` still suspended on its click-asset
  // await can't schedule a tick loop after this cancel.
  runId++;
  cancelClickWait?.();
  if (timerId != null) {
    clearTimeout(timerId);
    timerId = null;
  }
  if (currentState.phase !== 'idle') {
    currentState = { ...IDLE_STATE };
    notify(currentState);
  }
}

export async function unload(): Promise<void> {
  cancel();
  removeClick();
}

export function subscribe(cb: CountdownListener): () => void {
  listeners.add(cb);
  cb(currentState);
  return () => {
    listeners.delete(cb);
  };
}

export function getState(): CountdownState {
  return currentState;
}
