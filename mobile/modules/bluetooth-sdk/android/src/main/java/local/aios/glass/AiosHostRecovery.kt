package local.aios.glass

import android.app.Application
import android.os.SystemClock
import android.util.Log
import com.facebook.react.ReactApplication
import com.facebook.react.interfaces.TaskInterface
import java.util.concurrent.TimeUnit

/** Starts the existing JS bundle without an Activity or a second runtime.
 * Only a cold recovery waits for RN startup, on one bounded worker; normal voice requests
 * never use this worker. JS owns the singleton host and the durable pause admission gate.
 */
object AiosHostRecovery {
    @Volatile var status = "idle"
        private set
    private var attempted = false
    private var startupTask: TaskInterface<Void>? = null

    internal fun completedSuccessfully(task: TaskInterface<Void>?): Boolean =
        task != null && task.isCompleted() && !task.isFaulted() &&
            !task.isCancelled() && task.getError() == null

    @Synchronized fun ensureStarted(application: Application, changed: () -> Unit) {
        if (application.packageName != "local.aios.glass") return
        val host = (application as? ReactApplication)?.reactHost
        // A non-null ReactContext precedes loadJSBundle in ReactHostImpl. Always
        // observe start() once: RN itself shares an in-flight initialization task.
        // No automatic retries: a hung cold start cannot accumulate workers or runtimes.
        if (attempted) {
            // Reconcile a late completion on an existing service/foreground refresh.
            // No second startup task, polling loop or waiting thread is introduced.
            if (status != "running" && completedSuccessfully(startupTask)) {
                status = "running"
                Log.i("AIOS:Recovery", "bundle_ready_after_deadline monotonicMs=${SystemClock.elapsedRealtime()}")
                changed()
            }
            return
        }
        attempted = true
        status = "starting"
        changed()
        val began = SystemClock.elapsedRealtime()
        Log.i("AIOS:Recovery", "bundle_start pid=${android.os.Process.myPid()} monotonicMs=$began")
        try {
            checkNotNull(host) { "AIOS_REACT_HOST_UNAVAILABLE" }
            val task = host.start()
            startupTask = task
            Thread({
                try {
                    check(task.waitForCompletion(15, TimeUnit.SECONDS)) { "AIOS_REACT_START_TIMEOUT" }
                    task.getError()?.let { throw it }
                    check(!task.isCancelled()) { "AIOS_REACT_START_CANCELLED" }
                    synchronized(this) { status = "running" }
                    Log.i("AIOS:Recovery", "bundle_ready elapsedMs=${SystemClock.elapsedRealtime() - began}")
                } catch (error: Exception) {
                    // A refresh may have observed completion just after the timed wait.
                    synchronized(this) { status = if (completedSuccessfully(task)) "running" else "failed" }
                    if (status == "failed") Log.e("AIOS:Recovery", "bundle_start_failed elapsedMs=${SystemClock.elapsedRealtime() - began}", error)
                } finally { changed() }
            }, "AIOS-HostRecovery").apply { isDaemon = true; start() }
        } catch (error: Exception) {
            status = "failed"
            Log.e("AIOS:Recovery", "bundle_start_failed elapsedMs=${SystemClock.elapsedRealtime() - began}", error)
            changed()
        }
    }
}
