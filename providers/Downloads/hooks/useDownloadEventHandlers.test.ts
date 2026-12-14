import type { BaseItemDto } from "@jellyfin/sdk/lib/generated-client/models";
import { renderHook } from "@testing-library/react-native";
import { toast } from "sonner-native";
import type {
  DownloadCompleteEvent,
  DownloadErrorEvent,
  DownloadLogEvent,
  DownloadPhaseEvent,
  DownloadProgressEvent,
  DownloadStartedEvent,
} from "@/modules";
import { DOCUMENTS, fakeFiles } from "@/test-utils/fileSystem";
import { clearMmkv } from "@/test-utils/mmkv";
import { logAndCaptureError, writeToLog } from "@/utils/log";

// The pending records and the downloads database are real, over the MMKV double: together they
// are what says whether a completed file belongs to anything.
const mockListeners: {
  started?: (event: DownloadStartedEvent) => void;
  progress?: (event: DownloadProgressEvent) => void;
  complete?: (event: DownloadCompleteEvent) => Promise<void>;
  error?: (event: DownloadErrorEvent) => Promise<void>;
  log?: (event: DownloadLogEvent) => void;
  phase?: (event: DownloadPhaseEvent) => void;
} = {};
const mockCancelDownload = jest.fn();
const mockCancelSegmentedDownload = jest.fn();
jest.mock("@/modules", () => ({
  BackgroundDownloader: {
    cancelDownload: (taskId: number) => mockCancelDownload(taskId),
    cancelSegmentedDownload: (...args: unknown[]) =>
      mockCancelSegmentedDownload(...args),
    addStartedListener: (listener: typeof mockListeners.started) => {
      mockListeners.started = listener;
      return { remove: () => {} };
    },
    addProgressListener: (listener: typeof mockListeners.progress) => {
      mockListeners.progress = listener;
      return { remove: () => {} };
    },
    addErrorListener: (listener: typeof mockListeners.error) => {
      mockListeners.error = listener;
      return { remove: () => {} };
    },
    addCompleteListener: (listener: typeof mockListeners.complete) => {
      mockListeners.complete = listener;
      return { remove: () => {} };
    },
    addLogListener: (listener: typeof mockListeners.log) => {
      mockListeners.log = listener;
      return { remove: () => {} };
    },
    addPhaseListener: (listener: typeof mockListeners.phase) => {
      mockListeners.phase = listener;
      return { remove: () => {} };
    },
  },
}));
const mockGetNotificationContent = jest.fn(() => ({ title: "", body: "" }));
const mockSendDownloadNotification = jest.fn(async () => true);
jest.mock("../notifications", () => ({
  getNotificationContent: (...args: unknown[]) =>
    mockGetNotificationContent(...(args as [])),
  sendDownloadNotification: () => mockSendDownloadNotification(),
}));
const mockToastError = jest.mocked(toast.error);
const mockToastDismiss = jest.mocked(toast.dismiss);

import {
  DOWNLOAD_ERROR_REQUIRED_SUBTITLE_UNAVAILABLE,
  DOWNLOAD_FAILURE_TOAST_DURATION_MS,
  FAILED_DOWNLOAD_CARD_REMOVAL_DELAY_MS,
} from "@/constants/Downloads";
import { clearAllDownloadedItems, getDownloadedItemById } from "../database";
import {
  finalizePendingDownload,
  getPendingDownload,
  type PendingDownload,
  savePendingDownload,
} from "../pendingDownloads";
import type { JobStatus } from "../types";
import { getDownloadToastId } from "../utils";
import { useDownloadEventHandlers } from "./useDownloadEventHandlers";

const VIDEO = `${DOCUMENTS}/show_s01e01.mp4`;

