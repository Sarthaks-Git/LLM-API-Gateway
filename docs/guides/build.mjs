// Builds every guide in docs/guides/src/*.html into docs/guides/*.pdf
// using a locally installed Chrome or Edge in headless mode.
//
//   node docs/guides/build.mjs            # build all guides
//   node docs/guides/build.mjs M0         # build guides whose name starts with M0
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = join(here, 'src');
const filter = process.argv[2] ?? '';

const candidates = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);

const browser = candidates.find((p) => existsSync(p));
if (!browser) {
  console.error('No Chrome/Edge found. Set CHROME_PATH to your browser executable.');
  process.exit(1);
}

const sources = readdirSync(srcDir).filter((f) => f.endsWith('.html') && f.startsWith(filter));
for (const file of sources) {
  const out = join(here, basename(file, '.html') + '.pdf');
  execFileSync(browser, [
    '--headless',
    '--disable-gpu',
    '--no-pdf-header-footer',
    `--print-to-pdf=${out}`,
    pathToFileURL(join(srcDir, file)).href,
  ], { stdio: 'ignore' });
  console.log(`built ${out}`);
}
