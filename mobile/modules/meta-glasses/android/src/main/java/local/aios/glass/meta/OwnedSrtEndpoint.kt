/*
 * Copyright (C) 2021 Thibault B.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
// AIOS adaptation: bounded I/O and explicit single-socket ownership.
package local.aios.glass.meta
import io.github.thibaultbee.srtdroid.models.Socket
import io.github.thibaultbee.srtdroid.models.MsgCtrl
import io.github.thibaultbee.srtdroid.enums.*
import io.github.thibaultbee.streampack.internal.endpoints.ILiveEndpoint
import io.github.thibaultbee.streampack.internal.data.Packet
import io.github.thibaultbee.streampack.internal.data.SrtPacket
import io.github.thibaultbee.streampack.listeners.OnConnectionListener
import io.github.thibaultbee.streampack.ext.srt.data.SrtConnectionDescriptor
import kotlinx.coroutines.*

/** Closing never allocates a replacement socket or shuts down another publisher's global SRT state. */
internal class OwnedSrtEndpoint : ILiveEndpoint {
    @Volatile private var socket: Socket? = null
    private var bitrate = 0L
    override var onConnectionListener: OnConnectionListener? = null
    override val isConnected get() = socket?.isConnected == true
    override fun configure(config: Int) { bitrate = config.toLong() }
    override suspend fun connect(url: String) = withContext(Dispatchers.IO) {
        val c = SrtConnectionDescriptor.fromUrl(url)
        val s = Socket(); socket = s
        try {
            s.setSockFlag(SockOpt.PAYLOADSIZE, 1316)
            s.setSockFlag(SockOpt.TRANSTYPE, Transtype.LIVE)
            s.setSockFlag(SockOpt.CONNTIMEO, minOf(c.connectionTimeout ?: 5000, 10000))
            s.setSockFlag(SockOpt.SNDTIMEO, 3000)
            c.streamId?.let { s.setSockFlag(SockOpt.STREAMID, it) }
            c.passPhrase?.let { s.setSockFlag(SockOpt.PASSPHRASE, it) }
            c.latency?.let { s.setSockFlag(SockOpt.LATENCY, it) }
            s.connect(c.host, c.port)
        } catch (e: Throwable) { disconnect(); throw e }
    }
    override fun disconnect() { val s = socket; socket = null; s?.close() }
    override suspend fun startStream() { check(isConnected); socket!!.setSockFlag(SockOpt.MAXBW, 0L); socket!!.setSockFlag(SockOpt.INPUTBW, bitrate) }
    override suspend fun stopStream() {}
    override fun release() { disconnect() }
    override fun write(packet: Packet) {
        packet as SrtPacket
        val boundary = when { packet.isFirstPacketFrame && packet.isLastPacketFrame -> Boundary.SOLO; packet.isFirstPacketFrame -> Boundary.FIRST; packet.isLastPacketFrame -> Boundary.LAST; else -> Boundary.SUBSEQUENT }
        // MPEG-TS PTS is relative to this media session. SRT srctime uses its own clock epoch;
        // zero asks libsrt to timestamp delivery instead of treating PTS as an expired source time.
        val control = MsgCtrl(boundary = boundary)
        checkNotNull(socket) { "SRT_DISCONNECTED" }.send(packet.buffer, control)
    }
}
