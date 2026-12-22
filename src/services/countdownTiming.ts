import type { CountdownDuration } from '../types';

// A count-in plays one click per second, with four clicks per bar.
export function computeTotalBeats(duration: CountdownDuration): number {
  return duration.type === 'bars'
    ? duration.bars * 4
    : Math.max(1, Math.round(duration.seconds));
}
