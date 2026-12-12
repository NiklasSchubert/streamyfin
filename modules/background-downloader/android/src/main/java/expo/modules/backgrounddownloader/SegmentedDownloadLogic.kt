package expo.modules.backgrounddownloader

import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.abs
import kotlin.math.roundToLong

internal enum class SegmentMode(val id: String) {
  TRANSCODE("transcode"),
  COPY("copy");

  companion object {
    fun fromId(id: String): SegmentMode =
      values().firstOrNull { it.id == id } ?: throw IllegalArgumentException("Unknown mode: $id")
  }
}

/** The file as it stood after one appended segment, kept so a resume can step back to it. */
internal data class CommittedSegment(
  val nextIndex: Int,
  val bytesCommitted: Long,
  val lastVideoPts90k: Long,
  val frameDur90k: Long,
  val lastCcByPid: Map<Int, Int>
)

internal data class SegmentedCheckpoint(
  val segmentUrlTemplate: String,
  val deviceId: String,
  val itemRuntimeTicks: Long,
  val mode: SegmentMode,
  /** Set once a restarted run has shown which mode the server really uses, or after a switch. */
  val modeConfirmed: Boolean,
  val nextIndex: Int,
  val bytesCommitted: Long,
  val refOffset90k: Long?,
  val runShift90k: Long,
  val resumeShift90k: Long?,
  /** Data end after shift; null until segment 0 is committed. */
  val lastVideoPts90k: Long?,
  val frameDur90k: Long,
  val lastCcByPid: Map<Int, Int>,
  val sessionId: String,
  val sessionsToStop: List<String>,
  val recentCheckpoints: List<CommittedSegment>,
  val rejectsAtPosition: Int,
  /** Data end the rejects were counted at, before any rollback. */
  val rejectDataEnd90k: Long?,
  /** The next segment is the first of a run this client started. */
  val awaitingRunStart: Boolean,
  /** In copy mode, ask with the transcode formula once after a run started on the wrong keyframe. */
  val plainFormulaNext: Boolean,
  /**
   * The session was kept over a lost connection: the next segment either continues the run as it
   * was, or is the first of one the server started anew for the session.
   */
  val reconnected: Boolean = false
)

internal data class SegmentRequest(
  val index: Int,
  val runtimeTicks: Long,
  val usedPlainFormula: Boolean
)

internal sealed class SegmentVerdict {
  data class Accept(val shift90k: Long) : SegmentVerdict()
  object Complete : SegmentVerdict()
  data class SwitchMode(val mode: SegmentMode, val reason: String) : SegmentVerdict()
  data class Reject(val reason: String) : SegmentVerdict()
}

/**
 * Why a download resumes. RECONNECT keeps the session, so the server's run goes on without a
 * join; every other cause starts a new run.
 */
internal enum class ResumeCause { RECONNECT, CONNECTION, REJECTED, MODE_SWITCH, RELAUNCH }

internal sealed class ResumeOutcome {
  data class Continue(val checkpoint: SegmentedCheckpoint) : ResumeOutcome()
  data class Fail(val message: String) : ResumeOutcome()
}

/**
 * Every decision of the segmented download (plan sections 5 and 6), free of I/O and Android
 * types so the JVM tests can pin it.
 */
internal object SegmentedDownloadLogic {
  const val PTS_PER_SECOND = 90_000L
  const val TICKS_PER_SECOND = 10_000_000L

  const val MAX_RUN_SHIFT_90K = 22_500L
  const val END_CHECK_RUNTIME_WINDOW_90K = 10 * PTS_PER_SECOND
  /** Jellyfin clamps a restart to runtime − 5 s; the extra half second keeps clear of it. */
  const val RESTART_CLAMP_MARGIN_90K = 495_000L
  const val MAX_REJECTS_AT_POSITION = 3
  const val MAX_SERVER_ERRORS_AT_POSITION = 10
  /**
   * Lost connections in a row that ask the same session again before a new run is started. Each
   * new run is a join, with its few frames of doubled or missing audio, and costs a new encode.
   */
  const val MAX_SAME_SESSION_RECONNECTS = 3
  const val RECENT_CHECKPOINT_COUNT = 8

