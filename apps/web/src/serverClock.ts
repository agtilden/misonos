// The bridge stamps what is playing with its own clock (`updatedAt`), and the progress
// bar counts on from there. Counting with this device's clock instead puts every song as
// far ahead as the device's clock is fast (a PC 28 s fast showed each song starting at
// 0:28) or holds the time still while it is slow. So position math runs on an estimate
// of the bridge's clock, learned from the times the bridge sends.

const WINDOW_MS = 60_000;
const MAX_SAMPLES = 50;

interface Sample {
  offset: number;
  seenAt: number;
}

const samples: Sample[] = [];

// `serverMs` is the bridge's clock when it sent something that arrives now. The trip takes
// time and a Date header is cut to whole seconds, so a sample is never above the true
// offset: the largest recent one is the best estimate. Old samples age out, so a device
// clock that gets corrected is followed within a minute.
export function noteServerTime(serverMs: number): void {
  if (!Number.isFinite(serverMs)) return;
  const now = Date.now();
  samples.push({ offset: serverMs - now, seenAt: now });
  while (samples.length > 1 && (samples.length > MAX_SAMPLES || now - samples[0].seenAt > WINDOW_MS)) samples.shift();
}

/** The bridge's clock minus this device's, in ms; 0 until the bridge has sent a time. */
export function serverClockOffset(): number {
  if (samples.length === 0) return 0;
  return Math.max(...samples.map((sample) => sample.offset));
}

/** This device's time `clientMs` (default: now) on the bridge's clock. */
export function serverNow(clientMs: number = Date.now()): number {
  return clientMs + serverClockOffset();
}

export function resetServerClock(): void {
  samples.length = 0;
}
