package expo.modules.backgrounddownloader

import android.app.ForegroundServiceStartNotAllowedException
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.net.ConnectivityManager
import android.os.Build
import android.os.IBinder
import android.text.format.Formatter
import android.util.Log
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import java.io.File

private data class DownloadTaskInfo(
  val url: String,
  val destinationPath: String?,
  val itemId: String? = null,
  /** Custom proxy auth headers for a server behind an access gateway. */
  val headers: Map<String, String>? = null,
  val sidecars: List<Sidecar> = emptyList(),
  val notice: JobNotice = JobNotice()
)

private data class QueuedDownload(
  val url: String,
  val destinationPath: String?,
  val itemId: String?,
  val headers: Map<String, String>?,
  /** Set for a segmented HLS download: the item runtime its progress and end are measured against. */
  val segmentedRuntimeTicks: Long? = null,
  val sidecars: List<Sidecar> = emptyList(),
  val notice: JobNotice = JobNotice()
)

/** What the notification says about a download, in the words the app handed over. */
internal data class JobNotice(val title: String = "", val texts: NotificationTexts = NotificationTexts()) {
  companion object {
    fun from(metadata: Map<String, Any?>?) =
      JobNotice((metadata?.get("title") as? String).orEmpty(), NotificationTexts.from(metadata))
  }
}

/** A sidecar as JS hands it over, with the headers it is fetched with. */
class SidecarRecord : Record {
  @Field val url: String = ""
  @Field val destinationPath: String = ""
  @Field val kind: String = ""
  @Field val required: Boolean = false
  @Field val headers: Map<String, String>? = null
}

private fun List<SidecarRecord>?.toSidecars(): List<Sidecar> =
  orEmpty().map { Sidecar(it.url, it.destinationPath, SidecarKind.of(it.kind), it.required, it.headers.orEmpty()) }

class BackgroundDownloaderModule : Module() {
  companion object {
    private const val TAG = "BackgroundDownloader"
    /** A segmented download's size is unknown until it ends; JS reads this as a transcode. */
    private const val UNKNOWN_TOTAL_BYTES = -1L
    /** Android drops the updates of a notification posted many times a second. */
    private const val NOTIFICATION_INTERVAL_MS = 1_000L
  }

  private val context
    get() = requireNotNull(appContext.reactContext)

  private val downloadManager = OkHttpDownloadManager {
    context.getSystemService(ConnectivityManager::class.java)
  }

  private val segmentedEngineLazy = lazy { SegmentedDownloadEngine(context, downloadManager.client) }
  private val segmentedEngine by segmentedEngineLazy

  /// Guards all mutable download state below. The module is entered from the JS thread (function
  /// bodies) and from OkHttp dispatcher threads (download callbacks); the collections must never
  /// be touched from two of them at once. Methods suffixed `Locked` assume the lock is held.
  private val stateLock = Any()
  private val downloadTasks = mutableMapOf<Int, DownloadTaskInfo>()
  /** The sidecar phase a task is in, before or after its video. */
  private val sidecarJobs = mutableMapOf<Int, SidecarJob>()
  private val phases = mutableMapOf<Int, JobPhaseTracker>()
  private var notificationPostedAtMs = 0L
  private val downloadQueue = DownloadQueue<QueuedDownload>()
  private var taskIdCounter = 1

  @Volatile
  private var downloadService: DownloadService? = null
  @Volatile
  private var serviceBound = false

  private val serviceConnection = object : ServiceConnection {
    override fun onServiceConnected(name: ComponentName?, service: IBinder?) {
      Log.d(TAG, "Service connected")
      val binder = service as DownloadService.DownloadServiceBinder
      synchronized(stateLock) {
        downloadService = binder.getService()
        serviceBound = true
        // bindService is async, so the first download could not reach the service.
        syncServiceLocked()
        showRunningJobLocked()
      }
    }

    override fun onServiceDisconnected(name: ComponentName?) {
      Log.d(TAG, "Service disconnected")
      downloadService = null
      serviceBound = false
    }
  }

