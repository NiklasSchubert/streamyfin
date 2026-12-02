package expo.modules.backgrounddownloader

import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException

class SegmentedFilesTest {
  @get:Rule
  val folder = TemporaryFolder()

  private fun checkpointWith(bytesCommitted: Long) =
    SegmentedDownloadLogic.initial("https://jf.example/videos/i/hls1/main/{index}.ts", "dev", 1L, SegmentMode.TRANSCODE, "s")
      .copy(bytesCommitted = bytesCommitted)

  @Test
  fun rollBackTruncatesThePartToTheSavedCheckpoint() {
    val files = SegmentedFiles(File(folder.root, "movie.ts").path)
    files.appendPart(0, ByteArray(1_000))

    files.rollBackTo(checkpointWith(400))

    assertEquals(400L, files.part.length())
    assertEquals(400L, files.loadCheckpoint()?.bytesCommitted)
  }

  @Test
  fun rollBackKeepsThePartWhenTheCheckpointCannotBeWritten() {
    val destination = File(folder.root, "movie.ts")
    val files = SegmentedFiles(destination.path)
    files.appendPart(0, ByteArray(1_000))
    File("${destination.path}.segmented.json", "blocked").mkdirs()

    try {
      files.rollBackTo(checkpointWith(400))
      fail("expected the checkpoint write to fail")
    } catch (expected: IOException) {
      assertEquals(1_000L, files.part.length())
    }
  }
}
