import type { AudioStatus } from 'expo-audio';

import { CountdownConfig, CountdownState } from '../../types';

import * as countdownEngine from '../countdownEngine';

const mockPlay = jest.fn();
const mockSeekTo = jest.fn().mockResolvedValue(undefined);
const mockRemove = jest.fn();
const mockRemoveListener = jest.fn();
let mockLoaded = true;
let mockStatusListener: ((status: Partial<AudioStatus>) => void) | undefined;
const mockCreateAudioPlayer = jest.fn().mockImplementation(() => ({
  get isLoaded() {
    return mockLoaded;
  },
  addListener: (
    _name: string,
    listener: (status: Partial<AudioStatus>) => void,
  ) => {
    mockStatusListener = listener;
    return { remove: mockRemoveListener };
  },
  play: mockPlay,
  seekTo: mockSeekTo,
  remove: mockRemove,
}));

jest.mock('expo-audio', () => ({
  createAudioPlayer: (...args: unknown[]) => mockCreateAudioPlayer(...args),
}));

function silentConfig(
  overrides: Partial<CountdownConfig> = {},
): CountdownConfig {
  return {
    enabled: true,
    mode: 'silent',
    duration: { type: 'bars', bars: 1 },
    repeat: 'once',
    ...overrides,
  };
}

function metronomeConfig(
  overrides: Partial<CountdownConfig> = {},
): CountdownConfig {
  return {
    enabled: true,
    mode: 'metronome',
    duration: { type: 'bars', bars: 1 },
    repeat: 'once',
    ...overrides,
  };
}

// Let the click playback (seekTo → play) settle between ticks.
async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

// Step a second at a time so each test lets the seek finish within its beat.
async function advanceTicks(count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    jest.advanceTimersByTime(1000);
    await flushMicrotasks();
  }
}