  override fun definition() = ModuleDefinition {
    Name("BackgroundDownloader")

    Events(
      "onDownloadProgress",
      "onDownloadComplete",
      "onDownloadError",
      "onDownloadStarted",
      "onDownloadLog",
      "onDownloadPhase"
    )

    OnCreate {
      Log.d(TAG, "Module created")
    }

    // A start refused while the app was in the background waits for it here.
    OnActivityEntersForeground {
      synchronized(stateLock) { processNextInQueueLocked() }
    }

    OnDestroy {
      Log.d(TAG, "Module destroyed")
      // Both keep their partial files: the reloaded app continues them.
      downloadManager.shutdown()
      if (segmentedEngineLazy.isInitialized()) segmentedEngine.shutdown()
      stopSidecarJobs()
      if (serviceBound) {
        try {
          context.unbindService(serviceConnection)
          serviceBound = false
        } catch (e: Exception) {
          Log.e(TAG, "Error unbinding service: ${e.message}")
        }
      }
    }

    // `metadata` carries the iOS Live Activity payload; here only `itemId` is used, echoed back in
    // events so JS can correlate them without a taskId bookkeeping layer. The parameter must exist
    // on both platforms regardless — JS always passes three arguments.
    AsyncFunction("startDownload") { urlString: String, destinationPath: String?, metadata: Map<String, Any?>?, headers: Map<String, String>?, promise: Promise ->
      try {
        val download = QueuedDownload(
          urlString,
          destinationPath,
          metadata?.get("itemId") as? String,
          headers,
          notice = JobNotice.from(metadata)
        )
        val taskId = synchronized(stateLock) { startDownloadLocked(download) }
        promise.resolve(taskId)
      } catch (e: Exception) {
        promise.reject("DOWNLOAD_ERROR", "Failed to start download: ${e.message}", e)
      }
    }

    AsyncFunction("enqueueDownload") { urlString: String, destinationPath: String?, metadata: Map<String, Any?>?, headers: Map<String, String>?, sidecars: List<SidecarRecord>?, promise: Promise ->
      try {
        Log.d(TAG, "Enqueuing download: url=${redactCredentials(urlString)}")

        val download = QueuedDownload(
          url = urlString,
          destinationPath = destinationPath,
          itemId = metadata?.get("itemId") as? String,
          headers = headers,
          sidecars = sidecars.toSidecars(),
          notice = JobNotice.from(metadata)
        )
        val taskId = synchronized(stateLock) { enqueueLocked(download) }
        promise.resolve(taskId)
      } catch (e: Exception) {
        promise.reject("DOWNLOAD_ERROR", "Failed to enqueue download: ${e.message}", e)
      }
    }

    // Starts the download, or resumes it from the checkpoint next to destinationPath. Queued like
    // enqueueDownload.
    AsyncFunction("enqueueSegmentedDownload") { urlString: String, destinationPath: String, itemRuntimeTicks: Double, metadata: Map<String, Any?>?, headers: Map<String, String>?, sidecars: List<SidecarRecord>?, promise: Promise ->
      try {
        Log.d(TAG, "Enqueuing segmented download: url=${redactCredentials(urlString)}")
        val download = QueuedDownload(
          url = urlString,
          destinationPath = destinationPath,
          itemId = metadata?.get("itemId") as? String,
          headers = headers,
          segmentedRuntimeTicks = itemRuntimeTicks.toLong(),
          sidecars = sidecars.toSidecars(),
          notice = JobNotice.from(metadata)
        )
        val taskId = synchronized(stateLock) { enqueueLocked(download) }
        promise.resolve(taskId)
      } catch (e: Exception) {
        promise.reject("DOWNLOAD_ERROR", "Failed to enqueue segmented download: ${e.message}", e)
      }
    }

    // Also cleans up a segmented download that is not running in this process: its checkpoint
    // names the server encodes to stop.
    Function("cancelSegmentedDownload") { destinationPath: String, headers: Map<String, String>? ->
      synchronized(stateLock) {
        downloadQueue.removeAll { it.destinationPath == destinationPath }
        val runningTaskId = downloadTasks.entries.firstOrNull { it.value.destinationPath == destinationPath }?.key
        if (runningTaskId != null) {
          downloadTasks.remove(runningTaskId)
          sidecarJobs.remove(runningTaskId)?.stop()
          phases.remove(runningTaskId)
          processNextInQueueLocked()
          syncServiceLocked()
        }
      }
      segmentedEngine.discard(destinationPath, headers)
    }

    Function("cancelDownload") { taskId: Int ->
      Log.d(TAG, "Cancelling download: taskId=$taskId")
      downloadManager.cancelDownload(taskId)
      segmentedEngine.cancel(taskId)

      synchronized(stateLock) {
        downloadTasks.remove(taskId)
        sidecarJobs.remove(taskId)?.stop()
        phases.remove(taskId)
        // Process next item in queue after cancellation
        processNextInQueueLocked()
        syncServiceLocked()
      }
    }

    Function("cancelQueuedDownload") { url: String ->
      synchronized(stateLock) {
        // Remove from queue by URL
        downloadQueue.removeAll { queuedItem ->
          queuedItem.url == url
        }
        Log.d(TAG, "Removed queued download: ${redactCredentials(url)}, queue size: ${downloadQueue.size}")
        showRunningJobLocked()
      }
    }

    Function("cancelAllDownloads") {
      Log.d(TAG, "Cancelling all downloads")
      downloadManager.cancelAllDownloads()
      segmentedEngine.cancelAll()
      stopSidecarJobs()
      synchronized(stateLock) {
        downloadTasks.clear()
        downloadQueue.clear()
        phases.clear()
      }
      stopDownloadService()
    }

    AsyncFunction("getActiveDownloads") { promise: Promise ->
      try {
        // Running and queued are snapshotted under one lock, so an item mid-transition
        // (dequeued and started) can never be missing from both lists.
        val downloads = synchronized(stateLock) {
          val running = downloadTasks.map { (taskId, taskInfo) ->
            val entry = mutableMapOf<String, Any>(
              "taskId" to taskId,
              "url" to taskInfo.url,
              "state" to "running"
            )
            taskInfo.itemId?.let { entry["itemId"] = it }
            taskInfo.destinationPath?.let { entry["destinationPath"] = it }
            entry
          }
          val queued = downloadQueue.items.map { queuedItem ->
            val entry = mutableMapOf<String, Any>(
              "taskId" to -1,
              "url" to queuedItem.url,
              "state" to "queued"
            )
            queuedItem.itemId?.let { entry["itemId"] = it }
            queuedItem.destinationPath?.let { entry["destinationPath"] = it }
            entry
          }
          running + queued
        }
        promise.resolve(downloads)
      } catch (e: Exception) {
        promise.reject("ERROR", "Failed to get active downloads: ${e.message}", e)
      }
    }
  }

