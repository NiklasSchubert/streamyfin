package expo.modules.backgrounddownloader

internal enum class SidecarKind(val id: String) {
  SUBTITLE("subtitle"),
  TRICKPLAY("trickplay");

  companion object {
    fun of(id: String): SidecarKind =
      values().firstOrNull { it.id == id } ?: throw IllegalArgumentException("Unknown sidecar kind: $id")
  }
}

/** A file a download writes next to its video. Its headers can hold the session token. */
internal class Sidecar(
  val url: String,
  val destinationPath: String,
  val kind: SidecarKind,
  val required: Boolean,
  val headers: Map<String, String> = emptyMap()
) {
  override fun toString(): String = "${kind.id} ${destinationPath.substringAfterLast('/')}"
}

internal sealed class SidecarAnswer {
  object Save : SidecarAnswer()
  object Retry : SidecarAnswer()
  data class Fail(val message: String) : SidecarAnswer()
}

internal sealed class SidecarRetry {
  data class After(val delayMs: Long) : SidecarRetry()
  object GiveUp : SidecarRetry()
}

/** How a job's sidecars went, from the job's point of view. */
internal sealed class SidecarRun {
  object Done : SidecarRun()
  object Stopped : SidecarRun()
  /** A required sidecar did not arrive: the job ends with [code], and its video is never fetched. */
  data class Failed(val code: String, val message: String) : SidecarRun()
}

/**
 * The decisions of a download's sidecars (subtitles, trickplay sheets), free of I/O and Android
 * types so the JVM tests can pin them. They run as part of the download's native job, under its
 * foreground service, with the same patience as its video.
 */
internal object SidecarLogic {
  /** The code of a job's error when the subtitle the user picked could not be fetched. */
  const val REQUIRED_SUBTITLE_UNAVAILABLE = "required_subtitle_unavailable"

  /**
   * Subtitles come before the video, the picked one first: a download without it is not worth
   * its video. One at a time, as concurrent first requests make Jellyfin's subtitle extraction
   * race with itself and serve corrupted files.
   */
  fun beforeVideo(sidecars: List<Sidecar>): List<Sidecar> {
    val subtitles = sidecars.filter { it.kind == SidecarKind.SUBTITLE }
    return subtitles.filter { it.required } + subtitles.filterNot { it.required }
  }

  /** Trickplay sheets are optional, so they wait for the video instead of delaying it. */
  fun afterVideo(sidecars: List<Sidecar>): List<Sidecar> =
    sidecars.filter { it.kind == SidecarKind.TRICKPLAY }

  /** The same rule as the video's: the server's own refusal is final, its failure is not. */
  fun answer(code: Int): SidecarAnswer = when {
    code in 200..299 -> SidecarAnswer.Save
    code >= 500 -> SidecarAnswer.Retry
    else -> SidecarAnswer.Fail("Server refused the file (HTTP $code)")
  }

  /** @return the job's failure when [sidecar] was required, null when the job goes on without it */
  fun givenUp(sidecar: Sidecar, message: String): SidecarRun.Failed? =
    if (sidecar.required) SidecarRun.Failed(REQUIRED_SUBTITLE_UNAVAILABLE, message) else null
}

/**
 * One sidecar's tries: the video's budget of failures in a row without progress, with its
 * backoff. Once an optional sidecar of the job was given up on server errors, the server is not
 * extracting what it is asked for, and every later optional one gets a single try at the server:
 * minutes of waiting for each would hold back the video. Lost connections keep the full budget.
 */
internal class SidecarRetries(
  private val required: Boolean,
  private val serverGaveUpEarlier: Boolean,
  private val delayMs: (consecutiveFailures: Int) -> Long = SegmentedDownloadLogic::retryDelayMs
) {
  private var failures = 0

  var gaveUpOnServerErrors = false
    private set

  fun afterConnectionLoss(progressed: Boolean): SidecarRetry {
    failures = if (progressed) 1 else failures + 1
    return next()
  }

  fun afterServerError(): SidecarRetry {
    failures++
    val next = if (!required && serverGaveUpEarlier) SidecarRetry.GiveUp else next()
    gaveUpOnServerErrors = next == SidecarRetry.GiveUp
    return next
  }

  private fun next(): SidecarRetry =
    if (failures >= DirectDownloadLogic.MAX_FAILURES_WITHOUT_PROGRESS) SidecarRetry.GiveUp
    else SidecarRetry.After(delayMs(failures))
}
