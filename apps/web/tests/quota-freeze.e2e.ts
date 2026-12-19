import { expect, test } from '@playwright/test';

// The free-tier freeze notice (src/components/QuotaFreeze.tsx) on the real app shell.
// Every HTTPS request is blocked, so Firebase is never reached.
const KEY = 'mcl.quotaFreeze';
const TITLE = "You have used up today's free tier";

test.beforeEach(async ({ context, page }) => {
  await context.route(/https:\/\//, route => route.abort());
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
});

test('a used-up free tier freezes every tab until the daily reset, through reloads, until Try again', async ({ page, context }) => {
  await page.goto('/login');
  await expect(page.getByRole('main')).toBeVisible();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);

  // Another tab hits the limit and records it, as lib/quota.ts does.
  const other = await context.newPage();
  await other.goto('/login');
  const resetAt = await other.evaluate((key) => {
    const at = Date.now() + (5 * 60 + 30) * 60_000;
    localStorage.setItem(key, JSON.stringify({ since: Date.now(), resetAt: at }));
    return at;
  }, KEY);

  const notice = page.getByRole('alertdialog', { name: TITLE });
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('free Spark plan');
  const resetText = await page.evaluate((at) => new Intl.DateTimeFormat('en-PH', {
    timeZone: 'Asia/Manila', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(at), resetAt);
  await expect(notice).toContainText(`Resumes automatically after ${resetText} (Philippine time)`);
  await expect(notice).toContainText('5 h 30 min left');
  await expect(notice.getByRole('button', { name: 'Try again' })).toBeFocused();
  // Modal: the page behind is inert, and Escape does not dismiss the notice.
  expect(await page.locator('dialog.quota-freeze').evaluate((dialog) => dialog.matches(':modal'))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(notice).toBeVisible();
  await page.screenshot({ path: '.tmp/quota-freeze-light.png' });

  await page.reload();
  await expect(page.getByRole('alertdialog', { name: TITLE })).toBeVisible();
  await other.reload();
  await expect(other.getByRole('alertdialog', { name: TITLE })).toBeVisible();
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.reload();
  await expect(page.getByRole('alertdialog', { name: TITLE })).toBeVisible();
  await page.screenshot({ path: '.tmp/quota-freeze-dark.png' });

  await page.getByRole('button', { name: 'Try again' }).click();
  await page.waitForLoadState('load');
  await expect(page.getByRole('main')).toBeVisible();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBeNull();
});

test('narrow screens show the whole notice without sideways scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.addInitScript((key) => localStorage.setItem(key, JSON.stringify({ since: Date.now(), resetAt: Date.now() + 3_600_000 })), KEY);
  await page.goto('/login');
  const notice = page.getByRole('alertdialog', { name: TITLE });
  await expect(notice).toBeVisible();
  await expect(notice.getByRole('button', { name: 'Try again' })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: '.tmp/quota-freeze-320.png' });
});
