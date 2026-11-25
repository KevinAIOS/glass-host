package com.mentra.crust.jsc

import android.content.Context
import java.io.IOException
import org.xmlpull.v1.XmlPullParser

/** The Host's generated TLS exclusion list also applies before DNS and on redirects. */
internal object AiosServiceIsolation {
    @Volatile private var domains: Set<String> = emptySet()
    fun configure(context: Context) {
        if (context.packageName != "local.aios.glass") return
        val resource = context.resources.getIdentifier("aios_network_security", "xml", context.packageName)
        check(resource != 0) { "AIOS_NETWORK_POLICY_MISSING" }
        val loaded = mutableSetOf<String>()
        context.resources.getXml(resource).use { parser ->
            while (parser.eventType != XmlPullParser.END_DOCUMENT) {
                if (parser.eventType == XmlPullParser.START_TAG && parser.name == "domain") {
                    loaded.add(parser.nextText().trim().lowercase())
                }
                parser.next()
            }
        }
        check(loaded.isNotEmpty()) { "AIOS_NETWORK_POLICY_EMPTY" }
        domains = loaded
    }
    fun checkHost(value: String) {
        val host = value.lowercase().trimEnd('.')
        if (domains.any { host == it || host.endsWith(".$it") }) throw IOException("SERVICE_BLOCKED")
    }
}
