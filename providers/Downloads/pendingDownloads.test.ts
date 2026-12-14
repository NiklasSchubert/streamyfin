import { DOCUMENTS, fakeFiles } from "@/test-utils/fileSystem";
import { clearMmkv } from "@/test-utils/mmkv";
import { clearAllDownloadedItems } from "./database";
import {
  finalizePendingDownload,
  type PendingDownload,
  pendingDownloadFileUri,
} from "./pendingDownloads";

const record = (videoFileName: string) =>
  ({ itemId: "item-1", videoFileName }) as PendingDownload;

describe("the video file of a pending download", () => {
  it("is the stored name, directly in Documents", () => {
    expect(pendingDownloadFileUri(record("show_s01e01.mp4"))).toBe(
      `${DOCUMENTS}/show_s01e01.mp4`,
    );
  });

  // The name is read back from storage, and a record saved before the name builders cleaned
  // what the server sends can still carry a path. Re-enqueueing such a record would hand
  // native a destination outside Documents, and finalizing it would store that path as the
  // download's video, which a later delete then removes.
  it.each([
    ["a parent-directory prefix", "../../Library/x.mp4"],
    ["a nested path", "sub/dir.mp4"],
    ["a backslash", "sub\\dir.mp4"],
    ["only a parent directory", ".."],
    ["nothing in it", ""],
  ])("is refused when the stored name has %s", (_label, videoFileName) => {
    expect(() => pendingDownloadFileUri(record(videoFileName))).toThrow();
  });
});

describe("finalizing a download whose native job fetched its sidecars", () => {
  const SUBTITLE = `${DOCUMENTS}/show_s01e01_subtitle_2.srt`;
  const TRICKPLAY = `${DOCUMENTS}/show_s01e01_trickplay`;
  const androidRecord: PendingDownload = {
    itemId: "item-1",
    status: "downloading",
    enqueuedAt: "2026-12-14T12:00:00.000Z",
    inputUrl: "https://jellyfin.example/Items/item-1/Download",
    videoFileName: "show_s01e01.mp4",
    item: { Id: "item-1", Type: "Episode", SeriesName: "Show" },
    mediaSource: {
      MediaStreams: [
        {
          Type: "Subtitle",
          DeliveryMethod: "External",
          Index: 2,
          DeliveryUrl: SUBTITLE,
        },
      ],
    },
    maxBitrate: { key: "Max", value: undefined },
    deviceId: "device",
    trickPlayData: { path: `${TRICKPLAY}/`, size: 0 },
    sidecars: [
      {
        url: "https://jellyfin.example/Videos/item-1/Subtitles/2/Stream.srt",
        path: "show_s01e01_subtitle_2.srt",
        kind: "subtitle",
        required: false,
        jellyfinAuth: true,
        streamIndex: 2,
      },
      {
        url: "https://jellyfin.example/Videos/item-1/Trickplay/320/0.jpg",
        path: "show_s01e01_trickplay/0.jpg",
        kind: "trickplay",
        required: false,
        jellyfinAuth: false,
      },
    ],
  };

  beforeEach(() => {
    clearMmkv();
    clearAllDownloadedItems();
    fakeFiles.clear();
  });

  it("keeps what arrived", () => {
    fakeFiles.add(SUBTITLE, `${TRICKPLAY}/0.jpg`);

    const downloaded = finalizePendingDownload(androidRecord, 1);

    expect(downloaded.mediaSource.MediaStreams).toHaveLength(1);
    expect(downloaded.trickPlayData?.path).toBe(`${TRICKPLAY}/`);
  });

  it("leaves out what native could not fetch", () => {
    const downloaded = finalizePendingDownload(androidRecord, 1);

    expect(downloaded.mediaSource.MediaStreams).toEqual([]);
    expect(downloaded.trickPlayData).toBeUndefined();
  });
});
