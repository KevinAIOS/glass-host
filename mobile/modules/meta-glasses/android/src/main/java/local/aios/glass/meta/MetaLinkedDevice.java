package local.aios.glass.meta;

import android.content.Context;
import com.meta.wearable.acdc.sdk.api.LinkedDevice;
import com.meta.wearable.dat.core.Wearables;
import com.meta.wearable.dat.core.types.DeviceIdentifier;

/**
 * The SDK's own handle on a paired device. DAT 1.0 keeps it behind a Kotlin-internal accessor,
 * which only Java can call; MetaLinkKeeper needs it to lease the device link again after DAT's
 * own persistent lease ended (see MetaLinkKeeper).
 */
final class MetaLinkedDevice {
  private MetaLinkedDevice() {}

  /** Null when DAT does not know the device (not discovered yet, or forgotten). */
  static LinkedDevice find(String id) {
    return Wearables.INSTANCE.getDeviceManager$fbandroid_java_com_meta_wearable_dat_core_core()
        .getLinkedDevice(new DeviceIdentifier(id));
  }

  /**
   * A Bluetooth-off initialization can leave DAT's device monitor empty. Rebuild
   * that SDK instance, without killing the Host or changing registration data.
   * DeviceManager.stop cancels its coroutine scope, so never restart that same
   * manager. initialize creates a new one; the caller rebinds its StateFlows.
   * Only called when DAT has no discovered devices or active device session.
   */
  static void rediscover(Context context) {
    Wearables.INSTANCE.getDeviceManager$fbandroid_java_com_meta_wearable_dat_core_core().stop();
    Wearables.INSTANCE.reset();
    Wearables.INSTANCE.initialize(context.getApplicationContext()).getOrThrow();
  }
}