  /** @return the task id when this download started right away, -1 while it waits */
  private fun enqueueLocked(download: QueuedDownload): Int {
    downloadQueue.add(download)
    Log.d(TAG, "Queue size: ${downloadQueue.size}")
    // The download started may be an earlier one that had to wait, whose task id is not this one's.
    val started = processNextInQueueLocked()
    showRunningJobLocked()
    return if (started?.first === download) started.second else -1
  }

  private fun startDownloadLocked(download: QueuedDownload): Int {
    val destination = requireNotNull(download.destinationPath) { "Destination path is required" }
    val taskId = taskIdCounter++

    startDownloadService(download.notice)

    Log.d(TAG, "Starting download: taskId=$taskId, url=${redactCredentials(download.url)}")

    val sidecarsFirst = SidecarLogic.beforeVideo(download.sidecars)
    val plan = JobPlan(sidecarsFirst.size, SidecarLogic.afterVideo(download.sidecars).size)
    phases[taskId] = JobPhaseTracker(plan)
    if (sidecarsFirst.isEmpty()) {
      startVideoLocked(taskId, download, destination)
    } else {
      startSidecarsThenVideoLocked(taskId, download, destination, sidecarsFirst)
    }

    // Only a transfer that started is a task: one recorded before a start that then threw was
    // never removed, and the queue waited on it until the app was restarted. The transfer's
    // callbacks need the lock held here, so none of them can miss the task.
    downloadTasks[taskId] = DownloadTaskInfo(
      url = download.url,
      destinationPath = destination,
      itemId = download.itemId,
      headers = download.headers,
      sidecars = download.sidecars,
      notice = download.notice
    )
    syncServiceLocked()
    showPhaseLocked(taskId, announce = true)

    val payload = mutableMapOf<String, Any>(
      "taskId" to taskId,
      "url" to download.url
    )
    download.itemId?.let { payload["itemId"] = it }
    sendEvent("onDownloadStarted", payload)

    return taskId
  }

