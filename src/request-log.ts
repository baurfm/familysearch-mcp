import * as fs from 'fs';
import * as path from 'path';
import { configDir } from './config.js';

// One JSON line per FamilySearch request, for diagnosing failed or odd searches.
// Cookies and other headers are never written. Disable with FAMILYSEARCH_MCP_LOG=off.
const logDir = path.join(configDir, 'logs');
const logPath = path.join(logDir, 'requests.log');
const maxBytes = 5 * 1024 * 1024;

export interface RequestLogEntry {
  path: string;
  params?: Record<string, string | number | boolean | undefined>;
  status?: number;
  ms: number;
  results?: number;
  error?: string;
}

export function logRequest(entry: RequestLogEntry): void {
  if ((process.env.FAMILYSEARCH_MCP_LOG || '').toLowerCase() === 'off') {
    return;
  }
  try {
    fs.mkdirSync(logDir, { recursive: true });
    if (fs.existsSync(logPath) && fs.statSync(logPath).size > maxBytes) {
      fs.renameSync(logPath, `${logPath}.1`);
    }
    fs.appendFileSync(logPath, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n');
  } catch {
    // logging must never break a tool call
  }
}
