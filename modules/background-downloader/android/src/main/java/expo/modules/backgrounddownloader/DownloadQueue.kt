package expo.modules.backgrounddownloader

/** What came of trying to start a queued download. */
internal sealed class QueueStart {
  class Started(val taskId: Int) : QueueStart()

  /** Cannot start for now through no fault of its own, so it keeps its place. */
  object Deferred : QueueStart()

  class Failed(val error: String) : QueueStart()
}

/**
 * Downloads waiting for their turn. Free of Android types so a JVM test can pin it.
 *
 * A download that cannot start is reported and dropped, never left in the way of the ones
 * behind it: a start that threw used to leave a task behind that never ran, and every later
 * download waited on it until the app was restarted.
 *
 * Not thread-safe: the module holds its state lock around every call.
 */
internal class DownloadQueue<T> {
  private val waiting = mutableListOf<T>()

  val items: List<T>
    get() = waiting.toList()

  val size: Int
    get() = waiting.size

  fun add(item: T) {
    waiting.add(item)
  }

  fun removeAll(predicate: (T) -> Boolean) {
    waiting.removeAll(predicate)
  }

  fun clear() {
    waiting.clear()
  }

  /**
   * Starts the first waiting download that can start, in order. A deferred one stops the run
   * and stays first, so the queue keeps its order.
   *
   * @return the started download and its task id, or null when none started
   */
  fun startNext(start: (T) -> QueueStart, onFailed: (T, String) -> Unit): Pair<T, Int>? {
    while (waiting.isNotEmpty()) {
      val next = waiting.first()
      when (val result = start(next)) {
        is QueueStart.Started -> {
          waiting.removeAt(0)
          return next to result.taskId
        }
        is QueueStart.Deferred -> return null
        is QueueStart.Failed -> {
          waiting.removeAt(0)
          onFailed(next, result.error)
        }
      }
    }
    return null
  }
}