const item: BaseItemDto = {
  Id: "item-1",
  Name: "Neverland",
  Type: "Episode",
  SeriesName: "Show",
  ParentIndexNumber: 1,
  IndexNumber: 1,
};
const record: PendingDownload = {
  itemId: "item-1",
  status: "downloading",
  enqueuedAt: "2026-10-04T12:00:00.000Z",
  taskId: 7,
  inputUrl: "https://jellyfin.example/Items/item-1/Download",
  videoFileName: "show_s01e01.mp4",
  item,
  mediaSource: {},
  maxBitrate: { key: "Max", value: undefined },
  deviceId: "device",
};
const completed: DownloadCompleteEvent = {
  taskId: 7,
  // Native reports a plain path, not a file:// uri.
  filePath: "/documents/show_s01e01.mp4",
  url: record.inputUrl,
  itemId: "item-1",
};

const started: DownloadStartedEvent = {
  taskId: 7,
  url: record.inputUrl,
  itemId: "item-1",
};

/**
 * Mounts the hook and hands back the listener it registered. A hook that registers none fails
 * the test: every "nothing was deleted" assertion below would otherwise pass on its own.
 */
const listenerFor = async <K extends keyof typeof mockListeners>(
  name: K,
  removeProcess = jest.fn(),
  {
    processes = [],
    updateProcess = jest.fn(),
    onFinalized,
  }: {
    processes?: JobStatus[];
    updateProcess?: jest.Mock;
    onFinalized?: jest.Mock;
  } = {},
) => {
  await renderHook(() =>
    useDownloadEventHandlers({
      processes,
      updateProcess,
      removeProcess,
      onFinalized,
    }),
  );
  const listener = mockListeners[name];
  if (!listener) throw new Error(`the hook registered no ${name} listener`);
  return listener as NonNullable<(typeof mockListeners)[K]>;
};

const complete = async (event: DownloadCompleteEvent) =>
  (await listenerFor("complete"))(event);

const start = async (event: DownloadStartedEvent) =>
  (await listenerFor("started"))(event);

