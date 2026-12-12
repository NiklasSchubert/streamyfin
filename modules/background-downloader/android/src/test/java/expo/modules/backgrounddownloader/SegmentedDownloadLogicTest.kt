package expo.modules.backgrounddownloader

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SegmentedDownloadLogicTest {
  private val logic = SegmentedDownloadLogic

  // 23.976 fps.
  private val frame = 3_754L
  // First run of a transcode with AAC priming: 3840 past the 900000 restarted runs sit at.
  private val ref = 903_840L
  // The 29 min test item: runtime 1745.216 s.
  private val runtimeTicks = 17_452_160_000L
  private val runtime90k = 157_069_440L

  /** Data end where the next frame starts `coveredSeconds` into the item. */
  private fun lastPtsCovering(covered90k: Long) = ref + covered90k - frame

  private fun stateAt(
    covered90k: Long,
    mode: SegmentMode = SegmentMode.TRANSCODE,
    awaitingRunStart: Boolean = false,
    runShift90k: Long = 0,
    resumeShift90k: Long? = null,
    modeConfirmed: Boolean = true,
    itemRuntimeTicks: Long = runtimeTicks
  ): SegmentedCheckpoint {
    val last = lastPtsCovering(covered90k)
    val committed = CommittedSegment(100, 50_000_000, last, frame, mapOf(256 to 7, 257 to 3))
    return logic.initial("https://jf.example/videos/item/hls1/main/{index}.ts?DeviceId=dev", "dev", itemRuntimeTicks, mode, "session-1")
      .copy(
        modeConfirmed = modeConfirmed,
        nextIndex = 100,
        bytesCommitted = 50_000_000,
        refOffset90k = ref,
        runShift90k = runShift90k,
        resumeShift90k = resumeShift90k,
        lastVideoPts90k = last,
        frameDur90k = frame,
        lastCcByPid = mapOf(256 to 7, 257 to 3),
        recentCheckpoints = listOf(committed),
        awaitingRunStart = awaitingRunStart
      )
  }

  private fun segmentStartingAt(firstPts: Long, audioLate90k: Long? = 0) =
    SegmentTiming(firstPts, firstPts + 71 * frame, frame, audioLate90k?.let { firstPts + it })

  private val transcodeRequest = SegmentRequest(100, 0, usedPlainFormula = false)

  @Test
  fun asksSegmentZeroFromTheStart() {
    val fresh = logic.initial("t", "dev", runtimeTicks, SegmentMode.TRANSCODE, "s")

    assertEquals(SegmentRequest(0, 0, usedPlainFormula = false), logic.nextRequest(fresh))
  }

  @Test
  fun asksATranscodeToRestartThreeQuartersIntoTheNextFrame() {
    val cp = stateAt(covered90k = 9_000_000)

    // (8_996_246 + 0.75 × 3754) × 1000 / 9 = 999_895_722.2
    assertEquals(999_895_722L, logic.nextRequest(cp).runtimeTicks)
  }

  // Jellyfin adds 0.5 s to a stream copy's seek; asking 0.355 s early lands it 145 ms past the keyframe.
  @Test
  fun asksAStreamCopyToRestartEarlyByThePaddingLessTheKeyframeMargin() {
    val cp = stateAt(covered90k = 9_000_000, mode = SegmentMode.COPY)

    assertEquals(1_000_000_000L - 5_000_000L + 1_450_000L, logic.nextRequest(cp).runtimeTicks)
  }

  @Test
  fun neverAsksANegativeRestartTime() {
    val cp = stateAt(covered90k = 18_000, mode = SegmentMode.COPY)

    assertEquals(0L, logic.nextRequest(cp).runtimeTicks)
  }

  @Test
  fun takesSegmentZeroAsItComesAndMakesItTheReference() {
    val fresh = logic.initial("t", "dev", runtimeTicks, SegmentMode.TRANSCODE, "s")
    val timing = SegmentTiming(ref, ref + 71 * frame, frame, ref - 1_000)

    val verdict = logic.evaluate(fresh, timing, transcodeRequest)
    val next = logic.accept(fresh, timing, 0, 1_000, mapOf(256 to 1))

    assertEquals(SegmentVerdict.Accept(0), verdict)
    assertEquals(ref, next.refOffset90k)
    assertEquals(1, next.nextIndex)
    assertEquals(ref + 71 * frame, next.lastVideoPts90k)
  }

  @Test
  fun acceptsANextSegmentWithinHalfAFrameOfTheDataEnd() {
    val cp = stateAt(covered90k = 9_000_000, runShift90k = 3_840)
    val expectedFirst = cp.lastVideoPts90k!! + frame - 3_840

    assertEquals(SegmentVerdict.Accept(3_840), logic.evaluate(cp, segmentStartingAt(expectedFirst + 1_877), transcodeRequest))
    assertEquals(SegmentVerdict.Accept(3_840), logic.evaluate(cp, segmentStartingAt(expectedFirst - 1_877), transcodeRequest))
    assertTrue(logic.evaluate(cp, segmentStartingAt(expectedFirst + 1_878), transcodeRequest) is SegmentVerdict.Reject)
  }

  // A clamped restart would otherwise be taken with a +1.5 s shift and 36 duplicated frames.
  @Test
  fun boundsTheShiftOfTheFirstResumeToAQuarterSecond() {
    val cp = stateAt(covered90k = 9_000_000, awaitingRunStart = true)
    val expectedFirst = cp.lastVideoPts90k!! + frame

    assertEquals(SegmentVerdict.Accept(22_500), logic.evaluate(cp, segmentStartingAt(expectedFirst - 22_500), transcodeRequest))
    assertEquals(SegmentVerdict.Accept(-22_500), logic.evaluate(cp, segmentStartingAt(expectedFirst + 22_500), transcodeRequest))
    assertTrue(logic.evaluate(cp, segmentStartingAt(expectedFirst - 22_501), transcodeRequest) is SegmentVerdict.Reject)
  }

  @Test
  fun holdsLaterResumesToTheShiftOfTheFirst() {
    val cp = stateAt(covered90k = 9_000_000, awaitingRunStart = true, resumeShift90k = 3_840)
    val expectedFirst = cp.lastVideoPts90k!! + frame

    assertEquals(
      SegmentVerdict.Accept(3_840 + 1_877),
      logic.evaluate(cp, segmentStartingAt(expectedFirst - 3_840 - 1_877), transcodeRequest)
    )
    assertTrue(logic.evaluate(cp, segmentStartingAt(expectedFirst - 3_840 - 1_878), transcodeRequest) is SegmentVerdict.Reject)
  }

  @Test
  fun recordsTheFirstResumeShiftAndShiftsTheDataEnd() {
    val cp = stateAt(covered90k = 9_000_000, awaitingRunStart = true, modeConfirmed = false)
    val timing = segmentStartingAt(cp.lastVideoPts90k!! + frame - 3_840)

    val next = logic.accept(cp, timing, 3_840, 51_000_000, mapOf(256 to 9))

    assertEquals(3_840L, next.resumeShift90k)
    assertEquals(3_840L, next.runShift90k)
    assertEquals(timing.lastVideoPts90k + 3_840, next.lastVideoPts90k)
    assertFalse(next.awaitingRunStart)
    assertTrue(next.modeConfirmed)
    assertEquals(101, next.nextIndex)
    assertEquals(next.recentCheckpoints.last(), CommittedSegment(101, 51_000_000, next.lastVideoPts90k!!, frame, mapOf(256 to 9)))
  }

  @Test
  fun keepsOnlyTheLastEightCheckpoints() {
    var cp = stateAt(covered90k = 9_000_000)
    repeat(10) {
      val timing = segmentStartingAt(cp.lastVideoPts90k!! + frame)
      cp = logic.accept(cp, timing, 0, cp.bytesCommitted + 1_000, cp.lastCcByPid)
    }

    assertEquals(8, cp.recentCheckpoints.size)
    assertEquals(110, cp.recentCheckpoints.last().nextIndex)
  }

  @Test
  fun takesDuplicateFramesNearTheRuntimeAsTheEnd() {
    // The test item's video ends 0.139 s before its runtime.
    val cp = stateAt(covered90k = runtime90k - 12_510)
    val last = cp.lastVideoPts90k!!
    val duplicates = SegmentTiming(last - 2 * frame, last, frame, null)

    assertEquals(SegmentVerdict.Complete, logic.evaluate(cp, duplicates, transcodeRequest))
  }

  // Without the runtime condition a restart that landed on an earlier keyframe would truncate the file.
  @Test
  fun doesNotTakeOldFramesAsTheEndFurtherThanTenSecondsFromTheRuntime() {
    val within = stateAt(covered90k = runtime90k - 900_000)
    val beyond = stateAt(covered90k = runtime90k - 900_001)

    assertEquals(SegmentVerdict.Complete, logic.evaluate(within, duplicatesOf(within), transcodeRequest))
    assertTrue(logic.evaluate(beyond, duplicatesOf(beyond), transcodeRequest) is SegmentVerdict.Reject)
  }

  private fun duplicatesOf(cp: SegmentedCheckpoint): SegmentTiming {
    val last = cp.lastVideoPts90k!!
    return SegmentTiming(last - 2 * frame, last, frame, null)
  }

  @Test
  fun doesNotTakeASegmentWithNewFramesAsTheEnd() {
    val cp = stateAt(covered90k = runtime90k - 12_510)
    val last = cp.lastVideoPts90k!!
    val reachesPast = SegmentTiming(last - 2 * frame, last + 22_501, frame, null)

    assertTrue(logic.evaluate(cp, reachesPast, transcodeRequest) is SegmentVerdict.Reject)
  }

  @Test
  fun stopsWithoutAProbeOnceTheDataEndIsWithinAFrameOfTheRuntime() {
    assertTrue(logic.isComplete(stateAt(covered90k = runtime90k - frame)))
    assertFalse(logic.isComplete(stateAt(covered90k = runtime90k - frame - 1)))
    assertFalse(logic.isComplete(logic.initial("t", "dev", runtimeTicks, SegmentMode.TRANSCODE, "s")))
  }

  @Test
  fun reportsProgressAsTheShareOfTheRuntimeCovered() {
    assertEquals(0.5, logic.progress(stateAt(covered90k = runtime90k / 2)), 1e-9)
    assertEquals(0.0, logic.progress(logic.initial("t", "dev", runtimeTicks, SegmentMode.TRANSCODE, "s")), 0.0)
  }

  // Jellyfin clamps a restart to runtime − 5 s; the margin is 5.5 s.
  @Test
  fun rollsBackBelowTheRuntimeClampOnResume() {
    val runtime = 100 * SegmentedDownloadLogic.TICKS_PER_SECOND
    val limit = 9_000_000L - 495_000L
    val segment = 270_000L
    val covers = (0 until 5).map { 7_800_000L + it * segment }
    val recent = covers.mapIndexed { i, covered ->
      CommittedSegment(10 + i, 1_000L * (i + 1), lastPtsCovering(covered), frame, mapOf(256 to i))
    }
    val cp = stateAt(covered90k = covers.last(), itemRuntimeTicks = runtime).copy(
      nextIndex = 14,
      bytesCommitted = 5_000,
      lastCcByPid = mapOf(256 to 4),
      recentCheckpoints = recent
    )

    val outcome = logic.resume(cp, ResumeCause.CONNECTION, "session-2") as ResumeOutcome.Continue
    val rolledBack = outcome.checkpoint

    assertTrue(covers[2] <= limit && covers[3] > limit)
    assertEquals(12, rolledBack.nextIndex)
    assertEquals(3_000L, rolledBack.bytesCommitted)
    assertEquals(lastPtsCovering(covers[2]), rolledBack.lastVideoPts90k)
    assertEquals(mapOf(256 to 2), rolledBack.lastCcByPid)
    assertEquals(3, rolledBack.recentCheckpoints.size)
  }

  @Test
  fun doesNotRollBackAwayFromTheRuntime() {
    val cp = stateAt(covered90k = 9_000_000)

    val resumed = (logic.resume(cp, ResumeCause.CONNECTION, "session-2") as ResumeOutcome.Continue).checkpoint

    assertEquals(cp.nextIndex, resumed.nextIndex)
    assertEquals(cp.bytesCommitted, resumed.bytesCommitted)
  }

  @Test
  fun startsANewRunWithAFreshSessionAndQueuesTheOldOneToStop() {
    val cp = stateAt(covered90k = 9_000_000).copy(sessionsToStop = listOf("session-0"))

    val resumed = (logic.resume(cp, ResumeCause.RELAUNCH, "session-2") as ResumeOutcome.Continue).checkpoint

    assertEquals("session-2", resumed.sessionId)
    assertEquals(listOf("session-0", "session-1"), resumed.sessionsToStop)
    assertTrue(resumed.awaitingRunStart)
    assertEquals(0, resumed.rejectsAtPosition)
  }

  // Every lost connection started a new run: on airport Wi-Fi each drop was another join, with
  // its doubled or missing audio, and another encode on the server.
  @Test
  fun keepsTheSessionOverAReconnect() {
    val cp = stateAt(covered90k = 9_000_000).copy(sessionsToStop = listOf("session-0"))

    val resumed = (logic.resume(cp, ResumeCause.RECONNECT, "session-2") as ResumeOutcome.Continue).checkpoint

    assertEquals("session-1", resumed.sessionId)
    assertEquals(listOf("session-0"), resumed.sessionsToStop)
    assertTrue(resumed.awaitingRunStart)
    assertTrue(resumed.reconnected)
  }

  @Test
  fun asksTheSameSessionAgainForTheFirstLostConnectionsOnly() {
    assertEquals(
      listOf(ResumeCause.RECONNECT, ResumeCause.RECONNECT, ResumeCause.RECONNECT, ResumeCause.CONNECTION),
      (1..4).map(logic::connectionLossCause)
    )
  }

  // The first run's shift is 0 and the first resume's was 3840: judged as a run start, the run
  // going on would differ from the first resume and be rejected.
  @Test
  fun joinsTheKeptRunGoingOnWithoutTakingItForANewOne() {
    val cp = stateAt(covered90k = 9_000_000, awaitingRunStart = true, resumeShift90k = 3_840, modeConfirmed = false)
      .copy(reconnected = true)
    val goingOn = segmentStartingAt(cp.lastVideoPts90k!! + frame)

    val verdict = logic.evaluate(cp, goingOn, transcodeRequest)
    val next = logic.accept(cp, goingOn, 0, 51_000_000, cp.lastCcByPid)

    assertEquals(SegmentVerdict.Accept(0), verdict)
    assertEquals(3_840L, next.resumeShift90k)
    assertFalse(next.modeConfirmed)
    assertFalse(next.reconnected)
    assertFalse(next.awaitingRunStart)
  }

  @Test
  fun takesARunTheServerStartedAnewForTheKeptSessionAsARunStart() {
    val cp = stateAt(covered90k = 9_000_000, awaitingRunStart = true, modeConfirmed = false)
      .copy(reconnected = true)
    val restarted = segmentStartingAt(cp.lastVideoPts90k!! + frame - 3_840)

    val verdict = logic.evaluate(cp, restarted, transcodeRequest)
    val next = logic.accept(cp, restarted, 3_840, 51_000_000, cp.lastCcByPid)

    assertEquals(SegmentVerdict.Accept(3_840), verdict)
    assertEquals(3_840L, next.resumeShift90k)
    assertTrue(next.modeConfirmed)
  }

  @Test
  fun startsANewRunAfterARejectThatFollowedAReconnect() {
    val cp = stateAt(covered90k = 9_000_000, awaitingRunStart = true).copy(reconnected = true)

    val resumed = (logic.resume(cp, ResumeCause.REJECTED, "session-2") as ResumeOutcome.Continue).checkpoint

    assertEquals("session-2", resumed.sessionId)
    assertFalse(resumed.reconnected)
  }

  /** A steady run whose last segment was `segmentBytes` long and covered three seconds. */
  private fun steadyAt(
    covered90k: Long,
    segmentBytes: Long = 750_000,
    mode: SegmentMode = SegmentMode.TRANSCODE
  ): SegmentedCheckpoint {
    val threeSeconds = 270_000L
    val previous = CommittedSegment(99, 50_000_000 - segmentBytes, lastPtsCovering(covered90k - threeSeconds), frame, emptyMap())
    val last = CommittedSegment(100, 50_000_000, lastPtsCovering(covered90k), frame, emptyMap())
    return stateAt(covered90k = covered90k, mode = mode).copy(recentCheckpoints = listOf(previous, last))
  }

  // One segment at a time waited a round trip before each one: 1.1 MB/s from Japan on a line
  // that carried 6 MB/s in one response.
  @Test
  fun keepsFourTranscodeSegmentsInFlightOnceARunIsSteady() {
    assertEquals(4, logic.prefetchWidth(steadyAt(covered90k = 9_000_000)))
  }

  // Copy segments are 6 s or longer: four ahead would come close to the 24 s at which Jellyfin
  // takes a request for a seek and starts the encode again, a join of its own.
  @Test
  fun keepsTwoStreamCopySegmentsInFlight() {
    assertEquals(2, logic.prefetchWidth(steadyAt(covered90k = 9_000_000, mode = SegmentMode.COPY)))
  }

  @Test
  fun asksForTheFirstSegmentOfARunAlone() {
    val runStart = steadyAt(covered90k = 9_000_000).copy(awaitingRunStart = true)
    val fresh = logic.initial("t", "dev", runtimeTicks, SegmentMode.TRANSCODE, "s")

    assertEquals(1, logic.prefetchWidth(runStart))
    assertEquals(1, logic.prefetchWidth(fresh))
  }

  @Test
  fun holdsNoMoreThan32MegabytesOfSegmentsAhead() {
    assertEquals(3, logic.prefetchWidth(steadyAt(covered90k = 9_000_000, segmentBytes = 10_000_000)))
    assertEquals(1, logic.prefetchWidth(steadyAt(covered90k = 9_000_000, segmentBytes = 40_000_000)))
  }

  // A request past the last segment makes Jellyfin start an encode at its runtime clamp.
  @Test
  fun asksForNoMoreSegmentsThanTheRuntimeHasLeft() {
    assertEquals(2, logic.prefetchWidth(steadyAt(covered90k = runtime90k - 400_000)))
    assertEquals(1, logic.prefetchWidth(steadyAt(covered90k = runtime90k - 100_000)))
  }

  @Test
  fun failsLoudlyAfterThreeRejectsAtTheSameDataEnd() {
    var cp = stateAt(covered90k = 9_000_000)
    repeat(2) {
      cp = (logic.resume(cp, ResumeCause.REJECTED, "s$it") as ResumeOutcome.Continue).checkpoint
    }
    assertEquals(2, cp.rejectsAtPosition)

    assertTrue(logic.resume(cp, ResumeCause.REJECTED, "s3") is ResumeOutcome.Fail)
  }

  @Test
  fun countsNoRejectForALostConnection() {
    var cp = stateAt(covered90k = 9_000_000)
    repeat(5) {
      cp = (logic.resume(cp, ResumeCause.CONNECTION, "s$it") as ResumeOutcome.Continue).checkpoint
    }

    assertEquals(0, cp.rejectsAtPosition)
  }

  @Test
  fun resetsRejectsOnceAnAppendMovesPastWhereTheyHappened() {
    val start = stateAt(covered90k = 9_000_000)
    val rejectedOnce = (logic.resume(start, ResumeCause.REJECTED, "s1") as ResumeOutcome.Continue).checkpoint
    val timing = segmentStartingAt(start.lastVideoPts90k!! + frame)

    val appended = logic.accept(rejectedOnce, timing, 0, 51_000_000, start.lastCcByPid)

    assertEquals(0, appended.rejectsAtPosition)
    assertNull(appended.rejectDataEnd90k)
  }

  // A rollback re-covers ground below where the rejects happened; those appends must not reset
  // the count, or a stream that fails at its end would loop forever.
  @Test
  fun keepsRejectsWhileAppendsOnlyReCoverRolledBackGround() {
    val runtime = 100 * SegmentedDownloadLogic.TICKS_PER_SECOND
    val earlier = CommittedSegment(10, 1_000, lastPtsCovering(8_000_000), frame, emptyMap())
    val latest = CommittedSegment(11, 2_000, lastPtsCovering(8_800_000), frame, emptyMap())
    val cp = stateAt(covered90k = 8_800_000, itemRuntimeTicks = runtime)
      .copy(recentCheckpoints = listOf(earlier, latest), nextIndex = 11, bytesCommitted = 2_000)
    val rolledBack = (logic.resume(cp, ResumeCause.REJECTED, "s1") as ResumeOutcome.Continue).checkpoint
    val reCovering = segmentStartingAt(rolledBack.lastVideoPts90k!! + frame)

    val appended = logic.accept(rolledBack, reCovering, 0, 1_500, emptyMap())

    assertEquals(10, rolledBack.nextIndex)
    assertEquals(1, appended.rejectsAtPosition)
  }

  @Test
  fun detectsTheModeFromTheFirstSegmentLength() {
    assertEquals(SegmentMode.TRANSCODE, logic.detectMode(3.0))
    assertEquals(SegmentMode.TRANSCODE, logic.detectMode(4.49))
    assertEquals(SegmentMode.COPY, logic.detectMode(4.5))
    assertEquals(SegmentMode.COPY, logic.detectMode(6.006))
  }

  @Test
  fun switchesToCopyWhenAFirstRestartBringsLateAudio() {
    val cp = stateAt(covered90k = 9_000_000, awaitingRunStart = true, modeConfirmed = false)
    val timing = segmentStartingAt(cp.lastVideoPts90k!! + frame, audioLate90k = 27_001)

    val verdict = logic.evaluate(cp, timing, transcodeRequest)

    assertTrue(verdict is SegmentVerdict.SwitchMode && verdict.mode == SegmentMode.COPY)
    assertTrue(logic.switchMode(cp, SegmentMode.COPY).modeConfirmed)
  }

  @Test
  fun keepsTranscodeWhenAudioStartsWithTheVideo() {
    val cp = stateAt(covered90k = 9_000_000, awaitingRunStart = true, modeConfirmed = false)
    val timing = segmentStartingAt(cp.lastVideoPts90k!! + frame, audioLate90k = 27_000)

    assertEquals(SegmentVerdict.Accept(0), logic.evaluate(cp, timing, transcodeRequest))
  }

  @Test
  fun switchesOnlyBeforeTheModeIsConfirmed() {
    val cp = stateAt(covered90k = 9_000_000, awaitingRunStart = true, modeConfirmed = true)
    val timing = segmentStartingAt(cp.lastVideoPts90k!! + frame, audioLate90k = 50_000)

    assertEquals(SegmentVerdict.Accept(0), logic.evaluate(cp, timing, transcodeRequest))
  }

  @Test
  fun switchesToTranscodeWhenTheEarlyRequestShiftsARunByAboutTheEarlyAmount() {
    val cp = stateAt(covered90k = 9_000_000, mode = SegmentMode.COPY, awaitingRunStart = true, modeConfirmed = false)
    val timing = segmentStartingAt(cp.lastVideoPts90k!! + frame - 31_950 - 3_840)

    val verdict = logic.evaluate(cp, timing, logic.nextRequest(cp))

    assertTrue(verdict is SegmentVerdict.SwitchMode && verdict.mode == SegmentMode.TRANSCODE)
  }

  @Test
  fun retriesACopyRunThatMissedItsKeyframeOnceWithTheTranscodeFormula() {
    val cp = stateAt(covered90k = 9_000_000, mode = SegmentMode.COPY, awaitingRunStart = true, modeConfirmed = true)
    val copyRequest = logic.nextRequest(cp)
    // Started a whole keyframe interval early.
    val earlyKeyframe = segmentStartingAt(cp.lastVideoPts90k!! + frame - 2 * 90_000)

    assertTrue(logic.evaluate(cp, earlyKeyframe, copyRequest) is SegmentVerdict.Reject)
    val retry = logic.rejected(cp, copyRequest)
    val plainRequest = logic.nextRequest(retry)

    assertFalse(copyRequest.usedPlainFormula)
    assertTrue(plainRequest.usedPlainFormula)
    assertEquals(logic.transcodeRestartTicks(cp.lastVideoPts90k!!, ref, frame), plainRequest.runtimeTicks)
    assertFalse(logic.rejected(retry, plainRequest).plainFormulaNext)
  }

  @Test
  fun logsTheRestartedRunOffsetAgainstNineHundredThousand() {
    assertEquals(0L, logic.offsetDiagnostic90k(903_840, 3_840))
  }

  @Test
  fun measuresPtsDistancesAcrossTheWrap() {
    assertEquals(20L, logic.ptsDelta(10, MpegTs.PTS_WRAP - 10))
    assertEquals(-20L, logic.ptsDelta(MpegTs.PTS_WRAP - 10, 10))
  }

  @Test
  fun backsOffRetriesUpToAMinute() {
    assertEquals(1_000L, logic.retryDelayMs(1))
    assertEquals(4_000L, logic.retryDelayMs(3))
    assertEquals(60_000L, logic.retryDelayMs(20))
  }

  @Test
  fun roundTripsTheCheckpointThroughJson() {
    val cp = stateAt(covered90k = 9_000_000, mode = SegmentMode.COPY, resumeShift90k = -7_500, runShift90k = -7_500)
      .copy(
        sessionsToStop = listOf("a", "b"),
        rejectsAtPosition = 2,
        rejectDataEnd90k = 123,
        plainFormulaNext = true,
        awaitingRunStart = true,
        reconnected = true
      )

    assertEquals(cp, logic.fromJson(logic.toJson(cp)))
  }

  // A download interrupted before an app update resumes from the checkpoint the old version wrote.
  @Test
  fun readsACheckpointWrittenBeforeReconnectsKeptTheSession() {
    val cp = stateAt(covered90k = 9_000_000)
    val written = org.json.JSONObject(logic.toJson(cp)).apply { remove("reconnected") }.toString()

    assertEquals(cp, logic.fromJson(written))
  }

  @Test
  fun roundTripsAFreshCheckpointWithItsNulls() {
    val fresh = logic.initial("https://jf.example/videos/x/hls1/main/{index}.ts?a=1", "dev", runtimeTicks, SegmentMode.TRANSCODE, "s")

    assertEquals(fresh, logic.fromJson(logic.toJson(fresh)))
  }
}
