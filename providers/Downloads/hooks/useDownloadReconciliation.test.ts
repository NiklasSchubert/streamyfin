import type { BaseItemDto } from "@jellyfin/sdk/lib/generated-client/models";
import type { ActiveDownload } from "@/modules";
import { makeApi } from "@/test-utils/jellyfinApi";
import type { JobStatus } from "../types";
import type { useDownloadReconciliation } from "./useDownloadReconciliation";

type ReconciliationProps = Parameters<typeof useDownloadReconciliation>[0];

// Native is the boundary; the pending records, the downloads database and the file checks run
// for real over the MMKV and file-system doubles.
const mockDownloader = {
  getActiveDownloads: jest.fn(),
  enqueueDownload: jest.fn(),
  enqueueSegmentedDownload: jest.fn(),
  cancelQueuedDownload: jest.fn(),
  cancelSegmentedDownload: jest.fn(),
};
jest.mock("@/modules", () => ({
  get BackgroundDownloader() {
    return mockDownloader;
  },
}));
// The start bookkeeping lives in the operations hook, whose imports reach far beyond this spec;
// what reconciliation needs from it is only which starts are under way.
const mockStartsInFlight = new Set<string>();
jest.mock("./useDownloadOperations", () => ({
  startInFlightIds: () => new Set(mockStartsInFlight),
}));
jest.mock("@/utils/customHeaders", () =>
  jest.requireActual("@/test-utils/customHeaders").customHeadersModule(),
);

type Modules = {
  rtl: typeof import("@testing-library/react-native/pure");
  hook: typeof import("./useDownloadReconciliation");
  pending: typeof import("../pendingDownloads");
  database: typeof import("../database");
  files: typeof import("@/test-utils/fileSystem");
  rn: typeof import("react-native");
  toast: typeof import("sonner-native").toast;
};

let launched: Modules | undefined;

/**
 * The hook reconciles once per JS runtime, which a fresh module registry stands in for: each
 * test is an app launch.
 */
const launch = (): Modules => {
  let modules: Modules | undefined;
  jest.isolateModules(() => {
    modules = {
      // The entry without the auto cleanup, which registers hooks and cannot load inside a test.
      rtl: require("@testing-library/react-native/pure"),
      hook: require("./useDownloadReconciliation"),
      pending: require("../pendingDownloads"),
      database: require("../database"),
      files: require("@/test-utils/fileSystem"),
      rn: require("react-native"),
      toast: require("sonner-native").toast,
    };
  });
  if (!modules) throw new Error("the modules did not load");
  launched = modules;
  return modules;
};

const RUNTIME_TICKS = 17_452_160_000;
const item: BaseItemDto = {
  Id: "item-1",
  Name: "Neverland",
  Type: "Episode",
  SeriesName: "Show",
  ParentIndexNumber: 1,
  IndexNumber: 1,
  RunTimeTicks: RUNTIME_TICKS,
};
const metadata = { itemId: "item-1", title: "", subtitle: "", labels: {} };
const MASTER_URL = "https://jellyfin.example/videos/item-1/master.m3u8";

const segmentedRecord = {
  itemId: "item-1",
  status: "downloading" as const,
  enqueuedAt: "2026-12-03T12:00:00.000Z",
  // Of the runtime that was killed.
  taskId: 3,
  inputUrl: MASTER_URL,
  videoFileName: "show_s01e01.ts",
  item,
  mediaSource: {},
  maxBitrate: { key: "Max", value: undefined },
  deviceId: "device",
  activityMetadata: metadata,
  segmented: true,
  itemRuntimeTicks: RUNTIME_TICKS,
};

const reconcile = async (
  modules: Modules,
  active: ActiveDownload[] = [],
  { api = null, onFinalized }: Partial<ReconciliationProps> = {},
) => {
  mockDownloader.getActiveDownloads.mockResolvedValue(active);
  let processes: JobStatus[] = [];
  const setProcesses = jest.fn(
    (updater: (prev: JobStatus[]) => JobStatus[]) => {
      processes = updater(processes);
    },
  );
  await modules.rtl.renderHook(() =>
    modules.hook.useDownloadReconciliation({ setProcesses, api, onFinalized }),
  );
  await modules.rtl.waitFor(() =>
    expect(mockDownloader.getActiveDownloads).toHaveBeenCalled(),
  );
  await modules.rtl.act(async () => {});
  return () => processes;
};

