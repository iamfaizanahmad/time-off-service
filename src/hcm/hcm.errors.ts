/** Thrown when the HCM is unreachable, times out, or returns a 5xx. */
export class HcmUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HcmUnavailableError';
  }
}
