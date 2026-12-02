import { expect } from '@playwright/test';
import { loadEnv } from 'vite';

// Dieselben VITE_*-Werte, die der Dev-Server der App injiziert.
const env = loadEnv('development', process.cwd(), 'VITE_');

// Rollen, die der Router für die Notentext-Seiten verlangt (VITE_NOTENTEXT_ROLES).
export const notentextRoles = (env.VITE_NOTENTEXT_ROLES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

// Die Rollen-Sperre der Notentext-Seiten ist rein clientseitig: der Router
// vergleicht `role.name` aus `/users/me` mit VITE_NOTENTEXT_ROLES. Die Konten
// hinter den statischen Tokens haben keine Rolle (`/users/me` liefert
// `role: null`), kämen also nie auf diese Seiten. Darum wird hier nur die Rolle
// in der ECHTEN Antwort ersetzt; alle Daten kommen weiter aus dem Backend, mit
// den Rechten des Tokens. `roleName = null` spielt einen Nutzer ohne Rolle.
export async function setUserRole(page, roleName) {
    await page.route(/\/users\/me(\?|$)/, async (route) => {
        const response = await route.fetch();
        const json = await response.json();
        if (json?.data) {
            json.data.role = roleName ? { ...(json.data.role ?? {}), name: roleName } : null;
        }
        await route.fulfill({ response, json });
    });
}

// Bootstrap eines eingeloggten Zustands über den statischen Token, OHNE
// interaktives Login: die App liest VITE_AUTH_TOKEN aus .env; wir setzen nur die
// localStorage-Flags, damit autoLogin() greift und der axios-Interceptor den
// Token anhängt (siehe src/store/user.js / src/assets/js/axiossConfig.js).
// Muss VOR dem ersten Laden laufen -> addInitScript.
export async function seedStaticTokenAuth(page) {
    await page.addInitScript(() => {
        localStorage.setItem('username', 'e2e-smoke');
        localStorage.setItem('use_static_token', 'true');
        localStorage.setItem('static_token_kind', 'default');
    });
}

// Navigiert zu `path` und wartet, bis `readyMatcher(page)` sichtbar ist. Der
// Vite-Dev-Server kann beim Cold-Start den ersten Chunk-Load mit HTTP 504
// ("Outdated Optimize Dep") quittieren -> bis zu `attempts` mal neu laden.
export async function gotoReady(page, path, readyMatcher, { timeout = 15_000, attempts = 3 } = {}) {
    for (let i = 0; i < attempts; i++) {
        await page.goto(path);
        try {
            await expect(readyMatcher(page)).toBeVisible({ timeout });
            return;
        } catch {
            /* reload and retry */
        }
    }
    throw new Error(`Seite ${path} nicht geladen`);
}
