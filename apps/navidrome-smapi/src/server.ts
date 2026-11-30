import http from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { NavidromeBrowser } from "./browse.js";
import { serverFromConfig, type NavidromeConfig } from "./config.js";
import { encodeId } from "./ids.js";
import { mp3Bitrate, nearestMp3Bitrate } from "./mp3.js";
import { exactly, planStream, sameTranscode, skipBytes, type SizedResponse, type StreamPlan } from "./stream.js";
import { SubsonicClient, type SubsonicSong } from "./subsonic.js";

const SONG_CACHE_TTL_MS = 10 * 60 * 1000;
const SONG_CACHE_MAX = 500;
// How much of a transcode to read while looking for its first MP3 frame.
const PROBE_LIMIT = 64 * 1024;
const PASSTHROUGH_HEADERS = ["content-type", "content-length", "content-range", "accept-ranges", "last-modified", "etag"];

export function createServer(config: NavidromeConfig): http.Server {
  const server = serverFromConfig(config);
  const api = server ? new SubsonicClient(server) : undefined;
  const browser = api ? new NavidromeBrowser(api, config) : undefined;
  // Sonos issues several requests per track (HEAD, ranges); resolve each song once.
  const songs = new Map<string, { song: SubsonicSong; expires: number }>();

  const lookupSong = async (client: SubsonicClient, id: string): Promise<SubsonicSong> => {
    const now = Date.now();
    const hit = songs.get(id);
    if (hit && hit.expires > now) return hit.song;
    const song = await client.song(id);
    if (songs.size >= SONG_CACHE_MAX) songs.clear();
    songs.set(id, { song, expires: now + SONG_CACHE_TTL_MS });
    return song;
  };
  // Transcode bitrates read off the stream itself, so later seeks map bytes to time
  // with the real figure even where the prediction from the song's bitrate is off.
  const bitrates = new Map<string, number>();

  // A CBR MP3 transcode, sized by `plan`. HEAD is answered without starting a transcode,
  // and so is a range that is certainly unsatisfiable.
  const serveTranscode = async (
    request: http.IncomingMessage,
    response: http.ServerResponse,
    client: SubsonicClient,
    song: SubsonicSong,
    plan: StreamPlan & { sized: SizedResponse }
  ): Promise<void> => {
    let sized = plan.sized;
    if (sized.status === 416) {
      // A predicted bitrate can undersize the file, so a range past its end may still be
      // a valid seek. Refuse outright only once the bitrate is confirmed, or where the
      // range lies past the largest the transcode can be; otherwise probe it first.
      const ceiling = planStream(song, { ...config, kbps: nearestMp3Bitrate(config.maxBitRate) }, request.headers.range);
      const confirmed = bitrates.has(song.id) || ceiling.sized?.status !== 206;
      if (confirmed || request.method === "HEAD") return unsatisfiable(response, sized.total);
    } else if (request.method === "HEAD") {
      response.writeHead(sized.status, sizedHeaders(sized));
      response.end();
      return;
    }
    let transcode = await startTranscode(request, response, client, plan.params);
    if (!transcode) return;
    if (transcode.kbps) {
      if (bitrates.size >= SONG_CACHE_MAX) bitrates.clear();
      bitrates.set(song.id, transcode.kbps);
      // Re-size with the real bitrate. Where that moves the time offset, the transcode
      // started at the wrong place: start it again there before sending anything.
      const replanned = planStream(song, { ...config, kbps: transcode.kbps }, request.headers.range);
      if (replanned.sized) {
        sized = replanned.sized;
        if (sized.status !== 416 && !sameTranscode(replanned.params, plan.params)) {
          await transcode.reader.cancel().catch(() => undefined);
          transcode = await startTranscode(request, response, client, replanned.params);
          if (!transcode) return;
        }
      }
    }
    if (sized.status === 416) {
      await transcode.reader.cancel().catch(() => undefined);
      return unsatisfiable(response, sized.total);
    }
    response.writeHead(sized.status, sizedHeaders(sized));
    const chunks = skipBytes(upstreamChunks(transcode.reader, transcode.buffered), sized.skip);
    const body = Readable.from(exactly(chunks, sized.end - sized.start + 1), { objectMode: false });
    await pipeline(body, response).catch(() => undefined);
  };

  return http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
      const base = config.publicUrl ?? url.origin;

      if (request.method === "GET" && url.pathname === "/health") {
        return sendJson(response, 200, { ok: true, service: config.serviceName, configured: Boolean(api) });
      }
      // Unconfigured, the bridge's /info probe fails and the source stays hidden.
      if (!api || !browser) {
        return sendJson(response, 503, {
          error: "Navidrome is not configured: set MISONOS_NAVIDROME_SERVER_URL, MISONOS_NAVIDROME_USER and MISONOS_NAVIDROME_PASSWORD"
        });
      }
      if (request.method === "GET" && url.pathname === "/info") {
        return sendJson(response, 200, {
          id: "navidrome",
          name: config.serviceName,
          description: "Your music library on Navidrome",
          rootId: encodeId({ kind: "root" }),
          capabilities: ["search"]
        });
      }
      if (request.method === "GET" && url.pathname === "/browse") {
        const id = url.searchParams.get("id") ?? encodeId({ kind: "root" });
        try {
          return sendJson(response, 200, await browser.browse(id, base));
        } catch (error) {
          return sendJson(response, 400, { error: errorMessage(error) });
        }
      }
      if (request.method === "GET" && url.pathname === "/search") {
        const query = (url.searchParams.get("q") ?? "").trim();
        if (!query) return sendJson(response, 400, { error: "Missing q" });
        return sendJson(response, 200, await browser.search(query, base));
      }
      if (request.method === "GET" && url.pathname === "/track") {
        const id = url.searchParams.get("id");
        if (!id) return sendJson(response, 400, { error: "Missing id" });
        try {
          return sendJson(response, 200, await browser.track(id, base));
        } catch (error) {
          return sendJson(response, 502, { error: errorMessage(error) });
        }
      }
      if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/stream") {
        const id = url.searchParams.get("id");
        if (!id) return sendJson(response, 400, { error: "Missing id" });
        const song = await lookupSong(api, id);
        const plan = planStream(song, { ...config, kbps: bitrates.get(song.id) }, request.headers.range);
        if (plan.sized) return await serveTranscode(request, response, api, song, { ...plan, sized: plan.sized });
        const headers: Record<string, string> = {};
        if (plan.forwardRange && request.headers.range) headers.range = request.headers.range;
        return await relay(request, response, api.url("stream", plan.params), headers, (out, status) => {
          // Proxies can drop a full response's Content-Length (Cloudflare does); a raw file's size is known.
          if (plan.forwardRange && status === 200 && !out["content-length"] && song.size) out["content-length"] = String(song.size);
        });
      }
      if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/art") {
        const id = url.searchParams.get("id");
        if (!id) return sendJson(response, 400, { error: "Missing id" });
        const size = url.searchParams.get("size") ?? undefined;
        return await relay(request, response, api.url("getCoverArt", { id, size }), {}, (out) => {
          out["cache-control"] = "public, max-age=86400";
        });
      }
      sendJson(response, 404, { error: "Not found" });
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      sendJson(response, 502, { error: errorMessage(error) });
    }
  });
}

