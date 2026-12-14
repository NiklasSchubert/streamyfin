package expo.modules.backgrounddownloader

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class JobPhaseTest {
  private var now = 1_000_000L
  private fun tracker(plan: JobPlan = JobPlan(subtitles = 2, sheets = 3)) = JobPhaseTracker(plan) { now }

  @Test
  fun startsWithTheFirstSubtitleWhenThereAreAny() {
    assertEquals(JobPhaseEvent("subtitles", 1, 2, null), tracker().event())
    assertEquals(JobPhaseEvent("video", null, null, null), tracker(JobPlan(0, 3)).event())
  }

  @Test
  fun followsTheJobFromItsSubtitlesThroughItsVideoToItsPreviews() {
    val job = tracker()

    job.subtitleStarted(1)
    val subtitle = job.event()
    job.videoStarted(segmented = false)
    job.videoProgress(500, 1_000, 0.5)
    val video = job.event()
    job.previewStarted(2)

    assertEquals(JobPhaseEvent("subtitles", 2, 2, null), subtitle)
    assertEquals(JobPhaseEvent("video", null, null, null), video)
    assertEquals(JobPhaseEvent("previews", 3, 3, null), job.event())
  }

  @Test
  fun saysWhyItWaitsUntilTheTransferGoesOn() {
    val job = tracker()

    job.waitingForNetwork()
    assertEquals("network", job.event().wait)
    job.retrying(4_000)
    assertEquals(JobWait.Retrying(now + 4_000), job.wait)
    job.resumed()

    assertNull(job.wait)
  }

  // A transcode sends nothing while the server's encoder starts, which read as a stalled download.
  @Test
  fun saysTheServerIsPreparingATranscodeUntilItsFirstSegmentArrives() {
    val job = tracker(JobPlan(0, 0))

    job.videoStarted(segmented = true)
    assertEquals("server_preparing", job.event().wait)
    job.videoProgress(2_000_000, null, 0.01)

    assertNull(job.wait)
  }

  @Test
  fun keepsSayingSoForATranscodeResumedFromItsCheckpointUntilItGetsFurther() {
    val job = tracker(JobPlan(0, 0))
    job.videoStarted(segmented = true)

    job.videoRestored(50_000_000)
    job.videoProgress(50_000_000, null, 0.5)
    assertEquals(JobWait.ServerPreparing, job.wait)
    assertEquals(0.5, (job.stage as JobStage.Video).fraction!!, 0.0)
    job.retrying(1_000)
    job.resumed()
    assertEquals(JobWait.ServerPreparing, job.wait)
    job.videoProgress(52_000_000, null, 0.52)

    assertNull(job.wait)
  }

  @Test
  fun measuresTheVideosSpeedOnceItSpansACoupleOfSeconds() {
    val job = tracker(JobPlan(0, 0))
    job.videoStarted(segmented = false)

    job.videoProgress(0, 10_000_000, 0.0)
    now += 500
    job.videoProgress(1_000_000, 10_000_000, 0.1)
    assertNull((job.stage as JobStage.Video).bytesPerSecond)
    now += 1_500
    job.videoProgress(4_000_000, 10_000_000, 0.4)

    assertEquals(2_000_000L, (job.stage as JobStage.Video).bytesPerSecond)
  }

  @Test
  fun forgetsTheSpeedOfATransferThatStartedOver() {
    val window = SpeedWindow()
    window.add(0, 0)
    window.add(3_000, 3_000_000)

    window.add(4_000, 0)

    assertNull(window.bytesPerSecond())
  }

  @Test
  fun averagesOverTheLastFewSecondsOnly() {
    val window = SpeedWindow(windowMs = 10_000, minSpanMs = 2_000)
    window.add(0, 0)
    window.add(10_000, 100_000_000)
    window.add(20_000, 110_000_000)

    assertEquals(1_000_000L, window.bytesPerSecond())
  }
}
