// Tiny structured logger: one JSON object per line.
//
// JSON logs can be searched and filtered by log tools ("show all errors for
// project X") far more easily than free-form text. We keep our own 20-line
// logger for now so there's no magic; it can be swapped for pino later
// without changing call sites.
import config from '../config/config.js';

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
const threshold = LEVELS[config.LOG_LEVEL];

function write(level, msg, fields = {}) {
  if (config.NODE_ENV === 'test') return; // keep test output clean
  if (LEVELS[level] > threshold) return;
  const line = JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields });
  (level === 'error' ? console.error : console.log)(line);
}

export const logger = {
  error: (msg, fields) => write('error', msg, fields),
  warn: (msg, fields) => write('warn', msg, fields),
  info: (msg, fields) => write('info', msg, fields),
  debug: (msg, fields) => write('debug', msg, fields),
};