  const val TRANSCODE_RESTART_FRAME_FRACTION = 0.75
  /** Jellyfin adds this to the seek time of a stream copy (GetFastSeekCommandLineParameter). */
  const val COPY_SEEK_PADDING_TICKS = 5_000_000L
  /** Below about 1.3 s ffmpeg's B-frame back-off lands the seek on the previous keyframe. */
  const val COPY_SEEK_PAST_KEYFRAME_TICKS = 1_450_000L
  const val COPY_MODE_MIN_SEGMENT_SECONDS = 4.5
  const val LATE_AUDIO_90K = 27_000L
  /** What the copy formula's early request shifts a run that is really transcoded by: 0.355 s. */
  const val COPY_FORMULA_ON_TRANSCODE_SHIFT_90K =
    (COPY_SEEK_PADDING_TICKS - COPY_SEEK_PAST_KEYFRAME_TICKS) * 9 / 1000
  const val COPY_FORMULA_ON_TRANSCODE_TOLERANCE_90K = 9_000L
  const val RESTARTED_RUN_PTS_OFFSET_90K = 900_000L

  /**
   * Segments in flight at once, the head included. Jellyfin restarts the encode for a request
   * more than 24 s of media ahead of it, taking it for a seek: 4 transcode segments of 3 s ask at
   * most 9 s ahead, 2 stream-copy segments of 6 s or more one segment ahead.
   */
  const val PREFETCH_SEGMENTS_TRANSCODE = 4
  const val PREFETCH_SEGMENTS_COPY = 2
  /** Bodies of segments ahead are held in memory until their turn; a high-bitrate source gets fewer. */
  const val PREFETCH_MAX_BYTES = 32L * 1024 * 1024

  private const val RETRY_DELAY_BASE_MS = 1_000L
  private const val RETRY_DELAY_MAX_MS = 60_000L
  private const val RETRY_DELAY_MAX_DOUBLINGS = 6

  fun initial(
    segmentUrlTemplate: String,
    deviceId: String,
    itemRuntimeTicks: Long,
    mode: SegmentMode,
    sessionId: String
  ) = SegmentedCheckpoint(
    segmentUrlTemplate = segmentUrlTemplate,
    deviceId = deviceId,
    itemRuntimeTicks = itemRuntimeTicks,
    mode = mode,
    modeConfirmed = false,
    nextIndex = 0,
    bytesCommitted = 0,
    refOffset90k = null,
    runShift90k = 0,
    resumeShift90k = null,
    lastVideoPts90k = null,
    frameDur90k = 0,
    lastCcByPid = emptyMap(),
    sessionId = sessionId,
    sessionsToStop = emptyList(),
    recentCheckpoints = emptyList(),
    rejectsAtPosition = 0,
    rejectDataEnd90k = null,
    awaitingRunStart = false,
    plainFormulaNext = false
  )

  fun detectMode(firstSegmentSeconds: Double): SegmentMode =
    if (firstSegmentSeconds >= COPY_MODE_MIN_SEGMENT_SECONDS) SegmentMode.COPY else SegmentMode.TRANSCODE

  fun ticksFromPts(pts90k: Double): Long = (pts90k * 1000.0 / 9.0).roundToLong()

  fun ptsFromTicks(ticks: Long): Long = ticks * 9 / 1000

  /** Signed distance a − b on the 33-bit PTS clock. */
  fun ptsDelta(a: Long, b: Long): Long {
    val forward = Math.floorMod(a - b, MpegTs.PTS_WRAP)
    return if (forward > MpegTs.PTS_WRAP / 2) forward - MpegTs.PTS_WRAP else forward
  }

  fun wrapPts(pts: Long): Long = Math.floorMod(pts, MpegTs.PTS_WRAP)

