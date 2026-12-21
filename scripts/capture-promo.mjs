/**
 * Capture product screenshots of the desktop app UI for design/promotion.
 * Runs the real Electron app via Playwright against a seeded demo APPDATA
 * (demo tenant config + sample gallery artifacts), screenshots each tab.
 */
import { _electron as electron } from 'playwright-core';
import { copyFileSync, cpSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const CWD = process.cwd();
const OUT_DIR = join(CWD, 'promo', 'screenshots');
const DEMO_APPDATA = join(CWD, 'promo', 'demo-appdata');
const DEMO_TENANT = join(DEMO_APPDATA, 'config', 'tenants', 'default');

mkdirSync(OUT_DIR, { recursive: true });

// --- Seed demo APPDATA (config + gallery artifacts) -------------------------
mkdirSync(join(DEMO_TENANT, 'screenshots', 'videos'), { recursive: true });
mkdirSync(join(DEMO_TENANT, 'screenshots', 'storefront'), { recursive: true });
mkdirSync(join(DEMO_TENANT, 'screenshots', 'account'), { recursive: true });
copyFileSync(join(CWD, 'promo', 'demo-tenant-config.json'), join(DEMO_TENANT, 'config.json'));

const sampleShots = [
  ['01-runner.png', 'storefront', 'home.png'],
  ['02-config-editor.png', 'storefront', 'product-listing.png'],
  ['03-gallery.png', 'account', 'profile.png'],
  ['04-diagnostics.png', 'account', 'orders.png'],
];
for (const [src, sub, dst] of sampleShots) {
  const from = join(OUT_DIR, src);
  if (existsSync(from)) copyFileSync(from, join(DEMO_TENANT, 'screenshots', sub, dst));
}
cpSync(join(CWD, 'promo', 'demo-gallery.html'), join(DEMO_TENANT, 'screenshots', 'gallery.html'));

// --- Launch app against demo APPDATA ---------------------------------------
const DEMO_USER_DATA = join(DEMO_APPDATA, 'playwright-automations-desktop');
const app = await electron.launch({
  args: ['.'],
  cwd: CWD,
  env: { ...process.env, AUTOMATION_USER_DATA_DIR: DEMO_USER_DATA },
});

const win = await app.firstWindow();
win.on('pageerror', (err) => console.log('[pageerror]', err.message));
win.on('console', (msg) => {
  if (msg.type() === 'error') console.log('[console.error]', msg.text().slice(0, 300));
});

await win.waitForLoadState('domcontentloaded');
await win.waitForTimeout(3000); // let React mount + IPC settle

async function shot(name, tabLabel) {
  if (tabLabel) {
    const tab = win.getByRole('button', { name: tabLabel, exact: true });
    await tab.click({ timeout: 15000 });
    await win.waitForTimeout(1800);
  }
  const file = join(OUT_DIR, `${name}.png`);
  await win.screenshot({ path: file });
  console.log('saved', file);
}

await shot('01-runner');
await shot('02-config-editor', 'Config Editor');
await shot('03-gallery', 'Gallery');
if (true) {
  // Gallery defaults to the HTML view; capture the Screenshots grid too.
  const sub = win.getByRole('button', { name: 'Screenshots', exact: true });
  await sub.click({ timeout: 15000 });
  await win.waitForTimeout(1200);
  await win.screenshot({ path: join(OUT_DIR, '05-gallery-screenshots.png') });
  console.log('saved', join(OUT_DIR, '05-gallery-screenshots.png'));
}
await shot('04-diagnostics', 'Diagnostics');

await app.close();
console.log('done');
