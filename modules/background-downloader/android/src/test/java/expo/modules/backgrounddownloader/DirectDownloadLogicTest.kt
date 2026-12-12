package expo.modules.backgrounddownloader

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class DirectDownloadLogicTest {
  private val logic = DirectDownloadLogic
  private val lastModified = "Sat, 12 Dec 2026 10:00:00 GMT"

  // A dropped connection deleted the partial file and the download failed: 300 MB from Japan
  // started over from the first byte, by hand.
  @Test
  fun asksForTheRestOfAPartialFileIfItIsStillTheSameFile() {
    assertEquals(
      mapOf("Range" to "bytes=1000-", "If-Range" to lastModified),
      logic.rangeHeaders(1_000, lastModified)
    )
  }

  @Test
  fun asksForTheWholeFileWithoutAPartialFileOrAValidator() {
    assertEquals(emptyMap<String, String>(), logic.rangeHeaders(0, lastModified))
    assertEquals(emptyMap<String, String>(), logic.rangeHeaders(1_000, null))
  }

  @Test
  fun validatesWithAStrongETagBeforeTheDate() {
    assertEquals("\"abc\"", logic.validatorOf("\"abc\"", lastModified))
    assertEquals(lastModified, logic.validatorOf("W/\"abc\"", lastModified))
    assertEquals(lastModified, logic.validatorOf(null, lastModified))
    assertEquals(null, logic.validatorOf(null, null))
  }

  @Test
  fun appendsWhatTheServerSendsFromTheEndOfThePartialFile() {
    assertEquals(
      RangeAnswer.Append(279_532_908),
      logic.answer(206, 1_000, "bytes 1000-279532907/279532908", 279_531_908)
    )
  }

  @Test
  fun appendsWithAnUnknownTotal() {
    assertEquals(RangeAnswer.Append(null), logic.answer(206, 1_000, "bytes 1000-1999/*", 1_000))
  }

  @Test
  fun dropsThePartialFileWhenTheRangeSentStartsElsewhere() {
    assertEquals(RangeAnswer.DropPartial, logic.answer(206, 1_000, "bytes 0-999/2000", 1_000))
    assertEquals(RangeAnswer.DropPartial, logic.answer(206, 1_000, null, 1_000))
  }

  // If-Range: a file changed on the server since is sent whole, and the partial file is not of it.
  @Test
  fun takesAWholeFileAnswerAsAFreshStart() {
    assertEquals(RangeAnswer.WholeFile(2_000), logic.answer(200, 1_000, null, 2_000))
    assertEquals(RangeAnswer.WholeFile(null), logic.answer(200, 0, null, -1))
  }

  @Test
  fun dropsThePartialFileWhenTheServerCannotSendItsRest() {
    assertEquals(RangeAnswer.DropPartial, logic.answer(416, 2_000, "bytes */2000", 0))
  }

  @Test
  fun triesAgainAfterAServerError() {
    assertEquals(RangeAnswer.Retry, logic.answer(503, 1_000, null, 0))
  }

  @Test
  fun failsWhenTheServerRefuses() {
    assertTrue(logic.answer(401, 0, null, 0) is RangeAnswer.Fail)
    assertTrue(logic.answer(403, 0, null, 0) is RangeAnswer.Fail)
    assertTrue(logic.answer(404, 0, null, 0) is RangeAnswer.Fail)
  }
}
