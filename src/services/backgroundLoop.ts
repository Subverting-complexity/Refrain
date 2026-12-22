import type { AudioPlayer } from 'expo-audio';

import type { CountdownConfig } from '../types';
import type { LoopBounds } from './audioEngineBounds';
import { computeTotalBeats } from './countdownTiming';

interface BackgroundLoopRequest {
  uri: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  beatUri: string | null;
  beats: number;
}

interface BackgroundLoopPlayer {
  setRefrainBackgroundLoop(
    request: BackgroundLoopRequest | null,
  ): Promise<void>;
  setRefrainCountInPending(pending: boolean): Promise<void>;
}

export function createBackgroundLoop(player: AudioPlayer, uri: string) {
  const native = player as AudioPlayer & Partial<BackgroundLoopPlayer>;
  // Web and older native builds keep the existing JS loop path.
  if (!native.setRefrainBackgroundLoop || !native.setRefrainCountInPending) {
    return null;
  }

  let current = '';
  let generation = 0;
  let disposed = false;
  let updating = Promise.resolve();
  let countInPending = false;

  function reportError(error: unknown) {
    if (!disposed)
      console.warn('Could not prepare playback while locked', error);
  }

  function update(
    region: LoopBounds | null,
    durationMs: number,
    countIn: CountdownConfig | null,
  ): Promise<void> {
    if (disposed) return Promise.resolve();
    const beats = countIn ? computeTotalBeats(countIn.duration) : 0;
    const key = region
      ? `${region.a}:${region.b}:${durationMs}:${beats}:${countIn?.mode}`
      : '';
    if (key === current) return updating;
    current = key;
    const request = ++generation;

    updating = (async () => {
      try {
        if (!region) {
          await native.setRefrainBackgroundLoop?.(null);
          return;
        }
        let beatUri = null;
        if (beats > 0) {
          // Only a native program with a lead-in needs the asset module.
          const { Asset } =
            require('expo-asset') as typeof import('expo-asset');
          const asset = Asset.fromModule(
            countIn?.mode === 'metronome'
              ? require('../../assets/loop-click.wav')
              : require('../../assets/loop-silent.wav'),
          );
          if (!asset.localUri) await asset.downloadAsync();
          beatUri = asset.localUri ?? asset.uri;
        }
        if (disposed || generation !== request) return;
        await native.setRefrainBackgroundLoop?.({
          uri,
          startMs: region.a,
          endMs: region.b,
          durationMs,
          beatUri,
          beats,
        });
      } catch (error) {
        if (generation !== request) return;
        reportError(error);
        await native.setRefrainBackgroundLoop?.(null).catch(reportError);
      }
    })();
    return updating;
  }

  return {
    update,
    setCountInPending(pending: boolean) {
      if (!disposed && pending !== countInPending) {
        countInPending = pending;
        void native.setRefrainCountInPending?.(pending).catch(reportError);
      }
    },
    isCountInPending: () => countInPending,
    dispose() {
      disposed = true;
      generation += 1;
    },
  };
}
