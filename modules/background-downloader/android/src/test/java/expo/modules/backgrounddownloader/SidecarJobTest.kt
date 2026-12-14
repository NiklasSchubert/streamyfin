package expo.modules.backgrounddownloader

import com.sun.net.httpserver.HttpServer
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Before
import org.junit.Test
import java.io.File
import java.net.InetSocketAddress
import java.nio.file.Files
import java.util.concurrent.ConcurrentLinkedQueue

/** Runs the job against a local HTTP server: the files it leaves are what the app reads. */
class SidecarJobTest {
  private lateinit var server: HttpServer
  private lateinit var documents: File
  private val requests = ConcurrentLinkedQueue<String>()
  private val authorizations = ConcurrentLinkedQueue<String>()
  /** Statuses each path answers with, one per request; the last one stays. */
  private val answers = mutableMapOf<String, MutableList<Int>>()

  @Before
  fun setUp() {
    documents = Files.createTempDirectory("sidecars").toFile()
    server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    server.createContext("/") { exchange ->
      val path = exchange.requestURI.path
      requests.add(path)
      exchange.requestHeaders.getFirst("Authorization")?.let(authorizations::add)
      val statuses = synchronized(answers) { answers.getOrPut(path) { mutableListOf(200) } }
      val status = if (statuses.size > 1) statuses.removeAt(0) else statuses.first()
      val body = "body of $path".toByteArray()
      exchange.sendResponseHeaders(status, if (status == 200) body.size.toLong() else -1)
      if (status == 200) exchange.responseBody.write(body)
      exchange.close()
    }
    server.start()
  }

  @After
  fun tearDown() {
    server.stop(0)
    documents.deleteRecursively()
  }

  private fun answer(path: String, vararg statuses: Int) {
    answers[path] = statuses.toMutableList()
  }

  private fun sidecar(path: String, required: Boolean = false, headers: Map<String, String> = emptyMap()) =
    Sidecar(
      "http://127.0.0.1:${server.address.port}$path",
      File(documents, path.trimStart('/')).path,
      SidecarKind.SUBTITLE,
      required,
      headers
    )

  private fun job() = SidecarJob(OkHttpClient(), connectivity = null, retryDelayMs = { 0 })

  private fun file(path: String) = File(documents, path.trimStart('/'))

  @Test
  fun writesEachFileWhereTheAppLooksForItWithTheHeadersItWasGiven() {
    val run = job().download(
      listOf(sidecar("/en.srt", headers = mapOf("Authorization" to "MediaBrowser Token=\"t\"")), sidecar("/t/0.jpg"))
    )

    assertEquals(SidecarRun.Done, run)
    assertEquals("body of /en.srt", file("/en.srt").readText())
    assertEquals("body of /t/0.jpg", file("/t/0.jpg").readText())
    assertEquals(listOf("MediaBrowser Token=\"t\""), authorizations.toList())
    assertFalse(file("/en.srt.part").exists())
  }

  // A download continued after a kill asks only for what it does not have yet.
  @Test
  fun keepsAFileAnEarlierRunAlreadyPutInPlace() {
    file("/en.srt").writeText("kept")

    job().download(listOf(sidecar("/en.srt"), sidecar("/fr.srt")))

    assertEquals("kept", file("/en.srt").readText())
    assertEquals(listOf("/fr.srt"), requests.toList())
  }

  @Test
  fun triesAgainWhileTheServerFails() {
    answer("/en.srt", 500, 503, 200)

    val run = job().download(listOf(sidecar("/en.srt", required = true)))

    assertEquals(SidecarRun.Done, run)
    assertEquals(3, requests.size)
  }

  @Test
  fun endsTheJobWithItsCodeWhenThePickedSubtitleIsRefused() {
    answer("/fr.srt", 404)

    val run = job().download(listOf(sidecar("/fr.srt", required = true), sidecar("/en.srt")))

    assertEquals(SidecarRun.Failed(SidecarLogic.REQUIRED_SUBTITLE_UNAVAILABLE, "Server refused the file (HTTP 404)"), run)
    assertEquals(listOf("/fr.srt"), requests.toList())
    assertFalse(file("/fr.srt").exists())
    assertFalse(file("/fr.srt.part").exists())
  }

  @Test
  fun goesOnWithoutAnOptionalFileTheServerRefuses() {
    answer("/en.srt", 404)

    val run = job().download(listOf(sidecar("/en.srt"), sidecar("/de.srt")))

    assertEquals(SidecarRun.Done, run)
    assertFalse(file("/en.srt").exists())
    assertEquals("body of /de.srt", file("/de.srt").readText())
  }

  @Test
  fun asksTheServerOnceForTheNextOptionalFileAfterItFailedOneThroughout() {
    answer("/en.srt", 500)
    answer("/de.srt", 500)

    job().download(listOf(sidecar("/en.srt"), sidecar("/de.srt")))

    assertEquals(DirectDownloadLogic.MAX_FAILURES_WITHOUT_PROGRESS, requests.count { it == "/en.srt" })
    assertEquals(1, requests.count { it == "/de.srt" })
  }

  // The notification and the app's card said nothing while a subtitle was tried again.
  @Test
  fun tellsWhichFileItIsOnAndWhenItWaitsToTryAgain() {
    answer("/en.srt", 503, 200)
    val calls = mutableListOf<String>()
    val waits = object : TransferWaits {
      override fun retrying(delayMs: Long) {
        calls.add("retrying")
      }

      override fun resumed() {
        calls.add("resumed")
      }
    }

    job().download(listOf(sidecar("/en.srt"), sidecar("/fr.srt")), waits) { calls.add("sidecar $it") }

    assertEquals(listOf("sidecar 0", "retrying", "resumed", "sidecar 1"), calls)
  }

  @Test
  fun stopsBeforeAnyRequestOnceStopped() {
    val job = job()
    job.stop()

    assertEquals(SidecarRun.Stopped, job.download(listOf(sidecar("/en.srt"))))
    assertEquals(emptyList<String>(), requests.toList())
  }
}
