package expo.modules.backgrounddownloader

import android.net.ConnectivityManager
import android.util.Log
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

/**
 * Downloads an original file into `<destination>.part` and moves it into place once complete. A
 * dropped connection or an app kill leaves the partial file, which the next try continues with a
 * range request; the file goes only on a cancel or a final failure.
 *
 * @param connectivity read when a download starts, so it may need a context that comes later
 */
class OkHttpDownloadManager(private val connectivity: () -> ConnectivityManager?) {
  private val TAG = "OkHttpDownloadManager"

  internal val client = OkHttpClient.Builder()
    .connectTimeout(30, TimeUnit.SECONDS)
    .readTimeout(60, TimeUnit.SECONDS)
    .callTimeout(0, TimeUnit.SECONDS) // No timeout for long transcodes
    .build()

  // Mutated from the JS thread (start/cancel) and the download threads (their end).
  private val activeDownloads = ConcurrentHashMap<Int, DirectDownload>()

  internal fun startDownload(
    taskId: Int,
    url: String,
    destinationPath: String,
    headers: Map<String, String>? = null,
    waits: TransferWaits = TransferWaits.NONE,
    onProgress: (bytesWritten: Long, totalBytes: Long) -> Unit,
    onComplete: (filePath: String) -> Unit,
    onError: (error: String) -> Unit
  ) {
    Log.d(TAG, "Starting download: taskId=$taskId, url=${redactCredentials(url)}")
    val download = DirectDownload(
      taskId,
      url,
      DirectDownloadFiles(destinationPath),
      headers.orEmpty(),
      waits,
      onProgress,
      onComplete,
      onError
    )
    activeDownloads[taskId] = download
    Thread(download, "DirectDownload-$taskId").start()
  }

  fun cancelDownload(taskId: Int) {
    Log.d(TAG, "Cancelling download: taskId=$taskId")
    activeDownloads.remove(taskId)?.stop(discard = true)
  }

  fun cancelAllDownloads() {
    Log.d(TAG, "Cancelling all downloads")
    activeDownloads.values.forEach { it.stop(discard = true) }
    activeDownloads.clear()
  }

  /** Stops every download and keeps its partial file, so it can be continued later. */
  fun shutdown() {
    activeDownloads.values.forEach { it.stop(discard = false) }
    activeDownloads.clear()
  }

  private class Stopped : Exception()

  private class Failure(message: String) : Exception(message)

  private sealed class Attempt {
    object Complete : Attempt()
    class Failed(val message: String) : Attempt()
    class Terminal(val message: String) : Attempt()
  }

  private sealed class Outcome {
    object Completed : Outcome()
    object Stopped : Outcome()
    class Failed(val message: String) : Outcome()
  }

