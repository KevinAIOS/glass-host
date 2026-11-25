package local.aios.glass.meta

import java.io.File
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import org.junit.Assert.*
import org.junit.Test

class MetaTransientCaptureFilesTest {
  private val id = "0123456789abcdef0123456789abcdef"
  private fun <T> withRoot(test: (File) -> T): T {
    val root = Files.createTempDirectory("transient-frame-gate-").toFile()
    try { return test(root) } finally { root.deleteRecursively() }
  }
  private fun write(root: File, relative: String, data: String = "original"): File = File(root, relative).apply {
    parentFile.mkdirs(); writeText(data)
  }
  private fun expectFailure(code: String, block: () -> Unit) {
    try { block(); fail("expected $code") }
    catch (error: IllegalStateException) { assertEquals(code, error.message) }
  }

  @Test fun removesOnlyReservedJpegAndAtomicFilesFromBothExactRoots() = withRoot { root ->
    val garbage = mutableListOf<File>()
    for (folder in listOf("aios-meta-capture", "aios-media/assets"))
      for (suffix in listOf("", ".new", ".bak")) garbage += write(root, "$folder/perception-frame-$id.jpg$suffix")
    assertEquals(6, MetaTransientCaptureFilesGate().prepare(root))
    assertTrue(garbage.all { !it.exists() })
  }

  @Test fun ordinarySavedPhotosRecordingsAndLedgerAreByteIdentical() = withRoot { root ->
    val files = listOf(
      write(root, "aios-meta-capture/$id.jpg"),
      write(root, "aios-meta-capture/$id.jpg.new"),
      write(root, "aios-meta-capture/$id.mp4"),
      write(root, "aios-media/assets/$id.jpg"),
      write(root, "aios-media/assets/$id.mp4"),
      write(root, "aios-media/index.json", "{ledger:keep}"),
      write(root, "aios-meta-capture/perception-frame-$id.mp4"),
    )
    val before = files.map { it.readBytes() }
    assertEquals(0, MetaTransientCaptureFilesGate().prepare(root))
    files.forEachIndexed { index, file -> assertArrayEquals(before[index], file.readBytes()) }
  }

  @Test fun strictNameFormRejectsNearMatches() = withRoot { root ->
    val names = listOf(
      "perception-frame-${id.dropLast(1)}.jpg", "perception-frame-${id}0.jpg",
      "perception-frame-${id.uppercase()}.jpg", "xperception-frame-$id.jpg",
      "perception-frame-$id.JPG", "perception-frame-$id.jpg.tmp", "perception-frame-$id.jpg.bak.bak",
    )
    val files = names.map { write(root, "aios-meta-capture/$it") }
    assertEquals(0, MetaTransientCaptureFilesGate().prepare(root))
    assertTrue(files.all { it.exists() })
  }

  @Test fun noRecursiveScanOrOtherDirectoryAccess() = withRoot { root ->
    val nested = write(root, "aios-meta-capture/nested/perception-frame-$id.jpg")
    val elsewhere = write(root, "some-other-dir/perception-frame-$id.jpg")
    val mediaRoot = write(root, "aios-media/perception-frame-$id.jpg")
    assertEquals(0, MetaTransientCaptureFilesGate().prepare(root))
    assertTrue(nested.exists() && elsewhere.exists() && mediaRoot.exists())
  }

  @Test fun sameProcessPrepareSkipsNewWriterReaderAndAtomicFiles() = withRoot { root ->
    val gate = MetaTransientCaptureFilesGate()
    assertEquals(0, gate.prepare(root))
    val active = listOf(
      write(root, "aios-meta-capture/perception-frame-$id.jpg.new"),
      write(root, "aios-meta-capture/perception-frame-$id.jpg.bak"),
      write(root, "aios-media/assets/perception-frame-$id.jpg", "reading"),
    )
    repeat(4) { assertEquals(0, gate.prepare(root)) }
    assertTrue(active.all { it.exists() })
    assertEquals("reading", active.last().readText())
  }

  @Test fun failedDeletionKeepsGateClosedAndRetriesBeforeCameraCanBeCreated() = withRoot { root ->
    val orphan = write(root, "aios-meta-capture/perception-frame-$id.jpg")
    var allow = false
    var cameras = 0
    val gate = MetaTransientCaptureFilesGate { if (allow) it.delete() else false }
    expectFailure("TRANSIENT_FRAME_CLEANUP_FAILED") { gate.prepare(root); cameras++ }
    assertEquals(0, cameras); assertTrue(orphan.exists())
    allow = true
    assertEquals(1, gate.prepare(root)); cameras++
    assertEquals(1, cameras); assertFalse(orphan.exists())
    val newFile = write(root, "aios-media/assets/perception-frame-$id.jpg")
    assertEquals(0, gate.prepare(root)); assertTrue(newFile.exists())
  }

