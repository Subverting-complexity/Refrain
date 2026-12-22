import {
  AudioPlayer,
  AudioStatus,
  createAudioPlayer,
  setAudioModeAsync,
  setIsAudioActiveAsync,
} from 'expo-audio';
import type { EventSubscription } from 'expo-modules-core';
import { Platform } from 'react-native';

import * as bounds from './audioEngineBounds';
import { LoopBounds, MonitorWindow } from './audioEngineBounds';
import { createMarkerPersistence } from './audioEngineMarkers';
import { createBackgroundLoop } from './backgroundLoop';
import { cancel as cancelCountIn } from './countdownEngine';
import * as settingsStore from './settingsStore';
import {
  DEFAULT_SKIP_PREFERENCE,
  getSkipPreference,
  SkipPreference,
} from './skipIntervalStore';
import * as webAudioGain from './webAudioGain';
import * as webMediaSession from './webMediaSession';
import { CountdownConfig, PlaybackState, PlaybackStatus } from '../types';
import { errorMessage } from '../utils/errorMessage';

export type PlaybackListener = (state: PlaybackState) => void;

const VOLUME_SETTING_KEY = 'playback.volume';
const DEFAULT_VOLUME = 1;

// expo-audio reports time in seconds; the engine's public contract is in
// milliseconds (markers, positionMs/durationMs), so convert at the boundary.
const secToMs = (seconds: number): number => Math.round(seconds * 1000);
const STATUS_UPDATE_INTERVAL_MS = 50;
const msToSec = (ms: number): number => ms / 1000;

function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_VOLUME;
  return Math.max(0, Math.min(1, value));
}

let player: AudioPlayer | null = null;
let statusSubscription: EventSubscription | null = null;
const listeners = new Set<PlaybackListener>();
let markerA: number | null = null;
let markerB: number | null = null;
// Whether the A/B loop is armed. Defaults to on so setting both markers
// loops immediately; the user can toggle it off to play the region once and
// stop at B instead of rewinding. Reset to the default on every new track.
let loopEnabled = true;
// Optional handler invoked when the loop rewinds to A. When set (a per-loop
// count-in is configured), the engine pauses at A and hands off so the
// caller can run a lead-in before resuming. Null = loop continues seamlessly.
let onLoopRestart: (() => void) | null = null;
let loopCountIn: CountdownConfig | null = null;
let backgroundLoop: ReturnType<typeof createBackgroundLoop> = null;
let nativeBackgroundOwnsLoop = false;
let restoringForegroundSource = false;
let playRequest = 0;

// App-level playback volume (0..1). Applied to every loaded track and
// persisted so it survives reload and track changes.
let volume = DEFAULT_VOLUME;
// True once the current web track is routed through the Web Audio gain graph
// (iOS-Safari true attenuation). When false, volume goes through the
// AudioPlayer's `volume` property. Always false on native platforms.
let webGainActive = false;
// The id of the loaded track, used to key its persisted marker set. Null when
// no track is loaded or the loader was called without one (markers then live
// only in memory, as before). Set by loadTrack, cleared by unloadTrack.
let currentTrackId: string | null = null;

// The debounced marker-save unit. It owns its own timer and every call into
// `markerStore`; this module keeps the markers themselves and tells it how to
// read them. See `audioEngineMarkers.ts`.
const markerPersistence = createMarkerPersistence({
  getTrackId: () => currentTrackId,
  getMarkers: () => ({ markerA, markerB, loopEnabled }),
});

// --- Rolling monitor (marker-drag preview) ----------------------------------
// A transient preview mode: while a marker is being dragged, a short window
// around the marker loops so the user can hear where they are, then the prior
// transport state is restored on release. The monitor never mutates markerA/
// markerB/loopEnabled — it overrides the active loop region for its lifetime
// only. See startMonitor/updateMonitor/stopMonitor below.

/**
 * Shortest gap between two of the monitor's follow-seeks, in milliseconds.
 *
 * The follow-seek is the single most expensive thing a marker drag does. On
 * Android the player has to be driven from the main thread, so every seek is
 * work queued ahead of the frame that is trying to draw the marker the seek is
 * following. Measured on a 120Hz mid-range device, letting it run at the drag's
 * own throttled cadence — one per pointer batch, about twenty a second — took a
 * marker drag from a 12ms median frame to 20ms and a 90th percentile of 15ms to
 * 40ms. It was, after the transport writes, the whole of what made dragging a
 * marker feel worse than dragging the playhead.
 *
 * Nothing is lost by slowing it down, because twenty splices a second is not
 * something anyone can hear as position: a preview that re-cues four times a
 * second sounds like scrubbing, and one that re-cues twenty times a second
 * sounds like static. Between seeks the window still follows the marker, so the
 * bounds are always current and only the audio lags — the same graceful
 * degradation the web path has always run.
 */
const MONITOR_FOLLOW_INTERVAL_MS = 250;

// Whether the rolling monitor is currently previewing.
let monitorActive = false;
// When the monitor last re-cued, so the follow can be rate-limited. Zero means
// "no seek yet this preview", so the first follow is never held back.
let monitorFollowAt = 0;
// The current preview window in ms, clamped to the track, or null when idle.
let monitorWindow: MonitorWindow | null = null;
// Transport state captured at startMonitor, restored verbatim at stopMonitor.
let savedTransport: { positionMs: number; isPlaying: boolean } | null = null;
// True while stopMonitor's restore seek is in flight. The monitor window is
// already cleared by then, so without this the status handler would fall
// through to the A/B region and, if the preview sat at or past marker B,
// issue its own rewind — racing the restore and stealing the playhead the
// user had before the drag.
let restoringTransport = false;

function canRepeatWholeTrack(): boolean {
  return (
    Platform.OS !== 'web' &&
    loopEnabled &&
    (markerA == null || markerA === 0) &&
    markerB == null &&
    !monitorActive &&
    onLoopRestart == null
  );
}

// The native player can repeat its entire source while JavaScript is
// suspended. Marker ranges, the drag preview and count-ins need our handler.
function syncNativeRepeat(): void {
  if (!player || Platform.OS === 'web') return;
  const target = player;
  bestEffort(() => {
    const repeat = canRepeatWholeTrack();
    if (target.loop !== repeat) target.loop = repeat;
  });
  void syncBackgroundLoop();
}

function syncBackgroundLoop(durationMs = currentState.durationMs) {
  if (!backgroundLoop) return;
  const region =
    loopEnabled &&
    !monitorActive &&
    !restoringTransport &&
    !canRepeatWholeTrack()
      ? (regionBounds(durationMs) ?? trackLoopBounds(durationMs))
      : null;
  return backgroundLoop.update(
    durationMs > 0 ? region : null,
    durationMs,
    loopCountIn,
  );
}