beforeEach(() => {
  jest.clearAllMocks();
  mockStartsInFlight.clear();
  mockDownloader.enqueueSegmentedDownload.mockResolvedValue(-1);
  jest.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  await launched?.rtl.cleanup();
  launched = undefined;
  jest.restoreAllMocks();
});

describe("a segmented download the app was killed during", () => {
  const TS = "file:///documents/show_s01e01.ts";

  // Reconciliation used to drop every started download native no longer knew, deleting what
  // it had fetched. A segmented one continues from where its data ends.
  it("continues from its checkpoint", async () => {
    const modules = launch();
    modules.pending.savePendingDownload(segmentedRecord);
    modules.files.fakeFiles.add(`${TS}.part`, `${TS}.segmented.json`);

    const processes = await reconcile(modules);

    expect(mockDownloader.enqueueSegmentedDownload).toHaveBeenCalledWith(
      MASTER_URL,
      "/documents/show_s01e01.ts",
      RUNTIME_TICKS,
      metadata,
      undefined,
      [],
    );
    expect(modules.files.fakeFiles.deleted()).toEqual([]);
    expect(processes()).toEqual([
      expect.objectContaining({
        id: "item-1",
        status: "queued",
        segmented: true,
      }),
    ]);
    // The killed runtime's task id would match none of the new task's events.
    expect(modules.pending.getPendingDownload("item-1")).toMatchObject({
      status: "queued",
    });
    expect(
      modules.pending.getPendingDownload("item-1")?.taskId,
    ).toBeUndefined();
  });

  it("takes the new task id when native starts it right away", async () => {
    mockDownloader.enqueueSegmentedDownload.mockResolvedValue(11);
    const modules = launch();
    modules.pending.savePendingDownload(segmentedRecord);
    modules.files.fakeFiles.add(`${TS}.part`, `${TS}.segmented.json`);

    await reconcile(modules);

    expect(modules.pending.getPendingDownload("item-1")).toMatchObject({
      status: "downloading",
      taskId: 11,
    });
  });

  // generateFilename gives two items one name, so the file can be another item's download.
  it("is not taken for finished while its checkpoint is there", async () => {
    const modules = launch();
    modules.pending.savePendingDownload(segmentedRecord);
    modules.files.fakeFiles.add(TS, `${TS}.part`, `${TS}.segmented.json`);

    await reconcile(modules);

    expect(mockDownloader.enqueueSegmentedDownload).toHaveBeenCalled();
    expect(modules.database.getDownloadedItemById("item-1")).toBeUndefined();
  });

  // Killed before its first checkpoint, nothing was kept; native starts it over.
  it("starts over without a checkpoint", async () => {
    const modules = launch();
    modules.pending.savePendingDownload(segmentedRecord);

    await reconcile(modules);

    expect(mockDownloader.enqueueSegmentedDownload).toHaveBeenCalled();
    expect(modules.pending.getPendingDownload("item-1")).toBeDefined();
  });

  it("is left to native when native still runs it", async () => {
    const modules = launch();
    modules.pending.savePendingDownload(segmentedRecord);

    await reconcile(modules, [
      { taskId: 4, url: MASTER_URL, itemId: "item-1", state: "running" },
    ]);

    expect(mockDownloader.enqueueSegmentedDownload).not.toHaveBeenCalled();
    expect(modules.pending.getPendingDownload("item-1")).toMatchObject({
      taskId: 4,
    });
  });

  // A record native cannot take back would otherwise leave its partial file and its server
  // encodes behind for good.
  it("is discarded when native refuses it", async () => {
    mockDownloader.enqueueSegmentedDownload.mockRejectedValue(
      new Error("module gone"),
    );
    const modules = launch();
    modules.pending.savePendingDownload(segmentedRecord);
    modules.files.fakeFiles.add(`${TS}.part`, `${TS}.segmented.json`);

    await reconcile(modules);

    expect(modules.pending.getPendingDownload("item-1")).toBeUndefined();
    expect(mockDownloader.cancelSegmentedDownload).toHaveBeenCalledWith(
      "/documents/show_s01e01.ts",
      undefined,
    );
  });
});

