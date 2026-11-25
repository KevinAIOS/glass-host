export const PROTOCOL: string
export function configuration(value: unknown): any
export class RealtimeNode {
  constructor(options: {nodeId: string; sessionId: string; processor: any})
  describe(): Promise<any>
  apply(value: unknown): Promise<any>
  observe(frame: unknown): Promise<any>
  stop(): Promise<any>
}
