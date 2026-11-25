package local.aios.glass.meta

import android.os.SystemClock
import com.meta.wearable.dat.core.Wearables
import com.meta.wearable.dat.core.types.Permission
import com.meta.wearable.dat.core.types.PermissionStatus

internal object MetaCameraPermission {
  val state = PermissionState(
    { Wearables.checkPermissionStatus(Permission.CAMERA).getOrNull() == PermissionStatus.Granted },
    { SystemClock.elapsedRealtime() },
    diagnostic = { outcome, elapsed -> android.util.Log.i("AIOS:Meta", "camera_permission_check outcome=$outcome elapsedMs=$elapsed budgetMs=2500") },
  )
}
