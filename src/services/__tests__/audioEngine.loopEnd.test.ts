/* eslint-disable @typescript-eslint/no-require-imports */

// Loop behaviour at the end of the track, tested against a player that
// behaves like a real one.
//
// The main audioEngine suite drives a stateless mock: `seekTo` resolves
// immediately and `play` only records the call. That is the right tool for
// checking what the engine asks the player to do, but it cannot catch the
// class of bug this file exists for — a correct set of calls made in an order
// the player rejects. The fake below keeps a position, moves it only once its
// seek resolves, and ignores `play` while it is parked at the end of the
// track, which is how AVPlayer behaves. Under that model, rewinding and
// playing in the same turn leaves the transport paused at the loop start:
// looping around the end of the track stopped dead.
//
// Scope is deliberately narrow: the wrap at the end of the track, where the
// player has auto-paused and the engine has to press play again. Everything
// else about looping lives in audioEngine.test.ts.

let statusCallback: ((status: unknown) => void) | null = null;
const mockSetRefrainBackgroundLoop = jest.fn().mockResolvedValue(undefined);
const mockSetRefrainCountInPending = jest.fn().mockResolvedValue(undefined);
let mockHasNativeBackgroundLoop = false;

const DURATION_SEC = 60;

const fake = {
  position: 0,
  playing: false,
  loop: false,
  // While set, seeks park instead of completing, so a test can decide what
  // else happens inside the window a seek is in flight.
  holdSeeks: false,
  parked: [] as (() => void)[],
};

const mockPlay = jest.fn(() => {
  // A player sitting at the end of its item ignores play. Rewind first.
  if (fake.position >= DURATION_SEC) return;
  fake.playing = true;
});

const mockPause = jest.fn(() => {
  fake.playing = false;
});

const mockSeekTo = jest.fn((sec: number) => {
  // Seeks complete asynchronously: the playhead moves when the player reports
  // the seek done, not when the call is made.
  if (fake.holdSeeks) {
    return new Promise<void>((resolve) => {
      fake.parked.push(() => {
        fake.position = sec;
        resolve();
      });
    });
  }
  return Promise.resolve().then(() => {
    fake.position = sec;
  });
});

/** Complete every seek `holdSeeks` parked. */
function releaseParkedSeeks() {
  for (const finish of fake.parked.splice(0)) finish();
}

/**
 * Let a pending seek and any resume chained behind it finish. Draining to the
 * next macrotask clears the chain however long it is, rather than counting its
 * current links.
 */
function settleSeeks() {
  return new Promise((resolve) => setImmediate(resolve));
}

jest.mock('expo-audio', () => ({
  createAudioPlayer: () => {
    const player: Record<string, unknown> = {
      play: mockPlay,
      pause: mockPause,
      seekTo: mockSeekTo,
      remove: jest.fn(),
      addListener: (_event: string, cb: (status: unknown) => void) => {
        statusCallback = cb;
        return { remove: jest.fn() };
      },
      setActiveForLockScreen: jest.fn(),
      clearLockScreenControls: jest.fn(),
      get loop() {
        return fake.loop;
      },
      set loop(value: boolean) {
        fake.loop = value;
      },
    };
    Object.defineProperty(player, 'volume', {
      get: () => 1,
      set: () => undefined,
      configurable: true,
    });
    if (mockHasNativeBackgroundLoop) {
      player.setRefrainBackgroundLoop = mockSetRefrainBackgroundLoop;
      player.setRefrainCountInPending = mockSetRefrainCountInPending;
    }
    return player;
  },
  setAudioModeAsync: jest.fn().mockResolvedValue(undefined),
  setIsAudioActiveAsync: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../settingsStore', () => ({
  getNumber: (_key: string, fallback: number) => fallback,
  setNumber: jest.fn(),
  getSetting: () => null,
  setSetting: jest.fn(),
  hydrateSettings: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../markerStore', () => ({
  getActiveMarkers: () => null,
  setActiveMarkers: jest.fn(),
}));

/** Emit a status update reflecting the fake player's current state. */
function tick(overrides: Record<string, unknown> = {}) {
  statusCallback?.({
    isLoaded: true,
    playing: fake.playing,
    isBuffering: false,
    currentTime: fake.position,
    duration: DURATION_SEC,
    didJustFinish: false,
    error: null,
    ...overrides,
  });
}

