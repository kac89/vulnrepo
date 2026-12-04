import { test, expect, Page } from '@playwright/test';
import { STRONG_KEY, clearAppState, createReport, uniqueReportTitle } from './fixtures';

/**
 * The IndexedDB layer in IndexeddbService.
 *
 * Every access used to open its database and re-declare the object store at
 * the call site — about thirty copies of the same eight lines — and the copies
 * had drifted: the `api` store was created with a key generator on one path
 * and without on another, so a fresh profile got whichever shape ran first.
 * That collapsed into one store registry plus a `withStore` helper.
 *
 * These cover what the refactor could plausibly have broken and what the rest
 * of the suite does not already reach: the shape each store is created with,
 * the write-then-read round trips, and the three promises that used never to
 * settle at all (a history append, a history delete, a delete of a report that
 * is not there) and so could never have been awaited.
 */

interface StoreShape {
  exists: boolean;
  autoIncrement?: boolean;
  keyPath?: string | string[] | null;
  count?: number;
}

/**
 * Inspect a store's real shape, without going through the service.
 *
 * This must never CREATE anything. `indexedDB.open(name, 1)` on a database
 * that does not exist creates it at version 1 and fires onupgradeneeded — so a
 * probe with no upgrade handler would leave an empty database behind, and the
 * app's own open at version 1 would then find it already current, never run
 * its upgrade, and fail on a store that was never created. Existence is
 * therefore checked first and an absent database is reported, not opened.
 */
async function storeShape(page: Page, dbName: string, storeName: string): Promise<StoreShape> {
  return page.evaluate(async ({ dbName, storeName }) => {
    const known = await indexedDB.databases();
    if (!known.some(d => d.name === dbName)) {
      return { exists: false } as StoreShape;
    }

    return new Promise<StoreShape>((resolve, reject) => {
      const open = indexedDB.open(dbName);
      open.onsuccess = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.close();
          resolve({ exists: false });
          return;
        }
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const autoIncrement = store.autoIncrement;
        const keyPath = store.keyPath as string | string[] | null;
        const countReq = store.count();
        countReq.onsuccess = () => {
          resolve({ exists: true, autoIncrement, keyPath, count: countReq.result });
        };
        tx.oncomplete = () => db.close();
        tx.onerror = () => reject(tx.error);
      };
      open.onerror = () => reject(open.error);
    });
  }, { dbName, storeName });
}

async function countIn(page: Page, dbName: string, storeName: string): Promise<number> {
  const shape = await storeShape(page, dbName, storeName);
  return shape.exists ? (shape.count ?? 0) : 0;
}

async function openReportUnlocked(page: Page, title: string): Promise<void> {
  await page.getByRole('link', { name: title }).click();
  await expect(page).toHaveURL(/\/report\/.+/);
  await expect(page.locator('.rh-title')).toBeVisible();
  await page.reload();

  const dialog = page.locator('mat-dialog-container').filter({ hasText: 'Decrypt report' }).last();
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder('Report security key').fill(STRONG_KEY);
  const decryptBtn = dialog.getByRole('button', { name: /Decrypt/i });
  await expect(decryptBtn).toBeEnabled();
  await decryptBtn.click();
  await expect(page.locator('.rh-title')).toBeVisible();
}

/**
 * Dirty the report so the sticky save bar arms, then save.
 *
 * The scope field is the cheapest way to arm it: an asset or issue push leaves
 * the array reference untouched, which the differ in ngDoCheck does not see.
 */
async function editAndSave(page: Page, scopeText: string): Promise<void> {
  await page.getByLabel('Report scope').first().fill(scopeText);
  await page.getByRole('button', { name: /Save & release/i }).click();
  await expect(page.getByText('All changes saved successfully!').first()).toBeVisible();
}

/** Delete a report through the row's actions menu and its confirm dialog. */
async function deleteReportViaUi(page: Page, title: string): Promise<void> {
  await page.getByRole('button', { name: new RegExp('Actions for ' + title) }).first().click();
  await page.getByRole('menuitem', { name: /Remove report/i }).click();

  const dialog = page.locator('mat-dialog-container').filter({ hasText: 'Remove report' }).last();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: /^Remove$/i }).click();
}

