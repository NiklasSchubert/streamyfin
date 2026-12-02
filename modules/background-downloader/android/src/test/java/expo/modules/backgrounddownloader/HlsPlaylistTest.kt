package expo.modules.backgrounddownloader

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class HlsPlaylistTest {
  private val masterUrl =
    "https://jf.example/jellyfin/videos/item-1/master.m3u8?DeviceId=dev-1&MediaSourceId=src&PlaySessionId=play-1&ApiKey=SECRET"

  private val master = """
    #EXTM3U
    #EXT-X-STREAM-INF:BANDWIDTH=8000000,AVERAGE-BANDWIDTH=8000000,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1920x1080
    main.m3u8?DeviceId=dev-1&MediaSourceId=src&PlaySessionId=play-1&ApiKey=SECRET
  """.trimIndent()

  private val variantUrl =
    "https://jf.example/jellyfin/videos/item-1/main.m3u8?DeviceId=dev-1&MediaSourceId=src&PlaySessionId=play-1&ApiKey=SECRET"

  private val media = """
    #EXTM3U
    #EXT-X-PLAYLIST-TYPE:VOD
    #EXT-X-VERSION:3
    #EXT-X-TARGETDURATION:3
    #EXT-X-MEDIA-SEQUENCE:0
    #EXTINF:3.0000, nodesc
    hls1/main/0.ts?DeviceId=dev-1&MediaSourceId=src&PlaySessionId=play-1&ApiKey=SECRET&runtimeTicks=0&actualSegmentLengthTicks=30000000
    #EXTINF:3.0000, nodesc
    hls1/main/1.ts?DeviceId=dev-1&MediaSourceId=src&PlaySessionId=play-1&ApiKey=SECRET&runtimeTicks=30000000&actualSegmentLengthTicks=30000000
    #EXT-X-ENDLIST
  """.trimIndent()

  private val template =
    "https://jf.example/jellyfin/videos/item-1/hls1/main/{index}.ts?DeviceId=dev-1&MediaSourceId=src&PlaySessionId=play-1&ApiKey=SECRET&runtimeTicks=0&actualSegmentLengthTicks=30000000"

  @Test
  fun resolvesTheVariantAgainstTheMasterUrl() {
    assertEquals(variantUrl, HlsPlaylist.variantUrl(master, masterUrl))
  }

  @Test
  fun readsTheFirstSegmentAndItsLength() {
    val playlist = HlsPlaylist.mediaPlaylist(media, variantUrl)

    assertEquals(3.0, playlist.firstSegmentSeconds, 0.0)
    assertEquals(template.replace("{index}", "0"), playlist.firstSegmentUrl)
  }

  @Test
  fun turnsTheFirstSegmentUrlIntoATemplate() {
    assertEquals(template, HlsPlaylist.segmentTemplate(template.replace("{index}", "0")))
  }

  @Test
  fun buildsSegmentsPastThePlaylistWithTheRunsSessionAndRestartTime() {
    assertEquals(
      "https://jf.example/jellyfin/videos/item-1/hls1/main/431.ts?DeviceId=dev-1&MediaSourceId=src&ApiKey=SECRET" +
        "&actualSegmentLengthTicks=30000000&PlaySessionId=0123abcd&runtimeTicks=999895722",
      HlsPlaylist.segmentUrl(template, 431, "0123abcd", 999_895_722)
    )
  }

  @Test
  fun stopsAnEncodeByDeviceAndSessionUnderTheServersBasePath() {
    assertEquals(
      "https://jf.example/jellyfin/Videos/ActiveEncodings?deviceId=dev-1&playSessionId=play-2&ApiKey=SECRET",
      HlsPlaylist.stopEncodingUrl(template, "dev-1", "play-2")
    )
  }

  @Test
  fun readsQueryParametersWhateverTheirCase() {
    assertEquals("dev-1", HlsPlaylist.queryParam(template, "deviceid"))
    assertNull(HlsPlaylist.queryParam(template, "missing"))
  }
}
