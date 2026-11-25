package local.aios.glass.audio

internal object X3RoutePolicy {
    fun valid(address: String?) = address != null && Regex("(?i)[0-9a-f]{2}(:[0-9a-f]{2}){5}").matches(address) && !anonymous(address)
    fun anonymous(address: String) = address.isBlank() || address == "00:00" || address == "00:00:00:00:00:00"
    fun same(target: String, actual: String) = valid(target) && target.equals(actual, true)
    fun accepts(target: String, address: String, type: Int, direction: Boolean, uniqueBondedHfp: Boolean) =
        valid(target) && uniqueBondedHfp && type == 7 && direction && (same(target,address) || anonymous(address))
}
