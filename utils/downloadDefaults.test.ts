import { AudioTranscodeMode } from "@/utils/atoms/settings";
import {
  downloadDefaultsFrom,
  resolveDownloadAudioMode,
} from "./downloadDefaults";

describe("downloadDefaultsFrom", () => {
  test("is Max and the auto format before the settings load", () => {
    expect(downloadDefaultsFrom(null)).toEqual({
      bitrate: { key: "Max", value: undefined },
      format: {
        videoCodec: "auto",
        resolution: "original",
        audioCodec: "auto",
      },
      audioMode: "playback",
    });
  });

  test("reads every default from the settings", () => {
    expect(
      downloadDefaultsFrom({
        downloadBitrate: { key: "4 Mb/s", value: 4_000_000 },
        downloadVideoCodec: "hevc",
        downloadResolution: "480p",
        downloadAudioCodec: "eac3",
        downloadAudioMode: AudioTranscodeMode.ForceStereo,
      }),
    ).toEqual({
      bitrate: { key: "4 Mb/s", value: 4_000_000 },
      format: { videoCodec: "hevc", resolution: "480p", audioCodec: "eac3" },
      audioMode: "stereo",
    });
  });

  // The plugin can lock any value, a playback-only quality or a codec this
  // build does not know among them.
  test("falls back to the defaults for values a download cannot use", () => {
    expect(
      downloadDefaultsFrom({
        downloadBitrate: { key: "Auto", value: undefined },
        downloadVideoCodec: "av1" as never,
        downloadResolution: "4k" as never,
        downloadAudioCodec: "dts" as never,
        downloadAudioMode: "7.1" as never,
      }),
    ).toEqual(downloadDefaultsFrom(null));
  });

  // The plugin sends a quality by its key, which arrives without the value.
  test("finds a quality sent by its key alone", () => {
    expect(
      downloadDefaultsFrom({
        downloadBitrate: { key: "2 Mb/s", value: "2 Mb/s" as never },
      }).bitrate,
    ).toEqual({ key: "2 Mb/s", value: 2_000_000 });
  });
});

describe("resolveDownloadAudioMode", () => {
  test("follows playback's audio transcoding when asked to", () => {
    expect(
      resolveDownloadAudioMode("playback", {
        audioTranscodeMode: AudioTranscodeMode.Allow51,
      }),
    ).toBe("5.1");
    expect(resolveDownloadAudioMode("playback", null)).toBe("auto");
  });

  test("keeps a mode of its own", () => {
    expect(
      resolveDownloadAudioMode(AudioTranscodeMode.ForceStereo, {
        audioTranscodeMode: AudioTranscodeMode.AllowAll,
      }),
    ).toBe("stereo");
  });
});
