import type {
  BaseItemDto,
  MediaSourceInfo,
} from "@jellyfin/sdk/lib/generated-client/models";
import { act, renderHook, waitFor } from "@testing-library/react-native";
import { getDefaultStore } from "jotai";
import { DOWNLOAD_SPEED_MIN_ELAPSED_MS } from "@/constants/Downloads";
import {
  DISK_AVAILABLE,
  DISK_TOTAL,
  DOCUMENTS,
  fakeFiles,
} from "@/test-utils/fileSystem";
import { clearMmkv } from "@/test-utils/mmkv";

// The pending records are real, over the MMKV double: they are what cancel reads its files from.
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
const mockDownloadAdditionalAssets = jest.fn();
const mockFetchSupplementaryAssets = jest.fn();
jest.mock("../additionalDownloads", () => ({
  downloadAdditionalAssets: (...args: unknown[]) =>
    mockDownloadAdditionalAssets(...args),
  fetchSupplementaryAssets: (...args: unknown[]) =>
    mockFetchSupplementaryAssets(...args),
  RequiredSubtitleUnavailableError: jest.requireActual("../additionalDownloads")
    .RequiredSubtitleUnavailableError,
}));
const mockBuildDownloadActivityMetadata = jest.fn();
jest.mock("../liveActivity", () => ({
  buildDownloadActivityMetadata: () => mockBuildDownloadActivityMetadata(),
}));
jest.mock("@/hooks/useImageStorage", () => ({
  __esModule: true,
  default: () => ({ saveImage: jest.fn() }),
}));
jest.mock("@/utils/download", () => ({
  __esModule: true,
  default: () => ({ saveSeriesPrimaryImage: jest.fn() }),
}));
jest.mock("@/utils/customHeaders", () =>
  jest.requireActual("@/test-utils/customHeaders").customHeadersModule(),
);

import { Platform } from "react-native";
import { toast } from "sonner-native";
import { RequiredSubtitleUnavailableError } from "../additionalDownloads";
import { clearAllDownloadedItems, getDownloadedItemById } from "../database";
import {
  finalizePendingDownload,
  getPendingDownload,
  removePendingDownload,
  savePendingDownload,
} from "../pendingDownloads";
import type { JobStatus } from "../types";
import { getDownloadToastId } from "../utils";
import { useDownloadOperations } from "./useDownloadOperations";
import {
  addSpeedDataPoint,
  calculateSmoothedETA,
  calculateSpeed,
  getSpeedDataDebug,
  resetAllSpeedData,
} from "./useDownloadSpeedCalculator";
import {
  preparingDownloadsAtom,
  usePreparingDownloads,
} from "./usePreparingDownloads";

const SUBTITLE = `${DOCUMENTS}/show_s01e01_subtitle_2.subrip`;
const TRICKPLAY = `${DOCUMENTS}/show_s01e01_trickplay`;
const SIDECARS = [SUBTITLE, TRICKPLAY, `${TRICKPLAY}/0.jpg`];

const item: BaseItemDto = {
  Id: "item-1",
  Name: "Neverland",
  Type: "Episode",
  SeriesName: "Show",
  ParentIndexNumber: 1,
  IndexNumber: 1,
};
const mediaSource: MediaSourceInfo = {
  MediaStreams: [
    {
      Type: "Subtitle",
      DeliveryMethod: "External",
      Index: 2,
      Codec: "subrip",
      DeliveryUrl: SUBTITLE,
    },
  ],
};
const url = "https://jellyfin.example/Items/item-1/Download";
const maxBitrate = { key: "Max", value: undefined };

const renderOperations = async (
  api: object = { basePath: "https://jellyfin.example" },
) => {
  let processes: JobStatus[] = [];
  const removeProcess = jest.fn((id: string) => {
    processes = processes.filter((p) => p.id !== id);
  });
  const setProcesses = jest.fn(
    (updater: (prev: JobStatus[]) => JobStatus[]) => {
      processes = updater(processes);
    },
  );
  const { result } = await renderHook(() =>
    useDownloadOperations({
      processes: [],
      setProcesses,
      removeProcess,
      api,
      authHeader: "token",
    }),
  );
  return {
    operations: result.current,
    removeProcess,
    setProcesses,
    getProcesses: () => processes,
  };
};

