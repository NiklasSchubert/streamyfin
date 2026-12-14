import type { Api } from "@jellyfin/sdk";
import { File, Paths } from "expo-file-system";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { AppState, Platform } from "react-native";
import { toast } from "sonner-native";
import { DOWNLOAD_FAILURE_TOAST_DURATION_MS } from "@/constants/Downloads";
import type { ActiveDownload } from "@/modules";
import { BackgroundDownloader } from "@/modules";
import { getHeadersForUrl } from "@/utils/customHeaders";
import { logAndCaptureError, writeToLog } from "@/utils/log";
import { deletePendingDownloadFiles } from "../fileOperations";
import { getNotificationContent } from "../notifications";
import {
  finalizePendingDownload,
  getPendingDownload,
  getPendingDownloads,
  type PendingDownload,
  removePendingDownload,
  updatePendingDownload,
} from "../pendingDownloads";
import { toNativeSidecars } from "../sidecars";
import type { JobStatus } from "../types";
import { getDownloadToastId, isPlainFileName } from "../utils";
import {
  discardSegmentedTransfer,
  enqueueVideoTransfer,
  hasPartialVideo,
  hasSegmentedCheckpoint,
} from "../videoTransfer";
import { startInFlightIds } from "./useDownloadOperations";

interface UseDownloadReconciliationProps {
  setProcesses: (updater: (prev: JobStatus[]) => JobStatus[]) => void;
  onDataChange?: () => void;
  /** Resolves the session's headers of the sidecars a download is enqueued with again. */
  api: Api | null | undefined;
  /** A download was written to the downloads database from its record. */
  onFinalized?: (record: PendingDownload) => void;
}

// Once per JS runtime, not per provider mount — remounts must not re-enqueue anything.
let hasReconciled = false;
let isReconciling = false;

function jobFromRecord(
  record: PendingDownload,
  status: "queued" | "downloading",
): JobStatus {
  return {
    id: record.itemId,
    inputUrl: record.inputUrl,
    item: record.item,
    itemId: record.itemId,
    deviceId: record.deviceId,
    progress: 0,
    status,
    timestamp: new Date(),
    mediaSource: record.mediaSource,
    maxBitrate: record.maxBitrate,
    bytesDownloaded: 0,
    trickPlayData: record.trickPlayData,
    introSegments: record.introSegments,
    creditSegments: record.creditSegments,
    recapSegments: record.recapSegments,
    commercialSegments: record.commercialSegments,
    previewSegments: record.previewSegments,
    audioStreamIndex: record.audioStreamIndex,
    subtitleStreamIndex: record.subtitleStreamIndex,
    segmented: record.segmented,
  };
}

/**
 * Hands a record back to the native queue, with the headers it has to be sent
 * with, its sidecars' included. Returns whether the record survived — a failed
 * re-enqueue drops it.
 */
async function reEnqueue(
  record: PendingDownload,
  headers: Record<string, string> | undefined,
  api: Api | null | undefined,
): Promise<boolean> {
  try {
    const taskId = await enqueueVideoTransfer(
      record,
      headers,
      toNativeSidecars(record.sidecars, api),
    );
    // A task id of the dead runtime would make that task's events look like this one's.
    const restarted: Partial<PendingDownload> =
      taskId === -1
        ? { status: "queued", taskId: undefined }
        : { status: "downloading", taskId };
    updatePendingDownload(record.itemId, restarted);
    return true;
  } catch (error) {
    // Dropping the record permanently loses the download without any user
    // signal, so report it.
    logAndCaptureError("Re-enqueueing interrupted download failed", error, {
      itemType: record.item?.Type,
    });
    removePendingDownload(record.itemId);
    discardSegmentedTransfer(record, headers);
    deletePendingDownloadFiles(record);
    return false;
  }
}

type ReconcileOptions = UseDownloadReconciliationProps & {
  /** The records were left by a previous JS runtime, not this one. */
  afterRelaunch: boolean;
  /** A download this runtime was showing that native lost, and cannot continue. */
  onLost: (record: PendingDownload) => void;
};

