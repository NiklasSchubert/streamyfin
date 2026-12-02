package expo.modules.backgrounddownloader

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class JobLifecycleTest {
  @Test
  fun aDiscardBeforeTheEndIsHandedToTheJob() {
    val lifecycle = JobLifecycle()

    assertTrue(lifecycle.requestStop(discard = true))
    assertTrue(lifecycle.stopRequested)
    assertTrue(lifecycle.end())
  }

  @Test
  fun aStopAfterTheEndIsRefusedSoTheCallerCleansUp() {
    val lifecycle = JobLifecycle()
    assertFalse(lifecycle.end())

    assertFalse(lifecycle.requestStop(discard = true))
    assertFalse(lifecycle.end())
  }

  @Test
  fun aPlainStopDoesNotDiscard() {
    val lifecycle = JobLifecycle()

    assertTrue(lifecycle.requestStop(discard = false))
    assertFalse(lifecycle.end())
  }
}
