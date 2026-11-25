package local.aios.glass.audio

internal data class AudioRouteIdentity(val name: String, val address: String, val type: Int) {
    fun matches(actual: AudioRouteIdentity?): Boolean = address.isNotBlank() && actual != null && this == actual

    companion object {
        fun select(devices: List<AudioRouteIdentity>, selectedName: String?, type: Int): AudioRouteIdentity {
            val candidates = devices.filter { it.name == selectedName && it.type == type && it.address.isNotBlank() }
            if (candidates.size == 1) return candidates.single()
            error("TARGET_BLUETOOTH_ROUTE_UNAVAILABLE_OR_AMBIGUOUS")
        }

        /** Some Android builds register the HFP microphone without the glasses' name or address
         * (seen after a phone reboot) although HFP is connected to them. Accept the only SCO input
         * when the selected glasses are present by name among the Bluetooth outputs. */
        fun selectInput(inputs: List<AudioRouteIdentity>, outputs: List<AudioRouteIdentity>, selectedName: String?): AudioRouteIdentity {
            val type = android.media.AudioDeviceInfo.TYPE_BLUETOOTH_SCO
            val exact = inputs.filter { it.name == selectedName && it.type == type && it.address.isNotBlank() }
            if (exact.size == 1) return exact.single()
            val sco = inputs.filter { it.type == type }
            val glassesPresent = !selectedName.isNullOrBlank() && outputs.any {
                it.name == selectedName && it.address.isNotBlank() && !isZeroAddress(it.address) &&
                    (it.type == android.media.AudioDeviceInfo.TYPE_BLUETOOTH_A2DP || it.type == type)
            }
            if (exact.isEmpty() && sco.size == 1 && glassesPresent) return sco.single()
            error("TARGET_BLUETOOTH_ROUTE_UNAVAILABLE_OR_AMBIGUOUS target=$selectedName inputs=" +
                inputs.joinToString { "${it.type}:${it.name}@${it.address}" } + " outputs=" +
                outputs.joinToString { "${it.type}:${it.name}@${it.address}" })
        }

        /** Output counterpart of [selectInput]: the same ROM reports Bluetooth outputs under the
         * phone's model name, so accept the only output of the required Bluetooth type. */
        fun selectOutput(outputs: List<AudioRouteIdentity>, selectedName: String?, type: Int): AudioRouteIdentity {
            val exact = outputs.filter { it.name == selectedName && it.type == type && it.address.isNotBlank() }
            if (exact.size == 1) return exact.single()
            val ofType = outputs.filter { it.type == type }
            if (exact.isEmpty() && !selectedName.isNullOrBlank() && ofType.size == 1) return ofType.single()
            error("TARGET_BLUETOOTH_ROUTE_UNAVAILABLE_OR_AMBIGUOUS target=$selectedName type=$type outputs=" +
                outputs.joinToString { "${it.type}:${it.name}@${it.address}" })
        }

        /** Only a sample may use the phone when its requested Bluetooth output is absent. */
        fun selectOptionalOutput(outputs: List<AudioRouteIdentity>, selectedName: String?, type: Int): AudioRouteIdentity? {
            if (outputs.none { it.type == type }) return null
            return selectOutput(outputs, selectedName, type)
        }

        private fun isZeroAddress(address: String) = address.all { it == '0' || it == ':' }
    }
}