  private fun startVideoLocked(taskId: Int, download: QueuedDownload, destination: String) {
    val runtimeTicks = download.segmentedRuntimeTicks
    phases[taskId]?.videoStarted(segmented = runtimeTicks != null)
    if (runtimeTicks != null) {
      startSegmentedDownload(taskId, download.url, destination, runtimeTicks, download.headers)
    } else {
      startHttpDownload(taskId, download.url, destination, download.headers)
    }
  }

  /** The video waits for the subtitles; a required one that does not arrive ends the task. */
  private fun startSidecarsThenVideoLocked(
    taskId: Int,
    download: QueuedDownload,
    destination: String,
    sidecars: List<Sidecar>
  ) {
    val job = newSidecarJob()
    sidecarJobs[taskId] = job
    Thread({
      val run = job.download(sidecars, waitsOf(taskId)) { index ->
        updatePhase(taskId) { subtitleStarted(index) }
      }
      when (run) {
        is SidecarRun.Stopped -> Log.d(TAG, "Sidecars stopped: taskId=$taskId")
        is SidecarRun.Failed -> handleError(taskId, run.message, run.code)
        is SidecarRun.Done -> synchronized(stateLock) {
          // Cancelled while its sidecars were fetched.
          if (downloadTasks[taskId] == null || sidecarJobs[taskId] !== job) return@synchronized
          sidecarJobs.remove(taskId)
          try {
            startVideoLocked(taskId, download, destination)
            showPhaseLocked(taskId, announce = true)
          } catch (e: Exception) {
            handleError(taskId, redactCredentials("Download could not start: $e"))
          }
        }
      }
    }, "Sidecars-$taskId").start()
  }

  private fun newSidecarJob() =
    SidecarJob(downloadManager.client, context.getSystemService(ConnectivityManager::class.java))

  /** Tells the job's phase to the notification and, when it changed, to the app. */
  private fun updatePhase(taskId: Int, change: JobPhaseTracker.() -> Unit) {
    synchronized(stateLock) {
      val tracker = phases[taskId] ?: return
      val before = tracker.event()
      val stageBefore = tracker.stage::class
      val waitBefore = tracker.wait
      tracker.change()
      // The next subtitle or sheet is no reason to post past the rate Android keeps up with.
      val turned = tracker.stage::class != stageBefore || tracker.wait != waitBefore
      showPhaseLocked(taskId, announce = tracker.event() != before, immediately = turned)
    }
  }

  private fun waitsOf(taskId: Int) = object : TransferWaits {
    override fun retrying(delayMs: Long) = updatePhase(taskId) { retrying(delayMs) }

    override fun waitingForNetwork() = updatePhase(taskId) { waitingForNetwork() }

    override fun resumed() = updatePhase(taskId) { resumed() }
  }

  /**
   * @param announce the phase changed, and the app hears of it
   * @param immediately the notification shows it now, not at its next turn
   */
  private fun showPhaseLocked(taskId: Int, announce: Boolean, immediately: Boolean = announce) {
    val tracker = phases[taskId] ?: return
    val task = downloadTasks[taskId] ?: return
    if (announce) {
      val phase = tracker.event()
      val payload = mutableMapOf<String, Any>("taskId" to taskId, "stage" to phase.stage)
      task.itemId?.let { payload["itemId"] = it }
      phase.index?.let { payload["index"] = it }
      phase.count?.let { payload["count"] = it }
      phase.wait?.let { payload["wait"] = it }
      sendEvent("onDownloadPhase", payload)
    }
    val now = System.currentTimeMillis()
    if (!immediately && now - notificationPostedAtMs < NOTIFICATION_INTERVAL_MS) return
    val service = downloadService ?: return
    notificationPostedAtMs = now
    val presentation = JobPresentation.present(
      tracker.stage,
      tracker.wait,
      tracker.plan,
      downloadQueue.size,
      task.notice.texts
    ) { bytes -> Formatter.formatShortFileSize(service, bytes) }
    service.showJob(taskId, task.notice.title, task.notice.texts.link, presentation)
  }

  /** Shows the running job again at once: what waits behind it changed, or the service came. */
  private fun showRunningJobLocked() {
    downloadTasks.keys.firstOrNull()?.let { showPhaseLocked(it, announce = false, immediately = true) }
  }