  fun transcodeRestartTicks(lastVideoPts90k: Long, refOffset90k: Long, frameDur90k: Long): Long {
    val restartAt90k = ptsDelta(lastVideoPts90k, refOffset90k) + TRANSCODE_RESTART_FRAME_FRACTION * frameDur90k
    return ticksFromPts(restartAt90k)
  }

  fun copyRestartTicks(lastVideoPts90k: Long, refOffset90k: Long, frameDur90k: Long): Long {
    val nextKeyframeTicks = ticksFromPts(ptsDelta(lastVideoPts90k + frameDur90k, refOffset90k).toDouble())
    val early = nextKeyframeTicks - COPY_SEEK_PADDING_TICKS + COPY_SEEK_PAST_KEYFRAME_TICKS
    return maxOf(0L, early)
  }

  fun nextRequest(cp: SegmentedCheckpoint): SegmentRequest {
    val last = cp.lastVideoPts90k
    val ref = cp.refOffset90k
    if (last == null || ref == null) return SegmentRequest(cp.nextIndex, 0, usedPlainFormula = false)
    val usesCopyFormula = cp.mode == SegmentMode.COPY && !cp.plainFormulaNext
    val ticks = if (usesCopyFormula) {
      copyRestartTicks(last, ref, cp.frameDur90k)
    } else {
      transcodeRestartTicks(last, ref, cp.frameDur90k)
    }
    val usedPlainFormula = cp.mode == SegmentMode.COPY && cp.plainFormulaNext
    return SegmentRequest(cp.nextIndex, ticks, usedPlainFormula)
  }

  fun evaluate(cp: SegmentedCheckpoint, timing: SegmentTiming, request: SegmentRequest): SegmentVerdict {
    val last = cp.lastVideoPts90k ?: return SegmentVerdict.Accept(0)
    val expectedFirst = last + cp.frameDur90k
    if (!cp.awaitingRunStart || continuesKeptRun(cp, timing)) {
      val gap = ptsDelta(timing.firstVideoPts90k + cp.runShift90k, expectedFirst)
      if (isWithinHalfFrame(gap, cp.frameDur90k)) return SegmentVerdict.Accept(cp.runShift90k)
      return rejectUnlessEnded(cp, timing, "segment starts ${gap} (90 kHz) off the data end")
    }

    val shift = ptsDelta(expectedFirst, timing.firstVideoPts90k)
    modeSwitch(cp, timing, shift, request)?.let { return it }

    val shiftInBounds = abs(shift) <= MAX_RUN_SHIFT_90K
    val resumeShift = cp.resumeShift90k
    val matchesFirstResume = resumeShift == null || isWithinHalfFrame(shift - resumeShift, cp.frameDur90k)
    if (shiftInBounds && matchesFirstResume) return SegmentVerdict.Accept(shift)

    val reason = if (shiftInBounds) {
      "restarted run shift $shift differs from the first resume's $resumeShift (90 kHz)"
    } else {
      "restarted run shift $shift exceeds $MAX_RUN_SHIFT_90K (90 kHz)"
    }
    return rejectUnlessEnded(cp, timing, reason)
  }

  private fun modeSwitch(
    cp: SegmentedCheckpoint,
    timing: SegmentTiming,
    shift: Long,
    request: SegmentRequest
  ): SegmentVerdict? {
    if (cp.modeConfirmed) return null
    val firstAudio = timing.firstAudioPts90k
    val audioLate = firstAudio != null && ptsDelta(firstAudio, timing.firstVideoPts90k) > LATE_AUDIO_90K
    if (cp.mode == SegmentMode.TRANSCODE && audioLate) {
      return SegmentVerdict.SwitchMode(SegmentMode.COPY, "audio starts late, the video is stream-copied")
    }
    val usedCopyFormula = cp.mode == SegmentMode.COPY && !request.usedPlainFormula
    val shiftedLikeTranscode =
      abs(shift - COPY_FORMULA_ON_TRANSCODE_SHIFT_90K) <= COPY_FORMULA_ON_TRANSCODE_TOLERANCE_90K
    if (usedCopyFormula && shiftedLikeTranscode) {
      return SegmentVerdict.SwitchMode(SegmentMode.TRANSCODE, "run started where the early request asked, it is transcoded")
    }
    return null
  }

