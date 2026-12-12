package expo.modules.backgrounddownloader

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.util.Log
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicReference

internal interface SegmentedDownloadListener {
  fun onProgress(bytesCommitted: Long, progress: Double)
  fun onComplete(filePath: String)
  fun onError(error: String)
}

/**
 * Downloads a Jellyfin HLS transcode segment by segment into one growing .ts file and resumes
 * it from the last committed segment. The decisions live in [SegmentedDownloadLogic]; this
 * class only does the I/O. One thread per job commits the segments in order, while the next ones
 * are already asked for on the shared client ([SegmentWindow]), whose connection is kept alive
 * and carries them side by side.
 */
internal class SegmentedDownloadEngine(context: Context, private val client: OkHttpClient) {
  companion object {
    private const val TAG = "SegmentedDownload"
    /** Jellyfin hashes the User-Agent into a job's output path, so it must never change. */
    private const val USER_AGENT = "Streamyfin-SegmentedDownload/1"
    private const val POLL_INTERVAL_MS = 500L
    private val TERMINAL_HTTP_CODES = setOf(401, 403)
    /** Process-wide, because a reloaded module builds a new engine while the old job winds down. */
    private val activeDestinations = ConcurrentHashMap<String, Any>()

    fun newSessionId(): String = UUID.randomUUID().toString().replace("-", "")
  }

  private val connectivity = context.applicationContext.getSystemService(ConnectivityManager::class.java)
  private val jobs = ConcurrentHashMap<Int, SegmentedJob>()

  fun start(
    taskId: Int,
    masterUrl: String,
    destinationPath: String,
    itemRuntimeTicks: Long,
    headers: Map<String, String>?,
    listener: SegmentedDownloadListener
  ) {
    val job = SegmentedJob(taskId, masterUrl, SegmentedFiles(destinationPath), itemRuntimeTicks, headers.orEmpty(), listener)
    jobs[taskId] = job
    Thread(job, "SegmentedDownload-$taskId").start()
  }

  /** Stops the job, stops its encodes and deletes its partial file and checkpoint. */
  fun cancel(taskId: Int) {
    jobs[taskId]?.stop(discard = true)
  }

  fun cancelAll() {
    jobs.values.forEach { it.stop(discard = true) }
  }

  /** Stops every job and keeps its checkpoint, so it can be resumed later. */
  fun shutdown() {
    jobs.values.forEach { it.stop(discard = false) }
  }

  /** Cancel for a job that may not be running in this process: its checkpoint names the encodes to stop. */
  fun discard(destinationPath: String, headers: Map<String, String>?) {
    val running = jobs.values.firstOrNull { it.files.destinationPath == destinationPath }
    if (running != null && running.stop(discard = true)) return
    Thread({
      val files = SegmentedFiles(destinationPath)
      files.loadCheckpoint()?.let { stopEncodes(withCurrentSession(it), headers.orEmpty()) }
      files.deleteAll()
    }, "SegmentedDownload-discard").start()
  }

  private fun withCurrentSession(cp: SegmentedCheckpoint): SegmentedCheckpoint =
    cp.copy(sessionsToStop = (cp.sessionsToStop + cp.sessionId).distinct())

  /** @return the checkpoint with only the sessions that could not be stopped left queued */
  private fun stopEncodes(cp: SegmentedCheckpoint, headers: Map<String, String>): SegmentedCheckpoint {
    val remaining = cp.sessionsToStop.filterNot { sessionId ->
      try {
        val url = HlsPlaylist.stopEncodingUrl(cp.segmentUrlTemplate, cp.deviceId, sessionId)
        val request = requestBuilder(url, headers).delete().build()
        client.newCall(request).execute().use { it.isSuccessful }
      } catch (e: Exception) {
        Log.w(TAG, "Stopping encode failed, kept queued: ${redactCredentials(e.toString())}")
        false
      }
    }
    return cp.copy(sessionsToStop = remaining)
  }

  private fun requestBuilder(url: String, headers: Map<String, String>): Request.Builder {
    val builder = Request.Builder().url(url).header("User-Agent", USER_AGENT)
    headers.forEach { (name, value) -> builder.header(name, value) }
    return builder
  }

  private class Stopped : Exception()

  private class Failure(message: String) : Exception(message)

  private sealed class Outcome {
    object Completed : Outcome()
    object Stopped : Outcome()
    class Failed(val message: String) : Outcome()
  }

