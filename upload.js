#!/usr/bin/env node
/**
 * gh-image-upload
 * Upload a local image to GitHub and get back a hosted URL —
 * without committing anything to a repo.
 *
 * Uses Playwright + system Chrome to drive GitHub's discussion editor,
 * trigger the built-in file upload, and capture the resulting
 * https://github.com/user-attachments/assets/<uuid> URL.
 *
 * Usage:
 *   node upload.js <image-path> --org <github-org> [options]
 *
 * Options:
 *   --org <org>      GitHub org whose discussion editor to use (required)
 *   --cat <slug>     Discussion category slug (default: general)
 *   --headed         Force visible browser (useful for debugging)
 *   --reauth         Clear saved session and log in again
 *
 * Auth:
 *   First run opens Chrome for GitHub login and saves the session to
 *   ~/.gh-image-upload/chrome-profile/ (a standard Chrome profile directory).
 *   Delete that folder at any time to clear the session.
 *   Subsequent runs are fully headless.
 *
 * Requirements:
 *   npm install playwright
 *   Google Chrome installed at the default macOS path
 */

const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const os = require('os');

const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PROFILE_DIR = path.join(os.homedir(), '.gh-image-upload', 'chrome-profile');

// ── helpers ──────────────────────────────────────────────────────────────────

function ensureProfileDir() {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
}

async function isLoggedIn(page) {
  const meta = await page.$('meta[name="user-login"]').catch(() => null);
  if (!meta) return false;
  const val = await meta.getAttribute('content').catch(() => '');
  return !!(val && val.trim());
}

// ── core upload ───────────────────────────────────────────────────────────────

async function doUpload(context, absImagePath, org, category) {
  const page = await context.newPage();

  // Grab the asset URL from GitHub's upload policy response.
  // This fires before the actual S3 upload and already contains the final href.
  const uploadPolicyPromise = page.waitForResponse(
    r => r.url().includes('/upload/policies/assets') && r.status() === 201,
    { timeout: 30000 }
  );

  // Navigate to the org discussion editor
  await page.goto(
    `https://github.com/orgs/${org}/discussions/new?category=${category}`,
    { waitUntil: 'domcontentloaded', timeout: 30000 }
  );

  // Wait for the discussion body textarea
  await page.waitForSelector('#js-discussion-body', { timeout: 15000 });

  // Find the file input (GitHub sets its id as fc-<textarea-id>)
  const input = await page.$('#fc-js-discussion-body');
  if (!input) {
    throw new Error('File input not found. Try --headed to debug.');
  }

  // Focus the textarea — GitHub's JS needs it to process the upload
  await page.click('#js-discussion-body');
  await page.waitForTimeout(300);

  await input.setInputFiles(absImagePath);
  console.error('[upload] File sent, waiting for upload policy response...');

  const policyResponse = await uploadPolicyPromise;
  const body = await policyResponse.json();
  const url = body?.asset?.href;

  if (!url) throw new Error('Upload policy response missing asset.href');

  // Keep the page alive until S3 upload completes.
  // We watch for: (a) S3 PUT response, or (b) textarea updating past the placeholder.
  console.error('[upload] Waiting for S3 upload to complete...');
  try {
    await Promise.race([
      page.waitForResponse(
        r => r.url().includes('s3.amazonaws.com') && r.request().method() === 'PUT',
        { timeout: 20000 }
      ),
      page.waitForFunction(
        () => {
          const el = document.getElementById('js-discussion-body');
          return el && el.value.includes('user-attachments') && !el.value.includes('Uploading');
        },
        { timeout: 20000, polling: 300 }
      ),
    ]);
    console.error('[upload] Upload confirmed.');
  } catch {
    // Neither signal arrived — wait a few seconds as a safety net
    console.error('[upload] Could not confirm S3 upload, waiting 6s...');
    await page.waitForTimeout(6000);
  }

  await page.close();
  return url;
}

// ── auth + orchestration ──────────────────────────────────────────────────────

async function run({ imagePath, org, category, reauth, headed }) {
  const absPath = path.resolve(imagePath);
  if (!fs.existsSync(absPath)) {
    console.error(`File not found: ${absPath}`);
    process.exit(1);
  }

  ensureProfileDir();

  if (reauth) {
    fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
    ensureProfileDir();
    console.error('[auth] Session cleared.');
  }

  const tryHeadless = !headed && !reauth;

  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    executablePath: CHROME_PATH,
    headless: tryHeadless,
    args: ['--no-first-run', '--no-default-browser-check'],
  });

  const checkPage = await context.newPage();
  await checkPage.goto('https://github.com', { waitUntil: 'domcontentloaded', timeout: 30000 });
  const loggedIn = await isLoggedIn(checkPage);
  await checkPage.close();

  if (!loggedIn) {
    await context.close();

    if (tryHeadless) {
      console.error('[auth] Not logged in. Opening Chrome for GitHub login...');
      return run({ imagePath, org, category, reauth: false, headed: true });
    }

    // Headed login flow
    const headedCtx = await chromium.launchPersistentContext(PROFILE_DIR, {
      executablePath: CHROME_PATH,
      headless: false,
      args: ['--no-first-run', '--no-default-browser-check'],
    });
    const loginPage = await headedCtx.newPage();
    await loginPage.goto('https://github.com/login', { waitUntil: 'domcontentloaded', timeout: 30000 });
    console.error('[auth] Please log in to GitHub in the browser window...');

    await loginPage.waitForFunction(
      () => {
        const m = document.querySelector('meta[name="user-login"]');
        return m && m.content && m.content.trim().length > 0;
      },
      { timeout: 180000, polling: 1000 }
    );

    const user = await loginPage.$eval('meta[name="user-login"]', el => el.content).catch(() => '?');
    console.error(`[auth] Logged in as ${user}. Session saved to ${PROFILE_DIR}`);
    await loginPage.close();

    const url = await doUpload(headedCtx, absPath, org, category);
    await headedCtx.close();
    return url;
  }

  const url = await doUpload(context, absPath, org, category);
  await context.close();
  return url;
}

// ── CLI ───────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);

if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
  console.error([
    'Usage: node upload.js <image-path> --org <github-org> [options]',
    '',
    'Options:',
    '  --org <org>    GitHub org whose discussion editor to use (required)',
    '  --cat <slug>   Discussion category slug (default: general)',
    '  --headed       Force visible browser',
    '  --reauth       Clear saved session and log in again',
    '',
    `Auth profile: ${PROFILE_DIR}`,
  ].join('\n'));
  process.exit(args.length === 0 ? 1 : 0);
}

const imagePath = args[0];
const orgIdx    = args.indexOf('--org');
const catIdx    = args.indexOf('--cat');
const org       = orgIdx !== -1 ? args[orgIdx + 1] : null;
const category  = catIdx !== -1 ? args[catIdx + 1] : 'general';
const reauth    = args.includes('--reauth');
const headed    = args.includes('--headed');

if (!org) {
  console.error('Error: --org is required');
  process.exit(1);
}

run({ imagePath, org, category, reauth, headed })
  .then((url) => {
    if (url) {
      process.stdout.write(url + '\n');
    } else {
      console.error('No URL returned');
      process.exit(1);
    }
  })
  .catch((err) => {
    console.error('Error:', err.message);
    process.exit(1);
  });