// --- Lock-screen skip interception (native) ---------------------------------
// expo-audio 56 wires the lock-screen seek buttons entirely in native code: iOS
// sets `skipForwardCommand.preferredIntervals = [10.0]` and seeks the AVPlayer
// itself (ios/MediaController.swift); Android seeks by a `SEEK_INTERVAL_MS` of
// 10000 (service/AudioControlsService.kt). Neither interval is configurable and
// neither fires a JS callback, so a lock-screen press reaches us only as an
// unexplained jump in `playbackStatusUpdate`.
//
// To honour the user's skip preference — and to keep the playhead inside the
// A/B region, which the native seek knows nothing about — the engine spots that
// jump and re-seeks to the position the preference actually asked for. Web does
// not need any of this: `webMediaSession` registers real seek handlers that run
// our own skip path.
const NATIVE_LOCK_SCREEN_SKIP_MS = 10_000;

// How far a reported jump may sit from the native interval and still count as
// one. Generous enough to absorb a status tick landing mid-seek without
// being wide enough to swallow an ordinary playback advance.
const LOCK_SCREEN_SKIP_TOLERANCE_MS = 750;

// How many status updates a seek we issued ourselves may take to land before we
// stop waiting for it. Without a bound, a seek that resolves to a clamped
// position (track end, a rejected seek) would suppress detection forever.
const PENDING_SEEK_TICKS = 20;

// The position of the previous status update, used to measure a jump. Null
// before the first update of a track.
let lastReportedPositionMs: number | null = null;

// A seek this module issued, tracked so its arrival is never mistaken for a
// lock-screen press. Cleared once the reported position reaches it, or once the
// tick budget runs out.
let pendingSeek: { targetMs: number; ticksRemaining: number } | null = null;

/**
 * Record a seek we are about to perform, so the resulting jump in
 * `playbackStatusUpdate` is recognised as ours. Native-only bookkeeping; the
 * detection it feeds never runs on web.
 */
function markInternalSeek(targetMs: number): void {
  pendingSeek = { targetMs, ticksRemaining: PENDING_SEEK_TICKS };
}

/** Seek the player and record it as internal. */
async function seekInternal(targetMs: number): Promise<void> {
  if (!player) return;
  cancelPendingLoopCountIn();
  supersedeLoopRewind();
  markInternalSeek(targetMs);
  await player.seekTo(msToSec(targetMs));
}

interface LoopRewind {
  resumeAtEnd: boolean;
  superseded: boolean;
}

let pendingLoopRewind: LoopRewind | null = null;

// The seek may already be in the native queue. Guard its eventual handoff or
// resume while continuing to suppress duplicate boundary updates.
function supersedeLoopRewind(): void {
  if (pendingLoopRewind) pendingLoopRewind.superseded = true;
}

/**
 * Start or stop playback and keep the OS media overlay in step.
 *
 * On web the overlay's state is a value we publish, not something the browser
 * derives, so every transport change has to go through here. The exported
 * play/pause mirrored it, but the engine's own changes — stopping at marker B
 * with the loop disarmed, pausing at A to hand off to a count-in, resuming
 * after the track ran out, restoring the transport after a marker drag — did
 * not. The overlay then claimed the opposite of what was happening, and a
 * hardware media key sent the action for that wrong state: pressing play on a
 * paused track dispatched `pause`, so the key appeared dead. Native derives
 * the state from the player itself and needs none of this.
 */
function startPlayback(target: AudioPlayer): void {
  target.play();
  if (Platform.OS === 'web') webMediaSession.setPlaybackState('playing');
}

function stopPlayback(target: AudioPlayer): void {
  playRequest += 1;
  supersedeLoopRewind();
  target.pause();
  if (Platform.OS === 'web') webMediaSession.setPlaybackState('paused');
}

/**
 * Publish a failed background seek as an error — but only while the player it
 * was issued against is still the live one.
 *
 * Releasing a player rejects any seek already in flight, and teardown has by
 * then reset `currentState` to idle. Reporting unconditionally would stamp an
 * error over that idle state, and because `subscribe` replays `currentState`
 * to every new subscriber, the *next* track would open showing the previous
 * track's teardown error.
 */
function reportSeekFailure(target: AudioPlayer | null, err: unknown): void {
  if (player !== target) return;
  currentState = {
    ...currentState,
    status: 'error',
    lastError: errorMessage(err),
  };
  notify(currentState);
}

/**
 * Runs a step whose failure the caller has already decided is acceptable, and
 * swallows anything it throws.
 *
 * Teardown is where most of these live. Unloading a track pauses the player,
 * drops the lock-screen controls, removes the player and releases audio focus,
 * and every one of those can fail on a native hiccup or on a player that was
 * released underneath us. None of them may stop the ones after it: a failed
 * `remove()` that aborted the sequence would leave a resident, audible player,
 * which is the exact outcome unloading exists to prevent.
 *
 * Naming the pattern makes the decision visible. A bare `try`/`catch` with an
 * empty body reads like an oversight, and there is no way to tell at a glance
 * whether the silence was intended. `bestEffort(...)` says it was, and says it
 * the same way every time. Each call site still carries its own comment for
 * *why* that particular step is safe to lose.
 */
function bestEffort(step: () => void): void {
  try {
    step();
  } catch {
    // By design. See the doc comment above.
  }
}

/**
 * {@link bestEffort} for a step that returns a promise: a rejection is
 * swallowed the same way a throw is.
 */
async function bestEffortAsync(step: () => Promise<unknown>): Promise<void> {
  try {
    await step();
  } catch {
    // By design. See {@link bestEffort}.
  }
}

/**
 * The persisted skip preference, or the default when storage is unreachable.
 * A failed settings read must never break the transport — the buttons still
 * have to move the playhead.
 */
function readSkipPreference(): SkipPreference {
  try {
    return getSkipPreference();
  } catch {
    return DEFAULT_SKIP_PREFERENCE;
  }
}

/**
 * The internal `HTMLAudioElement` backing an expo-audio web player, or null when
 * unavailable. Relies on the private `media` field, so it is guarded heavily:
 * a missing field or an expo-audio internal change yields null and the caller
 * falls back to the native volume path.
 */
function getWebMediaElement(p: AudioPlayer): HTMLMediaElement | null {
  if (Platform.OS !== 'web') return null;
  if (typeof HTMLMediaElement === 'undefined') return null;
  const candidate = (p as unknown as { media?: unknown }).media;
  return candidate instanceof HTMLMediaElement ? candidate : null;
}

const IDLE_STATE: Omit<PlaybackState, 'volume' | 'loopEnabled'> = {
  status: 'idle',
  positionMs: 0,
  durationMs: 0,
  markerA: null,
  markerB: null,
};

function idleState(): PlaybackState {
  return { ...IDLE_STATE, volume, loopEnabled };
}

let currentState: PlaybackState = idleState();

/**
 * Deliver a state to one listener without letting its failure out. Most
 * notifications originate inside expo-audio's native `playbackStatusUpdate`
 * callback, and the initial replay happens inside a subscriber's `useEffect` —
 * neither is a place a consumer's throw should surface.
 */
function emit(cb: PlaybackListener, state: PlaybackState): void {
  try {
    cb(state);
  } catch {
    // A subscriber's failure is its own; playback carries on.
  }
}