  private fun stopSidecarJobs() {
    synchronized(stateLock) {
      sidecarJobs.values.forEach { it.stop() }
      sidecarJobs.clear()
    }
  }

  private fun startHttpDownload(taskId: Int, url: String, destinationPath: String, headers: Map<String, String>?) {
    downloadManager.startDownload(
      taskId = taskId,
      url = url,
      destinationPath = destinationPath,
      headers = headers,
      waits = waitsOf(taskId),
      onProgress = { bytesWritten, totalBytes ->
        handleProgress(taskId, bytesWritten, totalBytes)
      },
      onComplete = { filePath ->
        handleDownloadComplete(taskId, filePath)
      },
      onError = { error ->
        handleError(taskId, error)
      }
    )
  }

  /** @return the download started and its task id, or null when none did */
  private fun processNextInQueueLocked(): Pair<QueuedDownload, Int>? {
    // One at a time.
    if (downloadTasks.isNotEmpty()) {
      Log.d(TAG, "Active downloads in progress (${downloadTasks.size}), waiting...")
      return null
    }
    return downloadQueue.startNext(::tryStartLocked, ::reportFailedStartLocked)
  }

  private fun tryStartLocked(download: QueuedDownload): QueueStart =
    try {
      QueueStart.Started(startDownloadLocked(download))
    } catch (e: Exception) {
      if (isBackgroundStartRefusal(e)) {
        val message = "Download of item ${download.itemId} waits for the app to return to the foreground: " +
          "Android does not let the download service start in the background"
        Log.i(TAG, message)
        sendEvent("onDownloadLog", mapOf("level" to "INFO", "message" to message))
        QueueStart.Deferred
      } else {
        Log.e(TAG, "Queued download failed to start: ${redactCredentials(e.toString())}", e)
        QueueStart.Failed(redactCredentials("Download could not start: $e"))
      }
    }

  /** A queued download has no task id, so JS finds it by its item id alone. */
  private fun reportFailedStartLocked(download: QueuedDownload, error: String) {
    val payload = mutableMapOf<String, Any>(
      "taskId" to -1,
      "error" to error
    )
    download.itemId?.let { payload["itemId"] = it }
    sendEvent("onDownloadError", payload)
  }

  private fun isBackgroundStartRefusal(e: Exception): Boolean =
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && e is ForegroundServiceStartNotAllowedException

  private fun startSegmentedDownload(
    taskId: Int,
    masterUrl: String,
    destinationPath: String,
    itemRuntimeTicks: Long,
    headers: Map<String, String>?
  ) {
    val waits = waitsOf(taskId)
    segmentedEngine.start(taskId, masterUrl, destinationPath, itemRuntimeTicks, headers, object : SegmentedDownloadListener {
      override fun onRestored(bytesCommitted: Long) = updatePhase(taskId) { videoRestored(bytesCommitted) }

      override fun retrying(delayMs: Long) = waits.retrying(delayMs)

      override fun waitingForNetwork() = waits.waitingForNetwork()

      override fun resumed() = waits.resumed()

      override fun onProgress(bytesCommitted: Long, progress: Double) =
        handleProgress(taskId, bytesCommitted, UNKNOWN_TOTAL_BYTES, progress)

      override fun onComplete(filePath: String) = handleDownloadComplete(taskId, filePath)

      override fun onError(error: String) = handleError(taskId, error)
    })
  }

  // Called from the download threads and OkHttp dispatcher threads.

  private fun handleProgress(taskId: Int, bytesWritten: Long, totalBytes: Long, knownProgress: Double? = null) {
    val progress = knownProgress ?: if (totalBytes > 0) {
      bytesWritten.toDouble() / totalBytes.toDouble()
    } else {
      0.0
    }

    val taskInfo = synchronized(stateLock) { downloadTasks[taskId] }
    val knownTotal = totalBytes.takeIf { it > 0 }
    val fraction = knownProgress ?: knownTotal?.let { bytesWritten.toDouble() / it }
    updatePhase(taskId) { videoProgress(bytesWritten, knownTotal, fraction) }

    val payload = mutableMapOf<String, Any>(
      "taskId" to taskId,
      "bytesWritten" to bytesWritten,
      "totalBytes" to totalBytes,
      "progress" to progress
    )
    taskInfo?.itemId?.let { payload["itemId"] = it }
    sendEvent("onDownloadProgress", payload)
  }

