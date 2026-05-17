/**
 * Minimal dependency-free logger.
 *
 * - Writes to console (stderr for warn/error, stdout for info/debug).
 * - Mirrors to a daily-rotated file in `logsDir` (created lazily).
 * - Levels are filterable: error < warn < info < debug.
 * - `notify()` is a structured marker for "this should also reach Telegram"
 *   — Phase D will hook into it. For now it just logs at warn.
 */

import fs from 'fs';
import path from 'path';

export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

const LEVEL_RANK: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

interface LoggerState {
  minLevel: LogLevel;
  logsDir: string | null;
  currentDate: string | null;
  stream: fs.WriteStream | null;
}

const state: LoggerState = {
  minLevel: 'info',
  logsDir: null,
  currentDate: null,
  stream: null,
};

export function configureLogger(opts: { level: LogLevel; logsDir: string }): void {
  state.minLevel = opts.level;
  state.logsDir = opts.logsDir;
  if (!fs.existsSync(opts.logsDir)) {
    fs.mkdirSync(opts.logsDir, { recursive: true });
  }
}

function todayString(): string {
  const d = new Date();
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function getStream(): fs.WriteStream | null {
  if (!state.logsDir) return null;
  const today = todayString();
  if (state.currentDate !== today || !state.stream) {
    if (state.stream) state.stream.end();
    state.stream = fs.createWriteStream(path.join(state.logsDir, `bot-${today}.log`), {
      flags: 'a',
    });
    state.currentDate = today;
  }
  return state.stream;
}

function shouldLog(level: LogLevel): boolean {
  return LEVEL_RANK[level] <= LEVEL_RANK[state.minLevel];
}

function format(level: LogLevel, msg: string, meta?: unknown): string {
  const ts = new Date().toISOString();
  const base = `[${ts}] [${level.toUpperCase()}] ${msg}`;
  if (meta === undefined) return base;
  let metaStr: string;
  try {
    metaStr = typeof meta === 'string' ? meta : JSON.stringify(meta);
  } catch {
    metaStr = String(meta);
  }
  return `${base} ${metaStr}`;
}

function emit(level: LogLevel, msg: string, meta?: unknown): void {
  if (!shouldLog(level)) return;
  const line = format(level, msg, meta);

  if (level === 'error' || level === 'warn') {
    process.stderr.write(line + '\n');
  } else {
    process.stdout.write(line + '\n');
  }

  const stream = getStream();
  if (stream) stream.write(line + '\n');
}

export const logger = {
  error(msg: string, meta?: unknown): void {
    emit('error', msg, meta);
  },
  warn(msg: string, meta?: unknown): void {
    emit('warn', msg, meta);
  },
  info(msg: string, meta?: unknown): void {
    emit('info', msg, meta);
  },
  debug(msg: string, meta?: unknown): void {
    emit('debug', msg, meta);
  },
  /**
   * Critical event that should additionally be surfaced to the operator.
   * Phase D wires this to Telegram. For now it logs at warn level with a marker.
   */
  notify(msg: string, meta?: unknown): void {
    emit('warn', `[NOTIFY] ${msg}`, meta);
  },
  /** Read the last N lines of today's log file (for /logs). */
  tail(n: number): string[] {
    if (!state.logsDir) return [];
    const file = path.join(state.logsDir, `bot-${todayString()}.log`);
    if (!fs.existsSync(file)) return [];
    const data = fs.readFileSync(file, 'utf8');
    const lines = data.split(/\r?\n/).filter((l) => l.length > 0);
    return lines.slice(-n);
  },
};
