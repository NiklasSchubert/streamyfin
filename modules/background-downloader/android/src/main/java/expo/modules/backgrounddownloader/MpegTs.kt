package expo.modules.backgrounddownloader

class TsFormatException(message: String) : Exception(message)

data class SegmentTiming(
  val firstVideoPts90k: Long,
  val lastVideoPts90k: Long,
  /** Median step between distinct video PTS; 0 when the segment holds a single frame. */
  val frameDur90k: Long,
  val firstAudioPts90k: Long?,
)

/**
 * Reads and rewrites the timestamps of an MPEG-TS segment so segments from separate server
 * runs can be appended into one continuous file. Rewrites happen in place: segments are
 * megabytes and this runs once per segment.
 */
object MpegTs {
  const val PTS_WRAP = 1L shl 33

  private const val PACKET_SIZE = 188
  private const val SYNC_BYTE = 0x47
  private const val PAT_PID = 0x0000
  private const val NULL_PID = 0x1fff
  private const val PAT_TABLE_ID = 0x00
  private const val PMT_TABLE_ID = 0x02
  private const val STREAM_TYPE_H264 = 0x1b
  private const val STREAM_TYPE_HEVC = 0x24
  private const val PTS_FIELD_SIZE = 5
  private const val PTS_HALF_RANGE = 1L shl 32
  private const val PREFIX_PTS_BEFORE_DTS = 3
  private const val PREFIX_PTS_ONLY = 2
  private const val PREFIX_DTS = 1

  private class Pes(val ptsOffset: Int, val dtsOffset: Int?)

  /** @throws TsFormatException when no PAT/PMT/video PES is found or the data is not 188-byte aligned */
  fun measure(segment: ByteArray): SegmentTiming {
    requireAligned(segment)
    val pmtPid = findPmtPid(segment) ?: throw TsFormatException("no PAT with a program")
    val (videoPid, audioPid) = findElementaryPids(segment, pmtPid)

    val videoPts = mutableListOf<Long>()
    val audioPts = mutableListOf<Long>()
    forEachPacket(segment) { packet ->
      val pid = pidOf(segment, packet)
      val target = when (pid) {
        videoPid -> videoPts
        audioPid -> audioPts
        else -> return@forEachPacket
      }
      val pes = pesTimestampsAt(segment, packet) ?: return@forEachPacket
      target.add(readTimestamp(segment, pes.ptsOffset))
    }
    if (videoPts.isEmpty()) throw TsFormatException("no video PES with a PTS")

    val reference = videoPts.first()
    val sortedVideo = videoPts.map { unwrapAround(it, reference) }.distinct().sorted()
    val steps = sortedVideo.zipWithNext { earlier, later -> later - earlier }.sorted()
    val frameDur = if (steps.isEmpty()) 0L else steps[steps.size / 2]
    val firstAudio = audioPts.minOfOrNull { unwrapAround(it, reference) }

    return SegmentTiming(
      firstVideoPts90k = wrap(sortedVideo.first()),
      lastVideoPts90k = wrap(sortedVideo.last()),
      frameDur90k = frameDur,
      firstAudioPts90k = firstAudio?.let(::wrap),
    )
  }

  /** Adds delta90k (may be negative) to every PES PTS/DTS and PCR base, mod 2^33, in place. */
  fun shiftTimestamps(segment: ByteArray, delta90k: Long) {
    requireAligned(segment)
    forEachPacket(segment) { packet ->
      pcrOffsetAt(segment, packet)?.let { shiftPcrBase(segment, it, delta90k) }
      val pes = pesTimestampsAt(segment, packet) ?: return@forEachPacket
      val ptsPrefix = if (pes.dtsOffset != null) PREFIX_PTS_BEFORE_DTS else PREFIX_PTS_ONLY
      writeTimestamp(segment, pes.ptsOffset, readTimestamp(segment, pes.ptsOffset) + delta90k, ptsPrefix)
      pes.dtsOffset?.let {
        writeTimestamp(segment, it, readTimestamp(segment, it) + delta90k, PREFIX_DTS)
      }
    }
  }

  /** Renumbers continuity counters per PID continuing from lastCcByPid, in place; updates the map. */
  fun renumberContinuity(segment: ByteArray, lastCcByPid: MutableMap<Int, Int>) {
    requireAligned(segment)
    forEachPacket(segment) { packet ->
      val pid = pidOf(segment, packet)
      if (pid == NULL_PID) return@forEachPacket
      val flagsByte = segment[packet + 3].toInt() and 0xff
      val previous = lastCcByPid[pid]
      // A packet without payload repeats the counter instead of advancing it (ISO 13818-1 2.4.3.3).
      val counter = when {
        previous == null -> flagsByte and 0x0f
        hasPayload(segment, packet) -> (previous + 1) and 0x0f
        else -> previous
      }
      lastCcByPid[pid] = counter
      segment[packet + 3] = ((flagsByte and 0xf0) or counter).toByte()
    }
  }

