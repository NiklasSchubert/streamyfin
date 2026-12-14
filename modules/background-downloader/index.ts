import type { EventSubscription } from "expo-modules-core";
import { Platform } from "react-native";
import type {
  ActiveDownload,
  DownloadActivityMetadata,
  DownloadCompleteEvent,
  DownloadErrorEvent,
  DownloadLogEvent,
  DownloadNotificationTexts,
  DownloadPhaseEvent,
  DownloadProgressEvent,
  DownloadSidecar,
  DownloadStartedEvent,
} from "./src/BackgroundDownloader.types";
import BackgroundDownloaderModule from "./src/BackgroundDownloaderModule";

export interface BackgroundDownloader {
  /**
   * @param headers Custom proxy auth headers for a server behind an access
   * gateway. Not persisted natively, so a queued download that outlives the
   * process has to be restarted from the app.
   */
  startDownload(
    url: string,
    destinationPath?: string,
    metadata?: DownloadActivityMetadata,
    headers?: Record<string, string>,
  ): Promise<number>;
  /**
   * @param sidecars Android only: fetched by the same job, see {@link DownloadSidecar}. iOS
   * downloads them in JS before the video.
   */
  enqueueDownload(
    url: string,
    destinationPath?: string,
    metadata?: DownloadActivityMetadata,
    headers?: Record<string, string>,
    sidecars?: DownloadSidecar[],
  ): Promise<number>;
  /**
   * Android only. Downloads a transcode's HLS stream segment by segment into one `.ts` file at
   * `destinationPath`, and resumes it from the checkpoint beside that path when one exists. Queued
   * like `enqueueDownload`. Progress is the share of `itemRuntimeTicks` downloaded; `totalBytes`
   * stays `-1`. Connection losses are retried natively; only a terminal failure emits an error.
   *
   * @param masterPlaylistUrl the `master.m3u8` TranscodingUrl from PlaybackInfo
   * @throws on iOS
   */
  enqueueSegmentedDownload(
    masterPlaylistUrl: string,
    destinationPath: string,
    itemRuntimeTicks: number,
    metadata?: DownloadActivityMetadata,
    headers?: Record<string, string>,
    sidecars?: DownloadSidecar[],
  ): Promise<number>;
  /**
   * Android only. Stops a segmented download and its server encodes and deletes its partial file
   * and checkpoint, whether or not it is running. No-op elsewhere.
   */
  cancelSegmentedDownload(
    destinationPath: string,
    headers?: Record<string, string>,
  ): void;
  cancelDownload(taskId: number): void;
  cancelQueuedDownload(url: string): void;
  cancelAllDownloads(): void;
  getActiveDownloads(): Promise<ActiveDownload[]>;

  /** iOS only; no-op elsewhere. Ends any live activity when turned off. */
  setLiveActivityEnabled(enabled: boolean): void;

  /**
   * iOS only. Absolute path of the App Group directory the Live Activity extension can read, or
   * `null` when unavailable. Poster images must be staged here — the extension has no access to the
   * app's Documents directory.
   */
  getLiveActivityDirectory(): string | null;

  addProgressListener(
    listener: (event: DownloadProgressEvent) => void,
  ): EventSubscription;

  addCompleteListener(
    listener: (event: DownloadCompleteEvent) => void,
  ): EventSubscription;

  addErrorListener(
    listener: (event: DownloadErrorEvent) => void,
  ): EventSubscription;

  addStartedListener(
    listener: (event: DownloadStartedEvent) => void,
  ): EventSubscription;

  /** Android only; never fires elsewhere. */
  addLogListener(
    listener: (event: DownloadLogEvent) => void,
  ): EventSubscription;

  /** Android only; never fires elsewhere. */
  addPhaseListener(
    listener: (event: DownloadPhaseEvent) => void,
  ): EventSubscription;
}

