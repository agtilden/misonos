import { describe, expect, it } from "vitest";
import { speakerArtUrl } from "../src/sources.js";

describe("speakerArtUrl", () => {
  const bridge = "http://192.168.1.20:4317";

  it("routes loopback art through the bridge, which the speaker can reach", () => {
    const art = "http://127.0.0.1:4325/art?id=al-1&size=300";
    expect(speakerArtUrl(art, bridge)).toBe(`${bridge}/api/art?u=${encodeURIComponent(art)}`);
    expect(speakerArtUrl("http://localhost:4325/art?id=1", bridge)).toContain(`${bridge}/api/art?u=`);
    expect(speakerArtUrl("http://[::1]:4325/art?id=1", bridge)).toContain(`${bridge}/api/art?u=`);
  });

  it("leaves reachable art alone", () => {
    expect(speakerArtUrl("http://192.168.1.20:4325/art?id=al-1", bridge)).toBe("http://192.168.1.20:4325/art?id=al-1");
    expect(speakerArtUrl("https://i.ytimg.com/vi/x/hq.jpg", bridge)).toBe("https://i.ytimg.com/vi/x/hq.jpg");
    expect(speakerArtUrl(undefined, bridge)).toBeUndefined();
    expect(speakerArtUrl("/api/art?artist=x", bridge)).toBe("/api/art?artist=x");
  });
});