beforeEach(() => {
  mockListeners.started = undefined;
  mockListeners.complete = undefined;
  mockCancelDownload.mockClear();
  clearMmkv();
  // The database caches what it parsed, so emptying the store alone would not reset it.
  clearAllDownloadedItems();
  fakeFiles.clear();
  jest.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

describe("a completed download with no pending record", () => {
  // The native cancel is asynchronous on iOS, so a transfer that finishes while it is on its way
  // is still moved into Documents and reported complete. The cancel has dropped the record and
  // cleaned up by then, which left the whole video on disk with nothing pointing at it.
  it("removes the video of a download that finished while it was being cancelled", async () => {
    fakeFiles.add(VIDEO);

    await complete(completed);

    expect(fakeFiles.remaining()).toEqual([]);
    expect(getDownloadedItemById("item-1")).toBeUndefined();
  });

  // useDownloadReconciliation finalizes a download it finds complete on disk, and the completion
  // event for it can still arrive afterwards. That file is a finished download, not a leftover.
  it("keeps a download that was finalized before its event arrived", async () => {
    fakeFiles.add(VIDEO);
    finalizePendingDownload(record, 1024);

    await complete(completed);

    expect(fakeFiles.deleted()).toEqual([]);
    expect(getDownloadedItemById("item-1")).toBeDefined();
  });

  // Music downloads go through the same native module without an item id, and AudioStorage
  // tracks them itself.
  it("leaves a download that is not a video download alone", async () => {
    fakeFiles.add(VIDEO);

    await complete({ ...completed, itemId: undefined });

    expect(fakeFiles.deleted()).toEqual([]);
  });
});

// The item was cancelled and started again, and the first transfer still finished: its event
// carries the item id the new record is filed under. Taken for the new download's completion,
// it finalized that download with the old file while its own transfer was still running.
describe("a completed download whose record waits on another task", () => {
  it("does not finalize the record of the new transfer", async () => {
    fakeFiles.add(VIDEO);
    savePendingDownload({ ...record, taskId: 8 });

    await complete(completed);

    expect(getPendingDownload("item-1")).toMatchObject({ taskId: 8 });
    expect(getDownloadedItemById("item-1")).toBeUndefined();
    // The new transfer replaces the file when it finishes.
    expect(fakeFiles.deleted()).toEqual([]);
  });

  // A record that was never told its task id (the started event went to a dead runtime) is
  // completed by whichever transfer reports for the item.
  it("finalizes a record that has no task id yet", async () => {
    fakeFiles.add(VIDEO);
    savePendingDownload({ ...record, status: "queued", taskId: undefined });
    // The handler takes the card down on a timer, which would outlive the test.
    jest.useFakeTimers();

    await complete(completed);
    jest.runOnlyPendingTimers();
    jest.useRealTimers();

    expect(getPendingDownload("item-1")).toBeUndefined();
    expect(getDownloadedItemById("item-1")).toBeDefined();
  });
});

describe("a completed download", () => {
  // Its media segments may not have come back before it finished, or died with the app.
  it("hands its record on once it is in the downloads database", async () => {
    fakeFiles.add(VIDEO);
    savePendingDownload({ ...record, segmentsPending: true });
    let wasInDatabase = false;
    const onFinalized = jest.fn(() => {
      wasInDatabase = !!getDownloadedItemById("item-1");
    });
    jest.useFakeTimers();
    const listener = await listenerFor("complete", jest.fn(), { onFinalized });

    await listener(completed);
    jest.runOnlyPendingTimers();
    jest.useRealTimers();

    expect(onFinalized).toHaveBeenCalledWith(
      expect.objectContaining({ itemId: "item-1", segmentsPending: true }),
    );
    expect(wasInDatabase).toBe(true);
  });
});

describe("a download that starts", () => {
  // A cancel of a queued download only has the queue to try. When native had just taken the
  // download out of it, the cancel found nothing, the record went, and the transfer ran to the
  // end with no card.
  it("is cancelled when its record is already gone", async () => {
    await start(started);

    expect(mockCancelDownload).toHaveBeenCalledWith(7);
  });

  it("gets its task id when its record is there", async () => {
    savePendingDownload({ ...record, status: "queued", taskId: undefined });

    await start(started);

    expect(mockCancelDownload).not.toHaveBeenCalled();
    expect(getPendingDownload("item-1")).toMatchObject({
      status: "downloading",
      taskId: 7,
    });
  });

  // Music downloads go through the same native module without an item id.
  it("is left alone when it is not a video download", async () => {
    await start({ ...started, itemId: undefined });

    expect(mockCancelDownload).not.toHaveBeenCalled();
  });
});

// A failed download only told the user it failed: the reason ("HTTP error: 500") was in the logs
// alone, and the card went away three seconds later.
describe("a download that fails", () => {
  beforeEach(() => {
    // The hook removes the card three seconds after a failure, on a timer the
    // spec must not leave running: a pending one keeps the Jest worker alive.
    jest.useFakeTimers();
    clearMmkv();
    fakeFiles.clear();
    mockGetNotificationContent.mockClear();
    mockSendDownloadNotification.mockClear();
    mockToastError.mockClear();
    mockToastDismiss.mockClear();
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  const failed = (error: string): DownloadErrorEvent => ({
    taskId: 7,
    itemId: "item-1",
    error,
  });

  it("removes the failed download card after its delay", async () => {
    savePendingDownload(record);
    const removeProcess = jest.fn();
    const error = await listenerFor("error", removeProcess);

    await error(failed("HTTP error: 404"));
    expect(removeProcess).not.toHaveBeenCalled();
    jest.advanceTimersByTime(FAILED_DOWNLOAD_CARD_REMOVAL_DELAY_MS - 1);
    expect(removeProcess).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(removeProcess).toHaveBeenCalledTimes(1);
    expect(removeProcess).toHaveBeenCalledWith("item-1");
  });

  it("tells the user the server could not convert it", async () => {
    savePendingDownload({
      ...record,
      mediaSource: { TranscodingUrl: "/videos/item-1/master.m3u8" },
    });
    const error = await listenerFor("error");

    await error(failed("HTTP error: 500 Internal Server Error"));

    expect(mockGetNotificationContent).toHaveBeenCalledWith(
      item,
      expect.any(Function),
      { kind: "conversion" },
    );
  });

  // The Android job fetches the picked subtitle before its video and ends without it, as a start
  // in JS did.
  it("tells the user the server did not send the picked subtitle, and reports nothing", async () => {
    savePendingDownload(record);
    const error = await listenerFor("error");

    await error({
      ...failed("Server refused the file (HTTP 404)"),
      code: DOWNLOAD_ERROR_REQUIRED_SUBTITLE_UNAVAILABLE,
    });

    expect(mockGetNotificationContent).toHaveBeenCalledWith(
      item,
      expect.any(Function),
      { kind: "subtitle_unavailable" },
    );
    expect(logAndCaptureError).not.toHaveBeenCalled();
    expect(writeToLog).toHaveBeenCalledWith(
      "WARN",
      expect.any(String),
      "Server refused the file (HTTP 404)",
    );
  });

  it("tells the user the server refused an original file, with the status", async () => {
    savePendingDownload(record);
    const error = await listenerFor("error");

    await error(failed("HTTP error: 404"));

    expect(mockGetNotificationContent).toHaveBeenCalledWith(
      item,
      expect.any(Function),
      { kind: "refused", status: 404 },
    );
  });

  it("leaves telling the user to the notification when it is shown", async () => {
    savePendingDownload(record);
    const error = await listenerFor("error");

    await error(failed("HTTP error: 404"));

    expect(mockSendDownloadNotification).toHaveBeenCalled();
    expect(mockToastError).not.toHaveBeenCalled();
    // Still on screen under the notification, the toast that said it started is no longer true.
    expect(mockToastDismiss).toHaveBeenCalledWith(getDownloadToastId("item-1"));
  });

  // A user who did not allow notifications was told nothing at all: the scheduling was refused
  // ("Source is not authorized") and the card went away.
  it("says it in the app when the notification cannot be shown", async () => {
    mockGetNotificationContent.mockReturnValueOnce({
      title: "Download failed",
      body: "The server could not convert Neverland.",
    });
    mockSendDownloadNotification.mockResolvedValueOnce(false);
    savePendingDownload(record);
    const error = await listenerFor("error");

    await error(failed("HTTP error: 404"));

    // In place of the toast that said it started, long enough to read.
    expect(mockToastError).toHaveBeenCalledWith("Download failed", {
      id: getDownloadToastId("item-1"),
      description: "The server could not convert Neverland.",
      duration: DOWNLOAD_FAILURE_TOAST_DURATION_MS,
    });
  });

  // A queued download native could not start used to stay in the queue with no event, its card
  // waiting for good. It has no task id, so native reports it by item id with -1.
  it("takes down a queued download native could not start", async () => {
    savePendingDownload({ ...record, status: "queued", taskId: undefined });
    const updateProcess = jest.fn();
    const removeProcess = jest.fn();
    const error = await listenerFor("error", removeProcess, { updateProcess });

    await error({
      taskId: -1,
      itemId: "item-1",
      error: "Download could not start: java.lang.IllegalArgumentException",
    });
    jest.runOnlyPendingTimers();

    expect(getPendingDownload("item-1")).toBeUndefined();
    expect(updateProcess).toHaveBeenCalledWith("item-1", { status: "error" });
    expect(removeProcess).toHaveBeenCalledWith("item-1");
    expect(mockGetNotificationContent).toHaveBeenCalledWith(
      item,
      expect.any(Function),
      { kind: "other" },
    );
  });
});

describe("a job's phase", () => {
  // A download fetching its subtitles or waiting for a network showed "Waiting for data".
  it("goes on the download's card", async () => {
    const updateProcess = jest.fn();
    const phase = await listenerFor("phase", jest.fn(), { updateProcess });

    phase({
      taskId: 7,
      itemId: "item-1",
      stage: "subtitles",
      index: 1,
      count: 2,
      wait: "network",
    });

    expect(updateProcess).toHaveBeenCalledWith("item-1", {
      phase: { stage: "subtitles", index: 1, count: 2, wait: "network" },
    });
  });
});

describe("a line native logs", () => {
  // A start put off until the app is back in front was visible in adb only.
  it("goes to the app's own log", async () => {
    const log = await listenerFor("log");

    log({ level: "INFO", message: "Download of item item-1 waits" });

    expect(writeToLog).toHaveBeenCalledWith(
      "INFO",
      "[Downloads] Download of item item-1 waits",
    );
  });
});

describe("a segmented download", () => {
  const TS = `${DOCUMENTS}/show_s01e01.ts`;
  const segmentedRecord: PendingDownload = {
    ...record,
    inputUrl: "https://jellyfin.example/videos/item-1/master.m3u8",
    videoFileName: "show_s01e01.ts",
    segmented: true,
    itemRuntimeTicks: 17_452_160_000,
  };

  beforeEach(() => {
    jest.useFakeTimers();
    mockCancelSegmentedDownload.mockClear();
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  // Native retries connection losses itself and reports the failure that ends the job: that is
  // when the partial file and checkpoint go, with the server encodes the checkpoint names.
  it("is discarded through native when it fails", async () => {
    savePendingDownload(segmentedRecord);
    fakeFiles.add(`${TS}.part`, `${TS}.segmented.json`);
    const updateProcess = jest.fn();
    const error = await listenerFor("error", jest.fn(), { updateProcess });

    await error({ taskId: 7, itemId: "item-1", error: "Unusable playlist" });

    expect(mockCancelSegmentedDownload).toHaveBeenCalledWith(
      "/documents/show_s01e01.ts",
      undefined,
    );
    expect(fakeFiles.deleted()).toEqual([]);
    expect(getPendingDownload("item-1")).toBeUndefined();
    expect(updateProcess).toHaveBeenCalledWith("item-1", { status: "error" });
  });

  // The download carries on under its current task; an error of an earlier one must not take
  // its card, record or checkpoint.
  it("keeps downloading when another task of the item fails", async () => {
    savePendingDownload({ ...segmentedRecord, taskId: 8 });
    const updateProcess = jest.fn();
    const removeProcess = jest.fn();
    const error = await listenerFor("error", removeProcess, { updateProcess });

    await error({ taskId: 7, itemId: "item-1", error: "Unusable playlist" });
    jest.runOnlyPendingTimers();

    expect(getPendingDownload("item-1")).toMatchObject({ taskId: 8 });
    expect(mockCancelSegmentedDownload).not.toHaveBeenCalled();
    expect(updateProcess).not.toHaveBeenCalled();
    expect(removeProcess).not.toHaveBeenCalled();
  });

  // Native sends no total size, only the share of the runtime fetched.
  it("shows native's share of the runtime and the size it extrapolates", async () => {
    const updateProcess = jest.fn();
    const process: JobStatus = {
      id: "item-1",
      inputUrl: segmentedRecord.inputUrl,
      item,
      itemId: "item-1",
      deviceId: "device",
      progress: 0,
      status: "downloading",
      timestamp: new Date(),
      mediaSource: {},
      maxBitrate: record.maxBitrate,
      segmented: true,
    };
    const progress = await listenerFor("progress", jest.fn(), {
      processes: [process],
      updateProcess,
    });

    progress({
      taskId: 7,
      itemId: "item-1",
      bytesWritten: 50_000_000,
      totalBytes: -1,
      progress: 0.25,
    });

    expect(updateProcess).toHaveBeenCalledWith(
      "item-1",
      expect.objectContaining({
        progress: 25,
        estimatedTotalSizeBytes: 200_000_000,
      }),
    );
  });
});