const BackgroundDownloader: BackgroundDownloader = {
  async startDownload(
    url: string,
    destinationPath?: string,
    metadata?: DownloadActivityMetadata,
    headers?: Record<string, string>,
  ): Promise<number> {
    return await BackgroundDownloaderModule.startDownload(
      url,
      destinationPath,
      metadata,
      headers,
    );
  },

  async enqueueDownload(
    url: string,
    destinationPath?: string,
    metadata?: DownloadActivityMetadata,
    headers?: Record<string, string>,
    sidecars?: DownloadSidecar[],
  ): Promise<number> {
    // The iOS module rejects a call with more arguments than it declares.
    if (Platform.OS !== "android") {
      return await BackgroundDownloaderModule.enqueueDownload(
        url,
        destinationPath,
        metadata,
        headers,
      );
    }
    return await BackgroundDownloaderModule.enqueueDownload(
      url,
      destinationPath,
      metadata,
      headers,
      sidecars,
    );
  },

  async enqueueSegmentedDownload(
    masterPlaylistUrl: string,
    destinationPath: string,
    itemRuntimeTicks: number,
    metadata?: DownloadActivityMetadata,
    headers?: Record<string, string>,
    sidecars?: DownloadSidecar[],
  ): Promise<number> {
    if (
      Platform.OS !== "android" ||
      !BackgroundDownloaderModule.enqueueSegmentedDownload
    ) {
      throw new Error("Segmented downloads are Android only");
    }
    return await BackgroundDownloaderModule.enqueueSegmentedDownload(
      masterPlaylistUrl,
      destinationPath,
      itemRuntimeTicks,
      metadata,
      headers,
      sidecars,
    );
  },

  cancelSegmentedDownload(
    destinationPath: string,
    headers?: Record<string, string>,
  ): void {
    if (Platform.OS !== "android") return;
    BackgroundDownloaderModule.cancelSegmentedDownload?.(
      destinationPath,
      headers,
    );
  },

  setLiveActivityEnabled(enabled: boolean): void {
    if (Platform.OS !== "ios") return;
    BackgroundDownloaderModule.setLiveActivityEnabled?.(enabled);
  },

  getLiveActivityDirectory(): string | null {
    if (Platform.OS !== "ios") return null;
    return BackgroundDownloaderModule.getLiveActivityDirectory?.() ?? null;
  },

  cancelDownload(taskId: number): void {
    BackgroundDownloaderModule.cancelDownload(taskId);
  },

  cancelQueuedDownload(url: string): void {
    BackgroundDownloaderModule.cancelQueuedDownload(url);
  },

  cancelAllDownloads(): void {
    BackgroundDownloaderModule.cancelAllDownloads();
  },

  async getActiveDownloads(): Promise<ActiveDownload[]> {
    return await BackgroundDownloaderModule.getActiveDownloads();
  },

  addProgressListener(
    listener: (event: DownloadProgressEvent) => void,
  ): EventSubscription {
    return BackgroundDownloaderModule.addListener(
      "onDownloadProgress",
      listener,
    );
  },

  addCompleteListener(
    listener: (event: DownloadCompleteEvent) => void,
  ): EventSubscription {
    return BackgroundDownloaderModule.addListener(
      "onDownloadComplete",
      listener,
    );
  },

  addErrorListener(
    listener: (event: DownloadErrorEvent) => void,
  ): EventSubscription {
    return BackgroundDownloaderModule.addListener("onDownloadError", listener);
  },

  addStartedListener(
    listener: (event: DownloadStartedEvent) => void,
  ): EventSubscription {
    return BackgroundDownloaderModule.addListener(
      "onDownloadStarted",
      listener,
    );
  },

  addLogListener(
    listener: (event: DownloadLogEvent) => void,
  ): EventSubscription {
    // The iOS module declares no such event.
    if (Platform.OS !== "android") return { remove: () => {} };
    return BackgroundDownloaderModule.addListener("onDownloadLog", listener);
  },

  addPhaseListener(
    listener: (event: DownloadPhaseEvent) => void,
  ): EventSubscription {
    if (Platform.OS !== "android") return { remove: () => {} };
    return BackgroundDownloaderModule.addListener("onDownloadPhase", listener);
  },
};

export default BackgroundDownloader;

export type {
  ActiveDownload,
  DownloadActivityMetadata,
  DownloadCompleteEvent,
  DownloadErrorEvent,
  DownloadLogEvent,
  DownloadNotificationTexts,
  DownloadPhaseEvent,
  DownloadProgressEvent,
  DownloadSidecar,
  DownloadStartedEvent,
};