function notify(state: PlaybackState): void {
  // Iterate a snapshot, and isolate each listener, so one that throws (a
  // consumer setting state after unmount, a caller bug) can neither cut the
  // fan-out short — leaving later subscribers stuck on a stale transport — nor
  // escape into the native event emitter. The snapshot also makes subscribing
  // or unsubscribing from inside a callback safe: either takes effect on the
  // next notify rather than mutating the set mid-pass.
  for (const cb of [...listeners]) {
    emit(cb, state);
  }
}

/**
 * Whether an `isLoaded: false` report is a loaded track re-buffering rather
 * than no track at all.
 *
 * Every seek puts the Android player into a short buffer, and expo-audio
 * reports `isLoaded: false` for the two to four status ticks it lasts —
 * while still carrying a usable `currentTime` and `duration`. Reading that as
 * "nothing is loaded" published an idle transport with a zero length nine times
 * a second throughout a scrub, which is not merely a wasted render: at zero
 * duration the marker overlay draws nothing, so the A and B flags, their lines
 * and the loop wash vanished and came back several times a second, every marker
 * control greyed itself out on the idle status, and the seek bar's fill
 * collapsed. That flicker is what a drag on this screen actually looked like.
 *
 * A player that has never loaded reports no duration either, so the length is
 * what separates the two cases: a track we already know the length of, backed
 * by a live player, is loaded and busy.
 */
function isRebuffering(status: AudioStatus): boolean {
  return (
    player != null &&
    currentState.durationMs > 0 &&
    Number.isFinite(status.duration) &&
    status.duration > 0
  );
}

function parseStatus(status: AudioStatus): PlaybackState {
  if (!status.isLoaded) {
    if (!isRebuffering(status)) {
      return { ...IDLE_STATE, markerA, markerB, loopEnabled, volume };
    }
    // Keep the transport we already had. A buffer between two frames of a
    // scrub is not a state the user has any use for being told about, and
    // publishing one flipped every control that keys on the status.
    return {
      status: currentState.status === 'idle' ? 'loading' : currentState.status,
      positionMs: Number.isFinite(status.currentTime)
        ? secToMs(status.currentTime)
        : currentState.positionMs,
      durationMs: secToMs(status.duration),
      markerA,
      markerB,
      loopEnabled,
      volume,
    };
  }

  let playbackStatus: PlaybackStatus = 'paused';
  if (status.playing) {
    playbackStatus = 'playing';
  } else if (status.isBuffering) {
    playbackStatus = 'loading';
  }

  return {
    status: playbackStatus,
    positionMs: secToMs(status.currentTime),
    durationMs: secToMs(status.duration),
    markerA,
    markerB,
    loopEnabled,
    volume,
  };
}

/**
 * Classify the playhead movement in a status update: a jump matching the native
 * lock-screen interval, with no seek of ours outstanding, is a lock-screen
 * press. Returns the direction and the position it started from, or null when
 * the movement is ordinary playback, our own seek, or off-platform.
 *
 * Always run, even when the answer is null — it owns the bookkeeping that makes
 * the next call meaningful.
 */
function detectLockScreenSkip(
  status: AudioStatus,
  positionMs: number,
): { direction: 1 | -1; fromMs: number } | null {
  const previous = lastReportedPositionMs;
  lastReportedPositionMs = positionMs;

  if (pendingSeek) {
    const landed =
      Math.abs(positionMs - pendingSeek.targetMs) <=
      LOCK_SCREEN_SKIP_TOLERANCE_MS;
    pendingSeek.ticksRemaining -= 1;
    if (landed || pendingSeek.ticksRemaining <= 0) pendingSeek = null;
    // A seek of ours is in flight or has just landed: whatever moved the
    // playhead, it was us.
    return null;
  }

  // Web drives the OS controls through real `mediaSession` handlers, so there
  // is no unexplained jump to interpret there.
  if (Platform.OS === 'web') return null;
  // The monitor re-seeks continuously to follow a dragged marker; those jumps
  // are the preview working, not a lock-screen press.
  if (monitorActive) return null;
  if (!status.isLoaded || status.didJustFinish) return null;
  if (previous == null) return null;

  // On an approximately 10-second track, a native wrap can look like the
  // lock-screen skip interval. Let the player continue from the beginning.
  if (
    status.loop &&
    status.playing &&
    previous >= secToMs(status.duration) - LOCK_SCREEN_SKIP_TOLERANCE_MS &&
    positionMs <= LOCK_SCREEN_SKIP_TOLERANCE_MS
  ) {
    return null;
  }

  // The same applies to a marker range the native player repeats while locked.
  if (nativeBackgroundOwnsLoop) {
    const region = regionBounds() ?? trackLoopBounds(currentState.durationMs);
    if (
      region &&
      previous >= region.b - LOCK_SCREEN_SKIP_TOLERANCE_MS &&
      positionMs <= region.a + LOCK_SCREEN_SKIP_TOLERANCE_MS
    ) {
      return null;
    }
  }

  const delta = positionMs - previous;
  const offBy = Math.abs(Math.abs(delta) - NATIVE_LOCK_SCREEN_SKIP_MS);
  if (offBy > LOCK_SCREEN_SKIP_TOLERANCE_MS) return null;

  return { direction: delta > 0 ? 1 : -1, fromMs: previous };
}

async function completeLoopRewind(
  target: AudioPlayer,
  region: LoopBounds,
  monitoring: boolean,
  countIn: (() => void) | null,
  rewind: LoopRewind,
): Promise<void> {
  try {
    markInternalSeek(region.a);
    // iOS otherwise allows the seek to land on either side of marker A.
    await target.seekTo(msToSec(region.a), 0, 0);

    if (pendingLoopRewind !== rewind || rewind.superseded) return;
    const monitor = monitorBounds();
    const activeRegion =
      monitor ?? regionBounds() ?? trackLoopBounds(currentState.durationMs);
    if (
      (monitor != null) !== monitoring ||
      activeRegion?.a !== region.a ||
      activeRegion.b !== region.b
    ) {
      return;
    }
    if (!monitoring && (!loopEnabled || countIn !== onLoopRestart)) return;

    if (countIn) countIn();
    // A player parked at its natural end ignores play until the seek lands.
    else if (rewind.resumeAtEnd) startPlayback(target);
  } catch (err) {
    if (countIn && pendingLoopRewind === rewind) cancelPendingLoopCountIn();
    if (!rewind.superseded) reportSeekFailure(target, err);
  } finally {
    if (pendingLoopRewind === rewind) pendingLoopRewind = null;
  }
}

