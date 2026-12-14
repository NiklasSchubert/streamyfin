package expo.modules.backgrounddownloader

/** Where a download job is in its run: what it fetches now. */
internal sealed class JobStage {
  /** @param index the 1-based subtitle being fetched */
  data class Subtitles(val index: Int, val count: Int) : JobStage()

  /**
   * @param fraction how much of the video is in, when known: of its size for an original file, of
   * its runtime for a segmented transcode
   */
  data class Video(
    val bytesDone: Long = 0,
    val bytesTotal: Long? = null,
    val fraction: Double? = null,
    val bytesPerSecond: Long? = null
  ) : JobStage()

  /** @param index the 1-based trickplay sheet being fetched */
  data class Previews(val index: Int, val count: Int) : JobStage()
}

/** Why a job is not moving right now, whatever its stage. */
internal sealed class JobWait {
  object Network : JobWait()

  /** @param untilMs wall-clock time of the next try */
  data class Retrying(val untilMs: Long) : JobWait()

  /** A transcode before its first segment: the server's encoder is still starting. */
  object ServerPreparing : JobWait()
}

/** How many sidecars a job fetches on either side of its video, for the share each gets of the bar. */
internal data class JobPlan(val subtitles: Int, val sheets: Int)

/** What the app and the notification are told about the job. Bytes and speed are left out. */
internal data class JobPhaseEvent(val stage: String, val index: Int?, val count: Int?, val wait: String?)

/**
 * Follows a running job through its phases, from the calls its transfers make. Free of Android
 * types so the JVM tests can pin it. Not thread-safe: the module calls it under its lock.
 */
internal class JobPhaseTracker(
  val plan: JobPlan,
  private val clock: () -> Long = System::currentTimeMillis
) {
  private val speed = SpeedWindow()
  /** A transcode waits on its server until it has committed more than this. */
  private var serverPreparingUntilAbove: Long? = null

  var stage: JobStage = if (plan.subtitles > 0) JobStage.Subtitles(1, plan.subtitles) else JobStage.Video()
    private set
  var wait: JobWait? = null
    private set

  fun subtitleStarted(index: Int) {
    stage = JobStage.Subtitles(index + 1, plan.subtitles)
    wait = null
  }

  fun videoStarted(segmented: Boolean) {
    stage = JobStage.Video()
    serverPreparingUntilAbove = if (segmented) 0 else null
    wait = if (segmented) JobWait.ServerPreparing else null
  }

  /** A transcode resumed from its checkpoint, which already holds this much. */
  fun videoRestored(bytesCommitted: Long) {
    if (serverPreparingUntilAbove != null) serverPreparingUntilAbove = bytesCommitted
  }

  fun videoProgress(bytesDone: Long, bytesTotal: Long?, fraction: Double?) {
    val isServerPreparing = serverPreparingUntilAbove?.let { bytesDone <= it } ?: false
    if (!isServerPreparing) {
      serverPreparingUntilAbove = null
      wait = null
      speed.add(clock(), bytesDone)
    }
    stage = JobStage.Video(bytesDone, bytesTotal, fraction, speed.bytesPerSecond())
  }

  fun previewStarted(index: Int) {
    stage = JobStage.Previews(index + 1, plan.sheets)
    wait = null
  }

  fun retrying(delayMs: Long) {
    wait = JobWait.Retrying(clock() + delayMs)
  }

  fun waitingForNetwork() {
    wait = JobWait.Network
  }

  /** The transfer goes on after a wait. A transcode still waiting on its server keeps saying so. */
  fun resumed() {
    wait = if (serverPreparingUntilAbove != null) JobWait.ServerPreparing else null
  }

  fun event(): JobPhaseEvent {
    val waitId = when (wait) {
      JobWait.Network -> "network"
      is JobWait.Retrying -> "retrying"
      JobWait.ServerPreparing -> "server_preparing"
      null -> null
    }
    return when (val current = stage) {
      is JobStage.Subtitles -> JobPhaseEvent("subtitles", current.index, current.count, waitId)
      is JobStage.Video -> JobPhaseEvent("video", null, null, waitId)
      is JobStage.Previews -> JobPhaseEvent("previews", current.index, current.count, waitId)
    }
  }
}

/**
 * A transfer's speed over the last few seconds. Progress comes in bursts, so a single interval
 * reads a lull as a collapse; nothing is said before the window spans a couple of seconds.
 */
internal class SpeedWindow(
  private val windowMs: Long = WINDOW_MS,
  private val minSpanMs: Long = MIN_SPAN_MS
) {
  private val samples = ArrayDeque<Pair<Long, Long>>()

  fun add(timeMs: Long, bytes: Long) {
    // Fewer bytes than before is a transfer that started over: its old samples say nothing.
    if (samples.isNotEmpty() && bytes < samples.last().second) samples.clear()
    samples.addLast(timeMs to bytes)
    while (samples.size > 2 && timeMs - samples[1].first >= windowMs) samples.removeFirst()
  }

  fun bytesPerSecond(): Long? {
    val first = samples.firstOrNull() ?: return null
    val last = samples.last()
    val spanMs = last.first - first.first
    if (spanMs < minSpanMs) return null
    return (last.second - first.second) * 1000 / spanMs
  }

  private companion object {
    const val WINDOW_MS = 10_000L
    const val MIN_SPAN_MS = 2_000L
  }
}
