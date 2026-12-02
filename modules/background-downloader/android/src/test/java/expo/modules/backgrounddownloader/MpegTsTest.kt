package expo.modules.backgrounddownloader

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

// Fixtures come from modules/background-downloader/scripts/generate-mpegts-fixtures.sh.
class MpegTsTest {
  private val tenSeconds90k = 900_000L
  private val frame25fps90k = 3_600L

  @Test
  fun shiftingByTenSecondsMovesEveryTimestampByExactlyTenSeconds() {
    val segment = fixture("h264-25fps.mpegts")
    val before = MpegTs.measure(segment)
    val pcrBefore = pcrBases(segment)

    MpegTs.shiftTimestamps(segment, tenSeconds90k)

    val after = MpegTs.measure(segment)
    assertEquals(before.firstVideoPts90k + tenSeconds90k, after.firstVideoPts90k)
    assertEquals(before.lastVideoPts90k + tenSeconds90k, after.lastVideoPts90k)
    assertEquals(before.firstAudioPts90k!! + tenSeconds90k, after.firstAudioPts90k)
    assertEquals(before.frameDur90k, after.frameDur90k)
    assertEquals(pcrBefore.map { it + tenSeconds90k }, pcrBases(segment))
  }

  @Test
  fun shiftingAcrossTheWrapPointWrapsModulo2Pow33() {
    val segment = fixture("h264-25fps.mpegts")
    val before = MpegTs.measure(segment)
    val delta = MpegTs.PTS_WRAP - before.firstVideoPts90k - frame25fps90k

    MpegTs.shiftTimestamps(segment, delta)

    val after = MpegTs.measure(segment)
    assertEquals(MpegTs.PTS_WRAP - frame25fps90k, after.firstVideoPts90k)
    assertEquals(before.lastVideoPts90k + delta - MpegTs.PTS_WRAP, after.lastVideoPts90k)
    assertEquals(before.frameDur90k, after.frameDur90k)
    assertTrue(pcrBases(segment).all { it in 0 until MpegTs.PTS_WRAP })
  }

  @Test
  fun aNegativeShiftUndoesAPositiveOneByteForByte() {
    val original = fixture("h264-25fps.mpegts")
    val segment = original.copyOf()

    MpegTs.shiftTimestamps(segment, MpegTs.PTS_WRAP - 1)
    MpegTs.shiftTimestamps(segment, -(MpegTs.PTS_WRAP - 1))

    assertArrayEquals(original, segment)
  }

  @Test
  fun measuresTheFrameDurationOfA25FpsSegment() {
    val timing = MpegTs.measure(fixture("h264-25fps.mpegts"))

    assertEquals(frame25fps90k, timing.frameDur90k)
    assertEquals(49 * frame25fps90k, timing.lastVideoPts90k - timing.firstVideoPts90k)
  }

  @Test
  fun measuresTheFrameDurationOfA23976FpsSegment() {
    // 90000 / (24000 / 1001) = 3753.75, so the steps alternate between 3753 and 3754.
    val timing = MpegTs.measure(fixture("h264-23976fps.mpegts"))

    assertTrue("frame duration ${timing.frameDur90k}", timing.frameDur90k in 3_753L..3_754L)
  }

  @Test
  fun findsTheVideoOfAnHevcSegment() {
    val timing = MpegTs.measure(fixture("hevc-25fps.mpegts"))

    assertEquals(frame25fps90k, timing.frameDur90k)
    assertEquals(49 * frame25fps90k, timing.lastVideoPts90k - timing.firstVideoPts90k)
  }

  @Test
  fun reportsTheFirstAudioTimestamp() {
    val timing = MpegTs.measure(fixture("h264-25fps.mpegts"))

    // ffmpeg writes the AAC priming ahead of the first frame: 1.458667 s against 1.48 s in ffprobe.
    assertEquals(131_280L, timing.firstAudioPts90k)
    assertEquals(133_200L, timing.firstVideoPts90k)
  }

  @Test
  fun ordersCopiedVideoByPresentationTimeNotByPacketOrder() {
    // With B-frames the second video packet carries a later PTS than the third.
    val timing = MpegTs.measure(fixture("h264-25fps.mpegts"))

    assertEquals(133_200L, timing.firstVideoPts90k)
    assertEquals(133_200L + 49 * frame25fps90k, timing.lastVideoPts90k)
  }

  @Test
  fun measuresASegmentThatCrossesTheWrapPoint() {
    val segment = fixture("h264-25fps.mpegts")
    val before = MpegTs.measure(segment)
    val delta = MpegTs.PTS_WRAP - before.firstVideoPts90k - 10 * frame25fps90k
    MpegTs.shiftTimestamps(segment, delta)

    val after = MpegTs.measure(segment)

    assertEquals(MpegTs.PTS_WRAP - 10 * frame25fps90k, after.firstVideoPts90k)
    assertEquals(39 * frame25fps90k, after.lastVideoPts90k)
    assertEquals(frame25fps90k, after.frameDur90k)
  }