function onPlaybackStatusUpdate(status: AudioStatus): void {
  const nativeOwnsLoop =
    (status as AudioStatus & { refrainBackgroundLoop?: boolean })
      .refrainBackgroundLoop === true;
  if (nativeOwnsLoop !== nativeBackgroundOwnsLoop) {
    nativeBackgroundOwnsLoop = nativeOwnsLoop;
    restoringForegroundSource = !nativeOwnsLoop;
    lastReportedPositionMs = null;
    pendingSeek = null;
    supersedeLoopRewind();
    // Only a loop's own count-in moves to the native lead-in. Any other
    // count-in, or a play still in progress, must finish here or the track
    // would never start.
    if (nativeOwnsLoop && backgroundLoop?.isCountInPending()) {
      playRequest += 1;
      cancelPendingLoopCountIn();
      cancelCountIn();
    }
  }
  if (status.error) {
    currentState = {
      status: 'error',
      positionMs: 0,
      durationMs: 0,
      markerA,
      markerB,
      loopEnabled,
      volume,
      lastError: errorMessage(status.error),
    };
    notify(currentState);
    return;
  }

  // Both native source swaps can emit an unloaded snapshot. Keep the
  // original track duration through that gap so the screen doesn't tear
  // down the count-in settings as the app locks or unlocks.
  if (!status.isLoaded && (nativeOwnsLoop || restoringForegroundSource)) return;
  restoringForegroundSource = false;

  const newState = parseStatus(status);

  // A lock-screen press reaches us only as an unexplained jump (see the
  // NATIVE_LOCK_SCREEN_SKIP_MS notes above). Redirect it to the skip the user
  // actually configured, clamped to the active region.
  const lockScreenSkip = detectLockScreenSkip(status, newState.positionMs);
  if (lockScreenSkip && player) {
    const target = skipTargetMs(
      lockScreenSkip.direction,
      lockScreenSkip.fromMs,
    );
    // Nothing to correct when the native interval already lands where the
    // preference asks — a 10s setting inside an ample region.
    if (Math.abs(target - newState.positionMs) > 1) {
      const seeking = player;
      seekInternal(target).catch((err: unknown) => {
        reportSeekFailure(seeking, err);
      });
      // Publish the corrected position immediately so the UI never flashes the
      // native interval's landing spot on the way past.
      currentState = { ...newState, positionMs: target };
      notify(currentState);
      return;
    }
  }

  // The native player handles the loop boundary while it owns the source.
  if (nativeOwnsLoop) {
    currentState = newState;
    notify(currentState);
    return;
  }

  if (status.isLoaded && status.didJustFinish) {
    newState.status = 'paused';
    newState.positionMs = newState.durationMs;
  }

  // The real duration arrives here, after the markers were restored against a
  // length nobody knew yet. Reconcile them once it is known: a marker past the
  // end is unreachable, and leaving it in place would show the reader a B flag
  // beyond the end of their waveform and save that value straight back.
  reconcileMarkersToDuration(newState.durationMs);
  newState.markerA = markerA;
  newState.markerB = markerB;
  if (status.isLoaded && newState.durationMs !== currentState.durationMs) {
    void syncBackgroundLoop(newState.durationMs);
  }

  // The monitor window, when active, overrides the A/B region: the preview
  // loops its own window and always rewinds (it ignores the loop toggle and
  // any per-loop count-in handler), so a marker drag previews cleanly without
  // touching the user's loop settings. With no complete A/B region, an armed
  // loop still repeats — the whole track, or A to the end when only A is set —
  // so looping works whether or not markers are placed.
  const monitor = monitorBounds();
  const region =
    status.loop && canRepeatWholeTrack() && !status.didJustFinish
      ? null
      : (monitor ?? regionBounds() ?? trackLoopBounds(newState.durationMs));
  // Which outcome the boundary calls for is a question about values, so the
  // choice lives in `audioEngineBounds` where it can be covered as a table.
  // What stays here is the sequencing: the seeks, stops and notifications.
  const boundaryAction = bounds.loopBoundaryAction({
    isLoaded: status.isLoaded,
    playing: status.playing,
    didJustFinish: status.didJustFinish,
    positionMs: newState.positionMs,
    region,
    monitorOverridesRegion: monitor != null,
    loopEnabled,
    hasCountInHandler: onLoopRestart != null,
    hasPlayer: player != null,
    restoringTransport,
  });
  if (boundaryAction !== 'none' && region != null && player != null) {
    if (boundaryAction === 'stop-at-b') {
      // Loop disarmed: play the A..B region once, then stop at B. The next
      // play() restarts from A (see play()).
      stopPlayback(player);
      currentState = { ...newState, positionMs: region.b, status: 'paused' };
      notify(currentState);
      return;
    }

    if (pendingLoopRewind) {
      // B can be near the natural end. If the player gets there while the
      // rewind is pending, the existing seek must resume playback when done.
      if (status.didJustFinish) pendingLoopRewind.resumeAtEnd = true;
      return;
    }

    const target = player;
    const countIn =
      boundaryAction === 'hand-off-to-count-in' ? onLoopRestart : null;
    if (countIn) {
      stopPlayback(target);
      backgroundLoop?.setCountInPending(true);
    }

    const rewind: LoopRewind = {
      resumeAtEnd: boundaryAction === 'rewind-and-resume',
      superseded: false,
    };
    pendingLoopRewind = rewind;
    // Publish A immediately so the cursor does not stall beyond B.
    currentState = {
      ...newState,
      positionMs: region.a,
      status: countIn ? 'paused' : 'playing',
    };
    void completeLoopRewind(target, region, monitor != null, countIn, rewind);
    notify(currentState);
    return;
  }

  currentState = newState;
  notify(currentState);
}

// --- Lifecycle serialization -------------------------------------------------
// loadTrack and unloadTrack each run a chain of awaits over the same singleton
// (player, statusSubscription, currentTrackId). If two are allowed to interleave
// — a back-then-tap, a double-tapped track that stacks two player screens, or
// fast switching — two `createAudioPlayer` calls race: the module ends up
// pointing at one player while the other is orphaned (still loaded, its status
// subscription overwritten so it can never be removed, and unreachable by
// play/pause/stop), or a late-finishing unload nulls the reference to the live
// player. Both surface as two tracks overlapping with no way to stop them.
//
// To make that impossible, every load/unload is funnelled through a single
// promise chain so they run strictly one-at-a-time. The internal *Impl
// functions hold the real work and call each other directly (never the
// enqueued public wrappers, which would deadlock on the chain).
let lifecycleChain: Promise<unknown> = Promise.resolve();

