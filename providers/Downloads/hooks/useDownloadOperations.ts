import type { Api } from "@jellyfin/sdk";
import type {
  BaseItemDto,
  MediaSourceInfo,
} from "@jellyfin/sdk/lib/generated-client/models";
import { File, Paths } from "expo-file-system";
import type { TFunction } from "i18next";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Platform } from "react-native";
import { toast } from "sonner-native";
import type { Bitrate } from "@/components/BitrateSelector";
import useImageStorage from "@/hooks/useImageStorage";
import { getJellyfinHeadersForUrl } from "@/utils/customHeaders";
import { getOrSetDeviceId } from "@/utils/device";
import useDownloadHelper from "@/utils/download";
import { estimateDownloadActivitySize } from "@/utils/downloadSize";
import { logAndCaptureError } from "@/utils/log";
import { redactCredentials } from "@/utils/redactCredentials";
import type { SegmentBuckets } from "@/utils/segments";
import {
  downloadAdditionalAssets,
  fetchSupplementaryAssets,
  RequiredSubtitleUnavailableError,
} from "../additionalDownloads";
import {
  clearAllDownloadedItems,
  getAllDownloadedItems,
  getDownloadedItemById,
  removeDownloadedItem,
  updateDownloadedItem,
} from "../database";
import {
  calculateTotalDownloadedSize,
  deleteAllAssociatedFiles,
  deletePendingDownloadFiles,
} from "../fileOperations";
import { buildDownloadActivityMetadata } from "../liveActivity";
import {
  getPendingDownload,
  removePendingDownload,
  savePendingDownload,
  updatePendingDownload,
} from "../pendingDownloads";
import {
  buildVideoFileName,
  getSegmentedDownloadInfo,
} from "../segmentedDownload";
import {
  type PendingSidecar,
  planSidecars,
  toNativeSidecars,
} from "../sidecars";
import type { JobStatus, TrickPlayData } from "../types";
import { getDownloadToastId } from "../utils";
import {
  cancelVideoTransfer,
  discardSegmentedTransfer,
  enqueueVideoTransfer,
  type VideoTransfer,
} from "../videoTransfer";
import { clearSpeedData } from "./useDownloadSpeedCalculator";
import { usePreparingDownloads } from "./usePreparingDownloads";

/**
 * Starts that have not finished handing their download to native yet, by item id.
 *
 * A start is in here from its first step, which is what keeps a second start of the same item
 * out while the first is still writing its subtitles and trickplay sheets: neither the card nor
 * the pending record exists yet at that point.
 *
 * It is also what a cancel goes by. The card, with its cancel button, is on screen before the
 * pending record that cancelDownload works from, and the record has no task id until native
 * answers. A cancel in that stretch removes what the start wrote, takes the start out of here so
 * the item can be started again, and leaves a mark for the start to stop at its next step.
 */
type StartInFlight = {
  cancelled: boolean;
  item: BaseItemDto;
  mediaSource: MediaSourceInfo;
};
const startsInFlight = new Map<string, StartInFlight>();

function startFailureDescription(
  error: unknown,
  item: BaseItemDto,
  t: TFunction,
): string {
  if (error instanceof RequiredSubtitleUnavailableError) {
    return t("home.downloads.toasts.subtitle_unavailable_for_item", {
      item: item.Name,
    });
  }
  return error instanceof Error ? error.message : "Unknown error";
}

/** What a download carries beside its video when it is handed to native. */
type PreparedAssets = {
  mediaSource: MediaSourceInfo;
  trickPlayData?: TrickPlayData;
  /** Fetched by the native job (Android). */
  sidecars?: PendingSidecar[];
} & Partial<SegmentBuckets>;

/**
 * Android's download job fetches the subtitles and trickplay sheets itself, under its foreground
 * service: only planned here. iOS fetches them in JS before the video.
 *
 * @throws {RequiredSubtitleUnavailableError} on iOS, when the picked subtitle does not arrive
 */