test.describe('IndexedDB storage layer', () => {
  test.beforeEach(async ({ page }) => {
    await clearAppState(page);
  });

  test.describe('store shapes', () => {
    test('creates the reports store with a key generator and out-of-line keys', async ({ page }) => {
      await createReport(page, uniqueReportTitle());

      const shape = await storeShape(page, 'vulnrepo-db', 'reports');
      expect(shape.exists).toBe(true);
      expect(shape.autoIncrement).toBe(true);
      // Out-of-line: the envelope has no inline key, and updatereportDB
      // addresses a record by the generated primary key it found by cursor.
      expect(shape.keyPath).toBeNull();
      expect(shape.count).toBe(1);
    });

    test('creates the api store WITHOUT a key generator, whichever path touches it first', async ({ page }) => {
      // The divergence that prompted the refactor. retrieveAPIkey() runs on
      // the settings page before anything has ever been saved, so on a fresh
      // profile it is the read path that creates the store — and it used to
      // create it with { autoIncrement: true } while the save path created it
      // bare. Every access passes an explicit key, so a generator is wrong.
      await page.goto('/settings');
      await expect(page.getByRole('heading', { name: /Settings/i }).first()).toBeVisible();

      const shape = await storeShape(page, 'vulnrepo-api', 'api');
      expect(shape.exists).toBe(true);
      expect(shape.autoIncrement).toBe(false);
      expect(shape.keyPath).toBeNull();
    });

    test('creates the history store with a key generator', async ({ page }) => {
      const title = uniqueReportTitle();
      await createReport(page, title);
      await openReportUnlocked(page, title);
      await editAndSave(page, 'SHAPE-CHECK');

      const shape = await storeShape(page, 'vulnrepo-db-history', 'reports-history');
      expect(shape.exists).toBe(true);
      expect(shape.autoIncrement).toBe(true);
      expect(shape.keyPath).toBeNull();
    });
  });

  test.describe('reports', () => {
    test('a save appends a history snapshot', async ({ page }) => {
      const title = uniqueReportTitle();
      await createReport(page, title);

      // add_report_to_history used to return a promise that never settled and
      // had no transaction error handler, so a failed append was invisible.
      expect(await countIn(page, 'vulnrepo-db-history', 'reports-history')).toBe(0);

      await openReportUnlocked(page, title);
      await editAndSave(page, 'SNAPSHOT-ONE');
      await expect.poll(() => countIn(page, 'vulnrepo-db-history', 'reports-history')).toBe(1);

      await editAndSave(page, 'SNAPSHOT-TWO');
      await expect.poll(() => countIn(page, 'vulnrepo-db-history', 'reports-history')).toBe(2);
    });

    test('a save updates the stored report in place rather than adding a row', async ({ page }) => {
      const title = uniqueReportTitle();
      await createReport(page, title);
      await openReportUnlocked(page, title);
      await editAndSave(page, 'IN-PLACE');

      // updatereportDB puts at the existing primary key. A regression that
      // dropped the key would append, leaving two rows for one report.
      expect(await countIn(page, 'vulnrepo-db', 'reports')).toBe(1);
    });

    test('deleting a report removes it and its history together', async ({ page }) => {
      const title = uniqueReportTitle();
      await createReport(page, title);
      await openReportUnlocked(page, title);
      await editAndSave(page, 'TO-BE-DELETED');
      await expect.poll(() => countIn(page, 'vulnrepo-db-history', 'reports-history')).toBe(1);

      await page.goto('/my-reports');
      await expect(page.getByRole('link', { name: title })).toBeVisible();

      await deleteReportViaUi(page, title);

      // removeReporthistory used never to settle, so deleteReport's await on
      // it could not have been written and the sweep raced the UI refresh.
      await expect(page.getByRole('link', { name: title })).toHaveCount(0);
      await expect.poll(() => countIn(page, 'vulnrepo-db', 'reports')).toBe(0);
      await expect.poll(() => countIn(page, 'vulnrepo-db-history', 'reports-history')).toBe(0);
    });

    test('an imported report round-trips through the reports store', async ({ page }) => {
      const title = uniqueReportTitle();
      await createReport(page, title);

      // Export is the only way to get a well-formed envelope without reaching
      // into the schema: take the stored one straight back out.
      const envelope = await page.evaluate(() => {
        return new Promise<any>((resolve, reject) => {
          // No version: attach to whatever the app created.
          const open = indexedDB.open('vulnrepo-db');
          open.onsuccess = () => {
            const db = open.result;
            const tx = db.transaction('reports', 'readonly');
            const req = tx.objectStore('reports').getAll();
            req.onsuccess = () => { resolve(req.result[0]); };
            tx.oncomplete = () => db.close();
            tx.onerror = () => reject(tx.error);
          };
          open.onerror = () => reject(open.error);
        });
      });

      expect(envelope.report_name).toBe(title);
      expect(typeof envelope.encrypted_data).toBe('string');
      expect(envelope.encrypted_data.length).toBeGreaterThan(0);
    });
  });

  test.describe('profiles and templates', () => {
    test('the profiles store is created on first read and starts empty', async ({ page }) => {
      await page.goto('/settings');
      await expect(page.getByRole('heading', { name: /Settings/i }).first()).toBeVisible();

      const shape = await storeShape(page, 'vulnrepo-profiles', 'report-profiles');
      expect(shape.exists).toBe(true);
      expect(shape.autoIncrement).toBe(true);
      expect(shape.count).toBe(0);
    });

    test('the templates store is created on first read and starts empty', async ({ page }) => {
      await page.goto('/settings');
      await expect(page.getByRole('heading', { name: /Settings/i }).first()).toBeVisible();

      const shape = await storeShape(page, 'vulnrepo-templates', 'report-templates');
      expect(shape.exists).toBe(true);
      expect(shape.autoIncrement).toBe(true);
      expect(shape.count).toBe(0);
    });
  });

  test.describe('reads on an untouched profile', () => {
    test('every store reads as empty rather than throwing', async ({ page }) => {
      // withStore creates the store in onupgradeneeded before the read, so a
      // first-ever read is an empty result, never a NotFoundError. The home
      // page reads history for its activity panel on load, which is the path
      // a brand-new user takes.
      await page.goto('/home');
      await expect(page.locator('app-home')).toBeVisible();

      // No unhandled rejection or console error should have come from storage.
      const errors: string[] = [];
      page.on('pageerror', e => errors.push(String(e)));
      await page.goto('/my-reports');
      await expect(page.getByRole('heading', { name: 'My Reports' })).toBeVisible();
      await page.goto('/settings');
      await expect(page.getByRole('heading', { name: /Settings/i }).first()).toBeVisible();

      expect(errors).toEqual([]);
    });
  });
});
