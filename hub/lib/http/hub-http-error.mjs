// One error type for every expected failure. Routes throw it; the server's error handler turns it
// into `{ error, code }` with the given status. Anything else is a 500 with a generic message.

export class HubHttpError extends Error {
  /**
   * @param {number} status HTTP status
   * @param {string} code stable machine-readable code, e.g. ERR_BUNDLE_UNSAFE_PATH
   * @param {string} message human-readable explanation (never includes secrets)
   */
  constructor(status, code, message) {
    super(message);
    this.name = 'HubHttpError';
    this.status = status;
    this.code = code;
  }
}

/** The 404 every "no access" and "does not exist" case shares, so the two are indistinguishable. */
export const notFound = () => new HubHttpError(404, 'ERR_NOT_FOUND', 'Not found');
