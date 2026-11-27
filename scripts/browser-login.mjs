#!/usr/bin/env node
/**
 * Opens Brave for FamilySearch login and saves the session cookie locally.
 * Uses the installed Brave browser instead of Playwright Chromium to avoid bot detection.
 *
 * Usage: npm run login
 */
import { chromium } from 'playwright';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { homedir, platform } from 'os';
import { join } from 'path';

const configDir = join(homedir(), '.familysearch-mcp');
const configPath = join(configDir, 'config.json');
const braveProfileDir = join(configDir, 'brave-profile');

const BRAVE_PATHS = {
  darwin: ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'],
  linux: ['/usr/bin/brave-browser', '/usr/bin/brave', '/snap/bin/brave'],
  win32: [
    join(process.env.PROGRAMFILES || 'C:\\Program Files', 'BraveSoftware/Brave-Browser/Application/brave.exe'),
    join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'BraveSoftware/Brave-Browser/Application/brave.exe'),
  ],
};

function findBraveExecutable() {
  if (process.env.BRAVE_PATH && existsSync(process.env.BRAVE_PATH)) {
    return process.env.BRAVE_PATH;
  }

  const candidates = BRAVE_PATHS[platform()] || [];
  return candidates.find((path) => existsSync(path)) || null;
}

function loadConfig() {
  if (!existsSync(configPath)) {
    return {};
  }
  try {
    return JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    return {};
  }
}

function saveConfig(config) {
  if (!existsSync(configDir)) {
    mkdirSync(configDir, { recursive: true });
  }
  writeFileSync(configPath, JSON.stringify(config, null, 2));
}

// Signed-in user of the page, or null. Only /platform/users/current counts: stale localStorage entries in the
// persistent profile ('-v3-user', 'cis.user.*') and an fssessionid cookie (anonymous visitors get one too)
// survive an expired session and must not be taken as a login. The platform API needs the session as Bearer.
function currentUserScript() {
  return (async () => {
    const sid = document.cookie.match(/(?:^|;\s*)fssessionid=([^;]+)/)?.[1];
    if (!sid) return null;
    const response = await fetch('/platform/users/current', {
      headers: { Accept: 'application/x-fs-v1+json', Authorization: `Bearer ${sid}` },
      credentials: 'include',
    });
    if (!response.ok) return null;
    const user = (await response.json()).users?.[0];
    return user ? { displayName: user.displayName || user.contactName || 'FamilySearch user', personId: user.personId || '' } : null;
  })();
}

async function readLoggedInUser(context) {
  for (const p of context.pages()) {
    try {
      if (!p.url().startsWith('https://www.familysearch.org')) continue;
      const user = await p.evaluate(currentUserScript);
      if (user) return user;
    } catch {
      // page is navigating or was closed
    }
  }
  return null;
}

async function main() {
  const bravePath = findBraveExecutable();
  if (!bravePath) {
    console.error('Brave browser not found.');
    console.error('Install Brave from https://brave.com/download/ or set BRAVE_PATH to your Brave executable.');
    process.exit(1);
  }

  if (!existsSync(braveProfileDir)) {
    mkdirSync(braveProfileDir, { recursive: true });
  }

  console.error(`Opening Brave for FamilySearch login (${bravePath})...`);
  console.error('Sign in at familysearch.org. This window waits until you are fully logged in (up to 5 minutes).');

  const context = await chromium.launchPersistentContext(braveProfileDir, {
    executablePath: bravePath,
    headless: false,
    viewport: null,
    ignoreDefaultArgs: ['--enable-automation'],
    args: ['--disable-blink-features=AutomationControlled'],
  });

  const page = context.pages()[0] || (await context.newPage());
  // familysearch.org lädt laufend Tracker nach; "load" wird oft nie erreicht -> nur bis DOMContentLoaded warten
  await page.goto('https://www.familysearch.org/en/', { waitUntil: 'domcontentloaded', timeout: 60000 });

  // Login erkennen (alle Tabs), Abbruch wenn der Nutzer das Fenster schliesst.
  let closed = false;
  context.on('close', () => {
    closed = true;
  });
  const deadline = Date.now() + 5 * 60 * 1000;
  let user = null;
  while (!user && !closed && Date.now() < deadline) {
    user = await readLoggedInUser(context);
    if (!user) await new Promise((r) => setTimeout(r, 3000));
  }
  if (!user) {
    console.error(closed ? 'Browser window was closed before login.' : 'Timed out waiting for login.');
    await context.close().catch(() => {});
    process.exit(1);
  }

  const cookies = await context.cookies(['https://www.familysearch.org']);
  const cookieHeader = cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  const sessionCookie = cookies.find((cookie) => cookie.name === 'fssessionid');
  const anidCookie = cookies.find((cookie) => cookie.name === 'fs_anid');

  if (!sessionCookie?.value || !user) {
    console.error('Login was not detected. Make sure you signed in with your FamilySearch account.');
    await context.close();
    process.exit(1);
  }

  const existing = loadConfig();

  const config = {
    cookies: cookieHeader,
    sessionId: sessionCookie.value,
    fsAnid: anidCookie?.value || existing.fsAnid || '',
    userDisplayName: user.displayName,
    userPersonId: user.personId,
  };

  saveConfig(config);
  console.error(`Signed in as ${user.displayName}${user.personId ? ` (${user.personId})` : ''}.`);
  console.error(`Session saved to ${configPath}`);

  await context.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
