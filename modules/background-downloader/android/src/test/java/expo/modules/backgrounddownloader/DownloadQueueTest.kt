package expo.modules.backgrounddownloader

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class DownloadQueueTest {
  private val queue = DownloadQueue<String>()
  private val attempts = mutableListOf<String>()
  private val failures = mutableListOf<Pair<String, String>>()

  private fun startNext(answers: Map<String, QueueStart>): Pair<String, Int>? =
    queue.startNext(
      start = { item ->
        attempts += item
        answers.getValue(item)
      },
      onFailed = { item, error -> failures += item to error }
    )

  @Test
  fun startsTheFirstWaitingDownloadOnly() {
    queue.add("a")
    queue.add("b")

    val started = startNext(mapOf("a" to QueueStart.Started(7)))

    assertEquals("a" to 7, started)
    assertEquals(listOf("a"), attempts)
    assertEquals(listOf("b"), queue.items)
  }

  // A start that threw used to leave the download in the way of every later one until the app
  // was restarted.
  @Test
  fun reportsAFailedStartAndStartsTheNextOne() {
    queue.add("a")
    queue.add("b")

    val started = startNext(mapOf("a" to QueueStart.Failed("bad header"), "b" to QueueStart.Started(8)))

    assertEquals("b" to 8, started)
    assertEquals(listOf("a" to "bad header"), failures)
    assertEquals(emptyList<String>(), queue.items)
  }

  @Test
  fun reportsEveryDownloadWhenNoneCanStart() {
    queue.add("a")
    queue.add("b")

    val started = startNext(mapOf("a" to QueueStart.Failed("x"), "b" to QueueStart.Failed("y")))

    assertNull(started)
    assertEquals(listOf("a" to "x", "b" to "y"), failures)
    assertEquals(0, queue.size)
  }

  // Android 12+ refuses the download service while the app is in the background; the download
  // waits for the foreground instead of failing, and the ones behind it keep their order.
  @Test
  fun keepsADeferredDownloadFirstAndStartsNothingBehindIt() {
    queue.add("a")
    queue.add("b")

    val started = startNext(mapOf("a" to QueueStart.Deferred, "b" to QueueStart.Started(9)))

    assertNull(started)
    assertEquals(listOf("a"), attempts)
    assertEquals(emptyList<Pair<String, String>>(), failures)
    assertEquals(listOf("a", "b"), queue.items)
  }

  @Test
  fun startsADeferredDownloadOnTheNextTry() {
    queue.add("a")
    startNext(mapOf("a" to QueueStart.Deferred))

    val started = startNext(mapOf("a" to QueueStart.Started(3)))

    assertEquals("a" to 3, started)
    assertEquals(0, queue.size)
  }

  @Test
  fun startsNothingWhenEmpty() {
    assertNull(startNext(emptyMap()))
    assertEquals(emptyList<String>(), attempts)
  }
}
