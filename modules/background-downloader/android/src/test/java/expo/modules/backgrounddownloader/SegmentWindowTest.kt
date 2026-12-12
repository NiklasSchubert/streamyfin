package expo.modules.backgrounddownloader

import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Test

class SegmentWindowTest {
  private class FakeFetch(override val request: SegmentRequest) : SegmentFetch {
    var cancelled = false

    override fun cancel() {
      cancelled = true
    }
  }

  private val sent = mutableListOf<FakeFetch>()
  private val window = SegmentWindow { request -> FakeFetch(request).also(sent::add) }

  private fun requestAt(index: Int, runtimeTicks: Long = 1_000) =
    SegmentRequest(index, runtimeTicks, usedPlainFormula = false)

  @Test
  fun asksForTheSegmentsAfterTheHeadUntilTheWindowIsFull() {
    val head = window.head(requestAt(10), width = 4)

    assertSame(sent.first(), head)
    assertEquals(listOf(10, 11, 12, 13), sent.map { it.request.index })
  }

  @Test
  fun asksTheSegmentsAheadWithTheHeadsRestartTime() {
    window.head(requestAt(10, runtimeTicks = 42), width = 3)

    assertEquals(listOf(42L, 42L, 42L), sent.map { it.request.runtimeTicks })
  }

  @Test
  fun handsOutTheNextSegmentAfterACommitAndTopsTheWindowUp() {
    window.head(requestAt(10), width = 3)
    window.advance()

    val head = window.head(requestAt(11), width = 3)

    assertSame(sent[1], head)
    assertEquals(listOf(10, 11, 12, 13), sent.map { it.request.index })
  }

  @Test
  fun asksForOneSegmentAtATimeWhenTheWidthIsOne() {
    window.head(requestAt(10), width = 1)
    window.advance()
    window.head(requestAt(11), width = 1)

    assertEquals(listOf(10, 11), sent.map { it.request.index })
  }

  @Test
  fun cancelsEverySegmentInFlightOnClear() {
    window.head(requestAt(10), width = 4)

    window.clear()

    assertEquals(listOf(true, true, true, true), sent.map { it.cancelled })
  }

  // After a resume the next segment is asked for anew, with the restart time of the new run.
  @Test
  fun dropsAWindowThatDoesNotStartAtTheRequestedSegment() {
    window.head(requestAt(10), width = 2)

    val head = window.head(requestAt(7, runtimeTicks = 99), width = 1)

    assertEquals(listOf(true, true, false), sent.map { it.cancelled })
    assertEquals(requestAt(7, runtimeTicks = 99), head.request)
  }
}