  private fun requireAligned(segment: ByteArray) {
    if (segment.isEmpty() || segment.size % PACKET_SIZE != 0) {
      throw TsFormatException("length ${segment.size} is not a multiple of $PACKET_SIZE")
    }
    forEachPacket(segment) { packet ->
      if ((segment[packet].toInt() and 0xff) != SYNC_BYTE) {
        throw TsFormatException("no sync byte at offset $packet")
      }
    }
  }

  private inline fun forEachPacket(segment: ByteArray, action: (packet: Int) -> Unit) {
    for (packet in 0 until segment.size step PACKET_SIZE) action(packet)
  }

  private fun u8(segment: ByteArray, offset: Int): Int = segment[offset].toInt() and 0xff

  private fun pidOf(segment: ByteArray, packet: Int): Int =
    ((u8(segment, packet + 1) and 0x1f) shl 8) or u8(segment, packet + 2)

  private fun isPayloadStart(segment: ByteArray, packet: Int): Boolean =
    (u8(segment, packet + 1) and 0x40) != 0

  private fun adaptationFieldControl(segment: ByteArray, packet: Int): Int =
    (u8(segment, packet + 3) shr 4) and 3

  private fun hasPayload(segment: ByteArray, packet: Int): Boolean =
    (adaptationFieldControl(segment, packet) and 1) != 0

  private fun hasAdaptationField(segment: ByteArray, packet: Int): Boolean =
    (adaptationFieldControl(segment, packet) and 2) != 0

  /** Offset of the payload inside the packet, or null when there is none. */
  private fun payloadOffset(segment: ByteArray, packet: Int): Int? {
    if (!hasPayload(segment, packet)) return null
    val headerEnd = packet + 4
    val payload = if (hasAdaptationField(segment, packet)) headerEnd + 1 + u8(segment, headerEnd) else headerEnd
    return payload.takeIf { it < packet + PACKET_SIZE }
  }

  private fun pcrOffsetAt(segment: ByteArray, packet: Int): Int? {
    if (!hasAdaptationField(segment, packet)) return null
    val adaptationLength = u8(segment, packet + 4)
    val hasPcr = adaptationLength >= 7 && (u8(segment, packet + 5) and 0x10) != 0
    return if (hasPcr) packet + 6 else null
  }

  private fun shiftPcrBase(segment: ByteArray, offset: Int, delta90k: Long) {
    val base = (u8(segment, offset).toLong() shl 25) or
      (u8(segment, offset + 1).toLong() shl 17) or
      (u8(segment, offset + 2).toLong() shl 9) or
      (u8(segment, offset + 3).toLong() shl 1) or
      (u8(segment, offset + 4).toLong() shr 7)
    val shifted = wrap(base + delta90k)
    segment[offset] = (shifted shr 25).toByte()
    segment[offset + 1] = (shifted shr 17).toByte()
    segment[offset + 2] = (shifted shr 9).toByte()
    segment[offset + 3] = (shifted shr 1).toByte()
    segment[offset + 4] = (((shifted and 1) shl 7).toInt() or (u8(segment, offset + 4) and 0x7f)).toByte()
  }

  /** Locates PTS/DTS in a PES header that starts in this packet; headers are only read from PUSI packets. */
  private fun pesTimestampsAt(segment: ByteArray, packet: Int): Pes? {
    if (!isPayloadStart(segment, packet)) return null
    val payload = payloadOffset(segment, packet) ?: return null
    val packetEnd = packet + PACKET_SIZE
    val ptsOffset = payload + 9
    if (ptsOffset + PTS_FIELD_SIZE > packetEnd) return null
    val isPesStart = u8(segment, payload) == 0 && u8(segment, payload + 1) == 0 && u8(segment, payload + 2) == 1
    if (!isPesStart) return null
    val flags = u8(segment, payload + 7)
    if ((flags and 0x80) == 0) return null
    val hasDts = (flags and 0x40) != 0
    val dtsOffset = ptsOffset + PTS_FIELD_SIZE
    if (hasDts && dtsOffset + PTS_FIELD_SIZE > packetEnd) return null
    return Pes(ptsOffset, if (hasDts) dtsOffset else null)
  }

