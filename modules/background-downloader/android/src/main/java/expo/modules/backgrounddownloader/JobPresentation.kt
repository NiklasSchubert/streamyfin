package expo.modules.backgrounddownloader

/**
 * The words of a download's notification, translated by the app and handed over with the
 * download (`metadata.notification`). The English here is only a fallback for a value missing.
 * Placeholders are `{name}`.
 */
internal data class NotificationTexts(
  /** What a tap on the notification opens. */
  val link: String? = null,
  val subtitles: String = "Fetching subtitles, {index} of {total}",
  val video: String = "{downloaded} of {size} · {speed}",
  val videoMeasuring: String = "{downloaded} of {size}",
  val videoUnknownSize: String = "{downloaded} · {speed}",
  val previews: String = "Fetching previews, {index} of {total}",
  val waitingForNetwork: String = "Waiting for a network…",
  val retrying: String = "Connection lost, trying again…",
  val serverPreparing: String = "The server is preparing the video…",
  val queuedAfter: String = "Queued after this: {queued}",
  val chipOffline: String = "Offline",
  val chipPreparing: String = "Server",
  val starting: String = "Starting…"
) {
  companion object {
    fun from(metadata: Map<String, Any?>?): NotificationTexts {
      val texts = metadata?.get("notification") as? Map<*, *> ?: return NotificationTexts()
      val fallback = NotificationTexts()
      fun text(key: String, default: String) = (texts[key] as? String)?.takeIf { it.isNotBlank() } ?: default
      return NotificationTexts(
        link = texts["link"] as? String,
        subtitles = text("subtitles", fallback.subtitles),
        video = text("video", fallback.video),
        videoMeasuring = text("videoMeasuring", fallback.videoMeasuring),
        videoUnknownSize = text("videoUnknownSize", fallback.videoUnknownSize),
        previews = text("previews", fallback.previews),
        waitingForNetwork = text("waitingForNetwork", fallback.waitingForNetwork),
        retrying = text("retrying", fallback.retrying),
        serverPreparing = text("serverPreparing", fallback.serverPreparing),
        queuedAfter = text("queuedAfter", fallback.queuedAfter),
        chipOffline = text("chipOffline", fallback.chipOffline),
        chipPreparing = text("chipPreparing", fallback.chipPreparing),
        starting = text("starting", fallback.starting)
      )
    }
  }
}

/** One state of a download's notification, ready to be posted. */
internal data class NotificationPresentation(
  val text: String,
  /** The status chip of a promoted notification; null while a countdown shows there instead. */
  val chip: String?,
  /** Lengths of the bar's parts: subtitles, video, previews, each only when the job has it. */
  val segments: List<Int>,
  /** Where the bar is filled to, on the scale of the segments together. */
  val progress: Int,
  val indeterminate: Boolean,
  /** The tracker shows a pause sign rather than the download arrow. */
  val paused: Boolean,
  /** Wall-clock time a countdown runs to: the next try after a lost connection. */
  val countdownUntilMs: Long?,
  /** The downloads waiting behind this one. */
  val subText: String?
)

/**
 * Maps a job's phase to its notification. Free of Android types so the JVM tests can pin it; the
 * sizes are written by the caller's [formatBytes], which follows the system's locale.
 */
internal object JobPresentation {
  /** The bar's whole length. */
  const val BAR_UNITS = 1000
  /** The status chip shows at most this many characters. */
  const val CHIP_MAX_CHARS = 7
  private const val UNITS_PER_SIDECAR = 2
  private const val MIN_SIDECAR_UNITS = 10
  private const val MAX_SIDECAR_UNITS = 100

  /**
   * The bar's parts, by what each roughly weighs: a subtitle or a trickplay sheet is a few dozen
   * kilobytes against a video of hundreds of megabytes, so the video takes nearly all of it and
   * the others stay just wide enough to be seen.
   */
  fun segments(plan: JobPlan): List<Int> {
    val subtitles = sidecarUnits(plan.subtitles)
    val previews = sidecarUnits(plan.sheets)
    val video = BAR_UNITS - subtitles - previews
    return listOf(subtitles, video, previews).filter { it > 0 }
  }

