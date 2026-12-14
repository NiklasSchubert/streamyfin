import { File, Paths } from "expo-file-system";
import {
  DOWNLOAD_PART_FILE_SUFFIX,
  DOWNLOAD_SEGMENTED_CHECKPOINT_SUFFIX,
} from "@/constants/Downloads";
import { BackgroundDownloader } from "@/modules";
import type { DownloadSidecar } from "@/modules/background-downloader";
import {
  type PendingDownload,
  pendingDownloadFileUri,
} from "./pendingDownloads";
import { isPlainFileName, uriToFilePath } from "./utils";

/** What native needs to start, resume or stop the transfer of a download's video. */
export type VideoTransfer = Pick<
  PendingDownload,
  | "inputUrl"
  | "videoFileName"
  | "segmented"
  | "itemRuntimeTicks"
  | "activityMetadata"
>;

type Headers = Record<string, string> | undefined;

const destinationPathOf = (transfer: VideoTransfer): string =>
  uriToFilePath(pendingDownloadFileUri(transfer));

/**
 * Hands a video to the native queue, with the sidecars its job fetches (Android). A segmented
 * download continues from its checkpoint when one is left.
 *
 * @returns the native task id, or -1 while it waits in the queue
 * @throws when a segmented download has no item runtime, or native refuses it
 */
export async function enqueueVideoTransfer(
  transfer: VideoTransfer,
  headers: Headers,
  sidecars: DownloadSidecar[] = [],
): Promise<number> {
  const destinationPath = destinationPathOf(transfer);
  if (!transfer.segmented) {
    return BackgroundDownloader.enqueueDownload(
      transfer.inputUrl,
      destinationPath,
      transfer.activityMetadata,
      headers,
      sidecars,
    );
  }
  if (transfer.itemRuntimeTicks === undefined) {
    throw new Error("A segmented download needs the item runtime");
  }
  return BackgroundDownloader.enqueueSegmentedDownload(
    transfer.inputUrl,
    destinationPath,
    transfer.itemRuntimeTicks,
    transfer.activityMetadata,
    headers,
    sidecars,
  );
}

/**
 * Stops a transfer the user cancelled, running or queued.
 *
 * @param taskId - the running transfer's, when known
 */
export function cancelVideoTransfer(
  transfer: VideoTransfer,
  taskId: number | undefined,
  headers: Headers,
): void {
  if (transfer.segmented) {
    discardSegmentedTransfer(transfer, headers);
  } else if (taskId !== undefined && taskId !== -1) {
    BackgroundDownloader.cancelDownload(taskId);
  } else {
    BackgroundDownloader.cancelQueuedDownload(transfer.inputUrl);
  }
}

/**
 * Stops a segmented download and its server encodes, and deletes its partial file and
 * checkpoint. Only for a cancel or a final failure: nothing else may delete them, they are what
 * the download resumes from. Native does the deleting because the checkpoint names the encodes
 * to stop. Never throws, it runs on failure paths.
 */
export function discardSegmentedTransfer(
  transfer: VideoTransfer,
  headers: Headers,
): void {
  if (!transfer.segmented) return;
  try {
    BackgroundDownloader.cancelSegmentedDownload(
      destinationPathOf(transfer),
      headers,
    );
  } catch (error) {
    console.error("[DELETE] Failed to discard a segmented download:", error);
  }
}

/**
 * Whether an original-file download left a partial file to continue from. Only Android stages
 * one in Documents; native asks for the rest of it, or starts over when it cannot.
 */
export function hasPartialVideo(transfer: VideoTransfer): boolean {
  const name = transfer.videoFileName;
  if (transfer.segmented || !isPlainFileName(name)) return false;
  return new File(Paths.document, `${name}${DOWNLOAD_PART_FILE_SUFFIX}`).exists;
}

/** Whether a segmented download left a partial file and a checkpoint to continue from. */
export function hasSegmentedCheckpoint(transfer: VideoTransfer): boolean {
  const name = transfer.videoFileName;
  if (!transfer.segmented || !isPlainFileName(name)) return false;
  const checkpoint = new File(
    Paths.document,
    `${name}${DOWNLOAD_SEGMENTED_CHECKPOINT_SUFFIX}`,
  );
  const partial = new File(
    Paths.document,
    `${name}${DOWNLOAD_PART_FILE_SUFFIX}`,
  );
  return checkpoint.exists && partial.exists;
}