function enqueueLifecycle<T>(op: () => Promise<T>): Promise<T> {
  // Run `op` after whatever is already queued, regardless of how the prior op
  // settled. Keep the chain alive with a settled promise so one failure can't
  // poison every later load/unload.
  const result = lifecycleChain.then(op, op);
  lifecycleChain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export function loadTrack(
  uri: string,
  trackId?: string,
  trackName?: string,
): Promise<void> {
  return enqueueLifecycle(() => loadTrackImpl(uri, trackId, trackName));
}

export function unloadTrack(): Promise<void> {
  return enqueueLifecycle(() => unloadTrackImpl());
}

async function loadTrackImpl(
  uri: string,
  trackId?: string,
  trackName?: string,
): Promise<void> {
  // Held outside the try so the catch can release a player that was created
  // but never published to `player` — a throw between the two (on native,
  // `setActiveForLockScreen` can fail on a permission or media-session
  // problem) would otherwise strand a fully loaded native player that
  // nothing can reach, and every retry would strand another.
  let created: AudioPlayer | null = null;
  try {
    await unloadTrackImpl();
    // Associate this load with its track so marker changes persist and the
    // saved set can be restored below. Without an id, markers stay in-memory.
    currentTrackId = trackId ?? null;

    currentState = {
      status: 'loading',
      positionMs: 0,
      durationMs: 0,
      markerA: null,
      markerB: null,
      loopEnabled,
      volume,
    };
    notify(currentState);

    await setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: true,
      interruptionMode: 'doNotMix',
    });

    const newPlayer = createAudioPlayer(
      { uri },
      {
        updateInterval: STATUS_UPDATE_INTERVAL_MS,
        keepAudioSessionActive: Platform.OS === 'ios',
      },
    );
    created = newPlayer;
    // Seed the current volume so the very first frame plays at the persisted
    // level; setVolume() handles later live changes.
    newPlayer.volume = volume;
    // Register this player for lock screen / Now Playing controls on native so
    // the user can play, pause, skip, and seek from the lock screen and Control
    // Centre. Requires interruptionMode: 'doNotMix' (set above) per expo-audio
    // docs.
    //
    // The seek buttons run expo-audio's own fixed 10s seek; the status handler
    // catches the resulting jump and redirects it to the configured skip (see
    // NATIVE_LOCK_SCREEN_SKIP_MS). The buttons are still drawn with a "10"
    // glyph — iOS renders them from `preferredIntervals`, Android from
    // ICON_SKIP_*_10 — which nothing on the JS side can change.
    if (Platform.OS !== 'web') {
      newPlayer.setActiveForLockScreen(
        true,
        { title: trackName, artist: 'Refrain' },
        { showSeekForward: true, showSeekBackward: true },
      );
    }
    statusSubscription = newPlayer.addListener(
      'playbackStatusUpdate',
      onPlaybackStatusUpdate,
    );
    player = newPlayer;
    if (Platform.OS !== 'web') {
      backgroundLoop = createBackgroundLoop(newPlayer, uri);
    }

    // On web, try to route through a Web Audio gain graph so volume actually
    // attenuates on iOS Safari. On success the media element plays at full
    // volume and gain does the attenuation, avoiding double-application on
    // desktop. Any failure falls back to the player's `volume` property.
    webGainActive = false;
    const media = getWebMediaElement(newPlayer);
    if (media && webAudioGain.attach(media)) {
      try {
        media.volume = 1;
        webAudioGain.setGain(volume);
        webGainActive = true;
      } catch {
        webAudioGain.detach();
        webGainActive = false;
      }
    }

    // On web, wire the OS media controls (media overlay, hardware keys) to the
    // transport. Native gets the equivalent from setActiveForLockScreen above;
    // web only has navigator.mediaSession, so without this the web build has no
    // media-key support. Best-effort and self-guarded — a no-op off-web.
    if (Platform.OS === 'web') {
      webMediaSession.setMetadata({ title: trackName, artist: 'Refrain' });
      // Each transport call can reject — they all reach `player.seekTo`, which
      // rejects against a released player. `void` discards the value but
      // attaches no rejection handler, so a media key pressed while the tab is
      // being backgrounded would raise an unhandled rejection out of a no-op.
      // A failed media-key press is not worth reporting; swallow it.
      webMediaSession.setHandlers({
        play: () => {
          void play().catch(() => undefined);
        },
        pause: () => {
          void pause().catch(() => undefined);
        },
        stop: () => {
          void stop().catch(() => undefined);
        },
        seekBackward: () => {
          void skipBack().catch(() => undefined);
        },
        seekForward: () => {
          void skipForward().catch(() => undefined);
        },
      });
      webMediaSession.setPlaybackState('paused');
    }

    // Restore saved markers last, after the load's reset so they aren't
    // clobbered. Silent and best-effort; no-op without a track id or saved row.
    if (currentTrackId != null) {
      const saved = await markerPersistence.restore(currentTrackId);
      if (saved) {
        markerA = saved.markerA;
        markerB = saved.markerB;
        loopEnabled = saved.loopEnabled;
        currentState = { ...currentState, markerA, markerB, loopEnabled };
        notify(currentState);
      }
    }
    syncNativeRepeat();
  } catch (err) {
    // Release a player that never became the live one, and drop any listener
    // that was attached to it, so a failed load leaves nothing behind.
    if (created && player !== created) {
      // Both are best-effort so the original load failure is what surfaces,
      // not whatever the teardown of a half-built player throws.
      const orphan = created;
      bestEffort(() => statusSubscription?.remove());
      statusSubscription = null;
      bestEffort(() => orphan.remove());
    }
    // The id was claimed before the load could fail. Leaving it set would let
    // a later marker edit schedule a save against a track that never loaded.
    currentTrackId = null;
    currentState = {
      status: 'error',
      positionMs: 0,
      durationMs: 0,
      markerA: null,
      markerB: null,
      loopEnabled,
      volume,
      lastError: errorMessage(err),
    };
    notify(currentState);
  }
}

export async function play(): Promise<void> {
  // Snapshot the player, as `stop` does. Everything below awaits, and a
  // teardown or a load of a different track can land in the gap: `player`
  // may be null by the time we get back (crash), or it may be a *different*
  // track's player (which would start that track at this one's marker A).
  // Comparing the snapshot against the live binding after each await is the
  // only way to tell — TypeScript keeps the narrowing across `await` for a
  // mutable module binding, so it cannot catch this.
  const target = player;
  if (!target) return;
  const request = ++playRequest;
  cancelPendingLoopCountIn();
  const rewindWasPending = pendingLoopRewind != null;
  supersedeLoopRewind();
  // Resume the audio graph on this user gesture so iOS's autoplay policy
  // can't leave the rerouted output silently suspended.
  if (webGainActive) webAudioGain.resume();

  // Explicitly (re)claim the audio session before playing. With
  // interruptionMode 'doNotMix', activating the session interrupts any other
  // app's audio (music, podcasts) — which is what the user expects when they
  // hit play. Crucially this also re-activates after stop()/unload deactivated
  // the session, so a play following a stop still grabs focus rather than
  // leaving another app's audio running underneath. Best-effort and native-
  // only: a failure here must never block playback. (On web, session focus is
  // managed by the browser.)
  if (Platform.OS !== 'web') {
    // Fall through to play regardless: worst case the track plays without
    // having taken focus from whatever else is making sound.
    await bestEffortAsync(() => setIsAudioActiveAsync(true));
  }

  if (player !== target || request !== playRequest) return;
  if (backgroundLoop && !nativeBackgroundOwnsLoop) {
    await syncBackgroundLoop();
    if (player !== target || request !== playRequest) return;
  }

  const region = regionBounds();
  if (region) {
    // With an A/B region set, playback is confined to it: (re)start from A
    // whenever the playhead sits outside [A, B) — so a one-shot that stopped
    // at B, or a fresh play before A, begins at the loop start. A pause in
    // the middle of the region still resumes in place.
    if (
      rewindWasPending ||
      currentState.positionMs < region.a ||
      currentState.positionMs >= region.b
    ) {
      await seekInternal(region.a);
    }
  } else if (
    rewindWasPending ||
    (currentState.status === 'paused' &&
      currentState.positionMs >= currentState.durationMs &&
      currentState.durationMs > 0)
  ) {
    // Same reasoning as `trackLoopBounds`: a restored A past the end would
    // seek to a point the player clamps back to the end, so Play would appear
    // to do nothing.
    await seekInternal(usableMarkerA(currentState.durationMs));
  }
  if (player !== target || request !== playRequest) return;
  startPlayback(target);
}

