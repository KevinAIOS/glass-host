import type {ApiError} from "./api"

/** Request failures as phone copy; server-internal errors are never shown. */
export function requestError(error: ApiError): {title: string; body: string} {
  if (error.code === "offline") return {title: "连不上网", body: "检查手机网络后重试。"}
  if (error.status === 401) return {title: "请先登录", body: "登录状态已失效，请重新登录。"}
  if (error.status === 403) return {title: "没有访问权限", body: "当前账号无法访问这项内容。"}
  return {title: "服务暂时不可用", body: "服务器暂时无法处理请求，请稍后重试。"}
}