describe('countdownEngine', () => {
  beforeEach(async () => {
    jest.useFakeTimers();
    await countdownEngine.unload();
    mockPlay.mockClear();
    mockSeekTo.mockReset().mockResolvedValue(undefined);
    mockRemove.mockClear();
    mockRemoveListener.mockClear();
    mockCreateAudioPlayer.mockClear();
    mockLoaded = true;
    mockStatusListener = undefined;
  });

  afterEach(async () => {
    await countdownEngine.unload();
    jest.useRealTimers();
  });

  describe('computeTotalBeats', () => {
    it('computes one tick per bar-quarter for bar durations', () => {
      expect(countdownEngine.computeTotalBeats({ type: 'bars', bars: 1 })).toBe(
        4,
      );
      expect(countdownEngine.computeTotalBeats({ type: 'bars', bars: 2 })).toBe(
        8,
      );
      expect(countdownEngine.computeTotalBeats({ type: 'bars', bars: 4 })).toBe(
        16,
      );
    });

    it('computes one tick per second for second durations', () => {
      expect(
        countdownEngine.computeTotalBeats({ type: 'seconds', seconds: 3 }),
      ).toBe(3);
      expect(
        countdownEngine.computeTotalBeats({ type: 'seconds', seconds: 10 }),
      ).toBe(10);
    });

    it('returns at least 1 tick', () => {
      expect(
        countdownEngine.computeTotalBeats({ type: 'seconds', seconds: 0.01 }),
      ).toBeGreaterThanOrEqual(1);
    });
  });

  describe('subscribe', () => {
    it('notifies with current state on subscribe', () => {
      const listener = jest.fn();
      countdownEngine.subscribe(listener);
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({ phase: 'idle' }),
      );
    });

    it('unsubscribes correctly', () => {
      const listener = jest.fn();
      const unsub = countdownEngine.subscribe(listener);
      listener.mockClear();
      unsub();

      const onFinished = jest.fn();
      void countdownEngine.start(silentConfig(), onFinished);
      jest.advanceTimersByTime(1000);

      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe('start (silent mode)', () => {
    it('calls onFinished immediately when disabled', async () => {
      const onFinished = jest.fn();
      await countdownEngine.start(silentConfig({ enabled: false }), onFinished);
      expect(onFinished).toHaveBeenCalled();
    });

    it('starts the countdown with the full tick count', async () => {
      const listener = jest.fn();
      countdownEngine.subscribe(listener);
      listener.mockClear();

      await countdownEngine.start(silentConfig(), jest.fn());

      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({
          phase: 'counting',
          totalBeats: 4,
          beatsRemaining: 4,
          currentBeat: 0,
          displayValue: 4,
        }),
      );
    });

    it('ticks once per second and finishes', async () => {
      const states: CountdownState[] = [];
      countdownEngine.subscribe((s) => states.push({ ...s }));

      const onFinished = jest.fn();
      await countdownEngine.start(silentConfig(), onFinished);

      // 4 ticks at one second each.
      jest.advanceTimersByTime(1000);
      jest.advanceTimersByTime(1000);
      jest.advanceTimersByTime(1000);
      jest.advanceTimersByTime(1000);

      expect(onFinished).toHaveBeenCalledTimes(1);

      const finished = states.find((s) => s.phase === 'finished');
      expect(finished).toBeDefined();
      expect(finished!.beatsRemaining).toBe(0);
      expect(finished!.currentBeat).toBe(4);
    });

    it('does not play click sounds in silent mode', async () => {
      await countdownEngine.start(silentConfig(), jest.fn());
      jest.advanceTimersByTime(4000);
      expect(mockCreateAudioPlayer).not.toHaveBeenCalled();
    });
  });

  describe('displayValue', () => {
    it('counts down in seconds, one per tick', async () => {
      const states: CountdownState[] = [];
      countdownEngine.subscribe((s) => states.push({ ...s }));

      await countdownEngine.start(
        silentConfig({ duration: { type: 'seconds', seconds: 3 } }),
        jest.fn(),
      );

      jest.advanceTimersByTime(1000); // tick 1
      jest.advanceTimersByTime(1000); // tick 2

      const counting = states.filter((s) => s.phase === 'counting');
      expect(counting.map((s) => s.displayValue)).toEqual([3, 2, 1]);
    });

    it('never shows a value below 1 while counting', async () => {
      const states: CountdownState[] = [];
      countdownEngine.subscribe((s) => states.push({ ...s }));

      await countdownEngine.start(
        silentConfig({ duration: { type: 'seconds', seconds: 1 } }),
        jest.fn(),
      );
      jest.advanceTimersByTime(1000);

      const counting = states.filter((s) => s.phase === 'counting');
      expect(counting.every((s) => s.displayValue >= 1)).toBe(true);
    });
  });

  describe('start (metronome mode)', () => {
    it('waits for a cold click player before playing the downbeat', async () => {
      mockLoaded = false;
      const pending = countdownEngine.start(metronomeConfig(), jest.fn());
      expect(mockSeekTo).not.toHaveBeenCalled();
      expect(countdownEngine.getState().phase).toBe('idle');

      mockLoaded = true;
      mockStatusListener?.({ isLoaded: true });
      await pending;

      expect(mockRemoveListener).toHaveBeenCalledTimes(1);
      expect(mockPlay).toHaveBeenCalledTimes(1);
      expect(countdownEngine.getState().displayValue).toBe(4);
    });

    it('reports a load timeout and reloads the click on the next run', async () => {
      mockLoaded = false;
      const onFinished = jest.fn();
      const pending = countdownEngine.start(metronomeConfig(), onFinished);
      jest.advanceTimersByTime(1000);
      await pending;
      await advanceTicks(4);

      expect(onFinished).toHaveBeenCalledWith(true);
      expect(mockPlay).not.toHaveBeenCalled();
      expect(mockRemove).toHaveBeenCalledTimes(1);

      mockLoaded = true;
      await countdownEngine.start(metronomeConfig(), onFinished);
      await advanceTicks(4);
      expect(mockCreateAudioPlayer).toHaveBeenCalledTimes(2);
      expect(mockPlay).toHaveBeenCalledTimes(4);
      expect(onFinished).toHaveBeenLastCalledWith(false);
    });

    it('reports a failed click and still plays the subsequent beats', async () => {
      mockSeekTo.mockRejectedValueOnce(new Error('Seek failed'));
      const onFinished = jest.fn();
      await countdownEngine.start(metronomeConfig(), onFinished);
      await advanceTicks(4);

      expect(mockPlay).toHaveBeenCalledTimes(3);
      expect(onFinished).toHaveBeenCalledWith(true);
    });

    it('finishes on time when a click seek never resolves', async () => {
      mockSeekTo.mockImplementationOnce(() => new Promise(() => {}));
      const onFinished = jest.fn();
      await countdownEngine.start(metronomeConfig(), onFinished);
      await advanceTicks(4);

      expect(mockSeekTo).toHaveBeenCalledTimes(1);
      expect(onFinished).toHaveBeenCalledWith(true);
      expect(mockRemove).toHaveBeenCalledTimes(1);
    });

    it('preloads the click and plays a downbeat at the start', async () => {
      await countdownEngine.start(metronomeConfig(), jest.fn());

      expect(mockCreateAudioPlayer).toHaveBeenCalled();
      // The downbeat fires immediately, not after the first second.
      expect(mockPlay).toHaveBeenCalledTimes(1);
    });

    it('plays a click on each subsequent tick', async () => {
      await countdownEngine.start(metronomeConfig(), jest.fn());
      mockPlay.mockClear();

      jest.advanceTimersByTime(1000);
      await flushMicrotasks();

      expect(mockPlay).toHaveBeenCalledTimes(1);
    });

    it('preload() warms the click sound without starting', async () => {
      await countdownEngine.preload();
      expect(mockCreateAudioPlayer).toHaveBeenCalledTimes(1);
    });
  });

  describe('cancel', () => {
    it('cancels an active countdown', async () => {
      const onFinished = jest.fn();
      await countdownEngine.start(silentConfig(), onFinished);

      jest.advanceTimersByTime(1000);
      countdownEngine.cancel();

      expect(countdownEngine.getState().phase).toBe('idle');

      jest.advanceTimersByTime(4000);
      expect(onFinished).not.toHaveBeenCalled();
    });

    it('is safe to call when idle', () => {
      expect(() => countdownEngine.cancel()).not.toThrow();
    });

    // `start` awaits the click asset before it schedules anything, so a cancel
    // can land while it is suspended. The suspended run used to resume past the
    // cancel, reinstate the counting state and run to completion — the user
    // cancelled the count-in and the track started playing anyway.
    it('does not resume a start that was cancelled mid-load', async () => {
      mockLoaded = false;
      const onFinished = jest.fn();
      const pending = countdownEngine.start(metronomeConfig(), onFinished);
      countdownEngine.cancel();
      await pending;

      expect(countdownEngine.getState().phase).toBe('idle');

      await advanceTicks(5);

      expect(onFinished).not.toHaveBeenCalled();
      expect(countdownEngine.getState().phase).toBe('idle');
    });

    it('does not play a click whose seek resolves after cancel', async () => {
      let finishSeek!: () => void;
      mockSeekTo.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finishSeek = resolve;
        }),
      );
      await countdownEngine.start(metronomeConfig(), jest.fn());
      countdownEngine.cancel();
      finishSeek();
      await flushMicrotasks();

      expect(mockPlay).not.toHaveBeenCalled();
    });
  });

  describe('overlapping starts', () => {
    // Two starts can collide: a double-tapped play, or a per-loop count-in
    // firing just as the user hits play. Both used to get past their awaits and
    // schedule a tick loop over the same shared state, counting down at double
    // speed and firing both callbacks.
    it('supersedes an in-flight start instead of running two tick loops', async () => {
      const first = jest.fn();
      const second = jest.fn();

      const pendingFirst = countdownEngine.start(metronomeConfig(), first);
      const pendingSecond = countdownEngine.start(metronomeConfig(), second);
      await pendingFirst;
      await pendingSecond;

      // Four beats, one per second: nothing may finish before the fourth.
      await advanceTicks(3);
      expect(first).not.toHaveBeenCalled();
      expect(second).not.toHaveBeenCalled();

      await advanceTicks(1);
      expect(first).not.toHaveBeenCalled();
      expect(second).toHaveBeenCalledTimes(1);
    });

    it('counts down once, not twice, after overlapping starts', async () => {
      const states: CountdownState[] = [];
      countdownEngine.subscribe((s) => states.push({ ...s }));

      const pendingFirst = countdownEngine.start(metronomeConfig(), jest.fn());
      const pendingSecond = countdownEngine.start(metronomeConfig(), jest.fn());
      await pendingFirst;
      await pendingSecond;

      await advanceTicks(4);

      const counting = states.filter((s) => s.phase === 'counting');
      expect(counting.map((s) => s.displayValue)).toEqual([4, 3, 2, 1]);
    });
  });

  describe('unload', () => {
    it('cancels countdown and unloads click sound', async () => {
      await countdownEngine.start(metronomeConfig(), jest.fn());
      await countdownEngine.unload();

      expect(mockRemove).toHaveBeenCalled();
      expect(countdownEngine.getState().phase).toBe('idle');
    });
  });

  describe('getState', () => {
    it('returns idle initially', () => {
      expect(countdownEngine.getState().phase).toBe('idle');
    });
  });
});
