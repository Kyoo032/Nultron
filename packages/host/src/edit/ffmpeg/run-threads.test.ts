import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_HOSTED_FFMPEG_THREADS,
  FFMPEG_THREADS_ENV,
  runFfmpeg,
  setExecFileForTests,
  withHostedThreads,
} from "./run";

vi.mock("../ffmpeg-binary", () => ({
  resolveFfmpeg: () => ({ found: true, path: "ffmpeg", version: "8.1.3" }),
  resolveFfprobe: () => ({ found: true, path: "ffprobe", version: "8.1.3" }),
}));

const savedServer = process.env.AGENTFORGE_SERVER;
const savedThreads = process.env[FFMPEG_THREADS_ENV];

afterEach(() => {
  setExecFileForTests(null);
  if (savedServer === undefined) delete process.env.AGENTFORGE_SERVER;
  else process.env.AGENTFORGE_SERVER = savedServer;
  if (savedThreads === undefined) delete process.env[FFMPEG_THREADS_ENV];
  else process.env[FFMPEG_THREADS_ENV] = savedThreads;
});

describe("withHostedThreads", () => {
  it("caps each decoder, both filter pools, and the encoder in server mode", () => {
    expect(withHostedThreads(["-i", "in.wav", "-vn", "out.wav"], "ffmpeg", true, {})).toEqual([
      "-filter_threads",
      String(DEFAULT_HOSTED_FFMPEG_THREADS),
      "-filter_complex_threads",
      String(DEFAULT_HOSTED_FFMPEG_THREADS),
      "-threads",
      String(DEFAULT_HOSTED_FFMPEG_THREADS),
      "-i",
      "in.wav",
      "-vn",
      "-threads",
      String(DEFAULT_HOSTED_FFMPEG_THREADS),
      "out.wav",
    ]);
  });

  it("caps every input and the complex filter graph of a multi-clip export", () => {
    const argv = ["-i", "a.mp4", "-i", "b.mp4", "-filter_complex", "[0:v][1:v]concat=n=2:v=1", "out.mp4"];
    const capped = withHostedThreads(argv, "ffmpeg", true, { [FFMPEG_THREADS_ENV]: "2" });
    expect(capped.filter((arg) => arg === "-threads")).toHaveLength(3);
    expect(capped.slice(0, 4)).toEqual(["-filter_threads", "2", "-filter_complex_threads", "2"]);
    expect(capped.join(" ")).toContain("-threads 2 -i a.mp4 -threads 2 -i b.mp4");
    expect(capped.slice(-3)).toEqual(["-threads", "2", "out.mp4"]);
  });

  it("honours a positive integer override and falls back for garbage", () => {
    expect(withHostedThreads(["-i", "in", "out"], "ffmpeg", true, { [FFMPEG_THREADS_ENV]: "2" })).toContain("2");
    expect(withHostedThreads(["-i", "in", "out"], "ffmpeg", true, { [FFMPEG_THREADS_ENV]: "0" })).toContain("1");
  });

  it("leaves ffprobe, desk ffmpeg, and a caller-chosen -threads unchanged", () => {
    const argv = ["-i", "in", "out"];
    expect(withHostedThreads(argv, "ffprobe", true, {})).toEqual(argv);
    expect(withHostedThreads(argv, "ffmpeg", false, {})).toEqual(argv);
    expect(withHostedThreads(["-threads", "4", ...argv], "ffmpeg", true, {})).toEqual(["-threads", "4", ...argv]);
  });

  it("reaches the spawned hosted ffmpeg argv without disturbing desk runs", async () => {
    process.env.AGENTFORGE_SERVER = "1";
    const calls: string[][] = [];
    setExecFileForTests((async (_file: string, args: readonly string[] | undefined) => {
      calls.push([...(args ?? [])]);
      return { stdout: "", stderr: "" };
    }) as never);
    await runFfmpeg(["-i", "in.wav", "out.wav"], { timeoutMs: 1_000 });
    expect(calls[0]).toEqual([
      "-filter_threads",
      "1",
      "-filter_complex_threads",
      "1",
      "-threads",
      "1",
      "-protocol_whitelist",
      "file,crypto,data",
      "-i",
      "in.wav",
      "-threads",
      "1",
      "out.wav",
    ]);
  });
});