  /**
   * After a reconnect, a segment that follows the data end at the current shift is the run going
   * on: the server kept the session's encode, and its segments are joined like any others.
   */
  private fun continuesKeptRun(cp: SegmentedCheckpoint, timing: SegmentTiming): Boolean {
    val last = cp.lastVideoPts90k ?: return false
    if (!cp.reconnected) return false
    val gap = ptsDelta(timing.firstVideoPts90k + cp.runShift90k, last + cp.frameDur90k)
    return isWithinHalfFrame(gap, cp.frameDur90k)
  }

  /** The segment is the first of a run started after the data end, not the kept run going on. */
  fun startsRestartedRun(cp: SegmentedCheckpoint, timing: SegmentTiming): Boolean =
    cp.awaitingRunStart && cp.lastVideoPts90k != null && !continuesKeptRun(cp, timing)

  private fun rejectUnlessEnded(cp: SegmentedCheckpoint, timing: SegmentTiming, reason: String): SegmentVerdict =
    if (isEndOfStream(cp, timing)) SegmentVerdict.Complete else SegmentVerdict.Reject(reason)

  /**
   * Without the runtime condition, a restart that landed on an earlier keyframe would look like
   * the end of the stream and truncate the file silently.
   */
  fun isEndOfStream(cp: SegmentedCheckpoint, timing: SegmentTiming): Boolean {
    val last = cp.lastVideoPts90k ?: return false
    val shiftedLast = timing.lastVideoPts90k + cp.runShift90k
    val serverHasNothingNew = ptsDelta(shiftedLast, last) <= MAX_RUN_SHIFT_90K
    val nearRuntime = remainingRuntime90k(cp) <= END_CHECK_RUNTIME_WINDOW_90K
    return serverHasNothingNew && nearRuntime
  }

  fun isComplete(cp: SegmentedCheckpoint): Boolean {
    if (cp.lastVideoPts90k == null) return false
    return remainingRuntime90k(cp) <= cp.frameDur90k
  }

  fun progress(cp: SegmentedCheckpoint): Double {
    val runtime90k = ptsFromTicks(cp.itemRuntimeTicks)
    val covered = covered90k(cp) ?: return 0.0
    if (runtime90k <= 0) return 0.0
    return (covered.toDouble() / runtime90k).coerceIn(0.0, 1.0)
  }

  fun offsetDiagnostic90k(refOffset90k: Long, shift90k: Long): Long =
    refOffset90k - RESTARTED_RUN_PTS_OFFSET_90K - shift90k

  fun accept(
    cp: SegmentedCheckpoint,
    timing: SegmentTiming,
    shift90k: Long,
    bytesCommitted: Long,
    lastCcByPid: Map<Int, Int>
  ): SegmentedCheckpoint {
    val isRestartedRun = startsRestartedRun(cp, timing)
    val lastVideo = wrapPts(timing.lastVideoPts90k + shift90k)
    val frameDur = if (timing.frameDur90k > 0) timing.frameDur90k else cp.frameDur90k
    val committed = CommittedSegment(cp.nextIndex + 1, bytesCommitted, lastVideo, frameDur, lastCcByPid)
    val rejectEnd = cp.rejectDataEnd90k
    val movedPastRejects = rejectEnd == null || ptsDelta(lastVideo, rejectEnd) > 0
    return cp.copy(
      nextIndex = cp.nextIndex + 1,
      bytesCommitted = bytesCommitted,
      refOffset90k = cp.refOffset90k ?: timing.firstVideoPts90k,
      runShift90k = shift90k,
      resumeShift90k = cp.resumeShift90k ?: if (isRestartedRun) shift90k else null,
      lastVideoPts90k = lastVideo,
      frameDur90k = frameDur,
      lastCcByPid = lastCcByPid,
      recentCheckpoints = (cp.recentCheckpoints + committed).takeLast(RECENT_CHECKPOINT_COUNT),
      rejectsAtPosition = if (movedPastRejects) 0 else cp.rejectsAtPosition,
      rejectDataEnd90k = if (movedPastRejects) null else rejectEnd,
      awaitingRunStart = false,
      modeConfirmed = cp.modeConfirmed || isRestartedRun,
      plainFormulaNext = false,
      reconnected = false
    )
  }

