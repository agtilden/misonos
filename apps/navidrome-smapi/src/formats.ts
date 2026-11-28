import type { SubsonicSong } from "./subsonic.js";

// File types Sonos decodes natively, by suffix. Everything else is transcoded by
// the server on the fly — Opus above all, and Ogg too, since an .ogg may hold Opus.
// So is a native type recorded beyond what Sonos plays: over 48 kHz or 24 bits.
const SONOS_NATIVE = new Map<string, string>([
  ["mp3", "audio/mpeg"],
  ["flac", "audio/flac"],
  ["m4a", "audio/mp4"],
  ["mp4", "audio/mp4"],
  ["aac", "audio/aac"],
  ["wav", "audio/wav"],
  ["aif", "audio/aiff"],
  ["aiff", "audio/aiff"]
]);

const TRANSCODE_MIME: Record<string, string> = {
  mp3: "audio/mpeg",
  flac: "audio/flac",
  aac: "audio/aac"
};

const MAX_SAMPLE_RATE = 48_000;
const MAX_BIT_DEPTH = 24;

export type AudioFormat = Pick<SubsonicSong, "suffix" | "samplingRate" | "bitDepth">;

// Servers that don't report audio properties are judged by suffix alone.
export function needsTranscode(song: AudioFormat): boolean {
  if (!SONOS_NATIVE.has((song.suffix ?? "").toLowerCase())) return true;
  return (song.samplingRate ?? 0) > MAX_SAMPLE_RATE || (song.bitDepth ?? 0) > MAX_BIT_DEPTH;
}

export function streamMime(song: AudioFormat & Pick<SubsonicSong, "contentType">, transcodeFormat: string): string {
  if (needsTranscode(song)) return TRANSCODE_MIME[transcodeFormat] ?? "audio/mpeg";
  return SONOS_NATIVE.get((song.suffix ?? "").toLowerCase()) ?? song.contentType ?? "audio/mpeg";
}