/** A step of the start that stays pending until the test lets it through. */
const hold = <T>() => {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};

/** What downloadAdditionalAssets does before the video is handed to native. */
const writeSidecars = () => {
  fakeFiles.add(...SIDECARS);
  return {
    updatedMediaSource: mediaSource,
    trickPlayData: { path: `${TRICKPLAY}/`, size: 1 },
  };
};

beforeEach(() => {
  clearMmkv();
  fakeFiles.clear();
  resetAllSpeedData();
  jest.clearAllMocks();
  mockDownloader.enqueueDownload.mockResolvedValue(7);
  mockDownloader.enqueueSegmentedDownload.mockResolvedValue(7);
  mockBuildDownloadActivityMetadata.mockResolvedValue(undefined);
  mockDownloadAdditionalAssets.mockImplementation(async () => writeSidecars());
  mockFetchSupplementaryAssets.mockResolvedValue(undefined);
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

describe("cancelDownload", () => {
  // Cancelling only stopped the transfer and dropped the record: the subtitles and trickplay
  // sheets written before the video was enqueued stayed in Documents.
  it("removes the files the download had already written", async () => {
    const { operations, removeProcess } = await renderOperations();
    await act(() =>
      operations.startBackgroundDownload(url, item, mediaSource, maxBitrate),
    );
    expect(fakeFiles.remaining()).toEqual(SIDECARS);

    await act(() => operations.cancelDownload("item-1"));

    expect(mockDownloader.cancelDownload).toHaveBeenCalledWith(7);
    expect(getPendingDownload("item-1")).toBeUndefined();
    expect(removeProcess).toHaveBeenCalledWith("item-1");
    expect(fakeFiles.remaining()).toEqual([]);
  });

  // A segmented download continues from its `.part` and checkpoint, so only a cancel may take
  // them, and it goes through native: the checkpoint names the server encodes to stop.
  it("discards a segmented download's partial file through native and its sidecars itself", async () => {
    const ts = `${DOCUMENTS}/show_s01e01.ts`;
    const { operations } = await renderOperations();
    await act(() =>
      operations.startBackgroundDownload(
        url,
        { ...item, RunTimeTicks: 17_452_160_000 },
        { ...mediaSource, TranscodingUrl: url, TranscodingSubProtocol: "hls" },
        maxBitrate,
      ),
    );
    fakeFiles.add(`${ts}.part`, `${ts}.segmented.json`);

    await act(() => operations.cancelDownload("item-1"));

    expect(mockDownloader.cancelSegmentedDownload).toHaveBeenCalledWith(
      "/documents/show_s01e01.ts",
      undefined,
    );
    expect(mockDownloader.cancelDownload).not.toHaveBeenCalled();
    expect(fakeFiles.remaining()).toEqual([
      `${ts}.part`,
      `${ts}.segmented.json`,
    ]);
  });

  // A download that already finished has no pending record. Its card lingers for a moment, and
  // cancelling it then must not take the finished download's files.
  it("deletes nothing when there is no pending record", async () => {
    fakeFiles.add(...SIDECARS);
    const { operations } = await renderOperations();

    await act(() => operations.cancelDownload("item-1"));

    expect(fakeFiles.deleted()).toEqual([]);
  });

  // Cancelling left speed samples and the smoothed ETA cached for the item, so a
  // restart either logged a spurious bytes-decreased warning or blended with the
  // cancelled transfer.
  it("clears cached speed samples and smoothed ETA for the cancelled item", async () => {
    const MB = 1024 * 1024;
    const totalBytes = 200 * MB;
    const elapsedSec = DOWNLOAD_SPEED_MIN_ELAPSED_MS / 1000;
    let now = 1_700_000_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);

    const { operations } = await renderOperations();
    await act(() =>
      operations.startBackgroundDownload(url, item, mediaSource, maxBitrate),
    );

    const firstBytes = 10 * MB * elapsedSec;
    addSpeedDataPoint("item-1", 0);
    now += DOWNLOAD_SPEED_MIN_ELAPSED_MS;
    addSpeedDataPoint("item-1", firstBytes);

    expect(calculateSpeed("item-1")).toBeCloseTo(10 * MB, 2);
    expect(calculateSmoothedETA("item-1", firstBytes, totalBytes)).toBeCloseTo(
      (totalBytes - firstBytes) / (10 * MB),
      2,
    );

    await act(() => operations.cancelDownload("item-1"));

    expect(calculateSpeed("item-1")).toBeUndefined();
    expect(getSpeedDataDebug("item-1")).toBeUndefined();

    // A fresh transfer starting afterwards at 8 MB/s stays within the EMA reset
    // ratio of the cancelled transfer, so any retained EMA would blend with the
    // old estimate instead of matching the new transfer's raw ETA.
    const nextBytes = 8 * MB * elapsedSec;
    now += 500;
    addSpeedDataPoint("item-1", 0);
    now += DOWNLOAD_SPEED_MIN_ELAPSED_MS;
    addSpeedDataPoint("item-1", nextBytes);

    expect(calculateSpeed("item-1")).toBeCloseTo(8 * MB, 2);
    expect(calculateSmoothedETA("item-1", nextBytes, totalBytes)).toBeCloseTo(
      (totalBytes - nextBytes) / (8 * MB),
      2,
    );
    expect(console.warn).not.toHaveBeenCalled();
  });

  // The card, and its cancel button, is on screen before the pending record is saved: staging
  // the Live Activity poster sits in between. A cancel in that window found no record, so it
  // cancelled nothing, and the start then saved the record and enqueued a download that ran
  // with no card.
  describe("while the download is still being prepared", () => {
    it("enqueues nothing and removes what the start had written", async () => {
      const staging = hold<undefined>();
      mockBuildDownloadActivityMetadata.mockReturnValue(staging.promise);
      const { operations, setProcesses } = await renderOperations();

      const started = operations.startBackgroundDownload(
        url,
        item,
        mediaSource,
        maxBitrate,
      );
      await waitFor(() => expect(setProcesses).toHaveBeenCalled());
      await act(() => operations.cancelDownload("item-1"));
      staging.release(undefined);
      await act(() => started);

      expect(mockDownloader.enqueueDownload).not.toHaveBeenCalled();
      expect(getPendingDownload("item-1")).toBeUndefined();
      expect(fakeFiles.remaining()).toEqual([]);
      expect(toast.success).not.toHaveBeenCalled();
    });

    // Native has the download by the time enqueueDownload resolves, but the record carries no
    // task id until then, so the cancel could only try the queue.
    it("stops a download native started while it was being cancelled", async () => {
      const enqueue = hold<number>();
      mockDownloader.enqueueDownload.mockReturnValue(enqueue.promise);
      const { operations } = await renderOperations();

      const started = operations.startBackgroundDownload(
        url,
        item,
        mediaSource,
        maxBitrate,
      );
      await waitFor(() =>
        expect(mockDownloader.enqueueDownload).toHaveBeenCalled(),
      );
      await act(() => operations.cancelDownload("item-1"));
      expect(mockDownloader.cancelDownload).not.toHaveBeenCalled();
      enqueue.release(7);
      await act(() => started);

      expect(mockDownloader.cancelDownload).toHaveBeenCalledWith(7);
      expect(getPendingDownload("item-1")).toBeUndefined();
      expect(fakeFiles.remaining()).toEqual([]);
      expect(toast.success).not.toHaveBeenCalled();
    });

    it("takes a download native queued while it was being cancelled back out", async () => {
      const enqueue = hold<number>();
      mockDownloader.enqueueDownload.mockReturnValue(enqueue.promise);
      const { operations } = await renderOperations();

      const started = operations.startBackgroundDownload(
        url,
        item,
        mediaSource,
        maxBitrate,
      );
      await waitFor(() =>
        expect(mockDownloader.enqueueDownload).toHaveBeenCalled(),
      );
      await act(() => operations.cancelDownload("item-1"));
      mockDownloader.cancelQueuedDownload.mockClear();
      // -1 is what native answers when the download waits behind another one.
      enqueue.release(-1);
      await act(() => started);

      expect(mockDownloader.cancelQueuedDownload).toHaveBeenCalledWith(url);
      expect(getPendingDownload("item-1")).toBeUndefined();
    });

    // The cancelled start only notices once its staging step returns. Its cleanup used to run
    // then, and took the subtitles and trickplay sheets a new start of the item had reused.
    it("leaves the files of a new start of the item alone", async () => {
      const cancelledStaging = hold<undefined>();
      const nextStaging = hold<undefined>();
      mockBuildDownloadActivityMetadata
        .mockReturnValueOnce(cancelledStaging.promise)
        .mockReturnValueOnce(nextStaging.promise);
      const { operations, setProcesses } = await renderOperations();

      const cancelled = operations.startBackgroundDownload(
        url,
        item,
        mediaSource,
        maxBitrate,
      );
      await waitFor(() => expect(setProcesses).toHaveBeenCalledTimes(1));
      await act(() => operations.cancelDownload("item-1"));
      expect(fakeFiles.remaining()).toEqual([]);

      const next = operations.startBackgroundDownload(
        url,
        item,
        mediaSource,
        maxBitrate,
      );
      await waitFor(() => expect(setProcesses).toHaveBeenCalledTimes(2));
      cancelledStaging.release(undefined);
      await act(() => cancelled);
      nextStaging.release(undefined);
      await act(() => next);

      expect(mockDownloader.enqueueDownload).toHaveBeenCalledTimes(1);
      expect(getPendingDownload("item-1")).toMatchObject({ taskId: 7 });
      expect(fakeFiles.remaining()).toEqual(SIDECARS);
    });

    // The user cancelled and was told so. A start that fails after that is not a failed start.
    it("does not report a failure when native refuses the cancelled download", async () => {
      let refuse!: (error: Error) => void;
      mockDownloader.enqueueDownload.mockReturnValue(
        new Promise<number>((_resolve, reject) => {
          refuse = reject;
        }),
      );
      const { operations } = await renderOperations();

      const started = operations.startBackgroundDownload(
        url,
        item,
        mediaSource,
        maxBitrate,
      );
      await waitFor(() =>
        expect(mockDownloader.enqueueDownload).toHaveBeenCalled(),
      );
      await act(() => operations.cancelDownload("item-1"));
      refuse(new Error("no session"));

      await expect(act(() => started)).resolves.not.toThrow();
      expect(toast.error).not.toHaveBeenCalled();
      expect(fakeFiles.remaining()).toEqual([]);
    });

    it("does not hold the cancel against the next download of the item", async () => {
      const staging = hold<undefined>();
      mockBuildDownloadActivityMetadata.mockReturnValueOnce(staging.promise);
      const { operations, setProcesses } = await renderOperations();
      const started = operations.startBackgroundDownload(
        url,
        item,
        mediaSource,
        maxBitrate,
      );
      await waitFor(() => expect(setProcesses).toHaveBeenCalled());
      await act(() => operations.cancelDownload("item-1"));
      staging.release(undefined);
      await act(() => started);

      await act(() =>
        operations.startBackgroundDownload(url, item, mediaSource, maxBitrate),
      );

      expect(mockDownloader.enqueueDownload).toHaveBeenCalledTimes(1);
      expect(getPendingDownload("item-1")).toMatchObject({ taskId: 7 });
      expect(fakeFiles.remaining()).toEqual(SIDECARS);
    });

    // The item's Preparing card stands in for its card until the sidecars are written, and its
    // cancel button is this cancel.
    it("ends the preparation and enqueues nothing when cancelled while the sidecars are written", async () => {
      getDefaultStore().set(preparingDownloadsAtom, []);
      const sidecars = hold<ReturnType<typeof writeSidecars>>();
      mockDownloadAdditionalAssets.mockReturnValueOnce(sidecars.promise);
      const { result: preparing } = await renderHook(() =>
        usePreparingDownloads(),
      );
      const { operations, setProcesses } = await renderOperations();
      await act(async () => {
        preparing.current.startPreparing([item]);
      });

      const started = operations.startBackgroundDownload(
        url,
        item,
        mediaSource,
        maxBitrate,
      );
      await act(() => operations.cancelDownload("item-1"));
      sidecars.release(writeSidecars());
      await act(() => started);

      expect(preparing.current.preparingDownloads).toEqual([]);
      expect(setProcesses).not.toHaveBeenCalled();
      expect(mockDownloader.enqueueDownload).not.toHaveBeenCalled();
      expect(fakeFiles.remaining()).toEqual([]);
    });
  });
});

describe("startBackgroundDownload", () => {
  const start = async () => {
    const { operations } = await renderOperations();
    let failure: unknown;
    await act(async () => {
      try {
        await operations.startBackgroundDownload(
          url,
          item,
          mediaSource,
          maxBitrate,
        );
      } catch (error) {
        failure = error;
      }
    });
    return failure;
  };

  // A release build's console goes to logcat, where a log copied into an issue would hand out the
  // session's token with the download URL.
  it("logs the download URL without its ApiKey", async () => {
    const { operations } = await renderOperations();

    await act(async () => {
      await operations.startBackgroundDownload(
        "/Items/item-1/Download?ApiKey=SECRET_TOKEN",
        item,
        mediaSource,
        maxBitrate,
      );
    });

    const logged = jest.mocked(console.log).mock.calls.flat().join(" ");
    expect(logged).toContain("https://jellyfin.example/Items/item-1/Download");
    expect(logged).not.toContain("SECRET_TOKEN");
  });

  it("removes what it wrote when native refuses the download", async () => {
    mockDownloader.enqueueDownload.mockRejectedValue(new Error("no session"));

    expect(await start()).toEqual(new Error("no session"));

    expect(getPendingDownload("item-1")).toBeUndefined();
    expect(fakeFiles.remaining()).toEqual([]);
  });

  // The pending record is only saved once every sidecar is in place, so a failure before that
  // has no record to say what was written.
  it("removes what it wrote when it fails before the record is saved", async () => {
    mockDownloadAdditionalAssets.mockImplementation(async () => {
      writeSidecars();
      throw new Error("disk full");
    });

    expect(await start()).toEqual(new Error("disk full"));

    expect(mockDownloader.enqueueDownload).not.toHaveBeenCalled();
    expect(fakeFiles.remaining()).toEqual([]);
  });

  // Until its assets are written a start has neither a card nor a pending record, so a second
  // start of the item got through. A cancel then only reached one of the two, and the other
  // enqueued a download that ran with no card.
  it("refuses a second start of an item that is still being prepared", async () => {
    const assets = hold<ReturnType<typeof writeSidecars>>();
    mockDownloadAdditionalAssets.mockReturnValueOnce(assets.promise);
    const { operations, getProcesses } = await renderOperations();

    const first = operations.startBackgroundDownload(
      url,
      item,
      mediaSource,
      maxBitrate,
    );
    await waitFor(() =>
      expect(mockDownloadAdditionalAssets).toHaveBeenCalled(),
    );
    await act(() =>
      operations.startBackgroundDownload(url, item, mediaSource, maxBitrate),
    );
    expect(toast.info).toHaveBeenCalledWith(
      "home.downloads.toasts.item_already_downloading",
    );

    assets.release(writeSidecars());
    await act(() => first);

    expect(mockDownloadAdditionalAssets).toHaveBeenCalledTimes(1);
    expect(getProcesses()).toHaveLength(1);
    expect(mockDownloader.enqueueDownload).toHaveBeenCalledTimes(1);
  });

  // For item types other than Movie and Episode the video is named after the Jellyfin item id,
  // which the server chooses: a separator in it used to put the video outside Documents.
  it("hands native a path directly in Documents for an item whose id has a separator", async () => {
    const hostile: BaseItemDto = { Id: "../escape", Type: "Video" };
    const { operations } = await renderOperations();

    await act(() =>
      operations.startBackgroundDownload(url, hostile, mediaSource, {
        key: "Max",
        value: undefined,
      }),
    );

    expect(mockDownloader.enqueueDownload.mock.calls[0][1]).toBe(
      "/documents/___escape.mp4",
    );
    expect(getPendingDownload("../escape")?.videoFileName).toBe(
      "___escape.mp4",
    );
  });

  it("writes an HLS transcode to a .ts file and keeps what the segmented engine needs on its record", async () => {
    const hlsTranscode: MediaSourceInfo = {
      ...mediaSource,
      TranscodingUrl: "/videos/item-1/master.m3u8?PlaySessionId=session-1",
      TranscodingSubProtocol: "hls",
    };
    const timedItem: BaseItemDto = { ...item, RunTimeTicks: 17_452_160_000 };
    const { operations, getProcesses } = await renderOperations();

    await act(() =>
      operations.startBackgroundDownload(
        url,
        timedItem,
        hlsTranscode,
        maxBitrate,
      ),
    );

    expect(mockDownloader.enqueueDownload).not.toHaveBeenCalled();
    expect(mockDownloader.enqueueSegmentedDownload).toHaveBeenCalledWith(
      url,
      "/documents/show_s01e01.ts",
      17_452_160_000,
      expect.objectContaining({ itemId: "item-1" }),
      undefined,
      [],
    );
    expect(getPendingDownload("item-1")).toMatchObject({
      videoFileName: "show_s01e01.ts",
      segmented: true,
      itemRuntimeTicks: 17_452_160_000,
    });
    expect(getProcesses()[0].segmented).toBe(true);
  });

  it("keeps an original-file download unsegmented and named .mp4", async () => {
    await start();

    expect(mockDownloader.enqueueDownload.mock.calls[0][1]).toBe(
      "/documents/show_s01e01.mp4",
    );
    expect(getPendingDownload("item-1")?.segmented).toBe(false);
  });

  // A download that fails right away put its failure under the toast that said it started, and
  // the two overlapped: the failure takes that toast's place, by its id.
  // Native can report a failure before enqueueDownload's answer comes back: the error handler
  // then removed the record and put the reason under the item's toast id, which a "started"
  // toast would take over.
  it("does not say a download started once it has failed", async () => {
    mockDownloader.enqueueDownload.mockImplementationOnce(async () => {
      removePendingDownload("item-1");
      return 7;
    });
    const { operations } = await renderOperations();

    await act(() =>
      operations.startBackgroundDownload(url, item, mediaSource, maxBitrate),
    );

    expect(toast.success).not.toHaveBeenCalled();
  });

  // Subtitle requests that timed out while Jellyfin extracted them were left out, and the video
  // came down without the subtitle the user picked.
  describe("the subtitle the user picked", () => {
    it("is asked of the asset step as required", async () => {
      const { operations } = await renderOperations();

      await act(() =>
        operations.startBackgroundDownload(
          url,
          item,
          mediaSource,
          maxBitrate,
          1,
          2,
        ),
      );

      expect(mockDownloadAdditionalAssets).toHaveBeenCalledTimes(1);
      expect(mockDownloadAdditionalAssets.mock.calls[0][0]).toMatchObject({
        requiredSubtitleIndex: 2,
      });
    });

    it("keeps the video from starting when it cannot be fetched, and says why", async () => {
      mockDownloadAdditionalAssets.mockRejectedValueOnce(
        new RequiredSubtitleUnavailableError(2),
      );
      const { operations, getProcesses } = await renderOperations();

      await act(async () => {
        await expect(
          operations.startBackgroundDownload(
            url,
            item,
            mediaSource,
            maxBitrate,
            1,
            2,
          ),
        ).rejects.toBeInstanceOf(RequiredSubtitleUnavailableError);
      });

      expect(mockDownloader.enqueueDownload).not.toHaveBeenCalled();
      expect(getPendingDownload("item-1")).toBeUndefined();
      expect(getProcesses()).toEqual([]);
      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(toast.error).toHaveBeenCalledWith(
        "home.downloads.toasts.failed_to_start_download",
        {
          description: "home.downloads.toasts.subtitle_unavailable_for_item",
        },
      );
    });
  });

  it("names the toast that says the download started after the item", async () => {
    const { operations } = await renderOperations();

    await act(() =>
      operations.startBackgroundDownload(url, item, mediaSource, maxBitrate),
    );

    expect(toast.success).toHaveBeenCalledWith(
      "home.downloads.toasts.download_started_for_item",
      { id: getDownloadToastId("item-1") },
    );
  });

  it("leaves a download of the same item that is already in flight alone", async () => {
    fakeFiles.add(...SIDECARS);
    savePendingDownload({
      itemId: "item-1",
      status: "downloading",
      enqueuedAt: "2026-10-04T12:00:00.000Z",
      inputUrl: url,
      videoFileName: "show_s01e01.mp4",
      item,
      mediaSource,
      maxBitrate: { key: "Max", value: undefined },
      deviceId: "device-1",
    });

    expect(await start()).toBeUndefined();

    expect(mockDownloadAdditionalAssets).not.toHaveBeenCalled();
    expect(fakeFiles.deleted()).toEqual([]);
  });

  // A download queued behind an active one used to start as "downloading", so it looked stalled
  // after waiting 15 seconds for the earlier transfer to finish.
  it("keeps a natively queued download in the queued state without a startTime", async () => {
    mockDownloader.enqueueDownload.mockResolvedValue(-1);
    const { operations, getProcesses } = await renderOperations();

    await act(() =>
      operations.startBackgroundDownload(url, item, mediaSource, maxBitrate),
    );

    expect(getProcesses()).toHaveLength(1);
    expect(getProcesses()[0]).toMatchObject({
      id: "item-1",
      status: "queued",
    });
    expect(getProcesses()[0].startTime).toBeUndefined();
    expect(getPendingDownload("item-1")?.status).toBe("queued");
  });

  it("transitions a download from queued to downloading once native starts it", async () => {
    const enqueue = hold<number>();
    mockDownloader.enqueueDownload.mockReturnValue(enqueue.promise);
    const { operations, getProcesses } = await renderOperations();

    const started = operations.startBackgroundDownload(
      url,
      item,
      mediaSource,
      maxBitrate,
    );
    await waitFor(() =>
      expect(mockDownloader.enqueueDownload).toHaveBeenCalled(),
    );
    expect(getProcesses()).toHaveLength(1);
    expect(getProcesses()[0]).toMatchObject({
      id: "item-1",
      status: "queued",
    });
    expect(getProcesses()[0].startTime).toBeUndefined();

    enqueue.release(7);
    await act(() => started);

    expect(getProcesses()).toHaveLength(1);
    expect(getProcesses()[0]).toMatchObject({
      id: "item-1",
      status: "downloading",
      startTime: expect.any(Date),
    });
  });

  it("keeps the startTime set by onDownloadStarted when it fires before enqueueDownload resolves", async () => {
    const enqueue = hold<number>();
    mockDownloader.enqueueDownload.mockReturnValue(enqueue.promise);
    const { operations, setProcesses, getProcesses } = await renderOperations();

    const started = operations.startBackgroundDownload(
      url,
      item,
      mediaSource,
      maxBitrate,
    );
    await waitFor(() =>
      expect(mockDownloader.enqueueDownload).toHaveBeenCalled(),
    );

    const startedAt = new Date("2026-10-04T12:00:00.000Z");
    setProcesses((prev) =>
      prev.map((p) =>
        p.id === "item-1"
          ? { ...p, status: "downloading", startTime: startedAt }
          : p,
      ),
    );

    enqueue.release(7);
    await act(() => started);

    expect(getProcesses()).toHaveLength(1);
    expect(getProcesses()[0]).toMatchObject({
      id: "item-1",
      status: "downloading",
      startTime: startedAt,
    });
  });
});

describe("startBackgroundDownload on Android", () => {
  const api = {
    basePath: "https://jellyfin.example",
    accessToken: "SECRET_TOKEN",
    deviceInfo: { id: "device-1" },
  };
  const serverSubtitle = {
    Type: "Subtitle" as const,
    DeliveryMethod: "External" as const,
    DeliveryUrl: "/Videos/item-1/item-1/Subtitles/2/0/Stream.subrip",
    Index: 2,
    Codec: "subrip",
  };
  const serverSource: MediaSourceInfo = { MediaStreams: [serverSubtitle] };
  const introSegments = [{ startTime: 0, endTime: 60, text: "Intro" }];

  const start = async () => {
    const { operations } = await renderOperations(api);
    await act(() =>
      operations.startBackgroundDownload(
        url,
        item,
        serverSource,
        maxBitrate,
        1,
        2,
      ),
    );
  };

  beforeEach(() => {
    jest.replaceProperty(Platform, "OS", "android");
  });

  // The downloads database keeps its own copy beside MMKV.
  afterEach(() => clearAllDownloadedItems());

  // On airport Wi-Fi the subtitles were fetched in JS before the enqueue, kept only in memory and
  // with no foreground service, and the download died in "preparing".
  it("hands the subtitles to the native job at once instead of fetching them", async () => {
    await start();

    expect(mockDownloadAdditionalAssets).not.toHaveBeenCalled();
    expect(fakeFiles.downloads()).toEqual([]);
    expect(mockDownloader.enqueueDownload).toHaveBeenCalledWith(
      url,
      "/documents/show_s01e01.mp4",
      expect.objectContaining({ itemId: "item-1" }),
      undefined,
      [
        {
          url: "https://jellyfin.example/Videos/item-1/item-1/Subtitles/2/0/Stream.subrip",
          destinationPath: "/documents/show_s01e01_subtitle_2.subrip",
          kind: "subtitle",
          required: true,
          headers: {
            Authorization:
              'MediaBrowser DeviceId="device-1", Token="SECRET_TOKEN"',
          },
        },
      ],
    );
  });

  // The record is what a later launch enqueues the job again from, and MMKV is not a keychain.
  it("records where the sidecars go without the session's token", async () => {
    await start();

    const record = getPendingDownload("item-1");
    expect(record?.sidecars).toEqual([
      expect.objectContaining({
        path: "show_s01e01_subtitle_2.subrip",
        jellyfinAuth: true,
      }),
    ]);
    expect(JSON.stringify(record?.sidecars)).not.toContain("SECRET_TOKEN");
    expect(record?.mediaSource.MediaStreams?.[0].DeliveryUrl).toBe(
      `${DOCUMENTS}/show_s01e01_subtitle_2.subrip`,
    );
  });

  it("asks for the media segments after the enqueue and keeps them on the record", async () => {
    mockFetchSupplementaryAssets.mockResolvedValue({ introSegments });

    await start();

    expect(
      mockFetchSupplementaryAssets.mock.invocationCallOrder[0],
    ).toBeGreaterThan(
      mockDownloader.enqueueDownload.mock.invocationCallOrder[0],
    );
    expect(getPendingDownload("item-1")).toMatchObject({
      introSegments,
      segmentsPending: false,
    });
  });

  it("does not hold the download back for its media segments", async () => {
    mockFetchSupplementaryAssets.mockReturnValue(new Promise(() => {}));

    await start();

    expect(mockDownloader.enqueueDownload).toHaveBeenCalledTimes(1);
    expect(getPendingDownload("item-1")?.segmentsPending).toBe(true);
  });

  it("puts segments that came back after the download finished on the finished download", async () => {
    const segments = hold<{ introSegments: typeof introSegments }>();
    mockFetchSupplementaryAssets.mockReturnValue(segments.promise);
    await start();
    const record = getPendingDownload("item-1");
    if (!record) throw new Error("no record");
    finalizePendingDownload(record, 1);

    await act(async () => segments.release({ introSegments }));

    expect(getDownloadedItemById("item-1")?.introSegments).toEqual(
      introSegments,
    );
  });
});

describe("appSizeUsage", () => {
  // Storage settings draw their bar from this: the volume downloads are
  // written to, and how much of it the app's downloads take.
  it("reports the size and free space of the volume downloads go to", async () => {
    const { operations } = await renderOperations();

    expect(await operations.appSizeUsage()).toEqual({
      total: DISK_TOTAL,
      remaining: DISK_AVAILABLE,
      appSize: 0,
    });
  });
});