describe("an original download the app was killed during", () => {
  const DOWNLOAD_URL = "https://jellyfin.example/Items/item-1/Download";
  const MP4 = "file:///documents/show_s01e01.mp4";
  const originalRecord = {
    ...segmentedRecord,
    inputUrl: DOWNLOAD_URL,
    videoFileName: "show_s01e01.mp4",
    segmented: false,
  };

  // It was dropped with what it had fetched, and a 300 MB episode started over from the first
  // byte. Android keeps the partial file, and native asks for the rest of it.
  it("continues from its partial file", async () => {
    const modules = launch();
    modules.pending.savePendingDownload(originalRecord);
    modules.files.fakeFiles.add(`${MP4}.part`, `${MP4}.part.validator`);

    await reconcile(modules);

    expect(mockDownloader.enqueueDownload).toHaveBeenCalledTimes(1);
    expect(mockDownloader.enqueueDownload).toHaveBeenCalledWith(
      DOWNLOAD_URL,
      "/documents/show_s01e01.mp4",
      metadata,
      undefined,
      [],
    );
    expect(modules.files.fakeFiles.deleted()).toEqual([]);
  });

  // iOS keeps no partial file in Documents, and a force-quit cancels its transfer.
  it("is dropped when it left no partial file", async () => {
    const modules = launch();
    modules.pending.savePendingDownload(originalRecord);

    await reconcile(modules);

    expect(mockDownloader.enqueueDownload).not.toHaveBeenCalled();
    expect(modules.pending.getPendingDownload("item-1")).toBeUndefined();
  });
});

describe("a download whose native job fetches its sidecars", () => {
  const DOWNLOAD_URL = "https://jellyfin.example/Items/item-1/Download";
  const sidecarRecord = {
    ...segmentedRecord,
    inputUrl: DOWNLOAD_URL,
    videoFileName: "show_s01e01.mp4",
    segmented: false,
    sidecars: [
      {
        url: "https://jellyfin.example.com/Videos/item-1/Subtitles/2/0/Stream.srt",
        path: "show_s01e01_subtitle_2.srt",
        kind: "subtitle" as const,
        required: true,
        jellyfinAuth: true,
        streamIndex: 2,
      },
    ],
  };

  // Native reports a job started before its subtitles, so a kill while they were fetched left a
  // started download with no partial video, which used to be dropped as lost.
  it("is enqueued again with its sidecars and the session's credentials when the app was killed before its video", async () => {
    const modules = launch();
    modules.pending.savePendingDownload(sidecarRecord);

    await reconcile(modules, [], { api: makeApi() });

    expect(mockDownloader.enqueueDownload).toHaveBeenCalledWith(
      DOWNLOAD_URL,
      "/documents/show_s01e01.mp4",
      metadata,
      undefined,
      [
        {
          url: sidecarRecord.sidecars[0].url,
          destinationPath: "/documents/show_s01e01_subtitle_2.srt",
          kind: "subtitle",
          required: true,
          headers: {
            Authorization:
              'MediaBrowser DeviceId="device-1", Token="SECRET_TOKEN"',
          },
        },
      ],
    );
    expect(modules.pending.getPendingDownload("item-1")).toBeDefined();
  });

  it("is handed on once it is finalized from disk", async () => {
    const onFinalized = jest.fn();
    const modules = launch();
    modules.pending.savePendingDownload(sidecarRecord);
    modules.files.fakeFiles.add("file:///documents/show_s01e01.mp4");
    // The file double models no sizes, and an empty file is not a finished one.
    const { File } = modules.files.fileSystemModule;
    Object.defineProperty(File.prototype, "size", {
      configurable: true,
      get: () => 1,
    });

    try {
      await reconcile(modules, [], { onFinalized });
    } finally {
      Reflect.deleteProperty(File.prototype, "size");
    }

    expect(onFinalized).toHaveBeenCalledWith(
      expect.objectContaining({ itemId: "item-1" }),
    );
    expect(modules.database.getDownloadedItemById("item-1")).toBeDefined();
  });
});

