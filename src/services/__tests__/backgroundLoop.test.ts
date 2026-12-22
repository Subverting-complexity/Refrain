import { Asset } from 'expo-asset';
import type { AudioPlayer } from 'expo-audio';

import { createBackgroundLoop } from '../backgroundLoop';
import type { CountdownConfig } from '../../types';

jest.mock('expo-asset', () => ({
  Asset: { fromModule: jest.fn() },
}));

const fromModule = jest.mocked(Asset.fromModule);
const clip = { a: 250, b: 1500 };
const countIn: CountdownConfig = {
  enabled: true,
  repeat: 'everyLoop',
  mode: 'metronome',
  duration: { type: 'seconds', seconds: 3 },
};

function setup() {
  const setRefrainBackgroundLoop = jest.fn().mockResolvedValue(undefined);
  const setRefrainCountInPending = jest.fn().mockResolvedValue(undefined);
  const native = { setRefrainBackgroundLoop, setRefrainCountInPending };
  const loop = createBackgroundLoop(
    native as unknown as AudioPlayer,
    'file:///track.wav',
  )!;
  return { loop, ...native };
}

describe('backgroundLoop', () => {
  beforeEach(() => {
    fromModule.mockReset();
  });

  it('prepares a single native program for a range and every-loop lead-in', async () => {
    fromModule.mockReturnValue({
      localUri: 'file:///click.wav',
    } as Asset);
    const { loop, setRefrainBackgroundLoop } = setup();

    await loop.update(clip, 5000, countIn);
    await loop.update(clip, 5000, countIn);

    expect(setRefrainBackgroundLoop).toHaveBeenCalledTimes(1);
    expect(setRefrainBackgroundLoop).toHaveBeenCalledWith({
      uri: 'file:///track.wav',
      startMs: 250,
      endMs: 1500,
      durationMs: 5000,
      beatUri: 'file:///click.wav',
      beats: 3,
    });
  });

  it('does not install an obsolete program after the lead-in asset loads', async () => {
    let finish!: () => void;
    fromModule.mockReturnValue({
      localUri: null,
      uri: 'file:///click.wav',
      downloadAsync: () => new Promise<void>((resolve) => (finish = resolve)),
    } as Asset);
    const { loop, setRefrainBackgroundLoop } = setup();
    const loading = loop.update(clip, 5000, countIn);

    await loop.update(null, 5000, null);
    finish();
    await loading;

    expect(setRefrainBackgroundLoop.mock.calls).toEqual([[null]]);
  });

  it('clears a queued native lead-in when the foreground count-in is cancelled', async () => {
    const { loop, setRefrainCountInPending } = setup();
    loop.setCountInPending(true);
    loop.setCountInPending(true);
    loop.setCountInPending(false);

    expect(setRefrainCountInPending.mock.calls).toEqual([[true], [false]]);
  });

  it('falls back to the full track after native composition preparation fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { loop, setRefrainBackgroundLoop } = setup();
    setRefrainBackgroundLoop.mockRejectedValueOnce(new Error('bad clip'));
    try {
      await loop.update(clip, 5000, null);
      expect(setRefrainBackgroundLoop).toHaveBeenLastCalledWith(null);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