async function prepareAssets(params: {
  item: BaseItemDto;
  mediaSource: MediaSourceInfo;
  api: Api;
  saveImageFn: (itemId: string, url?: string) => Promise<void>;
  saveSeriesImageFn: (item: BaseItemDto) => Promise<void>;
  requiredSubtitleIndex?: number;
  isCancelled: () => boolean;
}): Promise<PreparedAssets> {
  const { item, mediaSource, api, requiredSubtitleIndex } = params;
  if (Platform.OS === "android") {
    return planSidecars(item, mediaSource, api, requiredSubtitleIndex);
  }
  const { updatedMediaSource, ...assets } =
    await downloadAdditionalAssets(params);
  return { mediaSource: updatedMediaSource, ...assets };
}

/** Segments fetched after the enqueue go where the download is by then. */
function storeSegments(itemId: string, segments: Partial<SegmentBuckets>) {
  if (getPendingDownload(itemId)) {
    updatePendingDownload(itemId, { ...segments, segmentsPending: false });
    return;
  }
  const downloaded = getDownloadedItemById(itemId);
  if (downloaded) updateDownloadedItem(itemId, { ...downloaded, ...segments });
}

/** Items whose start has not finished handing the download to native yet. */
export function startInFlightIds(): ReadonlySet<string> {
  return new Set(startsInFlight.keys());
}

interface UseDownloadOperationsProps {
  processes: JobStatus[];
  setProcesses: (updater: (prev: JobStatus[]) => JobStatus[]) => void;
  removeProcess: (id: string) => void;
  api: any;
  authHeader?: string;
  onDataChange?: () => void;
}

/**
 * Hook providing download operation functions (start, cancel, delete)
 */