// Pipe a Subsonic binary endpoint (stream / cover art) to the client. `adjust` may
// rewrite the outgoing headers.
async function relay(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  upstreamUrl: URL,
  headers: Record<string, string>,
  adjust: (out: Record<string, string>, status: number) => void
): Promise<void> {
  const upstream = await fetchUpstream(request, response, upstreamUrl, headers);
  if (!upstream) return;
  const out: Record<string, string> = {};
  for (const name of PASSTHROUGH_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) out[name] = value;
  }
  adjust(out, upstream.status);
  response.writeHead(upstream.status, out);
  if (request.method === "HEAD" || !upstream.body) {
    response.end();
    return;
  }
  const body = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
  body.on("error", () => response.destroy());
  body.pipe(response);
}

// Fetch a Subsonic binary endpoint, aborted when the client goes away. On an error the
// client gets it as JSON and the result is undefined.
async function fetchUpstream(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  upstreamUrl: URL,
  headers: Record<string, string>
): Promise<Response | undefined> {
  const controller = new AbortController();
  response.on("close", () => controller.abort());
  const upstream = await fetch(upstreamUrl, {
    method: request.method === "HEAD" ? "HEAD" : "GET",
    headers,
    signal: controller.signal
  });
  const contentType = upstream.headers.get("content-type") ?? "";
  // Subsonic reports errors (bad id, auth) as a JSON/XML body, not an HTTP status.
  if (!upstream.ok || /json|xml/i.test(contentType)) {
    const detail = /json/i.test(contentType) ? subsonicError(await upstream.text()) : `HTTP ${upstream.status}`;
    sendJson(response, upstream.ok ? 502 : upstream.status, { error: `Navidrome: ${detail}` });
    return undefined;
  }
  return upstream;
}

