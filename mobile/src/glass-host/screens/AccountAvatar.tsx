import React, {useEffect} from "react"
import {Avatar} from "../components/primitives"
import {currentSession, rememberCallName, rememberedCallName} from "../data/account"
import {callNameInitial, type AccountView} from "../data/call-name"
import {useQuery} from "../data/store"

/**
 * The signed-in account as the 账号 page and every avatar show it. Until
 * /auth/me answers, the 称呼 last seen on this phone stands in.
 */
export function useAccountView(): {view?: AccountView; error?: unknown; reload(): Promise<void>} {
  const account = useQuery("account", (s) => s.extras.account())
  const loaded = account.data
  useEffect(() => {
    if (loaded) rememberCallName(loaded.callName)
  }, [loaded])
  const phone = loaded?.phone ?? currentSession()?.phone
  const view = loaded ?? (phone ? {callName: rememberedCallName(), phone} : undefined)
  return {view, error: account.error, reload: account.reload}
}

/** 右上角头像: the same two states as the 账号 page, small. */
export function AccountAvatar({onPress, size}: {onPress?(): void; size?: number}) {
  const {view} = useAccountView()
  return <Avatar letter={callNameInitial(view?.callName)} onPress={onPress} size={size} />
}