export function useDownloadOperations({
  processes,
  setProcesses,
  removeProcess,
  api,
  authHeader,
  onDataChange,
}: UseDownloadOperationsProps) {
  const { t } = useTranslation();
  const { saveSeriesPrimaryImage } = useDownloadHelper();
  const { saveImage } = useImageStorage();
  const { cancelPreparing } = usePreparingDownloads();

  /** The cover, series image and media segments of a download, without waiting for them. */
  const fetchSupplements = useCallback(
    (item: BaseItemDto) => {
      if (!api || !item.Id) return;
      const itemId = item.Id;
      fetchSupplementaryAssets({
        item,
        api,
        saveImageFn: saveImage,
        saveSeriesImageFn: saveSeriesPrimaryImage,
      }).then((segments) => {
        if (segments) storeSegments(itemId, segments);
      });
    },
    [api, saveImage, saveSeriesPrimaryImage],
  );

  const startBackgroundDownload = useCallback(
    async (
      url: string,
      item: BaseItemDto,
      mediaSource: MediaSourceInfo,
      maxBitrate: Bitrate,
      audioStreamIndex?: number,
      subtitleStreamIndex?: number,
    ) => {
      if (!api || !item.Id || !authHeader) {
        console.warn("startBackgroundDownload ~ Missing required params");
        throw new Error("startBackgroundDownload ~ Missing required params");
      }

      const processId = item.Id;
      const start: StartInFlight = { cancelled: false, item, mediaSource };

      try {
        const deviceId = getOrSetDeviceId();

        // Check if already downloading — in-memory process, persisted pending record, or a
        // start that has produced neither yet
        const existingProcess = processes.find((p) => p.id === processId);
        if (
          existingProcess ||
          getPendingDownload(processId) ||
          startsInFlight.has(processId)
        ) {
          toast.info(
            t("home.downloads.toasts.item_already_downloading", {
              item: item.Name,
            }),
          );
          return;
        }
        startsInFlight.set(processId, start);

        const assets = await prepareAssets({
          item,
          mediaSource,
          api,
          saveImageFn: saveImage,
          saveSeriesImageFn: saveSeriesPrimaryImage,
          requiredSubtitleIndex: subtitleStreamIndex,
          isCancelled: () => start.cancelled,
        });
        const fetchesSegmentsLater = assets.sidecars !== undefined;

        // Ensure URL is absolute (not relative) before storing
        let downloadUrl = url;
        if (url.startsWith("/")) {
          const basePath = api.basePath || "";
          downloadUrl = `${basePath}${url}`;
          console.log(
            `[DOWNLOAD] Converted relative URL to absolute: ${redactCredentials(downloadUrl)}`,
          );
        }

        const { segmented, itemRuntimeTicks } = getSegmentedDownloadInfo(
          item,
          mediaSource,
        );

        // Create job status with pre-downloaded assets
        const jobStatus: JobStatus = {
          id: processId,
          inputUrl: downloadUrl,
          item,
          itemId: item.Id,
          deviceId,
          progress: 0,
          status: "queued",
          timestamp: new Date(),
          mediaSource: assets.mediaSource,
          maxBitrate,
          bytesDownloaded: 0,
          trickPlayData: assets.trickPlayData,
          introSegments: assets.introSegments,
          creditSegments: assets.creditSegments,
          recapSegments: assets.recapSegments,
          commercialSegments: assets.commercialSegments,
          previewSegments: assets.previewSegments,
          audioStreamIndex,
          subtitleStreamIndex,
          segmented,
        };

        // Cancelled before its card was up, so the cancel ran before the assets above were all
        // written. They go now, unless the item has been started again since and owns them.
        if (start.cancelled) {
          if (
            !startsInFlight.has(processId) &&
            !getPendingDownload(processId)
          ) {
            deletePendingDownloadFiles({
              itemId: processId,
              item,
              mediaSource,
            });
          }
          return;
        }

        // Add to processes. From here on the card, and its cancel button, is on screen.
        setProcesses((prev) => [...prev, jobStatus]);

        const videoFileName = buildVideoFileName(item, segmented);

        console.log(`[DOWNLOAD] Starting video: ${item.Name}`);
        console.log(
          `[DOWNLOAD] Download URL: ${redactCredentials(downloadUrl)}`,
        );

        // Download metadata for native: drives the iOS Live Activity, and its itemId is echoed
        // back in every download event on both platforms — it is how events find their way back
        // here without any taskId bookkeeping. Poster staging can fail; itemId must not, so a
        // minimal payload is always produced.
        let activityMetadata: Awaited<
          ReturnType<typeof buildDownloadActivityMetadata>
        >;
        try {
          activityMetadata = await buildDownloadActivityMetadata({
            item,
            api,
            t,
            estimatedTotalBytes: estimateDownloadActivitySize(
              mediaSource,
              maxBitrate.value,
              item.RunTimeTicks,
            ),
          });
        } catch (error) {
          console.warn("[DOWNLOAD] Live Activity metadata failed:", error);
        }
        activityMetadata ??= {
          itemId: item.Id,
          title: item.Name ?? "",
          subtitle: "",
          labels: {},
        };

        // cancelDownload has already taken the card down, removed what this start wrote and
        // told the user. Nothing is cleaned up here: the item may have been started again in
        // the meantime, and those files would be the new start's.
        if (start.cancelled) return;

        // Persist the pending record BEFORE handing the download to native, so there is no window
        // where a transfer exists that a later app session cannot account for.
        savePendingDownload({
          itemId: processId,
          status: "queued",
          enqueuedAt: new Date().toISOString(),
          inputUrl: downloadUrl,
          videoFileName,
          item,
          mediaSource: assets.mediaSource,
          maxBitrate,
          deviceId,
          trickPlayData: assets.trickPlayData,
          introSegments: assets.introSegments,
          creditSegments: assets.creditSegments,
          recapSegments: assets.recapSegments,
          commercialSegments: assets.commercialSegments,
          previewSegments: assets.previewSegments,
          audioStreamIndex,
          subtitleStreamIndex,
          activityMetadata,
          segmented,
          itemRuntimeTicks,
          sidecars: assets.sidecars,
          ...(fetchesSegmentsLater ? { segmentsPending: true } : {}),
        });

        const transfer: VideoTransfer = {
          inputUrl: downloadUrl,
          videoFileName,
          segmented,
          itemRuntimeTicks,
          activityMetadata,
        };
        const headers = getJellyfinHeadersForUrl(downloadUrl, api?.basePath);
        const taskId = await enqueueVideoTransfer(
          transfer,
          headers,
          toNativeSidecars(assets.sidecars, api),
        );

        // A cancel while native was taking the download found the record, so the files are
        // gone, but not the task id: it could only try the queue, where the download was not
        // yet, or no longer.
        if (start.cancelled) {
          cancelVideoTransfer(transfer, taskId, headers);
          return;
        }

        // Native can report a failure before this answer comes back: the error handler then
        // removed the record and put the reason under the toast id this one would take over.
        if (!getPendingDownload(processId)) return;

        if (taskId !== -1) {
          updatePendingDownload(processId, {
            status: "downloading",
            taskId,
          });
          setProcesses((prev) =>
            prev.map((p) =>
              p.id === processId && p.status === "queued"
                ? {
                    ...p,
                    status: "downloading",
                    startTime: p.startTime ?? new Date(),
                  }
                : p,
            ),
          );
        }

        toast.success(
          t("home.downloads.toasts.download_started_for_item", {
            item: item.Name,
          }),
          { id: getDownloadToastId(processId) },
        );
        if (fetchesSegmentsLater) fetchSupplements(item);
      } catch (error) {
        // The user cancelled this start and has been told so. cancelDownload cleaned up, and
        // the record and the files of the item may belong to a newer start by now.
        if (start.cancelled) {
          console.warn("[DOWNLOAD] Cancelled start failed afterwards:", error);
          return;
        }

        logAndCaptureError("Failed to start download", error, {
          itemType: item.Type,
        });
        if (item.Id) {
          const record = getPendingDownload(item.Id);
          removePendingDownload(item.Id);
          removeProcess(item.Id);
          if (record) {
            discardSegmentedTransfer(
              record,
              getJellyfinHeadersForUrl(record.inputUrl, api?.basePath),
            );
          }
          // A start that fails before the record is saved has still written its subtitles
          // and trickplay sheets.
          deletePendingDownloadFiles(
            record ?? { itemId: item.Id, item, mediaSource },
          );
        }
        toast.error(t("home.downloads.toasts.failed_to_start_download"), {
          description: startFailureDescription(error, item, t),
        });
        throw error;
      } finally {
        if (startsInFlight.get(processId) === start) {
          startsInFlight.delete(processId);
        }
      }
    },
    [
      api,
      authHeader,
      processes,
      setProcesses,
      removeProcess,
      t,
      saveImage,
      saveSeriesPrimaryImage,
      fetchSupplements,
    ],
  );

  const cancelDownload = useCallback(
    async (id: string) => {
      cancelPreparing(id);
      const start = startsInFlight.get(id);
      if (start) {
        start.cancelled = true;
        // Out of the map right away: the cancelled start may take a while to notice, and the
        // item can be started again before it does.
        startsInFlight.delete(id);
      }

      const record = getPendingDownload(id);

      if (record) {
        const runningTaskId =
          record.status === "downloading" ? record.taskId : undefined;
        cancelVideoTransfer(
          record,
          runningTaskId,
          getJellyfinHeadersForUrl(record.inputUrl, api?.basePath),
        );
      }

      removePendingDownload(id);
      removeProcess(id);
      clearSpeedData(id);

      // The record knows which files the enqueue step wrote. A start cancelled before it saved
      // one is cleaned up here as well, not when it resumes: by then the same names may belong
      // to a new start of the item.
      if (record) {
        deletePendingDownloadFiles(record);
      } else if (start) {
        deletePendingDownloadFiles({
          itemId: id,
          item: start.item,
          mediaSource: start.mediaSource,
        });
      }
      toast.info(t("home.downloads.toasts.download_cancelled"));
    },
    [api, cancelPreparing, removeProcess, t],
  );

  const deleteFile = useCallback(
    async (id: string) => {
      const itemToDelete = removeDownloadedItem(id);

      if (itemToDelete) {
        try {
          deleteAllAssociatedFiles(itemToDelete);
          toast.success(
            t("home.downloads.toasts.file_deleted", {
              item: itemToDelete.item.Name,
            }),
          );
          onDataChange?.();
        } catch (error) {
          console.error("Failed to delete files:", error);
        }
      }
    },
    [t, onDataChange],
  );

  const deleteItems = useCallback(
    async (ids: string[]) => {
      for (const id of ids) {
        await deleteFile(id);
      }
    },
    [deleteFile],
  );

  const deleteAllFiles = useCallback(async () => {
    const allItems = getAllDownloadedItems();

    // Out of the database first: downloads that share a file name would otherwise keep each
    // other's files alive.
    clearAllDownloadedItems();

    for (const item of allItems) {
      try {
        deleteAllAssociatedFiles(item);
      } catch (error) {
        console.error("Failed to delete file:", error);
      }
    }

    toast.success(t("home.downloads.toasts.all_files_deleted"));
    onDataChange?.();
  }, [t, onDataChange]);

  const deleteFileByType = useCallback(
    async (itemType: string) => {
      const allItems = getAllDownloadedItems();
      const itemsToDelete = allItems.filter(
        (item) => item.item.Type === itemType,
      );

      if (itemsToDelete.length === 0) {
        console.log(`[DELETE] No items found with type: ${itemType}`);
        return;
      }

      console.log(
        `[DELETE] Deleting ${itemsToDelete.length} items of type: ${itemType}`,
      );

      for (const item of itemsToDelete) {
        try {
          deleteAllAssociatedFiles(item);
          removeDownloadedItem(item.item.Id || "");
        } catch (error) {
          console.error(
            `Failed to delete ${itemType} file ${item.item.Name}:`,
            error,
          );
        }
      }

      const itemLabel =
        itemType === "Movie"
          ? t("common.movies")
          : itemType === "Episode"
            ? t("common.episodes")
            : itemType;

      toast.success(
        t("home.downloads.toasts.files_deleted_by_type", {
          count: itemsToDelete.length,
          type: itemLabel,
          defaultValue: `${itemsToDelete.length} ${itemLabel} deleted`,
        }),
      );

      onDataChange?.();
    },
    [t, onDataChange],
  );

  const appSizeUsage = useCallback(async () => {
    let totalSize = calculateTotalDownloadedSize();

    // Also count in-progress downloads (they write straight to their final
    // path) so the growing file shows up as app usage instead of drifting
    // into the generic device share until completion.
    for (const process of processes) {
      try {
        const file = new File(
          Paths.document,
          buildVideoFileName(process.item, process.segmented),
        );
        if (file.exists) {
          totalSize += file.size ?? 0;
        }
      } catch {
        // File not created yet — ignore.
      }
    }

    // The volume that holds Documents, where downloads are written.
    try {
      return {
        total: Paths.totalDiskSpace,
        remaining: Paths.availableDiskSpace,
        appSize: totalSize,
      };
    } catch (error) {
      console.error("Failed to get disk storage info:", error);
      return {
        total: 0,
        remaining: 0,
        appSize: totalSize,
      };
    }
  }, [processes]);

  return {
    startBackgroundDownload,
    fetchSupplements,
    cancelDownload,
    deleteFile,
    deleteItems,
    deleteAllFiles,
    deleteFileByType,
    appSizeUsage,
  };
}
