package expo.modules.backgrounddownloader

internal class HlsPlaylistException(message: String) : Exception(message)

internal data class MediaPlaylist(
  val firstSegmentUrl: String,
  val firstSegmentSeconds: Double
)

/** Jellyfin's dynamic HLS playlists and segment URLs. Free of Android types for JVM tests. */
internal object HlsPlaylist {
  const val INDEX_PLACEHOLDER = "{index}"

  private const val STREAM_INF = "#EXT-X-STREAM-INF"
  private const val EXTINF = "#EXTINF:"
  private val SEGMENT_INDEX_IN_PATH = Regex("/(\\d+)(\\.[A-Za-z0-9]+)$")
  private val API_KEY_NAMES = setOf("api_key", "apikey")

  /** @throws HlsPlaylistException when the master playlist names no variant */
  fun variantUrl(masterText: String, masterUrl: String): String {
    val lines = masterText.lines().map { it.trim() }
    val streamInf = lines.indexOfFirst { it.startsWith(STREAM_INF) }
    val uri = lines.drop(streamInf + 1).firstOrNull { it.isNotEmpty() && !it.startsWith("#") }
    if (streamInf < 0 || uri == null) throw HlsPlaylistException("Master playlist has no variant")
    return resolve(masterUrl, uri)
  }

  /** @throws HlsPlaylistException when the media playlist has no segment */
  fun mediaPlaylist(text: String, playlistUrl: String): MediaPlaylist {
    val lines = text.lines().map { it.trim() }
    val extinf = lines.indexOfFirst { it.startsWith(EXTINF) }
    if (extinf < 0) throw HlsPlaylistException("Media playlist has no segment")
    val seconds = lines[extinf].removePrefix(EXTINF).substringBefore(',').trim().toDoubleOrNull()
      ?: throw HlsPlaylistException("Unreadable #EXTINF: ${lines[extinf]}")
    val uri = lines.drop(extinf + 1).firstOrNull { it.isNotEmpty() && !it.startsWith("#") }
      ?: throw HlsPlaylistException("Media playlist has no segment URI")
    return MediaPlaylist(resolve(playlistUrl, uri), seconds)
  }

  /** @throws HlsPlaylistException when the URL has no numbered segment file in its path */
  fun segmentTemplate(firstSegmentUrl: String): String {
    val path = firstSegmentUrl.substringBefore('?')
    val query = firstSegmentUrl.removePrefix(path)
    val match = SEGMENT_INDEX_IN_PATH.find(path)
      ?: throw HlsPlaylistException("Segment URL has no index: ${redactCredentials(firstSegmentUrl)}")
    val templatePath = path.substring(0, match.range.first) + "/" + INDEX_PLACEHOLDER + match.groupValues[2]
    return templatePath + query
  }

  fun segmentUrl(template: String, index: Int, sessionId: String, runtimeTicks: Long): String {
    val withIndex = template.replace(INDEX_PLACEHOLDER, index.toString())
    val withSession = withQueryParam(withIndex, "PlaySessionId", sessionId)
    return withQueryParam(withSession, "runtimeTicks", runtimeTicks.toString())
  }

  /** Jellyfin 12.4 rejects the device-only form, so both ids are always sent. */
  fun stopEncodingUrl(template: String, deviceId: String, sessionId: String): String {
    val path = template.substringBefore('?')
    val videosAt = path.indexOf("/videos/", ignoreCase = true)
    if (videosAt < 0) throw HlsPlaylistException("Segment URL is not under /Videos/")
    val base = path.substring(0, videosAt)
    val apiKey = queryParamEntry(template, API_KEY_NAMES)
    val auth = apiKey?.let { (name, value) -> "&$name=$value" } ?: ""
    return "$base/Videos/ActiveEncodings?deviceId=${encode(deviceId)}&playSessionId=${encode(sessionId)}$auth"
  }

  fun queryParam(url: String, name: String): String? =
    queryParamEntry(url, setOf(name.lowercase()))?.second?.let(::decode)

  private fun queryParamEntry(url: String, lowercaseNames: Set<String>): Pair<String, String>? {
    val query = url.substringAfter('?', "").substringBefore('#')
    return query.split('&')
      .map { it.substringBefore('=') to it.substringAfter('=', "") }
      .firstOrNull { (key, _) -> key.lowercase() in lowercaseNames }
  }

  private fun withQueryParam(url: String, name: String, value: String): String {
    val path = url.substringBefore('?')
    val query = url.substringAfter('?', "")
    val kept = query.split('&').filter { it.isNotEmpty() && !it.substringBefore('=').equals(name, ignoreCase = true) }
    val params = kept + "$name=${encode(value)}"
    return path + "?" + params.joinToString("&")
  }

  private fun resolve(baseUrl: String, reference: String): String {
    if (reference.startsWith("http://", ignoreCase = true) || reference.startsWith("https://", ignoreCase = true)) {
      return reference
    }
    val basePath = baseUrl.substringBefore('?')
    if (reference.startsWith("/")) {
      val authorityEnd = basePath.indexOf('/', basePath.indexOf("://") + 3)
      val origin = if (authorityEnd < 0) basePath else basePath.substring(0, authorityEnd)
      return origin + reference
    }
    return basePath.substringBeforeLast('/') + "/" + reference
  }

  private fun encode(value: String): String = java.net.URLEncoder.encode(value, "UTF-8")

  private fun decode(value: String): String = java.net.URLDecoder.decode(value, "UTF-8")
}
