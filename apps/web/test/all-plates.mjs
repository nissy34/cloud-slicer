#!/usr/bin/env node
// Browser end to end for desktop's Slice all and "Statistics of All Plates":
// two plates, the Slice menu's Slice all slices both in turn, and Preview's
// "All plates" item in the plate list adds up their filament, time and cost.
// Picking it with plates not sliced yet slices them, as on desktop.
//
//   node test/all-plates.mjs [screenshot-dir]
//
// Needs `npm run build` first (with the engine copied into public/engine).
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const web = join(dirname(fileURLToPath(import.meta.url)), '..');
const tetrahedron = join(web, '../../fixtures/tetrahedron.stl');
const shots = process.argv[2];
const PORT = 4193;

const server = spawn('npx', ['vite', 'preview', '--port', String(PORT), '--strictPort'], { cwd: web, stdio: 'pipe', detached: true });
const url = `http://localhost:${PORT}/`;
await new Promise((ok, fail) => {
  const timer = setTimeout(() => fail(new Error('vite preview did not start')), 30000);
  server.stdout.on('data', (d) => {
    if (String(d).includes(String(PORT))) {
      clearTimeout(timer);
      ok();
    }
  });
  server.on('exit', (code) => fail(new Error(`vite preview exited (${code})`)));
});

const fail = (msg) => {
  console.error(`ALL PLATES FAIL: ${msg}`);
  process.exitCode = 1;
};
const expect = (ok, msg) => ok || fail(msg);
// "1h 02m 03s" / "12m 30s" / "45s" -> seconds.
const seconds = (text) => [...text.matchAll(/(\d+)\s*([dhms])/g)].reduce((s, [, n, u]) => s + Number(n) * { d: 86400, h: 3600, m: 60, s: 1 }[u], 0);

const browser = await chromium.launch(
  process.env.PLAYWRIGHT_BROWSERS_PATH === '/opt/pw-browsers' ? { executablePath: '/opt/pw-browsers/chromium' } : {},
);
try {
  for (const phone of [false, true]) {
    const page = await browser.newPage(phone ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : { viewport: { width: 1280, height: 860 } });
    page.on('pageerror', (e) => fail(`page error: ${e.message}`));
    const shot = (name) => shots && page.screenshot({ path: join(shots, `${name}-${phone ? 'phone' : 'desktop'}.png`) });
    await page.goto(url);
    await page.getByText('Open a model to start').waitFor({ timeout: 120000 });
    await page.getByRole('dialog', { name: 'Set up your printers' }).getByRole('button', { name: 'Close window' }).click();
    await page.getByTestId('model-input').setInputFiles(tetrahedron);
    await page.getByText('Ready to slice').waitFor({ timeout: 120000 });
    const plates = page.getByRole('tablist', { name: 'Plates' });
    const tab = (n) => plates.getByRole('tab', { name: new RegExp(`^${n}\\b`) });
    const all = plates.getByRole('tab', { name: /^All plates/ });
    const bar = page.getByTestId('actionbar');
    const more = bar.getByRole('button', { name: 'More ways to slice' });
    // One plate: no Slice menu, nothing to add up.
    expect(!(await more.isVisible()), 'one plate offers Slice all');
    await page.getByRole('button', { name: 'Add plate' }).click();
    await tab(2).click();
    await page.getByTestId('model-input').setInputFiles(tetrahedron);
    await page.getByText('Ready to slice').waitFor({ timeout: 60000 });
    // An empty third plate doesn't count, as on desktop.
    await page.getByRole('button', { name: 'Add plate' }).click();
    await tab(3).waitFor();

    // Prepare's plate list has no All plates.
    expect(!(await all.isVisible()), 'Prepare shows the All plates item');
    if (!phone) {
      // The Slice menu's Slice all.
      await more.click();
      const sliceAll = page.getByRole('menuitem', { name: 'Slice all' });
      expect((await sliceAll.getAttribute('title'))?.includes('2 plates'), 'Slice all names the 2 plates to slice');
      await shot('1-slice-menu');
      await sliceAll.click();
    } else {
      // Preview's All plates item, picked with nothing sliced, slices the plates (desktop's item does).
      await page.getByRole('tab', { name: 'Preview' }).click();
      await all.click();
      await page.getByTestId('all-plates').getByText(/of 2 plates sliced/).waitFor({ timeout: 30000 }).catch(() => fail('All plates does not say how many are sliced'));
      await shot('1-all-plates-slicing');
    }
    const card = page.getByTestId('all-plates');
    await card.locator('table.filament-table').waitFor({ timeout: 300000 }).catch(async () => {
      await shot('x-slice-all');
      throw new Error(`Slice all did not end on the totals: ${await bar.innerText()}`);
    });
    expect(await all.getAttribute('aria-selected') === 'true', 'Slice all shows the All plates item');
    expect((await all.innerText()).includes('2/2'), `the item counts 2 of 2 sliced: ${await all.innerText()}`);
    const total = seconds(await card.getByTestId('all-plates-time').innerText());
    await shot('2-all-plates');

    // The total is the plates' own times added up; each plate keeps its slice.
    let sum = 0;
    for (const n of [1, 2]) {
      await tab(n).click();
      expect(await all.getAttribute('aria-selected') === 'false', `plate ${n} replaces the totals`);
      // A phone's key starts folded.
      const show = page.getByRole('button', { name: 'Show colour key' });
      if (await show.waitFor({ timeout: 10000 }).then(() => true, () => false)) await show.click();
      await page.getByTestId('total-time').waitFor({ timeout: 60000 }).catch(async () => {
        await shot(`x-plate-${n}`);
        fail(`plate ${n} shows no slice after Slice all`);
      });
      sum += seconds(await page.getByTestId('total-time').innerText());
    }
    expect(total > 0 && Math.abs(total - sum) <= 2, `all plates' time ${total} s is the plates' ${sum} s`);
    await more.click();
    expect(await page.getByRole('menuitem', { name: 'Slice all' }).isDisabled(), 'Slice all is off with every plate sliced');
    await page.keyboard.press('Escape');

    // Slicing one plate after the totals shows that plate, not the totals.
    await all.click();
    await card.waitFor();
    await page.getByRole('tab', { name: 'Prepare' }).click();
    // A change (another model) makes the plates need slicing again.
    await page.getByTestId('model-input').setInputFiles(tetrahedron);
    await page.getByText('Ready to slice').waitFor({ timeout: 60000 });
    await bar.getByRole('button', { name: /^Slice plate/ }).click();
    await page.getByTestId('total-time').waitFor({ timeout: 120000 }).catch(() => {});
    if (!(await page.getByTestId('total-time').isVisible())) {
      const show = page.getByRole('button', { name: 'Show colour key' });
      if (await show.isVisible()) await show.click();
    }
    expect(await page.getByTestId('total-time').isVisible().catch(() => false), 'slicing one plate after All plates shows the totals instead of that plate');
    expect(!(await card.isVisible()), 'All plates card still shown after slicing one plate');

    await page.close();
  }
} finally {
  await browser.close();
  process.kill(-server.pid);
}
if (!process.exitCode) console.log('all plates: OK');
