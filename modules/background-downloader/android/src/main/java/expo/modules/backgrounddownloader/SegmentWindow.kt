package expo.modules.backgrounddownloader

/** A segment request on its way, sent before the segments ahead of it are committed. */
internal interface SegmentFetch {
  val request: SegmentRequest

  fun cancel()
}

/**
 * The segment requests in flight, in index order. Each one waits a round trip before its first
 * byte; asking for the next segments while one is received keeps the connection busy instead of
 * idle for half of every segment on a distant link.
 *
 * Bodies may arrive in any order, but are handed out from the head only, so segments are still
 * committed one after another, exactly as a single request at a time would.
 *
 * Not thread-safe: the job's own thread is its only user.
 */
internal class SegmentWindow<F : SegmentFetch>(private val send: (SegmentRequest) -> F) {
  private val inFlight = ArrayDeque<F>()

  /**
   * The fetch of `request`, with the segments after it sent until `width` are in flight. Requests
   * ahead of the head carry its restart time: the server only reads that when it has to start an
   * encode, and a segment from such a restart fails the continuity check like any other.
   *
   * A window that does not start at `request` is cancelled first.
   */
  fun head(request: SegmentRequest, width: Int): F {
    if (inFlight.firstOrNull()?.request?.index != request.index) clear()
    if (inFlight.isEmpty()) inFlight.addLast(send(request))
    while (inFlight.size < width) {
      val last = inFlight.last().request
      inFlight.addLast(send(last.copy(index = last.index + 1)))
    }
    return inFlight.first()
  }

  /** The head was committed; the next segment becomes the head. */
  fun advance() {
    inFlight.removeFirstOrNull()
  }

  /** Cancels every request in flight, for a resume or the end of the job. */
  fun clear() {
    inFlight.forEach { it.cancel() }
    inFlight.clear()
  }
}
