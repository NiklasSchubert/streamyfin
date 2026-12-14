import { DOCUMENTS, fakeFiles } from "@/test-utils/fileSystem";

const mockDownloader = {
  enqueueDownload: jest.fn(),
  enqueueSegmentedDownload: jest.fn(),
  cancelDownload: jest.fn(),
  cancelQueuedDownload: jest.fn(),
  cancelSegmentedDownload: jest.fn(),
};
jest.mock("@/modules", () => ({
  get BackgroundDownloader() {
    return mockDownloader;
  },
}));

import {
  cancelVideoTransfer,
  discardSegmentedTransfer,
  enqueueVideoTransfer,
  hasSegmentedCheckpoint,
  type VideoTransfer,
} from "./videoTransfer";

const RUNTIME_TICKS = 17_452_160_000;
const HEADERS = { "X-Gateway": "secret" };
const metadata = { itemId: "item-1", title: "", subtitle: "", labels: {} };
const SIDECARS = [
  {
    url: "https://jellyfin.example/Videos/item-1/Subtitles/2/0/Stream.srt",
    destinationPath: "/documents/show_s01e01_subtitle_2.srt",
    kind: "subtitle" as const,
    required: true,
  },
];

const original: VideoTransfer = {
  inputUrl: "https://jellyfin.example/Items/item-1/Download",
  videoFileName: "show_s01e01.mp4",
  activityMetadata: metadata,
};
const segmented: VideoTransfer = {
  inputUrl: "https://jellyfin.example/videos/item-1/master.m3u8?ApiKey=k",
  videoFileName: "show_s01e01.ts",
  segmented: true,
  itemRuntimeTicks: RUNTIME_TICKS,
  activityMetadata: metadata,
};
const TS = `${DOCUMENTS}/show_s01e01.ts`;

beforeEach(() => {
  fakeFiles.clear();
  mockDownloader.enqueueDownload.mockResolvedValue(7);
  mockDownloader.enqueueSegmentedDownload.mockResolvedValue(8);
});

afterEach(() => jest.restoreAllMocks());

describe("enqueueVideoTransfer", () => {
  it("hands an original file to the progressive download, with its sidecars", async () => {
    expect(await enqueueVideoTransfer(original, HEADERS, SIDECARS)).toBe(7);

    expect(mockDownloader.enqueueDownload).toHaveBeenCalledWith(
      original.inputUrl,
      "/documents/show_s01e01.mp4",
      metadata,
      HEADERS,
      SIDECARS,
    );
    expect(mockDownloader.enqueueSegmentedDownload).not.toHaveBeenCalled();
  });

  // enqueueDownload would save the playlist text as the video.
  it("hands a segmented transcode to the segmented engine with its runtime", async () => {
    expect(await enqueueVideoTransfer(segmented, HEADERS, SIDECARS)).toBe(8);

    expect(mockDownloader.enqueueSegmentedDownload).toHaveBeenCalledWith(
      segmented.inputUrl,
      "/documents/show_s01e01.ts",
      RUNTIME_TICKS,
      metadata,
      HEADERS,
      SIDECARS,
    );
    expect(mockDownloader.enqueueDownload).not.toHaveBeenCalled();
  });

  // The engine measures progress and the end of the stream against the runtime.
  it("refuses a segmented transcode without a runtime", async () => {
    await expect(
      enqueueVideoTransfer(
        { ...segmented, itemRuntimeTicks: undefined },
        HEADERS,
      ),
    ).rejects.toThrow("runtime");

    expect(mockDownloader.enqueueSegmentedDownload).not.toHaveBeenCalled();
  });
});

describe("cancelVideoTransfer", () => {
  it("stops a running original download by its task", () => {
    cancelVideoTransfer(original, 7, HEADERS);

    expect(mockDownloader.cancelDownload).toHaveBeenCalledWith(7);
  });

  it("takes a queued original download out of the queue", () => {
    cancelVideoTransfer(original, -1, HEADERS);

    expect(mockDownloader.cancelQueuedDownload).toHaveBeenCalledWith(
      original.inputUrl,
    );
  });

  // By path, so it also reaches a job this process never ran: the checkpoint of one killed with
  // the app still names server encodes to stop.
  it("discards a segmented download by its path, whatever its task", () => {
    cancelVideoTransfer(segmented, 8, HEADERS);

    expect(mockDownloader.cancelSegmentedDownload).toHaveBeenCalledWith(
      "/documents/show_s01e01.ts",
      HEADERS,
    );
    expect(mockDownloader.cancelDownload).not.toHaveBeenCalled();
  });
});

describe("discardSegmentedTransfer", () => {
  it("leaves an original download alone", () => {
    discardSegmentedTransfer(original, HEADERS);

    expect(mockDownloader.cancelSegmentedDownload).not.toHaveBeenCalled();
  });

  it("never throws, it runs on failure paths", () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    mockDownloader.cancelSegmentedDownload.mockImplementationOnce(() => {
      throw new Error("module gone");
    });

    expect(() => discardSegmentedTransfer(segmented, HEADERS)).not.toThrow();
  });
});

describe("hasSegmentedCheckpoint", () => {
  it("is true with a partial file and a checkpoint", () => {
    fakeFiles.add(`${TS}.part`, `${TS}.segmented.json`);

    expect(hasSegmentedCheckpoint(segmented)).toBe(true);
  });

  // The engine starts over without either of them, so there is nothing to continue.
  it.each([
    ["the checkpoint", `${TS}.part`],
    ["the partial file", `${TS}.segmented.json`],
  ])("is false without %s", (_, present) => {
    fakeFiles.add(present);

    expect(hasSegmentedCheckpoint(segmented)).toBe(false);
  });

  it("is false for an original download", () => {
    fakeFiles.add(
      `${DOCUMENTS}/show_s01e01.mp4.part`,
      `${DOCUMENTS}/show_s01e01.mp4.segmented.json`,
    );

    expect(hasSegmentedCheckpoint(original)).toBe(false);
  });
});
