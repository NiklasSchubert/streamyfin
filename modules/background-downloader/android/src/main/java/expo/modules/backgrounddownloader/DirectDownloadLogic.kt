package expo.modules.backgrounddownloader

/** What to do with the answer to a request for the rest of a file. */
internal sealed class RangeAnswer {
  /** The server sends the bytes after the partial file. */
  data class Append(val totalBytes: Long?) : RangeAnswer()

  /** The server sends the whole file: it ignored the range, or the file changed since. */
  data class WholeFile(val totalBytes: Long?) : RangeAnswer()

  /** The partial file cannot be continued from this answer; it goes, and the file is asked again. */
  object DropPartial : RangeAnswer()

  object Retry : RangeAnswer()

  data class Fail(val message: String) : RangeAnswer()
}

/**
 * The decisions of an original-file download that continues where its partial file ends after a
 * dropped connection or an app kill, free of I/O and Android types so the JVM tests can pin it.
 */
internal object DirectDownloadLogic {
  /** Tries in a row that brought no new byte before the download fails. */
  const val MAX_FAILURES_WITHOUT_PROGRESS = 10

  private const val HTTP_OK = 200
  private const val HTTP_PARTIAL_CONTENT = 206
  private const val HTTP_RANGE_NOT_SATISFIABLE = 416
  private const val HTTP_SERVER_ERROR = 500
  private val TERMINAL_HTTP_CODES = setOf(401, 403, 404)
  private val CONTENT_RANGE = Regex("""^bytes (\d+)-(\d+)/(\d+|\*)$""")

  /**
   * The part of the file a request asks for. Without a validator the partial file cannot be
   * matched to the file on the server, and the whole file is asked for.
   */
  fun rangeHeaders(partLength: Long, validator: String?): Map<String, String> {
    if (partLength <= 0 || validator == null) return emptyMap()
    return mapOf("Range" to "bytes=$partLength-", "If-Range" to validator)
  }

  /**
   * What identifies the version of the file a response carries: a strong ETag, else its
   * Last-Modified date. A weak ETag cannot validate a range (RFC 9110 13.1.5).
   */
  fun validatorOf(eTag: String?, lastModified: String?): String? {
    val strongETag = eTag?.takeUnless { it.startsWith("W/") }
    return strongETag ?: lastModified
  }

  fun answer(code: Int, partLength: Long, contentRange: String?, contentLength: Long): RangeAnswer {
    val knownLength = contentLength.takeIf { it >= 0 }
    return when {
      code == HTTP_PARTIAL_CONTENT -> partialAnswer(partLength, contentRange)
      code == HTTP_OK -> RangeAnswer.WholeFile(knownLength)
      // The partial file is as long as the file or longer, or the range is otherwise off.
      code == HTTP_RANGE_NOT_SATISFIABLE -> RangeAnswer.DropPartial
      code >= HTTP_SERVER_ERROR -> RangeAnswer.Retry
      code in TERMINAL_HTTP_CODES -> RangeAnswer.Fail("Server refused the download (HTTP $code)")
      else -> RangeAnswer.Fail("HTTP error: $code")
    }
  }

  private fun partialAnswer(partLength: Long, contentRange: String?): RangeAnswer {
    val match = contentRange?.trim()?.let(CONTENT_RANGE::matchEntire) ?: return RangeAnswer.DropPartial
    val (start, _, total) = match.destructured
    if (start.toLong() != partLength) return RangeAnswer.DropPartial
    return RangeAnswer.Append(total.toLongOrNull())
  }
}