  @Test
  fun continuityCountersContinueAcrossTwoSegments() {
    val first = fixture("h264-25fps.mpegts")
    val second = fixture("h264-25fps-run2.mpegts")
    val lastCcByPid = mutableMapOf<Int, Int>()

    MpegTs.renumberContinuity(first, lastCcByPid)
    val afterFirst = lastCcByPid.toMap()
    MpegTs.renumberContinuity(second, lastCcByPid)

    assertEquals(afterFirst.keys, lastCcByPid.keys)
    assertEquals(emptyList<String>(), continuityErrors(first + second))
  }

  @Test
  fun anUnseenPidKeepsItsOwnCounters() {
    val original = fixture("h264-25fps.mpegts")
    val segment = original.copyOf()

    MpegTs.renumberContinuity(segment, mutableMapOf())

    assertArrayEquals(original, segment)
  }

  @Test
  fun joinsARestartedRunIntoOneContinuousTimeline() {
    val runA = fixture("h264-25fps.mpegts")
    val runB = fixture("h264-25fps-run2.mpegts")
    val endOfA = MpegTs.measure(runA)
    val lastCcByPid = mutableMapOf<Int, Int>()
    MpegTs.renumberContinuity(runA, lastCcByPid)

    val shift = endOfA.lastVideoPts90k + endOfA.frameDur90k - MpegTs.measure(runB).firstVideoPts90k
    MpegTs.shiftTimestamps(runB, shift)
    MpegTs.renumberContinuity(runB, lastCcByPid)
    val joined = runA + runB

    val timing = MpegTs.measure(joined)
    assertEquals(endOfA.firstVideoPts90k, timing.firstVideoPts90k)
    assertEquals(endOfA.firstVideoPts90k + 99 * frame25fps90k, timing.lastVideoPts90k)
    assertEquals(frame25fps90k, timing.frameDur90k)
    assertEquals(emptyList<String>(), continuityErrors(joined))
  }

  @Test
  fun refusesDataThatIsNotPacketAligned() {
    val segment = fixture("h264-25fps.mpegts")

    assertThrowsFormat { MpegTs.measure(segment.copyOf(segment.size - 1)) }
    assertThrowsFormat { MpegTs.shiftTimestamps(segment.copyOf(segment.size - 1), 1) }
    assertThrowsFormat { MpegTs.renumberContinuity(segment.copyOf(segment.size - 1), mutableMapOf()) }
    assertThrowsFormat { MpegTs.measure(ByteArray(0)) }
  }

  @Test
  fun refusesASegmentWithoutProgramTables() {
    val nullPackets = ByteArray(188 * 4) { index ->
      when (index % 188) {
        0 -> 0x47
        1 -> 0x1f
        2 -> 0xff
        3 -> 0x10
        else -> 0xff
      }.toByte()
    }

    assertThrowsFormat { MpegTs.measure(nullPackets) }
  }

  private fun fixture(name: String): ByteArray {
    val stream = javaClass.classLoader?.getResourceAsStream("mpegts/$name")
    assertNotNull("missing fixture $name", stream)
    return stream!!.use { it.readBytes() }
  }

  private fun assertThrowsFormat(block: () -> Unit) {
    try {
      block()
      fail("expected TsFormatException")
    } catch (expected: TsFormatException) {
    }
  }

  private fun u8(data: ByteArray, offset: Int): Int = data[offset].toInt() and 0xff

  private fun pcrBases(data: ByteArray): List<Long> =
    (data.indices step 188).mapNotNull { packet ->
      val hasAdaptation = (u8(data, packet + 3) and 0x20) != 0
      val hasPcr = hasAdaptation && u8(data, packet + 4) >= 7 && (u8(data, packet + 5) and 0x10) != 0
      if (!hasPcr) return@mapNotNull null
      val o = packet + 6
      (u8(data, o).toLong() shl 25) or (u8(data, o + 1).toLong() shl 17) or
        (u8(data, o + 2).toLong() shl 9) or (u8(data, o + 3).toLong() shl 1) or
        (u8(data, o + 4).toLong() shr 7)
    }

  private fun continuityErrors(data: ByteArray): List<String> {
    val last = mutableMapOf<Int, Int>()
    val errors = mutableListOf<String>()
    for (packet in data.indices step 188) {
      val pid = ((u8(data, packet + 1) and 0x1f) shl 8) or u8(data, packet + 2)
      if (pid == 0x1fff) continue
      val hasPayload = (u8(data, packet + 3) and 0x10) != 0
      val counter = u8(data, packet + 3) and 0x0f
      val previous = last[pid]
      val expected = when {
        previous == null -> counter
        hasPayload -> (previous + 1) and 0x0f
        else -> previous
      }
      if (counter != expected) errors.add("pid $pid at $packet: $counter, expected $expected")
      last[pid] = counter
    }
    return errors
  }
}
