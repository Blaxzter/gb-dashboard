import { test, expect } from '@playwright/test';
import { seedStaticTokenAuth, gotoReady, notentextRoles, setUserRole } from './helpers';

// Smoke-Tests für die Hauptseiten „wie ein Mensch": jede lädt aus dem echten
// Backend, zeigt ihren Kerninhalt und die Navigation dazwischen funktioniert.

test.beforeEach(async ({ page }) => {
    await seedStaticTokenAuth(page);
});

test('Dashboard zeigt den aktuellen Stand', async ({ page }) => {
    await gotoReady(page, '/dashboard', (p) => p.getByText('Aktueller Stand'), { timeout: 30_000 });
    await expect(page.getByText('Aktueller Stand')).toBeVisible();
});

test('Gesangbuchlieder-Liste rendert Zeilen', async ({ page }) => {
    await gotoReady(page, '/gesangbuchlieder', (p) =>
        p.getByText('Bereits eingetragene Gesangbuchlieder'),
    );
    // v-data-table-virtual rahmt die Zeilen mit zwei Abstands-<tr> ein (oben 0 px
    // hoch, also unsichtbar) – nur die echten Datenzeilen tragen v-data-table__tr.
    const rows = page.locator('tbody tr.v-data-table__tr');
    await expect(rows.first()).toBeVisible();
    expect(await rows.count()).toBeGreaterThan(3);
});

test('Notentext-Export-Ansicht lädt (nutzt buildFooter)', async ({ page }) => {
    expect(notentextRoles, 'VITE_NOTENTEXT_ROLES ist leer').not.toHaveLength(0);
    await setUserRole(page, notentextRoles[0]);
    await gotoReady(page, '/notentext-export', (p) =>
        p.getByRole('heading', { name: 'Notentext-Export' }),
    );
    await expect(page.getByText(/Mit Notentext/)).toBeVisible();
    await expect(page.locator('tbody tr').first()).toBeVisible();
});

test('Notentext-Export ohne passende Rolle leitet aufs Dashboard um', async ({ page }) => {
    await setUserRole(page, null);
    await page.goto('/notentext-export');
    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(page.getByText('Aktueller Stand')).toBeVisible({ timeout: 30_000 });
});

test('Navigation zwischen Hauptseiten funktioniert', async ({ page }) => {
    await gotoReady(page, '/dashboard', (p) => p.getByText('Aktueller Stand'), { timeout: 30_000 });

    await page.getByRole('link', { name: 'Gesangbuchlieder' }).click();
    await expect(page).toHaveURL(/\/gesangbuchlieder/);
    await expect(page.getByText('Bereits eingetragene Gesangbuchlieder')).toBeVisible();

    await page.getByRole('link', { name: 'Kalender' }).click();
    await expect(page).toHaveURL(/\/kalender/);
    // datumsunabhängig: irgendein Kalender-Ansichts-Umschalter ("… view").
    await expect(page.getByRole('button', { name: /view$/i }).first()).toBeVisible();
});
