import type {
  BaseItemDto,
  MediaSourceInfo,
} from "@jellyfin/sdk/lib/generated-client/models";
import {
  buildVideoFileName,
  getSegmentedDownloadInfo,
  segmentedProgress,
} from "./segmentedDownload";

const episode: BaseItemDto = {
  Id: "item-1",
  Type: "Episode",
  SeriesName: "Show",
  ParentIndexNumber: 1,
  IndexNumber: 2,
  RunTimeTicks: 17_452_160_000,
};
const hlsTranscode: MediaSourceInfo = {
  Id: "media-1",
  TranscodingUrl: "/videos/media-1/master.m3u8?PlaySessionId=session-1",
  TranscodingSubProtocol: "hls",
  RunTimeTicks: 17_000_000_000,
};

describe("buildVideoFileName", () => {
  test("names a segmented download .ts, since its segments are joined into an MPEG-TS stream", () => {
    expect(buildVideoFileName(episode, true)).toBe("show_s01e02.ts");
  });

  test("keeps .mp4 for every other download", () => {
    expect(buildVideoFileName(episode, false)).toBe("show_s01e02.mp4");
    expect(buildVideoFileName(episode)).toBe("show_s01e02.mp4");
  });
});

describe("getSegmentedDownloadInfo", () => {
  test("marks an HLS transcode segmented and carries the item runtime", () => {
    expect(getSegmentedDownloadInfo(episode, hlsTranscode)).toEqual({
      segmented: true,
      itemRuntimeTicks: 17_452_160_000,
    });
  });

  test("falls back to the source runtime when the item has none", () => {
    const { RunTimeTicks: _, ...itemWithoutRuntime } = episode;

    expect(
      getSegmentedDownloadInfo(itemWithoutRuntime, hlsTranscode)
        .itemRuntimeTicks,
    ).toBe(17_000_000_000);
  });

  test("leaves progressive transcodes and original files unsegmented", () => {
    const progressive: MediaSourceInfo = {
      Id: "media-1",
      TranscodingUrl: "/videos/media-1/stream.mp4",
      TranscodingSubProtocol: "http",
    };
    const original: MediaSourceInfo = { Id: "media-1" };

    expect(getSegmentedDownloadInfo(episode, progressive).segmented).toBe(
      false,
    );
    expect(getSegmentedDownloadInfo(episode, original).segmented).toBe(false);
  });
});

describe("segmentedProgress", () => {
  // Native reports the share of the runtime fetched and no total size.
  test("shows the share of the runtime fetched", () => {
    expect(segmentedProgress(50_000_000, 0.254).progress).toBe(25);
  });

  // 100 is for the completion event, after the file is in place.
  test("stays below 100 until the download completes", () => {
    expect(segmentedProgress(200_000_000, 1).progress).toBe(99);
  });

  test("extrapolates the total size from the bytes so far", () => {
    expect(segmentedProgress(50_000_000, 0.25).estimatedTotalBytes).toBe(
      200_000_000,
    );
  });

  test("has no size estimate before the first segment", () => {
    expect(segmentedProgress(0, 0)).toEqual({
      progress: 0,
      estimatedTotalBytes: undefined,
    });
  });
});
