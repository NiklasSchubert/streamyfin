import type {
  MediaSourceInfo,
  MediaStream,
} from "@jellyfin/sdk/lib/generated-client/models";
import { type CopyGuessInput, isVideoLikelyCopied } from "./downloadCopyGuess";
import { AUTO_DOWNLOAD_FORMAT } from "./downloadOptions";

const VIDEO: MediaStream = {
  Type: "Video",
  Index: 0,
  Codec: "hevc",
  Width: 1920,
  Height: 1080,
  VideoRangeType: "HDR10",
};
const EAC3: MediaStream = {
  Type: "Audio",
  Index: 1,
  Codec: "eac3",
  Channels: 6,
};
const AAC: MediaStream = { Type: "Audio", Index: 2, Codec: "aac", Channels: 2 };
const PGS: MediaStream = { Type: "Subtitle", Index: 3, Codec: "PGSSUB" };
const SRT: MediaStream = { Type: "Subtitle", Index: 4, Codec: "subrip" };

const source = (
  video: Partial<MediaStream> = {},
  extra: Partial<MediaSourceInfo> = {},
): MediaSourceInfo => ({
  Id: "source",
  Bitrate: 8_000_000,
  DefaultAudioStreamIndex: 1,
  MediaStreams: [{ ...VIDEO, ...video }, EAC3, AAC, PGS, SRT],
  ...extra,
});

/** E-AC3 converted to AAC, everything else as the source has it. */
const guess = (input: Partial<CopyGuessInput> = {}) =>
  isVideoLikelyCopied({
    source: source(),
    audioIndex: 1,
    subtitleIndex: -1,
    format: { ...AUTO_DOWNLOAD_FORMAT, audioCodec: "aac" },
    maxBitrate: undefined,
    maxAudioChannels: 6,
    ...input,
  });

describe("isVideoLikelyCopied", () => {
  test("copies the video when only the audio is converted", () => {
    expect(guess()).toBe(true);
  });

  test("copies an H.264 source too", () => {
    expect(guess({ source: source({ Codec: "H264" }) })).toBe(true);
  });

  test("copies the video when the audio is downmixed", () => {
    expect(
      guess({
        format: AUTO_DOWNLOAD_FORMAT,
        maxAudioChannels: 2,
      }),
    ).toBe(true);
  });

  // Then the whole file is downloaded, which resumes as it is.
  test("copies nothing when nothing needs converting", () => {
    expect(guess({ format: AUTO_DOWNLOAD_FORMAT })).toBe(false);
    expect(
      guess({
        audioIndex: 2,
        format: { ...AUTO_DOWNLOAD_FORMAT, audioCodec: "aac" },
      }),
    ).toBe(false);
  });

  test("reads the source's default audio when none was picked", () => {
    expect(guess({ audioIndex: undefined })).toBe(true);
    expect(
      guess({
        audioIndex: undefined,
        source: source({}, { DefaultAudioStreamIndex: 2 }),
      }),
    ).toBe(false);
  });

  test("copies the video when its own codec is picked", () => {
    expect(
      guess({
        format: {
          ...AUTO_DOWNLOAD_FORMAT,
          videoCodec: "hevc",
          audioCodec: "aac",
        },
      }),
    ).toBe(true);
  });

  test("encodes the video again into another codec", () => {
    expect(
      guess({
        format: {
          ...AUTO_DOWNLOAD_FORMAT,
          videoCodec: "h264",
          audioCodec: "aac",
        },
      }),
    ).toBe(false);
  });

  test.each(["av1", "vp9", "mpeg2video"])(
    "encodes a %s source again, the segments cannot carry it",
    (Codec) => {
      expect(guess({ source: source({ Codec }) })).toBe(false);
    },
  );

  test("copies a source that fits inside the box", () => {
    expect(
      guess({
        format: {
          ...AUTO_DOWNLOAD_FORMAT,
          resolution: "1080p",
          audioCodec: "aac",
        },
      }),
    ).toBe(true);
    // Anamorphic PAL: narrower than the box is still inside it.
    expect(
      guess({
        source: source({ Width: 720, Height: 576 }),
        format: {
          ...AUTO_DOWNLOAD_FORMAT,
          resolution: "1080p",
          audioCodec: "aac",
        },
      }),
    ).toBe(true);
  });

  test("scales a source larger than the box", () => {
    expect(
      guess({
        format: {
          ...AUTO_DOWNLOAD_FORMAT,
          resolution: "720p",
          audioCodec: "aac",
        },
      }),
    ).toBe(false);
  });

  test("does not guess a copy for a box when the source has no size", () => {
    expect(
      guess({
        source: source({ Width: undefined, Height: undefined }),
        format: {
          ...AUTO_DOWNLOAD_FORMAT,
          resolution: "1080p",
          audioCodec: "aac",
        },
      }),
    ).toBe(false);
  });

  test("copies at a cap the source's bitrate fits under", () => {
    expect(guess({ maxBitrate: 8_000_000 })).toBe(true);
  });

  test("encodes again under a cap below the source's bitrate", () => {
    expect(guess({ maxBitrate: 4_000_000 })).toBe(false);
  });

  test("does not guess a copy under a cap when the source's bitrate is unknown", () => {
    expect(
      guess({
        source: source({}, { Bitrate: undefined }),
        maxBitrate: 8_000_000,
      }),
    ).toBe(false);
  });

  test("encodes the video again to burn a picture subtitle in", () => {
    expect(guess({ subtitleIndex: 3 })).toBe(false);
    expect(guess({ subtitleIndex: 4 })).toBe(true);
  });

  test("encodes pure Dolby Vision again", () => {
    expect(guess({ source: source({ VideoRangeType: "DOVI" }) })).toBe(false);
  });

  test("guesses nothing for a source without video", () => {
    expect(guess({ source: { Id: "source", MediaStreams: [EAC3] } })).toBe(
      false,
    );
  });
});