  private inner class DirectDownload(
    private val taskId: Int,
    private val url: String,
    private val files: DirectDownloadFiles,
    private val headers: Map<String, String>,
    private val waits: TransferWaits,
    private val onProgress: (bytesWritten: Long, totalBytes: Long) -> Unit,
    private val onComplete: (filePath: String) -> Unit,
    private val onError: (error: String) -> Unit
  ) : Runnable {
    private val lifecycle = JobLifecycle()
    private val network = NetworkWatcher(connectivity())
    @Volatile private var currentCall: Call? = null

    fun stop(discard: Boolean) {
      if (!lifecycle.requestStop(discard)) return
      currentCall?.cancel()
    }

    override fun run() {
      network.register()
      try {
        report(execute())
      } finally {
        network.unregister()
        activeDownloads.remove(taskId, this)
      }
    }

    private fun execute(): Outcome =
      try {
        download()
        Outcome.Completed
      } catch (e: Stopped) {
        Outcome.Stopped
      } catch (e: Exception) {
        val message = redactCredentials((e as? Failure)?.message ?: "Download failed: $e")
        Log.e(TAG, "Download failed: taskId=$taskId, $message")
        Outcome.Failed(message)
      }

    /** A completed file is already in place; the module deletes it when its task was cancelled. */
    private fun report(outcome: Outcome) {
      val discard = lifecycle.end()
      when (outcome) {
        is Outcome.Completed -> onComplete(files.destination.path)
        is Outcome.Stopped -> if (discard) files.deletePart()
        is Outcome.Failed -> {
          files.deletePart()
          if (!discard) onError(outcome.message)
        }
      }
    }

    private fun download() {
      files.destination.parentFile?.mkdirs()
      var failures = 0
      while (true) {
        ensureRunning()
        val lengthBefore = files.partLength()
        when (val attempt = attempt()) {
          is Attempt.Complete -> return
          is Attempt.Terminal -> throw Failure(attempt.message)
          is Attempt.Failed -> {
            val progressed = files.partLength() > lengthBefore
            failures = if (progressed) 1 else failures + 1
            if (failures >= DirectDownloadLogic.MAX_FAILURES_WITHOUT_PROGRESS) throw Failure(attempt.message)
            Log.w(TAG, "Download interrupted, continuing: taskId=$taskId, ${redactCredentials(attempt.message)}")
            val delayMs = SegmentedDownloadLogic.retryDelayMs(failures)
            waits.retrying(delayMs)
            sleepUnlessStopped(delayMs)
            awaitNetwork()
          }
        }
      }
    }

    private fun attempt(): Attempt {
      val partLength = files.partLength()
      val builder = Request.Builder().url(url)
      headers.forEach { (name, value) -> builder.header(name, value) }
      DirectDownloadLogic.rangeHeaders(partLength, files.loadValidator())
        .forEach { (name, value) -> builder.header(name, value) }
      val call = client.newCall(builder.build())
      currentCall = call
      if (lifecycle.stopRequested) call.cancel()
      return try {
        call.execute().use { response -> answer(response, partLength) }
      } catch (e: IOException) {
        ensureRunning()
        Attempt.Failed(e.message ?: e.toString())
      } finally {
        currentCall = null
      }
    }

    private fun answer(response: Response, partLength: Long): Attempt {
      val answer = DirectDownloadLogic.answer(
        response.code,
        partLength,
        response.header("Content-Range"),
        response.body?.contentLength() ?: -1
      )
      return when (answer) {
        is RangeAnswer.Append -> receive(response, partLength, answer.totalBytes)
        is RangeAnswer.WholeFile -> {
          files.saveValidator(DirectDownloadLogic.validatorOf(response.header("ETag"), response.header("Last-Modified")))
          receive(response, 0, answer.totalBytes)
        }
        is RangeAnswer.DropPartial -> {
          files.deletePart()
          Attempt.Failed("Server could not continue the partial file (HTTP ${response.code})")
        }
        is RangeAnswer.Retry -> Attempt.Failed("HTTP error: ${response.code}")
        is RangeAnswer.Fail -> Attempt.Terminal(answer.message)
      }
    }

    /** Writes the body after the first `offset` bytes of the partial file. */
    private fun receive(response: Response, offset: Long, totalBytes: Long?): Attempt {
      val input = response.body?.byteStream() ?: return Attempt.Failed("Response without body")
      val total = totalBytes ?: -1L
      var written = offset
      var lastProgressUpdate = 0L
      FileOutputStream(files.part, offset > 0).use { output ->
        val buffer = ByteArray(BUFFER_BYTES)
        var read = input.read(buffer)
        while (read >= 0) {
          ensureRunning()
          output.write(buffer, 0, read)
          written += read
          val now = System.currentTimeMillis()
          if (now - lastProgressUpdate >= PROGRESS_INTERVAL_MS) {
            onProgress(written, total)
            lastProgressUpdate = now
          }
          read = input.read(buffer)
        }
      }
      onProgress(written, total)

      if (totalBytes != null && written != totalBytes) {
        return Attempt.Failed("Body ended at $written of $totalBytes bytes")
      }
      // The loop only sees a cancel after a read that returned data. A cancel that lands once the
      // last bytes are in must not move the file into place either: that would replace whatever a
      // finished download already has at the destination.
      ensureRunning()
      if (!files.moveIntoPlace()) throw Failure("Failed to move completed file into place")
      Log.d(TAG, "Download completed: taskId=$taskId, bytes=$written")
      return Attempt.Complete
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
      if (!network.isAvailable) waits.waitingForNetwork()
      while (!network.isAvailable) {
        ensureRunning()
        Thread.sleep(POLL_INTERVAL_MS)
      }
      ensureRunning()
      waits.resumed()
    }
  }

  private companion object {
    const val BUFFER_BYTES = 8192
    const val PROGRESS_INTERVAL_MS = 500L
    const val POLL_INTERVAL_MS = 500L
  }
}

/**
 * The partial file of an original-file download and the validator of the server's file it holds
 * the start of, kept beside it so a relaunched app can still ask for the rest.
 */
internal class DirectDownloadFiles(destinationPath: String) {
  val destination = File(destinationPath)
  val part = File("$destinationPath.part")
  private val validator = File("$destinationPath.part.validator")
  private val validatorTemp = File("$destinationPath.part.validator.tmp")

  fun partLength(): Long = if (part.exists()) part.length() else 0

  fun loadValidator(): String? =
    validator.takeIf { it.exists() }?.readText()?.takeIf { it.isNotBlank() }

  /** Without a validator the partial file cannot be continued; a null one removes the old. */
  fun saveValidator(value: String?) {
    if (value == null) {
      validator.delete()
      return
    }
    validatorTemp.writeText(value)
    if (!validatorTemp.renameTo(validator)) throw IOException("Failed to move the validator into place")
  }

  fun deletePart() {
    part.delete()
    validator.delete()
    validatorTemp.delete()
  }

  fun moveIntoPlace(): Boolean {
    if (destination.exists()) destination.delete()
    if (!part.renameTo(destination)) return false
    validator.delete()
    return true
  }
}