/**
 * Report the natural end of the track, where the player parks and auto-pauses.
 * Does not settle, so a caller holding seeks can act inside the rewind window.
 */
function reachEnd() {
  fake.position = DURATION_SEC;
  fake.playing = false;
  tick({ playing: false, didJustFinish: true });
}

/** Play out to the natural end and let the loop restart settle. */
async function playToEnd() {
  reachEnd();
  await settleSeeks();
}

describe('audioEngine: looping around the end of the track', () => {
  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    statusCallback = null;
    mockHasNativeBackgroundLoop = false;
    fake.position = 0;
    fake.playing = false;
    fake.loop = false;
    fake.holdSeeks = false;
    fake.parked = [];
  });

  it('leaves a whole-track native wrap to the player, including a 10s wrap', async () => {
    const engine = require('../audioEngine');
    await engine.loadTrack('file:///test.mp3');
    expect(fake.loop).toBe(true);
    await engine.play();

    tick({ currentTime: 10, duration: 10, loop: fake.loop });
    tick({ currentTime: 0.1, duration: 10, loop: fake.loop });

    expect(engine.getState()).toMatchObject({
      status: 'playing',
      positionMs: 100,
    });
    expect(mockSeekTo).not.toHaveBeenCalled();
    expect(mockPlay).toHaveBeenCalledTimes(1);
  });

  it('yields native repeat to marker ranges, count-ins and previews', async () => {
    const engine = require('../audioEngine');
    await engine.loadTrack('file:///test.mp3');
    tick();
    engine.setMarkerA(1000);
    expect(fake.loop).toBe(false);
    engine.clearMarkers();
    expect(fake.loop).toBe(true);
    engine.setLoopRestartHandler(jest.fn());
    expect(fake.loop).toBe(false);
    engine.setLoopRestartHandler(null);
    expect(fake.loop).toBe(true);
    await engine.startMonitor(3000);
    expect(fake.loop).toBe(false);
    await engine.stopMonitor();
    expect(fake.loop).toBe(true);
    engine.setLoopEnabled(false);
    expect(fake.loop).toBe(false);
  });

  it('prepares the marker range and leaves rewinds to native playback while locked', async () => {
    mockHasNativeBackgroundLoop = true;
    const engine = require('../audioEngine');
    await engine.loadTrack('file:///test.mp3');
    tick();
    engine.setMarkerA(30_000);
    engine.setMarkerB(45_000);
    await engine.play();
    expect(mockSetRefrainBackgroundLoop).toHaveBeenLastCalledWith({
      uri: 'file:///test.mp3',
      startMs: 30_000,
      endMs: 45_000,
      durationMs: 60_000,
      beatUri: null,
      beats: 0,
    });
    mockSeekTo.mockClear();

    tick({ isLoaded: false, duration: 0, refrainBackgroundLoop: true });
    expect(engine.getState().durationMs).toBe(60_000);
    tick({ playing: true, currentTime: 45, refrainBackgroundLoop: true });
    tick({ playing: true, currentTime: 30, refrainBackgroundLoop: true });
    expect(mockSeekTo).not.toHaveBeenCalled();

    tick({ isLoaded: false, duration: 0 });
    expect(engine.getState().durationMs).toBe(60_000);
    tick({ playing: true, currentTime: 45 });
    await settleSeeks();
    expect(mockSeekTo).toHaveBeenCalledTimes(1);
    expect(fake.position).toBe(30);
  });

  it('applies the configured skip, not a loop wrap, while native playback owns the loop', async () => {
    mockHasNativeBackgroundLoop = true;
    const engine = require('../audioEngine');
    await engine.loadTrack('file:///test.mp3');
    tick();
    engine.setMarkerA(30_000);
    engine.setMarkerB(40_000);
    const locked = (currentTime: number) =>
      tick({ playing: true, currentTime, refrainBackgroundLoop: true });

    // A 10-second range wraps by the same distance as a lock-screen skip.
    locked(39.9);
    locked(30);
    expect(mockSeekTo).not.toHaveBeenCalled();

    engine.setMarkerB(55_000);
    locked(32);
    locked(42);
    expect(mockSeekTo).toHaveBeenCalledTimes(1);
    expect(mockSeekTo).toHaveBeenCalledWith(37);
  });

  it('starts the track when the screen locks during a first count-in', async () => {
    mockHasNativeBackgroundLoop = true;
    const engine = require('../audioEngine');
    const countdown = require('../countdownEngine');
    await engine.loadTrack('file:///test.mp3');
    tick();
    engine.setMarkerA(30_000);
    engine.setMarkerB(45_000);
    jest.useFakeTimers();
    try {
      await countdown.start(
        {
          enabled: true,
          repeat: 'once',
          mode: 'silent',
          duration: { type: 'seconds', seconds: 3 },
        },
        () => void engine.play(),
      );
      tick({ playing: false, currentTime: 30, refrainBackgroundLoop: true });
      expect(countdown.getState().phase).toBe('counting');
      await jest.advanceTimersByTimeAsync(3000);
      expect(mockPlay).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('hands a loop count-in to native playback when the screen locks', async () => {
    mockHasNativeBackgroundLoop = true;
    const engine = require('../audioEngine');
    const countdown = require('../countdownEngine');
    const cancel = jest.spyOn(countdown, 'cancel');
    await engine.loadTrack('file:///test.mp3');
    tick();
    engine.setMarkerA(30_000);
    engine.setMarkerB(45_000);
    engine.setLoopRestartHandler(jest.fn());
    tick({ playing: true, currentTime: 45 });
    expect(mockSetRefrainCountInPending).toHaveBeenLastCalledWith(true);
    await settleSeeks();

    tick({ playing: true, currentTime: 30, refrainBackgroundLoop: true });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(mockSetRefrainCountInPending).toHaveBeenLastCalledWith(false);
  });

  it('keeps playing when the whole-track loop wraps at the end', async () => {
    const engine = require('../audioEngine');
    await engine.loadTrack('file:///test.mp3');
    tick();
    await engine.play();
    await settleSeeks();

    await playToEnd();

    expect(fake.position).toBe(0);
    expect(fake.playing).toBe(true);
  });

  it('keeps playing when marker B sits at the end of the track', async () => {
    const engine = require('../audioEngine');
    await engine.loadTrack('file:///test.mp3');
    tick();
    engine.setMarkerA(30_000);
    engine.setMarkerB(60_000);
    await engine.play();
    await settleSeeks();

    await playToEnd();

    expect(fake.position).toBe(30);
    expect(fake.playing).toBe(true);
  });

  it('goes on looping across repeated wraps, not just the first', async () => {
    const engine = require('../audioEngine');
    await engine.loadTrack('file:///test.mp3');
    tick();
    await engine.play();
    await settleSeeks();

    await playToEnd();
    expect(fake.playing).toBe(true);

    await playToEnd();

    expect(fake.position).toBe(0);
    expect(fake.playing).toBe(true);
  });

  it('resumes from the loop start when play follows a disarmed finish', async () => {
    const engine = require('../audioEngine');
    await engine.loadTrack('file:///test.mp3');
    tick();
    engine.setLoopEnabled(false);
    await engine.play();
    await settleSeeks();

    await playToEnd();
    // Disarmed: the finish leaves the playhead at the end, paused.
    expect(fake.playing).toBe(false);

    await engine.play();
    await settleSeeks();

    expect(fake.position).toBe(0);
    expect(fake.playing).toBe(true);
  });

  // The restart has to wait for its rewind, which opens a window in which
  // something else can deliberately stop playback. A restart armed before such
  // a stop must drop itself rather than play over the top of it.

  it('lets a pause during the rewind win over the loop restart', async () => {
    const engine = require('../audioEngine');
    await engine.loadTrack('file:///test.mp3');
    tick();
    await engine.play();
    await settleSeeks();

    fake.holdSeeks = true;
    reachEnd();
    // The user presses pause while the rewind is still in flight.
    await engine.pause();

    releaseParkedSeeks();
    await settleSeeks();

    // The rewind still ran: the restart was cancelled, not skipped.
    expect(fake.position).toBe(0);
    expect(fake.playing).toBe(false);
  });

  it('lets a stop during the rewind win over the loop restart', async () => {
    const engine = require('../audioEngine');
    await engine.loadTrack('file:///test.mp3');
    tick();
    await engine.play();
    await settleSeeks();

    fake.holdSeeks = true;
    reachEnd();
    const stopping = engine.stop();

    releaseParkedSeeks();
    await stopping;
    await settleSeeks();

    // The rewind still ran: the restart was cancelled, not skipped.
    expect(fake.position).toBe(0);
    expect(fake.playing).toBe(false);
  });

  it('lets the monitor restore a paused transport at the end of the track', async () => {
    const engine = require('../audioEngine');
    await engine.loadTrack('file:///test.mp3');
    tick();

    // The track is paused when the drag starts, so releasing the marker must
    // leave it paused.
    const monitoring = engine.startMonitor(58_000);
    await settleSeeks();
    await monitoring;
    expect(fake.playing).toBe(true);

    // The preview window runs to the end of the track, so the wrap arms a
    // restart; the marker is released before its rewind lands.
    fake.holdSeeks = true;
    reachEnd();
    fake.holdSeeks = false;
    const stopping = engine.stopMonitor();
    await settleSeeks();
    await stopping;
    expect(fake.playing).toBe(false);

    releaseParkedSeeks();
    await settleSeeks();

    expect(fake.playing).toBe(false);
  });

  it('resumes at the loop start after a per-loop count-in at the end', async () => {
    const engine = require('../audioEngine');
    await engine.loadTrack('file:///test.mp3');
    tick();
    engine.setMarkerA(30_000);
    engine.setMarkerB(60_000);
    const countIn = jest.fn();
    engine.setLoopRestartHandler(countIn);
    await engine.play();
    await settleSeeks();

    await playToEnd();

    // The count-in owns the restart: the engine rewinds and waits.
    expect(countIn).toHaveBeenCalledTimes(1);
    expect(fake.position).toBe(30);
    expect(fake.playing).toBe(false);

    // The lead-in finishes and the caller resumes.
    await engine.play();
    await settleSeeks();

    expect(fake.position).toBe(30);
    expect(fake.playing).toBe(true);
  });

  it('seeks once for duplicate updates at B and resumes if the track ends during the seek', async () => {
    const engine = require('../audioEngine');
    await engine.loadTrack('file:///test.mp3');
    tick();
    engine.setMarkerA(30_000);
    engine.setMarkerB(59_900);
    await engine.play();
    mockSeekTo.mockClear();
    mockPlay.mockClear();

    fake.holdSeeks = true;
    fake.position = 59.95;
    tick();
    tick({ currentTime: 59.98 });
    reachEnd();

    expect(mockSeekTo).toHaveBeenCalledTimes(1);
    expect(mockSeekTo).toHaveBeenCalledWith(30, 0, 0);
    expect(mockPlay).not.toHaveBeenCalled();

    releaseParkedSeeks();
    await settleSeeks();
    expect(fake.position).toBe(30);
    expect(fake.playing).toBe(true);
    expect(mockPlay).toHaveBeenCalledTimes(1);

    fake.holdSeeks = false;
    fake.position = 59.95;
    tick();
    await settleSeeks();
    expect(mockSeekTo).toHaveBeenCalledTimes(2);
    expect(fake.position).toBe(30);
  });

  it('starts one count-in after the rewind finishes, even with queued updates at B', async () => {
    const engine = require('../audioEngine');
    await engine.loadTrack('file:///test.mp3');
    tick();
    engine.setMarkerA(30_000);
    engine.setMarkerB(45_000);
    const countIn = jest.fn();
    engine.setLoopRestartHandler(countIn);
    await engine.play();
    mockSeekTo.mockClear();

    fake.holdSeeks = true;
    fake.position = 45;
    tick();
    tick({ playing: true, currentTime: 45.05 });
    expect(fake.playing).toBe(false);
    expect(mockSeekTo).toHaveBeenCalledTimes(1);
    expect(countIn).not.toHaveBeenCalled();

    releaseParkedSeeks();
    await settleSeeks();
    expect(fake.position).toBe(30);
    expect(countIn).toHaveBeenCalledTimes(1);
  });

  it('drops a waiting count-in when the user pauses during the rewind', async () => {
    const engine = require('../audioEngine');
    await engine.loadTrack('file:///test.mp3');
    tick();
    const countIn = jest.fn();
    engine.setLoopRestartHandler(countIn);
    await engine.play();

    fake.holdSeeks = true;
    reachEnd();
    await engine.pause();
    releaseParkedSeeks();
    await settleSeeks();

    expect(fake.playing).toBe(false);
    expect(countIn).not.toHaveBeenCalled();
  });
});