  private fun handleDownloadComplete(taskId: Int, filePath: String) {
    val taskInfo = synchronized(stateLock) { downloadTasks[taskId] }
    val sidecarsAfter = taskInfo?.let { SidecarLogic.afterVideo(it.sidecars) }.orEmpty()
    if (sidecarsAfter.isEmpty()) return reportComplete(taskId, filePath)

    val job = newSidecarJob()
    synchronized(stateLock) {
      if (downloadTasks[taskId] == null) return reportComplete(taskId, filePath)
      sidecarJobs[taskId] = job
    }
    Thread({
      val run = job.download(sidecarsAfter, waitsOf(taskId)) { index ->
        updatePhase(taskId) { previewStarted(index) }
      }
      // Optional sidecars only: the download is complete whatever came of them.
      if (run is SidecarRun.Stopped) {
        Log.d(TAG, "Sidecars after the video stopped: taskId=$taskId")
        // A cancel took the task: its video is a leftover. A shutdown keeps it for the next run.
        if (synchronized(stateLock) { downloadTasks[taskId] } != null) return@Thread
      }
      reportComplete(taskId, filePath)
    }, "Sidecars-$taskId").start()
  }

  private fun reportComplete(taskId: Int, filePath: String) {
    val taskInfo = synchronized(stateLock) {
      sidecarJobs.remove(taskId)
      phases.remove(taskId)
      downloadTasks[taskId]
    }

    if (taskInfo == null) {
      // Only a cancel removes the task info of a running transfer, so this one finished while
      // it was being cancelled: the last bytes were already read when the call was cancelled.
      // JS has dropped its record and gets no event for a cancelled task, so nothing would ever
      // remove the file.
      Log.d(TAG, "Download completed after it was cancelled, removing file: taskId=$taskId")
      File(filePath).delete()
      return
    }

    Log.d(TAG, "Download completed: taskId=$taskId, filePath=$filePath")

    val payload = mutableMapOf<String, Any>(
      "taskId" to taskId,
      "filePath" to filePath,
      "url" to taskInfo.url
    )
    taskInfo.itemId?.let { payload["itemId"] = it }
    sendEvent("onDownloadComplete", payload)

    synchronized(stateLock) {
      downloadTasks.remove(taskId)
      // Process next item in queue
      processNextInQueueLocked()
      syncServiceLocked()
    }
  }

  /** @param code machine-readable reason, for the errors JS tells the user about in its own words */
  private fun handleError(taskId: Int, error: String, code: String? = null) {
    val taskInfo = synchronized(stateLock) { downloadTasks[taskId] }

    Log.e(TAG, "Download error: taskId=$taskId, error=$error")

    val payload = mutableMapOf<String, Any>(
      "taskId" to taskId,
      "error" to error
    )
    taskInfo?.itemId?.let { payload["itemId"] = it }
    code?.let { payload["code"] = it }
    sendEvent("onDownloadError", payload)

    synchronized(stateLock) {
      downloadTasks.remove(taskId)
      sidecarJobs.remove(taskId)
      phases.remove(taskId)
      // Process next item in queue even on error
      processNextInQueueLocked()
      syncServiceLocked()
    }
  }

  /** Assumes `stateLock` is held. */
  private fun syncServiceLocked() {
    downloadService?.syncActiveDownloads(downloadTasks.size)
  }

  /** @param notice what the notification says until the job's first phase is shown */
  private fun startDownloadService(notice: JobNotice) {
    if (!serviceBound) {
      val intent = DownloadService.startIntent(context, notice.title, notice.texts.starting)
      context.startForegroundService(intent)
      context.bindService(intent, serviceConnection, Context.BIND_AUTO_CREATE)
    }
  }

  private fun stopDownloadService() {
    val idle = synchronized(stateLock) { downloadTasks.isEmpty() }
    if (serviceBound && idle) {
      try {
        context.unbindService(serviceConnection)
        serviceBound = false
        downloadService = null

        val intent = Intent(context, DownloadService::class.java)
        context.stopService(intent)
      } catch (e: Exception) {
        Log.e(TAG, "Error stopping service: ${e.message}")
      }
    }
  }
}