export async function pause(): Promise<void> {
  cancelPendingLoopCountIn();
  if (!player) return;
  stopPlayback(player);
}

export async function stop(): Promise<void> {
  cancelPendingLoopCountIn();
  playRequest += 1;
  const outgoing = player;
  if (!outgoing) return;
  // Counted like any other deliberate stop, so a loop restart still waiting on
  // its rewind cannot resume the track the user just stopped. Recorded before
  // the best-effort block below, because the intent to stop stands whether or
  // not the pause reaches a still-live player.
  supersedeLoopRewind();
  // expo-audio has no stop(); emulate by pausing and rewinding. stop() runs
  // unserialized relative to load/unload, so the player can be removed
  // mid-call (e.g. tapping Stop then immediately navigating away) — pausing or
  // seeking a released player would reject. Best-effort so that race can never
  // surface as an unhandled rejection: the player may have been released
  // mid-stop, in which case there is nothing left to pause or rewind and
  // nothing to report.
  await bestEffortAsync(async () => {
    outgoing.pause();
    markInternalSeek(markerA ?? 0);
    await outgoing.seekTo(msToSec(markerA ?? 0));
  });
  // Deactivate the audio session so iOS/Android restores focus to other apps
  // (music, podcasts, etc.). pause() intentionally leaves the session active so
  // a quick resume doesn't re-interrupt; stop() is a deliberate "done" action.
  if (Platform.OS !== 'web') {
    // A failed deactivate must not reject: audio is already paused, so the
    // only cost is that other apps regain focus a moment later than intended.
    await bestEffortAsync(() => setIsAudioActiveAsync(false));
  } else {
    // Web has no audio session to release; mirror the native "done" intent by
    // clearing the OS overlay's active-playback state rather than leaving it
    // showing a (resumable) paused track.
    webMediaSession.setPlaybackState('none');
  }
}

/**
 * The arithmetic these delegate to lives in `audioEngineBounds.ts`, where it
 * is a pure function of its arguments and can be unit-tested without driving
 * a player through the expo-audio mock. What stays here is the binding: each
 * one reads the module state the rule needs. Call sites are unchanged.
 */

/** @see bounds.regionBounds */
function regionBounds(durationMs = currentState.durationMs): LoopBounds | null {
  return bounds.regionBounds({
    markerA,
    markerB,
    durationMs,
  });
}

/** @see bounds.trackLoopBounds */
function trackLoopBounds(durationMs: number): LoopBounds | null {
  return bounds.trackLoopBounds({ loopEnabled, markerA, durationMs });
}

/**
 * Bring restored markers inside the track once its real length is known, and
 * queue a save when that changed anything.
 *
 * `bounds.reconcileMarkersToDuration` decides; this applies. Splitting them
 * that way is what lets the rule be tested without a store or a player, and
 * it keeps the marker variables assigned in one place.
 */
function reconcileMarkersToDuration(durationMs: number): void {
  const next = bounds.reconcileMarkersToDuration({
    markerA,
    markerB,
    durationMs,
  });
  if (!next.changed) return;
  markerA = next.markerA;
  markerB = next.markerB;
  syncNativeRepeat();
  markerPersistence.schedule();
}

/** @see bounds.usableMarkerA */
function usableMarkerA(durationMs: number): number {
  return bounds.usableMarkerA({ markerA, durationMs });
}

/** @see bounds.monitorBounds */
function monitorBounds(): LoopBounds | null {
  return bounds.monitorBounds({ monitorActive, monitorWindow });
}

/** @see bounds.computeMonitorWindow */
function computeMonitorWindow(centerMs: number): MonitorWindow {
  return bounds.computeMonitorWindow({
    centerMs,
    durationMs: currentState.durationMs,
  });
}

export async function seekTo(positionMs: number): Promise<void> {
  if (!player) return;
  // Named `region` rather than `bounds`: that name now belongs to the
  // arithmetic module imported at the top of the file.
  const region = regionBounds();
  const target = region
    ? Math.max(region.a, Math.min(positionMs, region.b))
    : positionMs;
  await seekInternal(target);
}

/**
 * Where a skip in `direction` from `fromMs` should land under the current
 * preference. The preference is read here — best-effort, falling back to the
 * default — and handed to the arithmetic, so the rule itself does not depend
 * on storage.
 */
function skipTargetMs(direction: 1 | -1, fromMs: number): number {
  return bounds.skipTargetMs({
    direction,
    fromMs,
    preference: readSkipPreference(),
    markerA,
    markerB,
    durationMs: currentState.durationMs,
  });
}

async function applySkip(direction: 1 | -1): Promise<void> {
  if (!player) return;
  await seekInternal(skipTargetMs(direction, currentState.positionMs));
}

/**
 * Skip backwards by the user's configured amount — or to the start of the
 * active region in `full` mode. Movement is clamped to the active A/B region
 * when one is set, otherwise to the full track, so skip works "within A and B"
 * with markers set and across the whole track otherwise.
 *
 * The engine reads the preference itself rather than taking a delta, so the
 * transport buttons and the lock screen cannot drift apart.
 */
export function skipBack(): Promise<void> {
  return applySkip(-1);
}

/** Skip forwards by the configured amount, or to the end of the active region. */
export function skipForward(): Promise<void> {
  return applySkip(1);
}

/**
 * Begin a rolling monitor preview around `centerMs`: seek to a short window
 * `[centerMs-2000, centerMs+2000]` (clamped to the track) and loop it so the
 * user hears where a marker sits while dragging it. The transport state
 * (playhead position and whether playback was running) is captured on the
 * first call and restored exactly by `stopMonitor`.
 *
 * The preview overrides the A/B loop region for its lifetime but never mutates
 * `markerA`/`markerB`/`loopEnabled`. Calling `startMonitor` again while already
 * monitoring just moves the window (the captured transport state is kept), so
 * it is safe to treat repeated starts as updates.
 */
export async function startMonitor(centerMs: number): Promise<void> {
  const target = player;
  if (!target) return;
  const wasActive = monitorActive;
  const priorWindow = monitorWindow;
  if (!monitorActive) {
    // Capture the prior transport once, on entry, so a second startMonitor
    // (or any updateMonitor) can't overwrite the state we must restore.
    savedTransport = {
      positionMs: currentState.positionMs,
      isPlaying: currentState.status === 'playing',
    };
    monitorActive = true;
    monitorFollowAt = 0;
  }
  monitorWindow = computeMonitorWindow(centerMs);
  syncNativeRepeat();
  // Resume the web audio graph on this gesture so the preview isn't left
  // silently suspended by the autoplay policy (mirrors play()).
  if (webGainActive) webAudioGain.resume();
  try {
    await seekInternal(monitorWindow.start);
  } catch (err) {
    // The monitor flag is committed before the seek, so a rejection here
    // would otherwise leave the engine monitoring forever: `monitorBounds`
    // takes precedence over the A/B region, so the user's loop would be
    // silently replaced by a 4-second window until the track was reloaded.
    // Roll back to whatever was in force before this call.
    monitorActive = wasActive;
    monitorWindow = priorWindow;
    if (!wasActive) savedTransport = null;
    syncNativeRepeat();
    throw err;
  }
  if (player !== target) return;
  startPlayback(target);
}

