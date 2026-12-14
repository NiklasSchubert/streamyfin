package expo.modules.backgrounddownloader

import android.net.ConnectivityManager
import android.util.Log
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileOutputStream
import java.io.IOException

/**
 * Fetches a download's sidecars on the calling thread, one at a time, the decisions in
 * [SidecarLogic]. Each one is written to `<destination>.part` and moved into place once
 * complete; one already in place, left by an earlier run of the same download, is kept.
 */
internal class SidecarJob(
  private val client: OkHttpClient,
  private val connectivity: ConnectivityManager?,
  private val retryDelayMs: (consecutiveFailures: Int) -> Long = SegmentedDownloadLogic::retryDelayMs
) {
  private val lifecycle = JobLifecycle()
  @Volatile private var currentCall: Call? = null

  fun stop() {
    if (!lifecycle.requestStop(discard = true)) return
    currentCall?.cancel()
  }

  /** @param onSidecar told the index of each sidecar as its turn comes */
  fun download(
    sidecars: List<Sidecar>,
    waits: TransferWaits = TransferWaits.NONE,
    onSidecar: (index: Int) -> Unit = {}
  ): SidecarRun {
    if (sidecars.isEmpty()) return SidecarRun.Done
    val network = NetworkWatcher(connectivity)
    network.register()
    try {
      var serverGaveUp = false
      for ((index, sidecar) in sidecars.withIndex()) {
        onSidecar(index)
        val retries = SidecarRetries(sidecar.required, serverGaveUp, retryDelayMs)
        val failure = fetch(sidecar, retries, network, waits) ?: continue
        SidecarLogic.givenUp(sidecar, failure)?.let { return it }
        Log.w(TAG, "Left out $sidecar: ${redactCredentials(failure)}")
        serverGaveUp = serverGaveUp || retries.gaveUpOnServerErrors
      }
      return SidecarRun.Done
    } catch (e: Stopped) {
      return SidecarRun.Stopped
    } finally {
      network.unregister()
      lifecycle.end()
    }
  }

  /** @return why the sidecar was given up, null once it is in place */
  private fun fetch(sidecar: Sidecar, retries: SidecarRetries, network: NetworkWatcher, waits: TransferWaits): String? {
    val destination = File(sidecar.destinationPath)
    if (destination.exists()) return null
    val part = File("${sidecar.destinationPath}$PART_SUFFIX")
    destination.parentFile?.mkdirs()
    try {
      while (true) {
        ensureRunning()
        val (decision, reason) = when (val attempt = attempt(sidecar, part)) {
          is Attempt.Saved -> {
            ensureRunning()
            return if (part.renameTo(destination)) null else "Failed to move $sidecar into place"
          }
          is Attempt.Refused -> return attempt.message
          is Attempt.ServerError -> retries.afterServerError() to "HTTP error: ${attempt.code}"
          is Attempt.ConnectionLost -> retries.afterConnectionLoss(attempt.progressed) to attempt.message
        }
        when (decision) {
          is SidecarRetry.GiveUp -> return reason
          is SidecarRetry.After -> {
            Log.w(TAG, "$sidecar interrupted, trying again: ${redactCredentials(reason)}")
            waits.retrying(decision.delayMs)
            sleepUnlessStopped(decision.delayMs)
            awaitNetwork(network, waits)
          }
        }
      }
    } finally {
      part.delete()
    }
  }

  private fun attempt(sidecar: Sidecar, part: File): Attempt {
    val builder = Request.Builder().url(sidecar.url)
    sidecar.headers.forEach { (name, value) -> builder.header(name, value) }
    val call = client.newCall(builder.build())
    currentCall = call
    if (lifecycle.stopRequested) call.cancel()
    var received = 0L
    return try {
      call.execute().use { response ->
        when (val answer = SidecarLogic.answer(response.code)) {
          is SidecarAnswer.Fail -> Attempt.Refused(answer.message)
          is SidecarAnswer.Retry -> Attempt.ServerError(response.code)
          is SidecarAnswer.Save -> {
            val body = response.body ?: return Attempt.ConnectionLost("Response without body", false)
            FileOutputStream(part).use { output ->
              body.byteStream().use { input ->
                val buffer = ByteArray(BUFFER_BYTES)
                var read = input.read(buffer)
                while (read >= 0) {
                  ensureRunning()
                  output.write(buffer, 0, read)
                  received += read
                  read = input.read(buffer)
                }
              }
            }
            val expected = body.contentLength()
            if (expected >= 0 && received != expected) {
              Attempt.ConnectionLost("Body ended at $received of $expected bytes", received > 0)
            } else {
              Attempt.Saved
            }
          }
        }
      }
    } catch (e: IOException) {
      ensureRunning()
      Attempt.ConnectionLost(e.message ?: e.toString(), received > 0)
    } finally {
      currentCall = null
    }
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

  private fun awaitNetwork(network: NetworkWatcher, waits: TransferWaits) {
    if (!network.isAvailable) waits.waitingForNetwork()
    while (!network.isAvailable) {
      ensureRunning()
      Thread.sleep(POLL_INTERVAL_MS)
    }
    ensureRunning()
    waits.resumed()
  }

  private class Stopped : Exception()

  private sealed class Attempt {
    object Saved : Attempt()
    class Refused(val message: String) : Attempt()
    class ServerError(val code: Int) : Attempt()
    class ConnectionLost(val message: String, val progressed: Boolean) : Attempt()
  }

  private companion object {
    const val TAG = "SidecarJob"
    const val PART_SUFFIX = ".part"
    const val BUFFER_BYTES = 8192
    const val POLL_INTERVAL_MS = 500L
  }
}
