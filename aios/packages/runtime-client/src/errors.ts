export class RuntimeClientError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly options: {status?: number; retryable?: boolean; outcomeUnknown?: boolean; detail?: unknown} = {},
  ) {super(message); this.name = 'RuntimeClientError'}
  get status() {return this.options.status}
  get retryable() {return this.options.retryable ?? false}
  get outcomeUnknown() {return this.options.outcomeUnknown ?? false}
}
export class UnsupportedCapabilityError extends RuntimeClientError {
  constructor(capability: string) {super('UNSUPPORTED_CAPABILITY', `Runtime does not advertise support for ${capability}`)}
}
