# Downloads Module

The app side of offline downloads: starting, tracking, finishing, cancelling and deleting them.
The transfers themselves run in `modules/background-downloader` (see its README).

## A download, from tap to offline copy

1. **Tap** (`components/DownloadItem.tsx`): the item's card shows "preparing" while the server
   is asked for PlaybackInfo (`getDownloadStreamUrl`, a time limit and a few tries). Nothing else
   is waited for.
2. **Start** (`hooks/useDownloadOperations.ts`, `startBackgroundDownload`):
   - **Android**: the subtitles and trickplay sheets are only planned (`sidecars.ts`): where each
     goes, from the name builders in `utils.ts`, and where it comes from. The media source points
     at the planned local subtitles. The pending record is saved and the job enqueued at once,
     with its sidecars and their headers (`toNativeSidecars`); the native job fetches them under
     its foreground service. The cover, series image and media segments are fetched after the
     enqueue (`fetchSupplementaryAssets`) and land on the record, or on the finished download.
   - **iOS**: subtitles (the picked one first and required), trickplay sheets, segments and
     images are fetched in JS (`additionalDownloads.ts`) before the video is enqueued.
3. **Pending record** (`pendingDownloads.ts`, MMKV): everything the finished download needs, so
   it survives the JS runtime. Headers are never stored; they are resolved again on every
   enqueue.
4. **Events** (`hooks/useDownloadEventHandlers.ts`): matched by the `itemId` native echoes.
   On Android the job's phase reaches the card (`downloadPhase.ts`), in the words its
   notification uses, which go to native with the download (`liveActivity.ts`).
   On completion the record becomes a `DownloadedItem` (`finalizePendingDownload`); on Android
   what the job could not fetch is left out of it, read from disk (`sidecarsOnDisk`). A failure
   tells the user why (`downloadErrors.ts`, `notifications.ts`); a required subtitle the server
   did not send has its own code and sentence.
5. **Reconciliation** (`hooks/useDownloadReconciliation.ts`): at launch, and on Android back in
   the foreground, the records are settled against native: still running, finished while JS was
   dead, or enqueued again (a segmented checkpoint, a partial file, or an Android job with
   sidecars, which keeps what an earlier run fetched).
6. **Delete and cancel** (`fileOperations.ts`): the names are rebuilt from the item, never read
   from stored URLs, and files another download shares are kept.

## Files

| File | Holds |
| --- | --- |
| `additionalDownloads.ts` | Sidecars fetched in JS (iOS), images and segments (both) |
| `sidecars.ts` | The sidecars of an Android job: plan, headers for native, what arrived |
| `pendingDownloads.ts` | The pending record and its finalization |
| `videoTransfer.ts` | Enqueue, cancel and resume of the native transfer |
| `segmentedDownload.ts` | HLS transcodes fetched segment by segment (Android) |
| `database.ts` | The downloads database in MMKV |
| `fileOperations.ts` | Cleanup and sizes |
| `downloadErrors.ts`, `notifications.ts` | What a failure is and how it is told |
| `liveActivity.ts` | The iOS Live Activity payload, and the words of the Android notification |
| `downloadPhase.ts` | An Android job's phase: its text on the card, its notification's words |
| `utils.ts` | File name builders |
