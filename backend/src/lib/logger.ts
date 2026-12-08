/**
 * Minimal structured logger with a level filter.
 * Kept dependency-free for the S0 foundation.
 */

import type { LogLevel } from '../config/env';

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export function createLogger(level: LogLevel): Logger {
  const threshold = LEVEL_ORDER[level];

  function write(target: LogLevel, message: string, meta?: Record<string, unknown>): void {
    if (LEVEL_ORDER[target] < threshold) {
      return;
    }
    const line = `[${new Date().toISOString()}] ${target.toUpperCase()} ${message}`;
    const payload = meta === undefined ? line : `${line} ${JSON.stringify(meta)}`;
    console[target === 'debug' ? 'log' : target](payload);
  }

  return {
    debug: (message, meta) => write('debug', message, meta),
    info: (message, meta) => write('info', message, meta),
    warn: (message, meta) => write('warn', message, meta),
    error: (message, meta) => write('error', message, meta),
  };
}