/**
 * Move the rolling monitor to follow a new center position. Safe to call at the
 * drag-throttle rate (~20/sec) — the window always moves, and the seek that
 * makes the audio catch up is rate-limited to
 * {@link MONITOR_FOLLOW_INTERVAL_MS}. No-op when the monitor isn't running.
 *
 * Platform note: continuous per-update re-seeking scrubs badly on web / iOS
 * Safari — seeking an `HTMLMediaElement` mid-playback stalls and clicks. So the
 * preview degrades gracefully there: on web it only moves the loop bounds and
 * lets the looping window carry the playhead into the new region at the next
 * rewind (it follows the marker at loop granularity rather than frame-tight).
 * On native it re-cues to keep the playhead inside the moved window, so the
 * preview follows the marker several times a second.
 */
export function updateMonitor(centerMs: number): void {
  if (!monitorActive || !player) return;
  monitorWindow = computeMonitorWindow(centerMs);

  if (Platform.OS === 'web') {
    // Web fallback: bounds-only follow, no re-cue seek (see note above).
    return;
  }

  // Native: pull the playhead back into the window only when it has fallen
  // outside the freshly moved bounds, so small drags don't restart playback
  // and large jumps still keep audio within [center-2s, center+2s]. A drag
  // fast enough to leave the window on every update is held to one seek per
  // interval; the bounds above have already moved, so nothing but the audio
  // waits.
  const pos = currentState.positionMs;
  if (pos < monitorWindow.start || pos >= monitorWindow.end) {
    const now = Date.now();
    if (now - monitorFollowAt < MONITOR_FOLLOW_INTERVAL_MS) return;
    monitorFollowAt = now;
    supersedeLoopRewind();
    markInternalSeek(monitorWindow.start);
    player.seekTo(msToSec(monitorWindow.start)).catch(() => {
      // Best-effort: a failed follow-seek must not break the drag.
    });
  }
}

/**
 * Stop the rolling monitor and fully restore the transport captured at
 * `startMonitor`: seek back to the prior playhead and resume or pause to match
 * the prior play/pause state. No-op when the monitor isn't running.
 */
export async function stopMonitor(): Promise<void> {
  if (!monitorActive) return;
  const saved = savedTransport;
  monitorActive = false;
  monitorWindow = null;
  savedTransport = null;

  const target = player;
  if (!target) return;

  // Restore the exact prior playhead, then the prior play/pause state. The
  // guard keeps the status handler off the transport until both have landed.
  restoringTransport = true;
  try {
    await seekInternal(saved ? saved.positionMs : 0);
    if (player !== target) return;
    if (saved?.isPlaying) {
      startPlayback(target);
    } else {
      stopPlayback(target);
    }
  } finally {
    restoringTransport = false;
    if (player === target) syncNativeRepeat();
  }
}

/**
 * Register (or clear, with null) a handler invoked when the armed loop rewinds
 * to A. When set, the engine pauses at A and calls the handler instead of
 * playing straight through, letting the caller run a per-loop count-in and
 * resume via play(). Safe to call repeatedly; only the latest handler is kept.
 */
export function setLoopRestartHandler(
  handler: (() => void) | null,
  config?: CountdownConfig,
): void {
  onLoopRestart = handler;
  loopCountIn = handler && config ? config : null;
  if (!handler) cancelPendingLoopCountIn();
  syncNativeRepeat();
}

export function cancelPendingLoopCountIn(): void {
  backgroundLoop?.setCountInPending(false);
}

async function unloadTrackImpl(): Promise<void> {
  // Persist any change still inside the debounce window for the outgoing track
  // before its id and markers are cleared, so a quick navigate-away doesn't
  // drop the last edit. Must run before currentTrackId is nulled below.
  markerPersistence.flush();
  currentTrackId = null;
  // The next track starts with no movement history, so the first status update
  // it reports can't be read as a jump from the outgoing track's playhead.
  lastReportedPositionMs = null;
  pendingSeek = null;
  pendingLoopRewind = null;
  backgroundLoop?.dispose();
  backgroundLoop = null;
  nativeBackgroundOwnsLoop = false;
  restoringForegroundSource = false;
  if (webGainActive) {
    webAudioGain.detach();
    webGainActive = false;
  }
  // Drop the web OS media controls so a removed track leaves no stale overlay
  // or dangling handlers. Self-guarded — a no-op off-web.
  if (Platform.OS === 'web') {
    webMediaSession.clear();
  }
  if (statusSubscription) {
    statusSubscription.remove();
    statusSubscription = null;
  }
  if (player) {
    const outgoing = player;
    // Clear the reference up front so the player is considered gone even if a
    // teardown step below throws — nothing should keep driving a half-removed
    // player.
    player = null;
    // Halt playback immediately. We must not rely on remove() alone to silence
    // audio, and the session-deactivate below can reject on a native hiccup —
    // pausing first guarantees the track stops even if a later step fails.
    bestEffort(() => outgoing.pause());
    if (Platform.OS !== 'web') {
      // A stale lock-screen control is cosmetic next to a player that is
      // still resident, so this must not stop the removal below.
      bestEffort(() => outgoing.clearLockScreenControls());
    }
    // Remove the player before the (awaitable, failable) session-deactivate so
    // a rejected/hung setIsAudioActiveAsync can never leave the player resident
    // and audible.
    bestEffort(() => outgoing.remove());
    if (Platform.OS !== 'web') {
      // Release audio focus so other apps can resume. Best-effort: if it fails,
      // the player is already paused and removed, so audio has stopped.
      await bestEffortAsync(() => setIsAudioActiveAsync(false));
    }
  }
  markerA = null;
  markerB = null;
  loopEnabled = true;
  // A monitor preview is transient and track-scoped: tear it down so neither
  // its window nor the captured transport leaks into the next track.
  monitorActive = false;
  monitorWindow = null;
  savedTransport = null;
  // Per-loop count-in is a per-session concern: drop any handler so it can't
  // leak into the next track and pause the loop for a track that never armed
  // one. The player re-registers it from the count-in config when needed.
  onLoopRestart = null;
  loopCountIn = null;
  currentState = idleState();
  notify(currentState);
}

export function getVolume(): number {
  return volume;
}

