import { afterEach, describe, expect, it, vi } from "vitest";
import { noteServerTime, resetServerClock, serverClockOffset, serverNow } from "./serverClock.js";

describe("serverClock", () => {
  afterEach(() => {
    resetServerClock();
    vi.useRealTimers();
  });

  it("assumes the device's clock until the bridge has sent a time", () => {
    expect(serverClockOffset()).toBe(0);
    expect(serverNow(1_000)).toBe(1_000);
  });

  it("takes the largest recent sample, since a slow trip only lowers one", () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    noteServerTime(72_000); // bridge 28 s behind, sent just now
    noteServerTime(71_400); // same clock, but the message was 0.6 s on the way
    expect(serverClockOffset()).toBe(-28_000);
    expect(serverNow(100_000)).toBe(72_000);
  });

  it("follows a device clock that gets corrected, once old samples age out", () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    noteServerTime(72_000);
    vi.setSystemTime(100_000 + 61_000);
    noteServerTime(100_000 + 61_000); // clocks agree now
    expect(serverClockOffset()).toBe(0);
  });

  it("keeps the last sample however old it is", () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    noteServerTime(72_000);
    vi.setSystemTime(10_000_000);
    expect(serverClockOffset()).toBe(-28_000);
  });

  it("ignores times it can't read", () => {
    noteServerTime(Number.NaN);
    expect(serverClockOffset()).toBe(0);
  });
});
