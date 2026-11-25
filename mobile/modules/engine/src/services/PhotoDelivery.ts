/** Storage seam; a local receiver or independently hosted service owns delivery. */
export interface PhotoDelivery {
  startManagedPhoto(options: {size: string}): Promise<{requestId: string; uploadUrl: string; readUrl: string}>
  awaitManagedPhotoReady(requestId: string): Promise<{readUrl?: string; bytes?: number}>
  linkRequest?(wireId: string, requestId: string): void
  release?(requestId: string): void
}