/**
 * Settles pending download records against what native has.
 *
 * At launch, the records are what a previous JS runtime left behind. The native layer keeps
 * transferring after the app dies and moves the finished file into place on relaunch — but it
 * cannot write the downloads database. Each persisted record is matched against reality:
 *
 * - task still running natively → resurrect the UI process; progress events flow again
 * - still queued natively (iOS persists its queue and re-arms it on launch) → resurrect the UI
 *   process as queued; native starts it when its turn comes. Custom proxy headers don't survive
 *   that persistence, so a download that needs them is re-queued with them
 * - video file exists, and no segmented checkpoint is left → the download finished while JS was
 *   dead; finalize it into the database
 * - never started (`queued`) and native lost it (Android process death) → re-enqueue as a backstop
 * - segmented, started or not → re-enqueue; native continues from the checkpoint when there is one,
 *   so a download interrupted by a kill picks up where its data ends
 * - an original file that left a partial file (Android) → re-enqueue; native asks for the rest
 * - one whose sidecars the native job fetches (Android) → re-enqueue; the job keeps the files an
 *   earlier run put in place, and starts with the subtitles when it never got past them
 * - started but no task and no file → genuinely lost (e.g. force-quit cancels background
 *   transfers); drop the record
 *
 * Back in the foreground the same runtime is checked again, for a card left waiting on a download
 * native no longer has; a lost one is then dropped with a message, since its card is on screen.
 */
async function reconcile({
  afterRelaunch,
  setProcesses,
  onDataChange,
  api,
  onFinalized,
  onLost,
}: ReconcileOptions) {
  const pending = getPendingDownloads();
  if (pending.length === 0) return;
  // A start that was handing its download over when native was asked may be missing from the
  // answer without being lost; enqueueing it again would download it twice.
  const handedOverMeanwhile = startInFlightIds();

  let active: ActiveDownload[] = [];
  try {
    active = await BackgroundDownloader.getActiveDownloads();
  } catch (error) {
    // An empty list here makes the loop below misclassify every
    // in-flight download as lost or completed.
    logAndCaptureError("Querying native downloads failed", error);
    if (!afterRelaunch) return;
  }
  const nativeByItemId = new Map(
    active
      .filter((download) => download.itemId)
      .map((download) => [download.itemId as string, download]),
  );

  const restored: JobStatus[] = [];
  const settled = new Set<string>();

  for (const snapshot of pending) {
    // Each re-enqueue below awaits native, and a cancel, a failure event or a new start of the
    // item can land in between.
    const record = getPendingDownload(snapshot.itemId);
    const isStarting =
      handedOverMeanwhile.has(snapshot.itemId) ||
      startInFlightIds().has(snapshot.itemId);
    if (!record || isStarting) continue;

    const nativeTask = nativeByItemId.get(record.itemId);

    if (nativeTask?.state === "queued") {
      // A queued task hasn't sent its request yet, and after a relaunch the headers it was
      // enqueued with are gone (they must not be written to the App Group container). Behind a
      // gateway it would start and 403, so it is re-armed with them; without headers it can
      // simply carry on. Within one runtime native still has them.
      const headers = afterRelaunch
        ? getHeadersForUrl(record.inputUrl, {})
        : undefined;
      if (!headers) {
        console.log(`[RECONCILE] Still queued natively: ${record.item.Name}`);
        restored.push(jobFromRecord(record, "queued"));
        continue;
      }

      console.log(
        `[RECONCILE] Re-arming queued download with headers: ${record.item.Name}`,
      );
      BackgroundDownloader.cancelQueuedDownload(record.inputUrl);
      if (await reEnqueue(record, headers, api)) {
        restored.push(jobFromRecord(record, "queued"));
      }
      continue;
    }

    if (nativeTask) {
      console.log(`[RECONCILE] Still downloading: ${record.item.Name}`);
      updatePendingDownload(record.itemId, {
        status: "downloading",
        taskId: nativeTask.taskId,
      });
      restored.push(jobFromRecord(record, "downloading"));
      continue;
    }

    // A stored name with a path in it is never looked up: the record falls through and is
    // dropped below.
    const file = isPlainFileName(record.videoFileName)
      ? new File(Paths.document, record.videoFileName)
      : undefined;
    // A checkpoint means the transfer is not done, even with a file under its name: another
    // item's finished download can share it (see namesUsedByOthers).
    const isFinished =
      !hasSegmentedCheckpoint(record) && !!file?.exists && (file.size ?? 0) > 0;
    if (isFinished) {
      console.log(
        `[RECONCILE] Completed while app was dead: ${record.item.Name}`,
      );
      finalizePendingDownload(record, file.size ?? 0);
      onFinalized?.(record);
      settled.add(record.itemId);
      onDataChange?.();
      continue;
    }

    // A job that fetches its own sidecars reports started before its video, so a record of one
    // that never reached the video looks the same as a transfer lost after it started.
    const resumes =
      record.segmented ||
      hasPartialVideo(record) ||
      record.sidecars !== undefined;
    if (record.status === "queued" || resumes) {
      // Backstop: native lost the queued item (Android queue dies with the process; on iOS
      // this only fires if the persisted queue failed to restore).
      console.log(
        `[RECONCILE] ${resumes ? "Resuming" : "Re-enqueueing"}: ${record.item.Name}`,
      );
      const headers = getHeadersForUrl(record.inputUrl, {});
      if (await reEnqueue(record, headers, api)) {
        restored.push(jobFromRecord(record, "queued"));
      } else {
        settled.add(record.itemId);
      }
      continue;
    }

    console.log(`[RECONCILE] Lost download dropped: ${record.item.Name}`);
    removePendingDownload(record.itemId);
    deletePendingDownloadFiles(record);
    settled.add(record.itemId);
    if (!afterRelaunch) onLost(record);
  }

  if (restored.length === 0 && settled.size === 0) return;
  setProcesses((prev) => {
    const remaining = prev.filter((process) => !settled.has(process.id));
    const known = new Set(remaining.map((process) => process.id));
    return [
      ...remaining,
      // A completion event may have finalized (and removed) a record while the native query
      // above was in flight — only restore processes whose record still exists.
      ...restored.filter(
        (process) => !known.has(process.id) && getPendingDownload(process.id),
      ),
    ];
  });
}