  private fun readTimestamp(segment: ByteArray, offset: Int): Long =
    (((u8(segment, offset) shr 1) and 7).toLong() shl 30) or
      (u8(segment, offset + 1).toLong() shl 22) or
      ((u8(segment, offset + 2) shr 1).toLong() shl 15) or
      (u8(segment, offset + 3).toLong() shl 7) or
      (u8(segment, offset + 4).toLong() shr 1)

  private fun writeTimestamp(segment: ByteArray, offset: Int, value: Long, prefix: Int) {
    val v = wrap(value)
    segment[offset] = ((prefix shl 4) or (((v shr 30) and 7).toInt() shl 1) or 1).toByte()
    segment[offset + 1] = (v shr 22).toByte()
    segment[offset + 2] = ((((v shr 15) and 0x7f).toInt() shl 1) or 1).toByte()
    segment[offset + 3] = (v shr 7).toByte()
    segment[offset + 4] = (((v and 0x7f).toInt() shl 1) or 1).toByte()
  }

  private fun wrap(value: Long): Long = Math.floorMod(value, PTS_WRAP)

  /** Places a timestamp within half the wrap range of the reference, so a segment crossing 2^33 stays ordered. */
  private fun unwrapAround(value: Long, reference: Long): Long {
    val difference = wrap(value - reference)
    val signedDifference = if (difference >= PTS_HALF_RANGE) difference - PTS_WRAP else difference
    return reference + signedDifference
  }

  /** Start of the section after the pointer field of a PSI packet, or null when it is not one. */
  private fun sectionStart(segment: ByteArray, packet: Int): Int? {
    if (!isPayloadStart(segment, packet)) return null
    val payload = payloadOffset(segment, packet) ?: return null
    return payload + 1 + u8(segment, payload)
  }

  /** End of the section (exclusive, CRC excluded), bounded by the packet: tables here fit in one packet. */
  private fun sectionEnd(segment: ByteArray, packet: Int, section: Int): Int {
    val sectionLength = ((u8(segment, section + 1) and 0x0f) shl 8) or u8(segment, section + 2)
    return minOf(section + 3 + sectionLength - 4, packet + PACKET_SIZE)
  }

  private fun findPmtPid(segment: ByteArray): Int? {
    forEachPacket(segment) { packet ->
      if (pidOf(segment, packet) != PAT_PID) return@forEachPacket
      val section = sectionStart(segment, packet) ?: return@forEachPacket
      if (section + 8 > packet + PACKET_SIZE || u8(segment, section) != PAT_TABLE_ID) return@forEachPacket
      val end = sectionEnd(segment, packet, section)
      for (entry in section + 8 until end - 3 step 4) {
        val programNumber = (u8(segment, entry) shl 8) or u8(segment, entry + 1)
        if (programNumber != 0) {
          return ((u8(segment, entry + 2) and 0x1f) shl 8) or u8(segment, entry + 3)
        }
      }
    }
    return null
  }

  /** @return the video PID and the first other elementary PID, which carries the audio */
  private fun findElementaryPids(segment: ByteArray, pmtPid: Int): Pair<Int, Int?> {
    forEachPacket(segment) { packet ->
      if (pidOf(segment, packet) != pmtPid) return@forEachPacket
      val section = sectionStart(segment, packet) ?: return@forEachPacket
      if (section + 12 > packet + PACKET_SIZE || u8(segment, section) != PMT_TABLE_ID) return@forEachPacket
      val end = sectionEnd(segment, packet, section)
      val programInfoLength = ((u8(segment, section + 10) and 0x0f) shl 8) or u8(segment, section + 11)
      var videoPid: Int? = null
      var audioPid: Int? = null
      var entry = section + 12 + programInfoLength
      while (entry + 5 <= end) {
        val streamType = u8(segment, entry)
        val pid = ((u8(segment, entry + 1) and 0x1f) shl 8) or u8(segment, entry + 2)
        val esInfoLength = ((u8(segment, entry + 3) and 0x0f) shl 8) or u8(segment, entry + 4)
        val isVideo = streamType == STREAM_TYPE_H264 || streamType == STREAM_TYPE_HEVC
        if (isVideo && videoPid == null) videoPid = pid
        if (!isVideo && audioPid == null) audioPid = pid
        entry += 5 + esInfoLength
      }
      if (videoPid == null) throw TsFormatException("PMT has no H.264 or HEVC stream")
      return videoPid to audioPid
    }
    throw TsFormatException("no PMT on PID $pmtPid")
  }
}