  private fun sidecarUnits(count: Int): Int =
    if (count <= 0) 0 else (count * UNITS_PER_SIDECAR).coerceIn(MIN_SIDECAR_UNITS, MAX_SIDECAR_UNITS)

  fun present(
    stage: JobStage,
    wait: JobWait?,
    plan: JobPlan,
    queued: Int,
    texts: NotificationTexts,
    formatBytes: (Long) -> String
  ): NotificationPresentation {
    val subtitles = sidecarUnits(plan.subtitles)
    val previews = sidecarUnits(plan.sheets)
    val video = BAR_UNITS - subtitles - previews
    val progress = when (stage) {
      is JobStage.Subtitles -> share(subtitles, stage.index - 1, stage.count)
      is JobStage.Video -> subtitles + ((stage.fraction ?: 0.0).coerceIn(0.0, 1.0) * video).toInt()
      is JobStage.Previews -> subtitles + video + share(previews, stage.index - 1, stage.count)
    }
    val videoWithoutFraction = stage is JobStage.Video && stage.fraction == null
    val text = when (wait) {
      JobWait.Network -> texts.waitingForNetwork
      is JobWait.Retrying -> texts.retrying
      JobWait.ServerPreparing -> texts.serverPreparing
      null -> stageText(stage, texts, formatBytes)
    }
    val chip = when (wait) {
      JobWait.Network -> texts.chipOffline
      is JobWait.Retrying -> null
      JobWait.ServerPreparing -> texts.chipPreparing
      null -> stageChip(stage)
    }
    return NotificationPresentation(
      text = text.ifBlank { texts.starting },
      chip = chip?.take(CHIP_MAX_CHARS),
      segments = segments(plan),
      progress = progress,
      indeterminate = wait == JobWait.ServerPreparing || (wait == null && videoWithoutFraction),
      paused = wait == JobWait.Network || wait is JobWait.Retrying,
      countdownUntilMs = (wait as? JobWait.Retrying)?.untilMs,
      subText = if (queued > 0) fill(texts.queuedAfter, "queued" to "$queued") else null
    )
  }

  private fun share(units: Int, done: Int, count: Int): Int =
    if (count <= 0) 0 else units * done.coerceIn(0, count) / count

  private fun stageText(stage: JobStage, texts: NotificationTexts, formatBytes: (Long) -> String): String =
    when (stage) {
      is JobStage.Subtitles -> fill(texts.subtitles, "index" to "${stage.index}", "total" to "${stage.count}")
      is JobStage.Previews -> fill(texts.previews, "index" to "${stage.index}", "total" to "${stage.count}")
      is JobStage.Video -> videoText(stage, texts, formatBytes)
    }

  private fun videoText(stage: JobStage.Video, texts: NotificationTexts, formatBytes: (Long) -> String): String {
    val downloaded = "downloaded" to formatBytes(stage.bytesDone)
    val speed = stage.bytesPerSecond?.let { "speed" to "${formatBytes(it)}/s" }
    val size = stage.bytesTotal?.takeIf { it > 0 }?.let { "size" to formatBytes(it) }
    return when {
      size != null && speed != null -> fill(texts.video, downloaded, size, speed)
      size != null -> fill(texts.videoMeasuring, downloaded, size)
      speed != null -> fill(texts.videoUnknownSize, downloaded, speed)
      else -> downloaded.second
    }
  }

  private fun stageChip(stage: JobStage): String = when (stage) {
    is JobStage.Subtitles -> "${stage.index}/${stage.count}"
    is JobStage.Previews -> "${stage.index}/${stage.count}"
    is JobStage.Video -> stage.fraction?.let { "${(it.coerceIn(0.0, 1.0) * 100).toInt()}%" } ?: "…"
  }

  private fun fill(template: String, vararg values: Pair<String, String>): String =
    values.fold(template) { text, (name, value) -> text.replace("{$name}", value) }
}
