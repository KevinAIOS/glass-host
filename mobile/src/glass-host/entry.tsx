import {registerRootComponent} from "expo"
import App from "./App"
import {Platform} from "react-native"
import {ensureHostServices} from "./host-services"
// Checked in the compiled Android bundle before an AIOS APK is installed.
console.info("AIOS_GLASS_HOST_ENTRY_V1")
registerRootComponent(App)

// START_STICKY can load the bundle without creating an Activity or React surface.
if (Platform.OS === "android") ensureHostServices()