/**
 * Set the app-level playback volume (clamped to 0..1), apply it to the loaded
 * track, persist it, and notify listeners.
 *
 * Platform note: when the web track is routed through the Web Audio gain graph
 * (`webGainActive`), volume is applied via the gain node so it attenuates even
 * on iOS Safari, where programmatic `HTMLMediaElement.volume` is ignored.
 * Otherwise the player's `volume` property adjusts app-level gain on iOS/Android
 * native and desktop web. The value is always stored and reflected in the UI so
 * behaviour is consistent across platforms.
 */
/**
 * Route the current `volume` to whatever is actually producing sound. Shared
 * by `setVolume` and `loadPersistedVolume` so a level read from storage is
 * applied, not merely reported — `resumeContext` is false for the latter,
 * which does not run on a user gesture.
 */
function applyVolume(resumeContext: boolean): void {
  if (webGainActive) {
    webAudioGain.setGain(volume);
    if (resumeContext) webAudioGain.resume();
  } else if (player) {
    // Setting volume can throw if the player was released mid-flight; swallow
    // so a volume tweak can never surface as a playback error. `bestEffort`
    // runs its callback immediately; the const capture is only there to keep
    // the null check above alive inside the closure, since `player` is a
    // mutable module-level binding that TypeScript will not narrow through
    // one.
    const target = player;
    bestEffort(() => {
      target.volume = volume;
    });
  }
}

export function setVolume(value: number): void {
  volume = clampVolume(value);
  // Resume on this user gesture so a drag can wake a context the autoplay
  // policy left suspended.
  applyVolume(true);
  // Persistence is best-effort: a failed write must not break playback.
  bestEffort(() => settingsStore.setNumber(VOLUME_SETTING_KEY, volume));
  currentState = { ...currentState, volume };
  notify(currentState);
}

/**
 * Load the persisted volume from storage into the engine. Call once on app
 * start (before the first track loads) so playback honours the saved level.
 *
 * Awaits `hydrateSettings()` first so the read never races the web store's
 * async IndexedDB hydration — on a cold web load the cache can be empty when
 * this runs, and a synchronous read would silently fall back to the default
 * (#163). Hydration is a resolved no-op on native, so this stays a single
 * cheap microtask there. Best-effort: falls back to the default on any
 * storage error.
 */
export async function loadPersistedVolume(): Promise<void> {
  try {
    await settingsStore.hydrateSettings();
    volume = clampVolume(
      settingsStore.getNumber(VOLUME_SETTING_KEY, DEFAULT_VOLUME),
    );
  } catch {
    volume = DEFAULT_VOLUME;
  }
  // Apply it, don't just report it. This can resolve after the player was
  // created — on a cold web load `hydrateSettings` is a real IndexedDB read,
  // and `loadTrack` runs alongside it — in which case the player was seeded
  // with the default and only this call corrects it. Without it the slider
  // shows the saved level while the track plays at full volume.
  applyVolume(false);
  currentState = { ...currentState, volume };
  notify(currentState);
}

export function setMarkerA(positionMs: number): void {
  markerA = positionMs;
  if (markerB != null && positionMs >= markerB) {
    markerB = null;
  }
  currentState = { ...currentState, markerA, markerB };
  syncNativeRepeat();
  notify(currentState);
  markerPersistence.schedule();
}

/**
 * Set the B (loop end) marker. Returns `true` when the placement is
 * applied, or `false` when it is rejected because B would fall at or
 * before A (the A < B invariant must hold). Callers use the boolean to
 * surface feedback instead of failing silently.
 */
export function setMarkerB(positionMs: number): boolean {
  if (markerA != null && positionMs <= markerA) return false;
  markerB = positionMs;
  currentState = { ...currentState, markerB };
  syncNativeRepeat();
  notify(currentState);
  markerPersistence.schedule();
  return true;
}

export function clearMarkers(): void {
  markerA = null;
  markerB = null;
  currentState = { ...currentState, markerA: null, markerB: null };
  syncNativeRepeat();
  notify(currentState);
  markerPersistence.schedule();
}

/** Clear only the B (loop end) marker, leaving A in place so it can be
 * re-placed without redoing A. */
export function clearMarkerB(): void {
  markerB = null;
  currentState = { ...currentState, markerB: null };
  syncNativeRepeat();
  notify(currentState);
  markerPersistence.schedule();
}

/**
 * Which marker a {@link commitMarkerPlacement} call is reporting. `'A'` covers
 * any commit that moved A — including a segment load, which sets both markers
 * but should park the playhead once, at the region start.
 */
export type MarkerCommit = 'A' | 'B';

/**
 * Park the playhead at the loop start once a marker edit is committed, so the
 * region you just defined is the region you hear next.
 *
 * Committing A always moves the playhead to A: placing A declares where the
 * phrase starts, and the point of a practice looper is hearing that
 * immediately. Committing B only moves it when the new region leaves the
 * playhead stranded outside `[A, B)` — placing B ahead of a playhead that is
 * still inside the region lets it run on and loop naturally, instead of
 * yanking back to A mid-phrase.
 *
 * Deliberately never starts or stops playback: playing keeps playing from A,
 * paused stays paused at A, ready for the next play().
 *
 * This is a *commit*-time operation. `setMarkerA`/`setMarkerB` are called
 * throughout a drag (~20/sec), and seeking at that cadence is the scrubbing
 * that `updateMonitor` goes out of its way to avoid on web — so the move lives
 * here, called once on release, rather than inside the setters.
 */
export async function commitMarkerPlacement(
  placed: MarkerCommit,
): Promise<void> {
  if (!player || markerA == null) return;

  // While a snippet preview is running, the live playhead is somewhere inside
  // the preview window — the position that actually matters is the one
  // stopMonitor is about to restore.
  const settledPosition =
    monitorActive && savedTransport
      ? savedTransport.positionMs
      : currentState.positionMs;

  if (placed === 'B') {
    const region = regionBounds();
    if (!region) return;
    if (settledPosition >= region.a && settledPosition < region.b) return;
  }

  if (monitorActive && savedTransport) {
    // Redirect the preview's pending restore rather than racing its seek: the
    // caller fires this before tearing the monitor down, so stopMonitor lands
    // the playhead at A in a single move and still applies the prior
    // play/pause state on top. Seeking here instead would leave two seeks in
    // flight with the restore free to win.
    savedTransport = { ...savedTransport, positionMs: markerA };
    return;
  }

  await seekTo(markerA);
}

/**
 * Arm or disarm the A/B loop without touching the markers. When disabled,
 * playback runs straight through marker B instead of rewinding to A, so the
 * user can audition the surrounding context and re-arm the loop later.
 */
export function setLoopEnabled(enabled: boolean): void {
  loopEnabled = enabled;
  currentState = { ...currentState, loopEnabled };
  syncNativeRepeat();
  notify(currentState);
  markerPersistence.schedule();
}

export function subscribe(cb: PlaybackListener): () => void {
  listeners.add(cb);
  // Replay the current state through the same isolation as a broadcast: this
  // runs inside the subscriber's mount effect, where a throw would fail the
  // component rather than just its own state sync.
  emit(cb, currentState);
  return () => {
    listeners.delete(cb);
  };
}

export function getState(): PlaybackState {
  return currentState;
}