  private sealed class Fetch {
    class Body(val bytes: ByteArray) : Fetch()
    class HttpError(val code: Int) : Fetch()
    class ConnectionLost(val cause: IOException) : Fetch()
  }

  private class PendingSegment(override val request: SegmentRequest, val call: Call) : SegmentFetch {
    val result = CompletableFuture<Fetch>()

    override fun cancel() = call.cancel()
  }

  private inner class SegmentedJob(
    private val taskId: Int,
    private val masterUrl: String,
    val files: SegmentedFiles,
    private val itemRuntimeTicks: Long,
    private val headers: Map<String, String>,
    private val listener: SegmentedDownloadListener
  ) : Runnable {
    private val lifecycle = JobLifecycle()
    private val activeCalls: MutableSet<Call> = ConcurrentHashMap.newKeySet()
    /** Segments asked for, in order; dropped by every resume, which decides again what to ask. */
    private val window = SegmentWindow(::send)
    private val network = NetworkWatcher(connectivity)
    /** Last checkpoint written, for the encodes to stop when the job ends early. */
    @Volatile private var checkpoint: SegmentedCheckpoint? = null

    /** @return false when the job has already ended and left its files for the caller */
    fun stop(discard: Boolean): Boolean {
      if (!lifecycle.requestStop(discard)) return false
      activeCalls.forEach { it.cancel() }
      return true
    }

    override fun run() {
      network.register()
      try {
        report(execute())
      } finally {
        release()
      }
    }

    private fun execute(): Outcome =
      try {
        claimDestination()
        download()
        Outcome.Completed
      } catch (e: Stopped) {
        Outcome.Stopped
      } catch (e: Exception) {
        // Exception text can quote a URL, and the module logs and forwards the error as given.
        val message = redactCredentials((e as? Failure)?.message ?: "Segmented download failed: $e")
        Log.e(TAG, "Failed: taskId=$taskId, $message")
        stopEncodesOnFailure()
        Outcome.Failed(message)
      }

    /** Ends the job before any event, so a cancel sent in reaction finds it ended and cleans up itself. */
    private fun report(outcome: Outcome) {
      val discard = lifecycle.end()
      jobs.remove(taskId, this)
      // A completed file is already in place; the module deletes it when its task was cancelled.
      val discardsFiles = discard && outcome !is Outcome.Completed
      if (discardsFiles) discardEverything()
      release()
      when (outcome) {
        is Outcome.Completed -> listener.onComplete(files.destinationPath)
        is Outcome.Failed -> if (!discardsFiles) listener.onError(outcome.message)
        is Outcome.Stopped -> Log.d(TAG, "Stopped: taskId=$taskId, discarded=$discardsFiles")
      }
    }

    private fun release() {
      window.clear()
      lifecycle.end()
      jobs.remove(taskId, this)
      activeDestinations.remove(files.destinationPath, this)
      network.unregister()
    }

    /** A job stopped by a module reload may still be writing when its successor starts. */
    private fun claimDestination() {
      while (activeDestinations.putIfAbsent(files.destinationPath, this) != null) {
        ensureRunning()
        Thread.sleep(POLL_INTERVAL_MS)
      }
    }

    private fun stopEncodesOnFailure() {
      val cp = checkpoint ?: return
      try {
        save(stopEncodes(withCurrentSession(cp), headers))
      } catch (e: IOException) {
        Log.w(TAG, "Could not record stopped encodes: ${e.message}")
      }
    }

    private fun discardEverything() {
      checkpoint?.let { stopEncodes(withCurrentSession(it), headers) }
      files.deleteAll()
    }

    private fun download() {
      var cp = open()
      var connectionFailures = 0
      var serverErrors = 0
      while (true) {
        ensureRunning()
        if (SegmentedDownloadLogic.isComplete(cp)) return finish(cp)

        val pending = window.head(SegmentedDownloadLogic.nextRequest(cp), SegmentedDownloadLogic.prefetchWidth(cp))
        val request = pending.request
        when (val fetched = await(pending)) {
          is Fetch.Body -> {
            connectionFailures = 0
            serverErrors = 0
            val timing = measure(fetched.bytes)
            if (timing == null) {
              cp = resume(SegmentedDownloadLogic.rejected(cp, request), ResumeCause.REJECTED)
              continue
            }
            when (val verdict = SegmentedDownloadLogic.evaluate(cp, timing, request)) {
              is SegmentVerdict.Accept -> {
                cp = commit(cp, fetched.bytes, timing, verdict.shift90k)
                window.advance()
              }
              is SegmentVerdict.Complete -> return finish(cp)
              is SegmentVerdict.SwitchMode -> {
                Log.i(TAG, "Switching to ${verdict.mode.id}: ${verdict.reason}")
                cp = resume(SegmentedDownloadLogic.switchMode(cp, verdict.mode), ResumeCause.MODE_SWITCH)
              }
              is SegmentVerdict.Reject -> {
                Log.w(TAG, "Segment ${request.index} rejected: ${verdict.reason}")
                cp = resume(SegmentedDownloadLogic.rejected(cp, request), ResumeCause.REJECTED)
              }
            }
          }
          is Fetch.HttpError -> {
            val code = fetched.code
            if (code in TERMINAL_HTTP_CODES) throw Failure("Server refused the download (HTTP $code)")
            if (code >= 500) {
              serverErrors++
              if (serverErrors >= SegmentedDownloadLogic.MAX_SERVER_ERRORS_AT_POSITION) {
                throw Failure("Server failed $serverErrors times in a row (HTTP $code)")
              }
              cp = resume(cp, ResumeCause.CONNECTION, SegmentedDownloadLogic.retryDelayMs(serverErrors))
            } else {
              Log.w(TAG, "Segment ${request.index} answered HTTP $code")
              cp = resume(SegmentedDownloadLogic.rejected(cp, request), ResumeCause.REJECTED)
            }
          }
          is Fetch.ConnectionLost -> {
            connectionFailures++
            Log.w(TAG, "Segment ${request.index} lost: ${redactCredentials(fetched.cause.toString())}")
            val cause = SegmentedDownloadLogic.connectionLossCause(connectionFailures)
            cp = resume(cp, cause, SegmentedDownloadLogic.retryDelayMs(connectionFailures))
          }
        }
      }
    }

    private fun open(): SegmentedCheckpoint {
      val saved = files.loadCheckpoint()
      if (saved != null && files.part.length() >= saved.bytesCommitted) {
        Log.i(TAG, "Resuming from checkpoint: taskId=$taskId, nextIndex=${saved.nextIndex}")
        checkpoint = saved
        listener.onProgress(saved.bytesCommitted, SegmentedDownloadLogic.progress(saved))
        return resume(saved, ResumeCause.RELAUNCH)
      }
      val leftoverSessions = saved?.let { withCurrentSession(it).sessionsToStop }.orEmpty()
      files.deleteAll()
      files.destination.parentFile?.mkdirs()
      val fresh = startFresh().let { it.copy(sessionsToStop = leftoverSessions) }
      save(fresh)
      return save(stopEncodes(fresh, headers))
    }

    private fun startFresh(): SegmentedCheckpoint {
      try {
        val master = fetchText(masterUrl)
        val variantUrl = HlsPlaylist.variantUrl(master, masterUrl)
        val media = HlsPlaylist.mediaPlaylist(fetchText(variantUrl), variantUrl)
        val template = HlsPlaylist.segmentTemplate(media.firstSegmentUrl)
        val deviceId = HlsPlaylist.queryParam(template, "DeviceId")
          ?: throw Failure("Segment URL carries no DeviceId, its encodes could not be stopped")
        val sessionId = HlsPlaylist.queryParam(template, "PlaySessionId") ?: newSessionId()
        // Throws now rather than leaving every encode of this download running on the server.
        HlsPlaylist.stopEncodingUrl(template, deviceId, sessionId)
        val mode = SegmentedDownloadLogic.detectMode(media.firstSegmentSeconds)
        Log.i(TAG, "Starting: taskId=$taskId, mode=${mode.id}, first segment ${media.firstSegmentSeconds}s")
        return SegmentedDownloadLogic.initial(template, deviceId, itemRuntimeTicks, mode, sessionId)
      } catch (e: HlsPlaylistException) {
        throw Failure("Unusable playlist: ${e.message}")
      }
    }

    private fun fetchText(url: String): String {
      var failures = 0
      while (true) {
        ensureRunning()
        when (val fetched = fetch(url)) {
          is Fetch.Body -> return String(fetched.bytes, Charsets.UTF_8)
          is Fetch.HttpError -> {
            if (fetched.code in TERMINAL_HTTP_CODES) throw Failure("Server refused the download (HTTP ${fetched.code})")
            failures++
            if (failures >= SegmentedDownloadLogic.MAX_SERVER_ERRORS_AT_POSITION) {
              throw Failure("Playlist request failed $failures times (HTTP ${fetched.code})")
            }
          }
          is Fetch.ConnectionLost -> failures++
        }
        sleepUnlessStopped(SegmentedDownloadLogic.retryDelayMs(failures))
        awaitNetwork()
      }
    }

    private fun fetch(url: String): Fetch {
      val call = newCall(url)
      return try {
        call.execute().use(::fetchOf)
      } catch (e: IOException) {
        ensureRunning()
        Fetch.ConnectionLost(e)
      } finally {
        activeCalls.remove(call)
      }
    }

    /** A call a stop cancels, the stop that came before it included. */
    private fun newCall(url: String): Call {
      val call = client.newCall(requestBuilder(url, headers).build())
      activeCalls.add(call)
      if (lifecycle.stopRequested) call.cancel()
      return call
    }

    /** Sends a segment request without waiting for it, with the session of the current checkpoint. */
    private fun send(request: SegmentRequest): PendingSegment {
      val cp = checkNotNull(checkpoint) { "A segment was asked for before the download opened" }
      val url = HlsPlaylist.segmentUrl(cp.segmentUrlTemplate, request.index, cp.sessionId, request.runtimeTicks)
      val pending = PendingSegment(request, newCall(url))
      pending.call.enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) {
          activeCalls.remove(call)
          pending.result.complete(Fetch.ConnectionLost(e))
        }

        override fun onResponse(call: Call, response: Response) {
          val fetched = try {
            response.use(::fetchOf)
          } catch (e: IOException) {
            Fetch.ConnectionLost(e)
          }
          activeCalls.remove(call)
          pending.result.complete(fetched)
        }
      })
      return pending
    }

    private fun await(pending: PendingSegment): Fetch {
      val fetched = pending.result.get()
      ensureRunning()
      return fetched
    }

    private fun fetchOf(response: Response): Fetch {
      if (!response.isSuccessful) return Fetch.HttpError(response.code)
      val body = response.body ?: return Fetch.ConnectionLost(IOException("Response without body"))
      return Fetch.Body(body.bytes())
    }

    private fun measure(segment: ByteArray): SegmentTiming? =
      try {
        MpegTs.measure(segment)
      } catch (e: TsFormatException) {
        Log.w(TAG, "Unreadable segment: ${e.message}")
        null
      }

    private fun commit(
      cp: SegmentedCheckpoint,
      segment: ByteArray,
      timing: SegmentTiming,
      shift90k: Long
    ): SegmentedCheckpoint {
      if (shift90k != 0L) MpegTs.shiftTimestamps(segment, shift90k)
      val lastCcByPid = cp.lastCcByPid.toMutableMap()
      MpegTs.renumberContinuity(segment, lastCcByPid)
      files.appendPart(cp.bytesCommitted, segment)

      val bytesCommitted = cp.bytesCommitted + segment.size
      val next = save(SegmentedDownloadLogic.accept(cp, timing, shift90k, bytesCommitted, lastCcByPid.toMap()))
      val refOffset = next.refOffset90k
      val startedRestartedRun = SegmentedDownloadLogic.startsRestartedRun(cp, timing)
      if (startedRestartedRun && refOffset != null) {
        val diagnostic = SegmentedDownloadLogic.offsetDiagnostic90k(refOffset, shift90k)
        Log.i(TAG, "Run joined at segment ${cp.nextIndex}: shift=$shift90k, refOffset-900000-shift=$diagnostic")
      }
      listener.onProgress(next.bytesCommitted, SegmentedDownloadLogic.progress(next))
      return next
    }

    /** Resume from section 5. Network waits happen here, so a drop costs no reject. */
    private fun resume(cp: SegmentedCheckpoint, cause: ResumeCause, delayMs: Long = 0): SegmentedCheckpoint {
      window.clear()
      val next = when (val outcome = SegmentedDownloadLogic.resume(cp, cause, newSessionId())) {
        is ResumeOutcome.Fail -> throw Failure(outcome.message)
        is ResumeOutcome.Continue -> outcome.checkpoint
      }
      files.rollBackTo(next)
      checkpoint = next
      sleepUnlessStopped(delayMs)
      awaitNetwork()
      return save(stopEncodes(next, headers))
    }

    private fun finish(cp: SegmentedCheckpoint) {
      window.clear()
      val left = stopEncodes(withCurrentSession(cp), headers).sessionsToStop
      if (left.isNotEmpty()) Log.w(TAG, "${left.size} encodes could not be stopped, the server's cleanup removes them")
      if (!files.moveIntoPlace()) throw Failure("Failed to move completed file into place")
      checkpoint = null
      files.deleteCheckpoint()
      Log.i(TAG, "Completed: taskId=$taskId, bytes=${cp.bytesCommitted}")
    }

    private fun save(cp: SegmentedCheckpoint): SegmentedCheckpoint {
      files.saveCheckpoint(cp)
      checkpoint = cp
      return cp
    }

    private fun ensureRunning() {
      if (lifecycle.stopRequested) throw Stopped()
    }

    private fun sleepUnlessStopped(durationMs: Long) {
      val until = System.currentTimeMillis() + durationMs
      while (System.currentTimeMillis() < until) {
        ensureRunning()
        Thread.sleep(minOf(POLL_INTERVAL_MS, until - System.currentTimeMillis()).coerceAtLeast(1))
      }
    }

    private fun awaitNetwork() {
      while (!network.isAvailable) {
        ensureRunning()
        Thread.sleep(POLL_INTERVAL_MS)
      }
      ensureRunning()
    }
  }
}

