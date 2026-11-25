/**
 * Seeing and hearing at once on Meta glasses.
 *
 * Meta DAT 1.0.0 lets the HFP microphone and the camera stream run together, on one
 * condition: "The HFP microphone must be fully configured before the stream starts".
 * GlassFrameSource keeps that order (HFP ready → stream start, and a stream that started
 * before HFP was wanted is restarted in that order). This only records those
 * steps and real failures under AIOS_AV_COORD. A camera failure cannot change
 * device capabilities, stop the microphone, or select another audio path.
 */
export const AV_TAG = "AIOS_AV_COORD"
export type AvLog = (step: string, detail: Record<string, unknown>) => void

export class AvCoordination {
  constructor(
    private readonly log: AvLog = (step, detail) => console.info(AV_TAG, JSON.stringify({step, ...detail})),
  ) {}
  step(step: string, detail: Record<string, unknown> = {}) {this.log(step, detail)}
}

/** Host-wide camera/audio ordering diagnostics; it does not own either device. */
export const avCoordination = new AvCoordination()
