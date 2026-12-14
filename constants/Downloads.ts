export const DOWNLOAD_TICKS_PER_SECOND = 10_000_000;
export const DOWNLOAD_BITS_PER_BYTE = 8;
// Leave 10% room for the container and metadata in transcoded estimates.
export const DOWNLOAD_SIZE_OVERHEAD = 1.1;

// Names of what a download writes next to its video. The writer and the cleanup both go
// through the builders in providers/Downloads/utils.ts, so a rename cannot leave the cleanup
// looking for the old name.
export const DOWNLOAD_SUBTITLE_INFIX = "_subtitle_";
export const DOWNLOAD_TRICKPLAY_DIR_SUFFIX = "_trickplay";
// Android stages the transfer in `<destination>.part` and renames it once it is complete
// (OkHttpDownloadManager.kt). The native side owns the value; this mirrors it.
export const DOWNLOAD_PART_FILE_SUFFIX = ".part";
// What identifies the server's version of the file an Android `.part` holds the start of, so the
// rest can be asked for after a dropped connection or a kill (OkHttpDownloadManager.kt). The
// native side owns the value; this mirrors it.
export const DOWNLOAD_PART_VALIDATOR_SUFFIX = ".part.validator";
// A segmented download's checkpoint, `<destination>.segmented.json`, which its `.part` file is
// resumed from (SegmentedDownloadEngine.kt). The native side owns the value; this mirrors it.
export const DOWNLOAD_SEGMENTED_CHECKPOINT_SUFFIX = ".segmented.json";

// How long each request behind a download tap may take, in ms: the SDK client has none of its
// own, and a request lost on a flaky network left the tap preparing for good.
export const DOWNLOAD_TAP_REQUEST_TIMEOUT_MS = 30_000;
// How many times the PlaybackInfo request behind a download tap goes out when no answer came back,
// and the wait between two tries, in ms. A gateway status counts as no answer; any other error
// status is the server's answer and is not asked again.
export const DOWNLOAD_PLAYBACK_INFO_ATTEMPTS = 3;
export const DOWNLOAD_PLAYBACK_INFO_RETRY_DELAY_MS = 2_000;

// The code of an Android download's error when the subtitle the user picked could not be fetched,
// before its video (SidecarLogic.kt). The native side owns the value; this mirrors it.
export const DOWNLOAD_ERROR_REQUIRED_SUBTITLE_UNAVAILABLE =
  "required_subtitle_unavailable";

// Waits before each new try of a subtitle download on iOS; Android's download job tries it with
// its video's budget (SidecarLogic.kt). Jellyfin extracts every subtitle of a file on the first
// request, which took up to two minutes for a large remux while a request gives up after ten
// seconds; the tries cover nearly three minutes before a download is given up.
export const DOWNLOAD_SUBTITLE_RETRY_DELAYS_MS: readonly number[] = [
  5_000, 15_000, 30_000, 60_000,
];

// A failed download's toast says why and what to do in two or three lines, more than the four
// seconds the Toaster gives a toast leave time to read.
export const DOWNLOAD_FAILURE_TOAST_DURATION_MS = 8000;

// A failed download's card stays in the list this long, so its error is seen before it goes.
export const FAILED_DOWNLOAD_CARD_REMOVAL_DELAY_MS = 3000;

// Storage key of the downloads whose watch progress was saved while the server could not be
// reached, per user, waiting to be pushed (utils/offlineProgressQueue.ts).
export const OFFLINE_PROGRESS_PENDING_KEY = "offlineProgressPending";

// How long one offline progress sync may run before it is released, in ms: a request that never
// settles would otherwise keep the sync off until the app restarts (hooks/useOfflineProgressSync.ts).
export const OFFLINE_PROGRESS_SYNC_TIMEOUT_MS = 60_000;

// What the speed on a download card is averaged over. Progress comes in bursts, so a window much
// shorter than this reads a lull as a collapse, and a longer one is slow to show a real change.
export const DOWNLOAD_SPEED_WINDOW_MS = 15_000;
// The least time the window must span before the card shows a speed: one burst read over half a
// second would show a rate the download never keeps.
export const DOWNLOAD_SPEED_MIN_ELAPSED_MS = 2_000;
// How long a running download goes without progress before its card says so instead of keeping
// the last speed on screen.
export const DOWNLOAD_STALL_AFTER_MS = 15_000;
// Sanity cap on calculated download speed (1 GB/s): a rate above this indicates a bogus spike
// from a bad timestamp or byte jump and is discarded instead of shown.
export const DOWNLOAD_SPEED_MAX_BYTES_PER_SECOND = 1024 * 1024 * 1024;
// EMA smoothing weight (0-1) for download ETA estimates: lower values dampen jumpy remaining-time
// readings between bursts at the cost of slower reaction to real speed changes.
export const DOWNLOAD_ETA_EMA_ALPHA = 0.2;
// When raw ETA diverges from the smoothed EMA by more than this factor, snap to the current ETA
// so the card never shows an ETA that contradicts its displayed speed.
export const DOWNLOAD_ETA_EMA_RESET_RATIO = 2;

// What a download can be asked to be encoded as. "auto" leaves the choice to the device profile.
export const DOWNLOAD_VIDEO_CODECS = ["auto", "h264", "hevc"] as const;
export type DownloadVideoCodec = (typeof DOWNLOAD_VIDEO_CODECS)[number];
export const DOWNLOAD_AUDIO_CODECS = [
  "auto",
  "aac",
  "ac3",
  "eac3",
  "mp3",
] as const;
export type DownloadAudioCodec = (typeof DOWNLOAD_AUDIO_CODECS)[number];
export const DOWNLOAD_RESOLUTIONS = [
  "original",
  "1080p",
  "720p",
  "480p",
  "360p",
] as const;
export type DownloadResolution = (typeof DOWNLOAD_RESOLUTIONS)[number];

// Boxes, not heights: the server scales into both bounds, so a 4:3 or 2.39:1 source keeps its
// shape, and a source already inside the box is left at its own size.
export const DOWNLOAD_RESOLUTION_BOXES: Record<
  Exclude<DownloadResolution, "original">,
  { width: number; height: number }
> = {
  "1080p": { width: 1920, height: 1080 },
  "720p": { width: 1280, height: 720 },
  "480p": { width: 854, height: 480 },
  "360p": { width: 640, height: 360 },
};

// The video codecs the server copies into a segmented download instead of encoding them again.
export const DOWNLOAD_COPYABLE_VIDEO_CODECS: readonly string[] = [
  "h264",
  "hevc",
];

// Bits a codec needs for the picture H.264 gives at 1, as Jellyfin scales a transcode's bitrate
// (EncodingHelper.GetVideoBitrateScaleFactor). A transcode into a codec that needs more bits than
// the source's may go above the source bitrate by that much; never into one that needs fewer.
export const DOWNLOAD_VIDEO_CODEC_BITRATE_FACTORS: Readonly<
  Record<string, number>
> = {
  h264: 1,
  hevc: 0.6,
  h265: 0.6,
  vp9: 0.6,
  av1: 0.5,
};

// Storage key of whether the hint about the download button's long press was shown.
export const DOWNLOAD_OPTIONS_HINT_SHOWN_KEY = "downloadOptionsHintShown";

// What a tap on an Android download's notification opens: the downloads screen, by the app's own
// scheme (app.json). utils/appLinking.test.ts shows where it lands.
export const DOWNLOADS_SCREEN_LINK = "streamyfin://downloads";