internal class SegmentedFiles(val destinationPath: String) {
  val destination = File(destinationPath)
  val part = File("$destinationPath.part")
  private val checkpoint = File("$destinationPath.segmented.json")
  private val checkpointTemp = File("$destinationPath.segmented.json.tmp")

  fun loadCheckpoint(): SegmentedCheckpoint? {
    if (!checkpoint.exists()) return null
    return try {
      SegmentedDownloadLogic.fromJson(checkpoint.readText())
    } catch (e: Exception) {
      Log.w("SegmentedDownload", "Unreadable checkpoint, starting over: ${e.message}")
      null
    }
  }

  /** Written after the .part file is synced, and renamed into place so a kill never leaves half a checkpoint. */
  fun saveCheckpoint(cp: SegmentedCheckpoint) {
    FileOutputStream(checkpointTemp).use { out ->
      out.write(SegmentedDownloadLogic.toJson(cp).toByteArray(Charsets.UTF_8))
      out.fd.sync()
    }
    if (!checkpointTemp.renameTo(checkpoint)) throw IOException("Failed to move checkpoint into place")
  }

  fun appendPart(offset: Long, bytes: ByteArray) {
    RandomAccessFile(part, "rw").use { file ->
      file.setLength(offset)
      file.seek(offset)
      file.write(bytes)
      file.fd.sync()
    }
  }

