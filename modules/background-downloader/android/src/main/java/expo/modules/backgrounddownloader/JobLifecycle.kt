package expo.modules.backgrounddownloader

/**
 * A stop either reaches a job that will still act on it, or learns the job has ended and must
 * clean up itself. Without this, a cancel arriving between a job's last check and its exit is
 * lost and the partial file stays behind to be resumed.
 */
internal class JobLifecycle {
  private var ended = false
  private var discardRequested = false

  @Volatile
  var stopRequested = false
    private set

  /** @return false when the job has already ended, so the caller has to clean up */
  @Synchronized
  fun requestStop(discard: Boolean): Boolean {
    if (ended) return false
    if (discard) discardRequested = true
    stopRequested = true
    return true
  }

  /** @return whether a discard was requested before the job ended */
  @Synchronized
  fun end(): Boolean {
    ended = true
    return discardRequested
  }
}