// Start a transcode and read up to its first MP3 frame, which shows the bitrate.
// Undefined once an error has been answered.
async function startTranscode(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  client: SubsonicClient,
  params: StreamPlan["params"]
): Promise<{ reader: ReadableStreamDefaultReader<Uint8Array>; buffered: Uint8Array[]; kbps?: number } | undefined> {
  const upstream = await fetchUpstream(request, response, client.url("stream", params), {});
  if (!upstream?.body) return undefined;
  const reader = upstream.body.getReader();
  const { buffered, kbps } = await probeBitrate(reader);
  if (buffered.length === 0) {
    sendJson(response, 502, { error: "Navidrome: the transcode came back empty" });
    return undefined;
  }
  return { reader, buffered, kbps };
}

function unsatisfiable(response: http.ServerResponse, total: number): void {
  response.writeHead(416, { "content-range": `bytes */${total}` });
  response.end();
}

// Read the start of a transcode until its first MP3 frame shows the bitrate.
async function probeBitrate(
  reader: ReadableStreamDefaultReader<Uint8Array>
): Promise<{ buffered: Uint8Array[]; kbps?: number }> {
  const buffered: Uint8Array[] = [];
  let size = 0;
  while (size < PROBE_LIMIT) {
    const { done, value } = await reader.read();
    if (done) break;
    buffered.push(value);
    size += value.length;
    const kbps = mp3Bitrate(Buffer.concat(buffered));
    if (kbps) return { buffered, kbps };
  }
  return { buffered };
}

// The probed chunks, then the rest of the upstream body. Finishing early (the response
// has its bytes, or the client left) cancels the download.
async function* upstreamChunks(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  buffered: Uint8Array[]
): AsyncGenerator<Uint8Array> {
  try {
    yield* buffered;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
}

function sizedHeaders(sized: { status: 200 | 206; start: number; end: number; total: number }): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {
    "content-type": "audio/mpeg",
    "accept-ranges": "bytes",
    "content-length": String(sized.end - sized.start + 1)
  };
  if (sized.status === 206) headers["content-range"] = `bytes ${sized.start}-${sized.end}/${sized.total}`;
  return headers;
}

function subsonicError(text: string): string {
  try {
    const body = JSON.parse(text) as { "subsonic-response"?: { error?: { message?: string } } };
    return body["subsonic-response"]?.error?.message ?? "request failed";
  } catch {
    return "request failed";
  }
}

function sendJson(response: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Content-Length": Buffer.byteLength(body)
  });
  response.end(body);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return "Internal error";
}