  /**
   * Checkpoint first: a kill before the truncate leaves a longer .part, which the next resume
   * truncates; the reverse order leaves a checkpoint the .part cannot satisfy, and the download
   * starts over.
   */
  fun rollBackTo(cp: SegmentedCheckpoint) {
    saveCheckpoint(cp)
    truncatePart(cp.bytesCommitted)
  }

  private fun truncatePart(length: Long) {
    if (!part.exists()) return
    RandomAccessFile(part, "rw").use { file ->
      if (file.length() > length) file.setLength(length)
      file.fd.sync()
    }
  }

  fun moveIntoPlace(): Boolean {
    if (destination.exists()) destination.delete()
    return part.renameTo(destination)
  }

  fun deleteCheckpoint() {
    checkpoint.delete()
    checkpointTemp.delete()
  }

  fun deleteAll() {
    part.delete()
    deleteCheckpoint()
  }
}

/** Tracks the default network, so a resume waits for one instead of burning retries offline. */
private class NetworkWatcher(private val connectivity: ConnectivityManager?) {
  private val current = AtomicReference<Network?>()
  @Volatile private var registered = false

  private val callback = object : ConnectivityManager.NetworkCallback() {
    override fun onAvailable(network: Network) {
      current.set(network)
    }

    override fun onLost(network: Network) {
      current.compareAndSet(network, null)
    }
  }

  val isAvailable: Boolean
    get() = !registered || current.get() != null

  fun register() {
    val manager = connectivity ?: return
    try {
      current.set(manager.activeNetwork)
      manager.registerDefaultNetworkCallback(callback)
      registered = true
    } catch (e: RuntimeException) {
      Log.w("SegmentedDownload", "Network callback unavailable, not waiting for connectivity: ${e.message}")
    }
  }

  fun unregister() {
    if (!registered) return
    registered = false
    try {
      connectivity?.unregisterNetworkCallback(callback)
    } catch (e: RuntimeException) {
      Log.w("SegmentedDownload", "Unregistering network callback failed: ${e.message}")
    }
  }
}