  fun switchMode(cp: SegmentedCheckpoint, mode: SegmentMode): SegmentedCheckpoint =
    cp.copy(mode = mode, modeConfirmed = true, plainFormulaNext = false)

  fun rejected(cp: SegmentedCheckpoint, request: SegmentRequest): SegmentedCheckpoint {
    val isRestartedRun = cp.awaitingRunStart && cp.lastVideoPts90k != null
    val copyRunMissedKeyframe = isRestartedRun && cp.mode == SegmentMode.COPY && !request.usedPlainFormula
    return cp.copy(plainFormulaNext = copyRunMissedKeyframe)
  }

  /** Steps 2–4 of Resume. The caller truncates to the returned bytesCommitted and stops the sessions. */
  fun resume(cp: SegmentedCheckpoint, cause: ResumeCause, newSessionId: String): ResumeOutcome {
    val counted = if (cause == ResumeCause.REJECTED) countReject(cp) else cp
    if (counted.rejectsAtPosition >= MAX_REJECTS_AT_POSITION) {
      val atSeconds = (covered90k(cp) ?: 0L) / PTS_PER_SECOND
      return ResumeOutcome.Fail(
        "Server sent $MAX_REJECTS_AT_POSITION unusable segments in a row at ${atSeconds}s of the item; giving up"
      )
    }
    val rolledBack = rollBackFromRuntimeClamp(counted)
    val awaitingRunStart = rolledBack.lastVideoPts90k != null
    if (cause == ResumeCause.RECONNECT) {
      return ResumeOutcome.Continue(rolledBack.copy(awaitingRunStart = awaitingRunStart, reconnected = true))
    }
    return ResumeOutcome.Continue(
      rolledBack.copy(
        sessionId = newSessionId,
        sessionsToStop = (rolledBack.sessionsToStop + rolledBack.sessionId).distinct(),
        awaitingRunStart = awaitingRunStart,
        reconnected = false
      )
    )
  }

  /**
   * How many segments to have in flight. One while a run has not shown where it starts: its first
   * segment's restart time decides that, and nothing may be asked ahead of it. Near the end no
   * more than the segments left, so requests past the last one do not start encodes at the
   * runtime clamp.
   */
  fun prefetchWidth(cp: SegmentedCheckpoint): Int {
    val isSteady = !cp.awaitingRunStart && cp.lastVideoPts90k != null
    if (!isSteady) return 1
    val bySegments = when (cp.mode) {
      SegmentMode.TRANSCODE -> PREFETCH_SEGMENTS_TRANSCODE
      SegmentMode.COPY -> PREFETCH_SEGMENTS_COPY
    }
    val last = cp.recentCheckpoints.lastOrNull()
    val previous = cp.recentCheckpoints.getOrNull(cp.recentCheckpoints.size - 2)
    if (last == null || previous == null) return bySegments

    val segmentBytes = last.bytesCommitted - previous.bytesCommitted
    val segmentDuration90k = ptsDelta(last.lastVideoPts90k, previous.lastVideoPts90k)
    val byBytes = if (segmentBytes > 0) PREFETCH_MAX_BYTES / segmentBytes else bySegments.toLong()
    val segmentsLeft = if (segmentDuration90k > 0) {
      ceilDiv(remainingRuntime90k(cp), segmentDuration90k)
    } else {
      bySegments.toLong()
    }
    return minOf(bySegments.toLong(), byBytes, segmentsLeft).coerceAtLeast(1).toInt()
  }

