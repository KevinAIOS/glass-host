export function sideloadToken(url: string | null): string | null {
  return url?.match(/^aios:\/\/sideload\/([a-f0-9]{64})$/)?.[1] ?? null
}
export type SideloadReceipt = {
  schema: 1
  token: string
  state: "staged" | "installed" | "started" | "rejected" | "error"
  packageName?: string
  error?: string
}
export function assertSideloadToken(token: string): void {
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("invalid_sideload_token")
}

/** Approval is supplied only by the existing package confirmation button. */
export async function finishSideload(
  token: string,
  packageName: string,
  actions: {install(): Promise<void>; launch(): Promise<void>; receipt(value: SideloadReceipt): void},
): Promise<void> {
  assertSideloadToken(token)
  try {
    await actions.install()
    actions.receipt({schema: 1, token, state: "installed", packageName})
    await actions.launch()
    actions.receipt({schema: 1, token, state: "started", packageName})
  } catch (error) {
    actions.receipt({
      schema: 1,
      token,
      state: "error",
      packageName,
      error: error instanceof Error ? error.message : "sideload_failed",
    })
    throw error
  }
}