  @Test fun partialFailureDoesNotMarkPrepared() = withRoot { root ->
    val staging = write(root, "aios-meta-capture/perception-frame-$id.jpg")
    val assets = write(root, "aios-media/assets/perception-frame-$id.jpg")
    var failAssets = true
    val gate = MetaTransientCaptureFilesGate { if (it.parentFile.name == "assets" && failAssets) false else it.delete() }
    expectFailure("TRANSIENT_FRAME_CLEANUP_FAILED") { gate.prepare(root) }
    assertFalse(staging.exists()); assertTrue(assets.exists())
    failAssets = false
    assertEquals(1, gate.prepare(root)); assertFalse(assets.exists())
  }

  @Test fun concurrentInitializationWaitsAndRunsExactlyOneSweep() = withRoot { root ->
    val orphan = write(root, "aios-meta-capture/perception-frame-$id.jpg")
    val entered = CountDownLatch(1); val release = CountDownLatch(1)
    var deletes = 0
    val gate = MetaTransientCaptureFilesGate {
      deletes++; entered.countDown(); check(release.await(5, TimeUnit.SECONDS)); it.delete()
    }
    val threads = Executors.newFixedThreadPool(2)
    try {
      val first = threads.submit<Int> { gate.prepare(root) }
      assertTrue(entered.await(5, TimeUnit.SECONDS))
      val second = threads.submit<Int> { gate.prepare(root) }
      try { second.get(100, TimeUnit.MILLISECONDS); fail("second prepare bypassed gate") }
      catch (_: TimeoutException) { }
      assertTrue(orphan.exists())
      release.countDown()
      assertEquals(1, first.get(5, TimeUnit.SECONDS).toInt())
      assertEquals(0, second.get(5, TimeUnit.SECONDS).toInt())
      assertEquals(1, deletes)
    } finally { release.countDown(); threads.shutdownNow() }
  }

  @Test fun matchingDirectoryIsNeverTraversedOrDeleted() = withRoot { root ->
    val bad = File(root, "aios-meta-capture/perception-frame-$id.jpg").apply { mkdirs() }
    val child = File(bad, "ordinary-user-data").apply { writeText("keep") }
    expectFailure("TRANSIENT_FRAME_STORAGE_INVALID") { MetaTransientCaptureFilesGate().prepare(root) }
    assertTrue(bad.isDirectory); assertEquals("keep", child.readText())
  }

  @Test fun symlinkedCandidateNeverDeletesItsTarget() = withRoot { root ->
    val target = write(root, "ordinary-user-data.jpg", "precious")
    val link = File(root, "aios-meta-capture/perception-frame-$id.jpg")
    link.parentFile.mkdirs()
    Files.createSymbolicLink(link.toPath(), target.toPath())
    expectFailure("TRANSIENT_FRAME_STORAGE_INVALID") { MetaTransientCaptureFilesGate().prepare(root) }
    assertEquals("precious", target.readText()); assertTrue(Files.isSymbolicLink(link.toPath()))
  }

  @Test fun symlinkedRootNeverSweepsElsewhere() = withRoot { root ->
    val outside = File(root, "elsewhere").apply { mkdir() }
    val ordinary = File(outside, "perception-frame-$id.jpg").apply { writeText("keep") }
    Files.createSymbolicLink(File(root, "aios-meta-capture").toPath(), outside.toPath())
    expectFailure("TRANSIENT_FRAME_STORAGE_INVALID") { MetaTransientCaptureFilesGate().prepare(root) }
    assertEquals("keep", ordinary.readText())
  }

  @Test fun cleanupBatchIsBoundedAndFailedLimitKeepsGateClosed() = withRoot { root ->
    val files = (0..128).map { n -> write(root, "aios-meta-capture/perception-frame-${n.toString(16).padStart(32, '0')}.jpg") }
    val gate = MetaTransientCaptureFilesGate()
    expectFailure("TRANSIENT_FRAME_CLEANUP_LIMIT") { gate.prepare(root) }
    assertEquals(1, files.count { it.exists() })
    assertEquals(1, gate.prepare(root))
    assertTrue(files.none { it.exists() })
  }
}
