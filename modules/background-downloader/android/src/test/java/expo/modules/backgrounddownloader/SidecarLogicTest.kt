package expo.modules.backgrounddownloader

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SidecarLogicTest {
  private fun sidecar(name: String, kind: SidecarKind = SidecarKind.SUBTITLE, required: Boolean = false) =
    Sidecar("https://jellyfin.example/$name", "/documents/$name", kind, required)

  private val noDelay: (Int) -> Long = { it.toLong() }

  @Test
  fun fetchesThePickedSubtitleFirstAndTheOtherSubtitlesInTheirOrderBeforeTheVideo() {
    val english = sidecar("en.srt")
    val french = sidecar("fr.srt", required = true)
    val german = sidecar("de.srt")
    val sheet = sidecar("trickplay/0.jpg", SidecarKind.TRICKPLAY)

    assertEquals(
      listOf(french, english, german),
      SidecarLogic.beforeVideo(listOf(english, sheet, french, german))
    )
  }

  // Previews are optional: on a slow link they must not hold the video back.
  @Test
  fun leavesTrickplaySheetsForAfterTheVideo() {
    val english = sidecar("en.srt")
    val sheets = listOf(sidecar("t/0.jpg", SidecarKind.TRICKPLAY), sidecar("t/1.jpg", SidecarKind.TRICKPLAY))

    assertEquals(sheets, SidecarLogic.afterVideo(listOf(english) + sheets))
  }

  @Test
  fun savesASuccessfulAnswerTriesAServerFailureAgainAndTakesARefusalAsFinal() {
    assertEquals(SidecarAnswer.Save, SidecarLogic.answer(200))
    assertEquals(SidecarAnswer.Retry, SidecarLogic.answer(500))
    assertEquals(SidecarAnswer.Retry, SidecarLogic.answer(503))
    assertEquals(SidecarAnswer.Fail("Server refused the file (HTTP 404)"), SidecarLogic.answer(404))
    assertEquals(SidecarAnswer.Fail("Server refused the file (HTTP 401)"), SidecarLogic.answer(401))
  }

  @Test
  fun endsTheJobWhenThePickedSubtitleIsGivenUpAndGoesOnWithoutAnyOther() {
    assertEquals(
      SidecarRun.Failed(SidecarLogic.REQUIRED_SUBTITLE_UNAVAILABLE, "HTTP error: 500"),
      SidecarLogic.givenUp(sidecar("fr.srt", required = true), "HTTP error: 500")
    )
    assertNull(SidecarLogic.givenUp(sidecar("en.srt"), "HTTP error: 500"))
  }

  @Test
  fun backsOffAfterEachLostConnectionAndGivesUpAfterTheVideosBudget() {
    val retries = SidecarRetries(required = true, serverGaveUpEarlier = false, delayMs = noDelay)
    val decisions = (1..DirectDownloadLogic.MAX_FAILURES_WITHOUT_PROGRESS).map {
      retries.afterConnectionLoss(progressed = false)
    }

    assertEquals((1..9).map { SidecarRetry.After(it.toLong()) }, decisions.dropLast(1))
    assertEquals(SidecarRetry.GiveUp, decisions.last())
  }

  // A connection that delivered part of the file before it dropped is not one that is down.
  @Test
  fun countsAgainFromOneWhenTheConnectionDeliveredSomethingBeforeItDropped() {
    val retries = SidecarRetries(required = false, serverGaveUpEarlier = false, delayMs = noDelay)
    repeat(5) { retries.afterConnectionLoss(progressed = false) }

    assertEquals(SidecarRetry.After(1), retries.afterConnectionLoss(progressed = true))
  }

  @Test
  fun givesTheServerTheSameBudgetForASubtitleItIsStillExtracting() {
    val retries = SidecarRetries(required = false, serverGaveUpEarlier = false, delayMs = noDelay)
    val decisions = (1..DirectDownloadLogic.MAX_FAILURES_WITHOUT_PROGRESS).map { retries.afterServerError() }

    assertEquals(SidecarRetry.After(1), decisions.first())
    assertEquals(SidecarRetry.GiveUp, decisions.last())
    assertTrue(retries.gaveUpOnServerErrors)
  }

  // A server that is not extracting would otherwise cost every optional subtitle the whole budget,
  // minutes each, before the video starts.
  @Test
  fun triesTheServerOnceForAnOptionalSidecarOnceItGaveUpOnAnEarlierOne() {
    val optional = SidecarRetries(required = false, serverGaveUpEarlier = true, delayMs = noDelay)
    val required = SidecarRetries(required = true, serverGaveUpEarlier = true, delayMs = noDelay)

    assertEquals(SidecarRetry.GiveUp, optional.afterServerError())
    assertEquals(SidecarRetry.After(1), required.afterServerError())
  }

  @Test
  fun keepsTheFullBudgetForLostConnectionsAfterTheServerGaveUp() {
    val retries = SidecarRetries(required = false, serverGaveUpEarlier = true, delayMs = noDelay)

    assertEquals(SidecarRetry.After(1), retries.afterConnectionLoss(progressed = false))
    assertFalse(retries.gaveUpOnServerErrors)
  }

  @Test
  fun neverWritesItsHeadersWhereALogCouldShowThem() {
    val subtitle = Sidecar(
      "https://jellyfin.example/sub.srt",
      "/documents/movie_subtitle_2.srt",
      SidecarKind.SUBTITLE,
      required = true,
      headers = mapOf("Authorization" to "MediaBrowser Token=\"SECRET\"")
    )

    assertEquals("subtitle movie_subtitle_2.srt", subtitle.toString())
  }
}