  private fun ceilDiv(dividend: Long, divisor: Long): Long = -Math.floorDiv(-dividend, divisor)

  fun connectionLossCause(consecutiveLosses: Int): ResumeCause =
    if (consecutiveLosses <= MAX_SAME_SESSION_RECONNECTS) ResumeCause.RECONNECT else ResumeCause.CONNECTION

  fun retryDelayMs(consecutiveFailures: Int): Long {
    val doublings = (consecutiveFailures - 1).coerceIn(0, RETRY_DELAY_MAX_DOUBLINGS)
    return minOf(RETRY_DELAY_MAX_MS, RETRY_DELAY_BASE_MS shl doublings)
  }

  private fun countReject(cp: SegmentedCheckpoint): SegmentedCheckpoint {
    val samePosition = cp.rejectsAtPosition > 0 && cp.rejectDataEnd90k == cp.lastVideoPts90k
    val rejects = if (samePosition) cp.rejectsAtPosition + 1 else 1
    return cp.copy(rejectsAtPosition = rejects, rejectDataEnd90k = cp.lastVideoPts90k)
  }

  private fun rollBackFromRuntimeClamp(cp: SegmentedCheckpoint): SegmentedCheckpoint {
    val limit90k = ptsFromTicks(cp.itemRuntimeTicks) - RESTART_CLAMP_MARGIN_90K
    var state = cp
    while (state.recentCheckpoints.size > 1 && (covered90k(state) ?: 0L) > limit90k) {
      val previous = state.recentCheckpoints[state.recentCheckpoints.size - 2]
      state = state.copy(
        nextIndex = previous.nextIndex,
        bytesCommitted = previous.bytesCommitted,
        lastVideoPts90k = previous.lastVideoPts90k,
        frameDur90k = previous.frameDur90k,
        lastCcByPid = previous.lastCcByPid,
        recentCheckpoints = state.recentCheckpoints.dropLast(1)
      )
    }
    return state
  }

  /** Media time up to the end of the last committed frame, which is where a restart asks to begin. */
  private fun covered90k(cp: SegmentedCheckpoint): Long? {
    val last = cp.lastVideoPts90k ?: return null
    val ref = cp.refOffset90k ?: return null
    return ptsDelta(last + cp.frameDur90k, ref)
  }

  private fun remainingRuntime90k(cp: SegmentedCheckpoint): Long =
    ptsFromTicks(cp.itemRuntimeTicks) - (covered90k(cp) ?: 0L)

  private fun isWithinHalfFrame(delta90k: Long, frameDur90k: Long): Boolean = abs(delta90k) * 2 <= frameDur90k

  fun toJson(cp: SegmentedCheckpoint): String =
    JSONObject()
      .put("version", CHECKPOINT_VERSION)
      .put("segmentUrlTemplate", cp.segmentUrlTemplate)
      .put("deviceId", cp.deviceId)
      .put("itemRuntimeTicks", cp.itemRuntimeTicks)
      .put("mode", cp.mode.id)
      .put("modeConfirmed", cp.modeConfirmed)
      .put("nextIndex", cp.nextIndex)
      .put("bytesCommitted", cp.bytesCommitted)
      .putNullable("refOffset90k", cp.refOffset90k)
      .put("runShift90k", cp.runShift90k)
      .putNullable("resumeShift90k", cp.resumeShift90k)
      .putNullable("lastVideoPts90k", cp.lastVideoPts90k)
      .put("frameDur90k", cp.frameDur90k)
      .put("lastCcByPid", ccToJson(cp.lastCcByPid))
      .put("sessionId", cp.sessionId)
      .put("sessionsToStop", JSONArray(cp.sessionsToStop))
      .put("recentCheckpoints", JSONArray(cp.recentCheckpoints.map(::committedToJson)))
      .put("rejectsAtPosition", cp.rejectsAtPosition)
      .putNullable("rejectDataEnd90k", cp.rejectDataEnd90k)
      .put("awaitingRunStart", cp.awaitingRunStart)
      .put("plainFormulaNext", cp.plainFormulaNext)
      .put("reconnected", cp.reconnected)
      .toString()

