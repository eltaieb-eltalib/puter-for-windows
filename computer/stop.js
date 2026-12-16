import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Stop switch for computer use. Any of these halts it before the next action:
//   1. Ctrl+C / the existing task cancel (ctx.signal)
//   2. /computer stop  (sets the in-process flag below)
//   3. creating the file ~/.puter-agent/COMPUTER_STOP  (works from another terminal)
// The flag is cleared when a new computer_use run starts.
let stopped = false;

export const stopFile = () => process.env.PUTER_COMPUTER_STOP_FILE || path.join(os.homedir(), '.puter-agent', 'COMPUTER_STOP');

export function requestStop() {
  stopped = true;
}
export function clearStop() {
  stopped = false;
}
export function isStopRequested() {
  if (stopped) return true;
  try {
    return fs.existsSync(stopFile());
  } catch {
    return false;
  }
}
