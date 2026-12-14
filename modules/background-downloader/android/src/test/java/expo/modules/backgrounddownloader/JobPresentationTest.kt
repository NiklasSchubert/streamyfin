package expo.modules.backgrounddownloader

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class JobPresentationTest {
  private val texts = NotificationTexts()
  private val plan = JobPlan(subtitles = 2, sheets = 30)
  private val megabytes: (Long) -> String = { "${it / 1_000_000} MB" }

  private fun present(stage: JobStage, wait: JobWait? = null, queued: Int = 0, jobPlan: JobPlan = plan) =
    JobPresentation.present(stage, wait, jobPlan, queued, texts, megabytes)

  @Test
  fun givesTheVideoNearlyAllOfTheBar() {
    assertEquals(listOf(10, 930, 60), JobPresentation.segments(plan))
    assertEquals(listOf(1000), JobPresentation.segments(JobPlan(0, 0)))
    assertEquals(listOf(900, 100), JobPresentation.segments(JobPlan(0, 500)))
  }

  @Test
  fun fillsTheBarThroughEachPartInTurn() {
    assertEquals(5, present(JobStage.Subtitles(2, 2)).progress)
    assertEquals(10 + 465, present(JobStage.Video(fraction = 0.5)).progress)
    assertEquals(10 + 930 + 20, present(JobStage.Previews(11, 30)).progress)
  }

  @Test
  fun saysWhatTheJobFetches() {
    assertEquals("Fetching subtitles, 1 of 2", present(JobStage.Subtitles(1, 2)).text)
    assertEquals("Fetching previews, 4 of 30", present(JobStage.Previews(4, 30)).text)
    assertEquals("1/2", present(JobStage.Subtitles(1, 2)).chip)
  }

  @Test
  fun givesTheVideosSizeAndSpeedWhenItKnowsThem() {
    val known = JobStage.Video(200_000_000, 800_000_000, 0.25, 4_000_000)
    assertEquals("200 MB of 800 MB · 4 MB/s", present(known).text)
    assertEquals("25%", present(known).chip)
    assertEquals("200 MB of 800 MB", present(known.copy(bytesPerSecond = null)).text)
    assertEquals("200 MB · 4 MB/s", present(known.copy(bytesTotal = null)).text)
    assertEquals("200 MB", present(known.copy(bytesTotal = null, bytesPerSecond = null)).text)
  }

  @Test
  fun runsTheBarWithoutAnEndForAVideoOfUnknownLength() {
    val unknown = present(JobStage.Video(200_000_000))

    assertTrue(unknown.indeterminate)
    assertEquals("…", unknown.chip)
    assertFalse(present(JobStage.Video(fraction = 0.1)).indeterminate)
  }

  // "Waiting for data" with a frozen bar was all a lost connection showed.
  @Test
  fun saysWhyItWaitsAndPausesTheTracker() {
    val offline = present(JobStage.Video(fraction = 0.4), JobWait.Network)
    val retrying = present(JobStage.Subtitles(1, 2), JobWait.Retrying(untilMs = 99_000))

    assertEquals("Waiting for a network…", offline.text)
    assertEquals("Offline", offline.chip)
    assertTrue(offline.paused)
    assertEquals(10 + 372, offline.progress)
    assertEquals("Connection lost, trying again…", retrying.text)
    assertNull(retrying.chip)
    assertEquals(99_000L, retrying.countdownUntilMs)
    assertTrue(retrying.paused)
  }

  @Test
  fun runsTheBarWithoutAnEndWhileTheServerPreparesATranscode() {
    val preparing = present(JobStage.Video(), JobWait.ServerPreparing)

    assertTrue(preparing.indeterminate)
    assertFalse(preparing.paused)
    assertEquals("The server is preparing the video…", preparing.text)
  }

  @Test
  fun namesTheDownloadsWaitingBehindThisOne() {
    assertNull(present(JobStage.Video(), queued = 0).subText)
    assertEquals("Queued after this: 3", present(JobStage.Video(), queued = 3).subText)
  }

  @Test
  fun keepsTheChipShort() {
    val wordy = NotificationTexts(chipOffline = "Hors ligne")

    val chip = JobPresentation.present(JobStage.Video(), JobWait.Network, plan, 0, wordy, megabytes).chip

    assertEquals("Hors li", chip)
  }

  @Test
  fun takesTheAppsWordsAndFallsBackToEnglishForAMissingOne() {
    val texts = NotificationTexts.from(
      mapOf(
        "itemId" to "item-1",
        "notification" to mapOf(
          "link" to "streamyfin://downloads",
          "subtitles" to "Untertitel {index} von {total}",
          "waitingForNetwork" to ""
        )
      )
    )

    assertEquals("streamyfin://downloads", texts.link)
    assertEquals("Untertitel {index} von {total}", texts.subtitles)
    assertEquals("Waiting for a network…", texts.waitingForNetwork)
    assertEquals(NotificationTexts(), NotificationTexts.from(null))
  }
}
