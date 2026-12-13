// One error class for every "expected" failure (bad input, invalid key,
// rate limited...). Route code just does: throw new AppError(429, 'rate_limited', '...')
// and the error handler turns it into a consistent JSON response.
export class AppError extends Error {
  /**
   * @param {number} status  HTTP status code to send (4xx / 5xx)
   * @param {string} code    stable machine-readable code clients can switch on
   * @param {string} message human-readable explanation
   */
  constructor(status, code, message) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
  }
}