describe("back in the foreground on Android", () => {
  const HTTP_URL = "https://jellyfin.example/Items/item-1/Download";
  const queuedRecord = {
    ...segmentedRecord,
    status: "queued" as const,
    taskId: undefined,
    inputUrl: HTTP_URL,
    videoFileName: "show_s01e01.mp4",
    segmented: false,
  };

  /** Launches with nothing to settle and hands back what the app does when it is in front again. */
  const launchOnAndroid = async () => {
    const modules = launch();
    jest.replaceProperty(modules.rn.Platform, "OS", "android");
    const addListener = jest.spyOn(modules.rn.AppState, "addEventListener");
    mockDownloader.getActiveDownloads.mockResolvedValue([]);
    let current: JobStatus[] = [];
    const setProcesses = (updater: (prev: JobStatus[]) => JobStatus[]) => {
      current = updater(current);
    };
    await modules.rtl.renderHook(() =>
      modules.hook.useDownloadReconciliation({ setProcesses, api: null }),
    );
    const processes = () => current;
    const onChange = addListener.mock.calls.at(-1)?.[1];
    if (!onChange)
      throw new Error("reconciliation does not follow the app state");
    const foreground = async () => {
      await modules.rtl.act(async () => {
        onChange("active");
      });
    };
    return { modules, processes, foreground };
  };

  // Native refused the start while the app was in the background and dropped it without a word;
  // the card waited until the app was restarted.
  it("re-enqueues a queued download native does not have", async () => {
    const { modules, foreground } = await launchOnAndroid();
    modules.pending.savePendingDownload(queuedRecord);

    await foreground();

    expect(mockDownloader.enqueueDownload).toHaveBeenCalledWith(
      HTTP_URL,
      "/documents/show_s01e01.mp4",
      metadata,
      undefined,
      [],
    );
  });

  it("leaves a download native still has queued alone", async () => {
    const { modules, foreground } = await launchOnAndroid();
    modules.pending.savePendingDownload(queuedRecord);
    mockDownloader.getActiveDownloads.mockResolvedValue([
      { taskId: -1, url: HTTP_URL, itemId: "item-1", state: "queued" },
    ]);

    await foreground();

    expect(mockDownloader.enqueueDownload).not.toHaveBeenCalled();
    expect(mockDownloader.cancelQueuedDownload).not.toHaveBeenCalled();
  });

  // Its record is saved before native has it, so native's answer can miss it for a moment.
  it("does not enqueue a download whose start is still under way", async () => {
    const { modules, foreground } = await launchOnAndroid();
    modules.pending.savePendingDownload(queuedRecord);
    mockStartsInFlight.add("item-1");

    await foreground();

    expect(mockDownloader.enqueueDownload).not.toHaveBeenCalled();
  });

  it("asks native once while a check is still running", async () => {
    const { modules, foreground } = await launchOnAndroid();
    modules.pending.savePendingDownload(queuedRecord);
    mockDownloader.getActiveDownloads.mockClear();
    const answer: { resolve?: (active: ActiveDownload[]) => void } = {};
    mockDownloader.getActiveDownloads.mockReturnValue(
      new Promise((resolve) => {
        answer.resolve = resolve;
      }),
    );

    await foreground();
    await foreground();
    await modules.rtl.act(async () => answer.resolve?.([]));

    expect(mockDownloader.getActiveDownloads).toHaveBeenCalledTimes(1);
    expect(mockDownloader.enqueueDownload).toHaveBeenCalledTimes(1);
  });

  it("takes down the card of a started download native lost, and says so", async () => {
    const { modules, processes, foreground } = await launchOnAndroid();
    modules.pending.savePendingDownload({
      ...queuedRecord,
      status: "downloading",
      taskId: 4,
    });
    mockDownloader.getActiveDownloads.mockResolvedValue([
      { taskId: 4, url: HTTP_URL, itemId: "item-1", state: "running" },
    ]);
    await foreground();
    expect(processes()).toEqual([expect.objectContaining({ id: "item-1" })]);
    mockDownloader.getActiveDownloads.mockResolvedValue([]);

    await foreground();

    expect(processes()).toEqual([]);
    expect(modules.pending.getPendingDownload("item-1")).toBeUndefined();
    expect(modules.toast.error).toHaveBeenCalledWith(
      "home.downloads.toasts.download_failed",
      expect.objectContaining({ id: "download-item-1" }),
    );
  });
});
