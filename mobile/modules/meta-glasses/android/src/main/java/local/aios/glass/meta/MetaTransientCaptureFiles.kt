package local.aios.glass.meta

import java.io.File

/** Only call before this process creates its first MetaCamera. JS reloads must never rescan. */
internal object MetaTransientCaptureFiles {
  private val process = MetaTransientCaptureFilesGate()
  fun prepare(filesDir: File): Int = process.prepare(filesDir)
}

/** Pure file lifecycle used by the process gate; ordinary media names are deliberately excluded. */
internal class MetaTransientCaptureFilesGate(
    private val remove: (File) -> Boolean = { it.delete() },
) {
  private var prepared = false

  @Synchronized
  fun prepare(filesDir: File): Int {
    if (prepared) return 0
    val root = filesDir.canonicalFile
    var removed = 0
    for (relative in listOf("aios-meta-capture", "aios-media/assets")) {
      val folder = File(root, relative)
      if (!folder.exists()) continue
      check(folder.isDirectory && folder.canonicalFile == folder.absoluteFile) { "TRANSIENT_FRAME_STORAGE_INVALID" }
      val files = checkNotNull(folder.listFiles()) { "TRANSIENT_FRAME_LIST_FAILED" }
      for (file in files) {
        if (!TRANSIENT_FILE.matches(file.name)) continue
        // Never traverse directories or symlinks, even when their names match the reserved form.
        check(file.isFile && file.canonicalFile == file.absoluteFile) { "TRANSIENT_FRAME_STORAGE_INVALID" }
        check(removed < MAX_CLEANUP_FILES) { "TRANSIENT_FRAME_CLEANUP_LIMIT" }
        check(remove(file) || !file.exists()) { "TRANSIENT_FRAME_CLEANUP_FAILED" }
        removed++
      }
    }
    // A failed/partial sweep never opens the gate. No camera can have started before it succeeds.
    prepared = true
    return removed
  }

  private companion object {
    val TRANSIENT_FILE = Regex("perception-frame-[0-9a-f]{32}\\.jpg(?:\\.new|\\.bak)?")
    const val MAX_CLEANUP_FILES = 128
  }
}