export function useDownloadReconciliation({
  setProcesses,
  onDataChange,
  api,
  onFinalized,
}: UseDownloadReconciliationProps) {
  const { t } = useTranslation();

  useEffect(() => {
    if (Platform.isTV) return;

    const onLost = (record: PendingDownload) => {
      writeToLog("WARN", "Download lost by native, dropped", {
        itemType: record.item?.Type,
      });
      const { title, body } = getNotificationContent(record.item, t, {
        kind: "other",
      });
      toast.error(title, {
        id: getDownloadToastId(record.itemId),
        description: body,
        duration: DOWNLOAD_FAILURE_TOAST_DURATION_MS,
      });
    };

    const run = async (afterRelaunch: boolean) => {
      // One run at a time: two would both find a lost download and enqueue it twice.
      if (isReconciling) return;
      isReconciling = true;
      try {
        await reconcile({
          afterRelaunch,
          setProcesses,
          onDataChange,
          api,
          onFinalized,
          onLost,
        });
      } catch (error) {
        logAndCaptureError("Reconciling downloads failed", error);
      } finally {
        isReconciling = false;
      }
    };

    if (!hasReconciled) {
      hasReconciled = true;
      run(true);
    }

    // A start Android refused while the app was in the background is retried natively when the
    // app is back in front; anything native still lost is settled here. iOS keeps its queue in
    // the background session, which this was never needed for.
    if (Platform.OS !== "android") return;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") run(false);
    });
    return () => subscription.remove();
  }, [setProcesses, onDataChange, api, onFinalized, t]);
}
