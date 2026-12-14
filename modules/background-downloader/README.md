# Background Downloader Module

Downloads a video and what goes with it, and keeps going while the app is in the background.
The app drives it from `providers/Downloads` (see its README); this file describes the native
side.

## Platforms

**Android** (`android/.../backgrounddownloader/`): one download job at a time, from an
in-memory queue (`DownloadQueue`), under the `dataSync` foreground service `DownloadService`
with a wake lock. A job runs in phases:

1. **Subtitles** (`SidecarJob`, decisions in `SidecarLogic`): the required one first, then the
   others, one at a time: concurrent first requests make Jellyfin's subtitle extraction race with
   itself. A required subtitle that cannot be fetched ends the job with an error whose `code` is
   `required_subtitle_unavailable`, and the video is never started. An optional one is left out.
2. **Video**: an original file through `OkHttpDownloadManager` (`DirectDownloadLogic`), which
   continues a `.part` file with a range request; an HLS transcode segment by segment through
   `SegmentedDownloadEngine` (`SegmentedDownloadLogic`), which resumes from its checkpoint.
3. **Trickplay sheets**: after the video, as they are optional. The job reports complete once
   they are done.

Every request of a job shares one OkHttp client (30 s connect, 60 s read), waits for a network
(`NetworkWatcher`), backs off from 1 s doubling to 60 s, and gives up after
`DirectDownloadLogic.MAX_FAILURES_WITHOUT_PROGRESS` failures in a row that brought nothing new.
A 4xx answer is final, a 5xx is tried again. A sidecar is written to `<destination>.part` and
moved into place; one already in place is kept, so a job enqueued again after a kill only
fetches what is missing.

The queue and the headers live in memory only: after a kill the app enqueues the job again from
its pending record (`useDownloadReconciliation`).

The notification follows the job's phase (`JobPhaseTracker`, mapped by `JobPresentation`): one
progress bar in parts for the subtitles, the video and the previews, the video taking nearly all
of it; what the job does or waits for (a network, its next try after a lost connection with a
countdown, the server starting a transcode); and the downloads queued behind it. On Android 16 it
asks to be a Live Update (`POST_PROMOTED_NOTIFICATIONS`): a chip in the status bar with the
percentage or a short word. Dismissed, it stops asking for that job. A tap opens the downloads
screen. Its words come translated from the app with the download (`metadata.notification`); the
English in `NotificationTexts` is only a fallback.

**iOS** (`ios/`): a background `URLSession` for the video, whose queue survives the app
(`DownloadTaskStore`), and the download Live Activity. It has no segmented mode and takes no
sidecars: the app fetches subtitles and trickplay sheets in JS before it enqueues the video.

## API

All of it is in `index.ts`, with the types in `src/BackgroundDownloader.types.ts`.

| Function | What it does |
| --- | --- |
| `enqueueDownload(url, destinationPath, metadata, headers, sidecars)` | Queues an original-file download. Resolves to the task id, or `-1` while it waits. `sidecars` is Android only |
| `enqueueSegmentedDownload(masterUrl, destinationPath, itemRuntimeTicks, metadata, headers, sidecars)` | Android only: queues an HLS transcode, or resumes it from its checkpoint |
| `cancelDownload(taskId)` | Stops a running job and deletes what it staged |
| `cancelQueuedDownload(url)` | Takes a waiting job out of the queue |
| `cancelSegmentedDownload(destinationPath, headers)` | Android only: stops a segmented job, running or not, and its server encodes |
| `cancelAllDownloads()` | Stops everything |
| `getActiveDownloads()` | The running job and the queued ones |
| `setLiveActivityEnabled`, `getLiveActivityDirectory` | iOS only |

`metadata.itemId` is echoed back in every event, which is how the app matches events to its
downloads. `headers` are the custom proxy headers of a server behind an access gateway; each
sidecar carries its own (the session's `Authorization` for a subtitle Jellyfin serves). None of
them is persisted natively.

Events: `onDownloadStarted` (the job began, before its subtitles on Android),
`onDownloadProgress`, `onDownloadComplete`, `onDownloadError` (with `code` when the app words the
reason itself) and, Android only, `onDownloadPhase` (the stage and the wait the notification
shows, so the app's card says the same) and `onDownloadLog` for the app's own log.

## Tests

The pure Kotlin classes (`*Logic`, `DownloadQueue`, `JobLifecycle`, `SidecarJob` against a local
HTTP server, …) have JUnit tests under `android/src/test`. The JS side is covered by the specs in
`providers/Downloads`.
