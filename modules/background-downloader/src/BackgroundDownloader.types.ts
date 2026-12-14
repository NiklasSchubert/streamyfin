import type { EventSubscription } from "expo-modules-core";

export interface DownloadProgressEvent {
  taskId: number;
  bytesWritten: number;
  totalBytes: number;
  progress: number;
  /** Jellyfin item id, echoed from the metadata passed at enqueue time (absent without metadata). */
  itemId?: string;
}

export interface DownloadCompleteEvent {
  taskId: number;
  filePath: string;
  url: string;
  /** Jellyfin item id, echoed from the metadata passed at enqueue time (absent without metadata). */
  itemId?: string;
}

export interface DownloadErrorEvent {
  taskId: number;
  error: string;
  /**
   * Android: why the job ended, when JS tells the user in its own words.
   * `DOWNLOAD_ERROR_REQUIRED_SUBTITLE_UNAVAILABLE` is the picked subtitle not arriving.
   */
  code?: string;
  /** Jellyfin item id, echoed from the metadata passed at enqueue time (absent without metadata). */
  itemId?: string;
}

export interface DownloadStartedEvent {
  taskId: number;
  url: string;
  /** Jellyfin item id, echoed from the metadata passed at enqueue time (absent without metadata). */
  itemId?: string;
}

/**
 * Android only: where a download job is, sent when that changes. The notification says the same.
 * Within a stage the job can wait: for a network, for its next try after a lost connection, or for
 * the server to start a transcode.
 */
export interface DownloadPhaseEvent {
  taskId: number;
  itemId?: string;
  stage: "subtitles" | "video" | "previews";
  /** The 1-based subtitle or trickplay sheet being fetched. */
  index?: number;
  count?: number;
  wait?: "network" | "retrying" | "server_preparing";
}

/** Android only: a native line for the app's own log, such as a start put off until the app is in front. */
export interface DownloadLogEvent {
  level: "INFO" | "WARN" | "ERROR";
  message: string;
}

/**
 * Android: a file the download job fetches beside its video, into `<destinationPath>.part` first.
 * Subtitles come before the video, the required one first, and trickplay sheets after it; one
 * already at `destinationPath` is kept. A required one that cannot be fetched ends the job with an
 * error, before its video; an optional one is left out.
 */
export interface DownloadSidecar {
  url: string;
  destinationPath: string;
  kind: "subtitle" | "trickplay";
  required: boolean;
  /** Not persisted natively, like the video's. */
  headers?: Record<string, string>;
}

export interface ActiveDownload {
  /** Native task id; `-1` for queued entries, which have no task yet. */
  taskId: number;
  url: string;
  /** Jellyfin item id, echoed from the metadata passed at enqueue time (absent without metadata). */
  itemId?: string;
  destinationPath?: string;
  /** `running` for the transfer in flight, `queued` for entries waiting behind it. */
  state?: "running" | "queued";
}

/**
 * The words of an Android download's notification, translated by the app, with `{name}`
 * placeholders native fills in. Native falls back to English for a missing one.
 */
export interface DownloadNotificationTexts {
  /** What a tap on the notification opens. */
  link: string;
  subtitles: string;
  video: string;
  videoMeasuring: string;
  videoUnknownSize: string;
  previews: string;
  waitingForNetwork: string;
  retrying: string;
  serverPreparing: string;
  queuedAfter: string;
  /** At most seven characters show in the status bar's chip. */
  chipOffline: string;
  chipPreparing: string;
  starting: string;
}

/**
 * Everything the iOS Live Activity needs in order to render without a JS runtime, and on Android
 * what the download's notification says.
 *
 * The activity is driven from the native URLSession delegate, which keeps working when iOS has torn
 * down the JS runtime — so nothing here can be resolved lazily later. In particular `labels` carries
 * pre-translated strings, keeping i18n in `translations/*.json` instead of duplicating it in Swift.
 *
 * iOS only; ignored on Android.
 */
export interface DownloadActivityMetadata {
  itemId: string;
  title: string;
  subtitle: string;
  /** File name inside the directory returned by `getLiveActivityDirectory()`. */
  posterFileName?: string;
  /** Fallback total used when the server sends no Content-Length (transcoded downloads). */
  estimatedTotalBytes?: number;
  /** Localized labels keyed by state: `downloading` | `completed` | `failed` | `queued`. */
  labels: Record<string, string>;
  /** Android: what the download's notification says. `title` is its title there. */
  notification?: DownloadNotificationTexts;
}

export interface BackgroundDownloaderModuleType {
  startDownload(
    url: string,
    destinationPath?: string,
    metadata?: DownloadActivityMetadata,
    headers?: Record<string, string>,
  ): Promise<number>;
  enqueueDownload(
    url: string,
    destinationPath?: string,
    metadata?: DownloadActivityMetadata,
    headers?: Record<string, string>,
    /** Android only — the iOS module takes four arguments. */
    sidecars?: DownloadSidecar[],
  ): Promise<number>;
  cancelDownload(taskId: number): void;
  cancelQueuedDownload(url: string): void;
  cancelAllDownloads(): void;
  getActiveDownloads(): Promise<ActiveDownload[]>;
  /** Android only — absent from the iOS module. */
  enqueueSegmentedDownload?(
    masterPlaylistUrl: string,
    destinationPath: string,
    itemRuntimeTicks: number,
    metadata?: DownloadActivityMetadata,
    headers?: Record<string, string>,
    sidecars?: DownloadSidecar[],
  ): Promise<number>;
  /** Android only — absent from the iOS module. */
  cancelSegmentedDownload?(
    destinationPath: string,
    headers?: Record<string, string>,
  ): void;
  /** iOS only — absent from the Android module. */
  setLiveActivityEnabled?(enabled: boolean): void;
  /** iOS only — absent from the Android module. */
  getLiveActivityDirectory?(): string | null;
  addListener(
    eventName: string,
    listener: (event: any) => void,
  ): EventSubscription;
}
