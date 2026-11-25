import type {AsyncAuthorization} from "../../../modules/engine/src/services/MiniappAsyncAuthorization"
const sensors: Record<string, string> = {CAMERA: "aios.permission.camera", MICROPHONE: "aios.permission.microphone", LOCATION: "aios.permission.location", BACKGROUND_LOCATION: "aios.permission.location"}
const nativeOutbound = new Set(["miniapp_stream_start", "miniapp_managed_stream_start", "miniapp_meeting_join", "miniapp_meeting_set_muted", "miniapp_meeting_update_video_source", "miniapp_video_recording_stop"])
/** No mapping/no run is a denial for a declared Experience, never an ordinary-App fallback. */
export function legacyAuthorization(deps: {declared(owner: string): boolean; sensorUse(owner: string, permission: string, useId: string): Promise<boolean | undefined>}): AsyncAuthorization {
  return (owner, required, context) => {
    const permissions = [...new Set(required.map(p => sensors[p]).filter(Boolean))]
    if (!permissions.length || !deps.declared(owner)) return undefined
    if (context.phase === "request" && nativeOutbound.has(context.operation))
      return Promise.reject(new Error("这个代码 Experience 的外部媒体直传无法逐帧检查授权，请使用 session.perception。"))
    return Promise.all(permissions.map(permission => deps.sensorUse(owner, permission, `legacy:${context.useId}:${permission}`))).then(allowed => allowed.every(value => value === true))
  }
}