  /** @throws org.json.JSONException on a malformed or foreign checkpoint */
  fun fromJson(text: String): SegmentedCheckpoint {
    val json = JSONObject(text)
    val version = json.getInt("version")
    if (version != CHECKPOINT_VERSION) throw org.json.JSONException("Unsupported checkpoint version $version")
    val sessions = json.getJSONArray("sessionsToStop")
    val recent = json.getJSONArray("recentCheckpoints")
    return SegmentedCheckpoint(
      segmentUrlTemplate = json.getString("segmentUrlTemplate"),
      deviceId = json.getString("deviceId"),
      itemRuntimeTicks = json.getLong("itemRuntimeTicks"),
      mode = SegmentMode.fromId(json.getString("mode")),
      modeConfirmed = json.getBoolean("modeConfirmed"),
      nextIndex = json.getInt("nextIndex"),
      bytesCommitted = json.getLong("bytesCommitted"),
      refOffset90k = json.longOrNull("refOffset90k"),
      runShift90k = json.getLong("runShift90k"),
      resumeShift90k = json.longOrNull("resumeShift90k"),
      lastVideoPts90k = json.longOrNull("lastVideoPts90k"),
      frameDur90k = json.getLong("frameDur90k"),
      lastCcByPid = ccFromJson(json.getJSONObject("lastCcByPid")),
      sessionId = json.getString("sessionId"),
      sessionsToStop = (0 until sessions.length()).map { sessions.getString(it) },
      recentCheckpoints = (0 until recent.length()).map { committedFromJson(recent.getJSONObject(it)) },
      rejectsAtPosition = json.getInt("rejectsAtPosition"),
      rejectDataEnd90k = json.longOrNull("rejectDataEnd90k"),
      awaitingRunStart = json.getBoolean("awaitingRunStart"),
      plainFormulaNext = json.getBoolean("plainFormulaNext"),
      // A checkpoint written before reconnects kept the session has no such field.
      reconnected = json.optBoolean("reconnected", false)
    )
  }

  private const val CHECKPOINT_VERSION = 1

  private fun committedToJson(segment: CommittedSegment): JSONObject =
    JSONObject()
      .put("nextIndex", segment.nextIndex)
      .put("bytesCommitted", segment.bytesCommitted)
      .put("lastVideoPts90k", segment.lastVideoPts90k)
      .put("frameDur90k", segment.frameDur90k)
      .put("lastCcByPid", ccToJson(segment.lastCcByPid))

  private fun committedFromJson(json: JSONObject) = CommittedSegment(
    nextIndex = json.getInt("nextIndex"),
    bytesCommitted = json.getLong("bytesCommitted"),
    lastVideoPts90k = json.getLong("lastVideoPts90k"),
    frameDur90k = json.getLong("frameDur90k"),
    lastCcByPid = ccFromJson(json.getJSONObject("lastCcByPid"))
  )

  private fun ccToJson(lastCcByPid: Map<Int, Int>): JSONObject {
    val json = JSONObject()
    lastCcByPid.forEach { (pid, cc) -> json.put(pid.toString(), cc) }
    return json
  }

  private fun ccFromJson(json: JSONObject): Map<Int, Int> =
    json.keys().asSequence().associate { pid -> pid.toInt() to json.getInt(pid) }

  private fun JSONObject.putNullable(name: String, value: Long?): JSONObject =
    put(name, value ?: JSONObject.NULL)

  private fun JSONObject.longOrNull(name: String): Long? = if (isNull(name)) null else getLong(name)
}
