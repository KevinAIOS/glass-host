package com.mentra.crust.jsc

import java.security.MessageDigest

/** The Host sets this after stopping the previous account's miniapps. */
object AiosMiniappStorageScope {
    @Volatile private var accountKey: String? = null

    fun setAccount(account: String) {
        require(account.isNotBlank() && account.length <= 160) { "INVALID_ACCOUNT" }
        accountKey = MessageDigest.getInstance("SHA-256")
            .digest(account.toByteArray(Charsets.UTF_8))
            .take(16)
            .joinToString("") { (it.toInt() and 0xff).toString(16).padStart(2, '0') }
    }

    fun preferencesName(packageName: String): String {
        require(packageName.matches(Regex("[A-Za-z0-9_.-]{1,160}"))) { "INVALID_PACKAGE" }
        val key = accountKey
        return if (key == null) "MentraJS-$packageName" else "MentraJS-$key-$packageName"
    }
}
