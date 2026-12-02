# Navyše – evidencia nadčasov

Jednoduchá appka na evidenciu nadčasov po dňoch. Dáta sú na Cloudflare (D1), rovnaké na mobile aj na počítači.

## Čo appka robí

- kalendár po mesiacoch; klik na deň → príchod, odchod, prestávka → appka vypočíta nadčas oproti norme dňa
- norma 8,5 h, víkendy a slovenské sviatky 0 h (normu dňa vieš prepísať)
- **čerpanie** nadčasov (náhradné voľno) a **zostatok** celkom
- súhrn za mesiac: nadčasy, čerpanie, odpracované
- týždenný súčet (odpracované, nadčas, čerpanie) za každým týždňom v tabuľke
- **úlohy na deň a na týždeň** – pridať, odškrtnúť, zmazať; nedokončené úlohy z minulých dní/týždňov
  sa automaticky presúvajú do dneška / aktuálneho týždňa
- export do CSV (otvorí sa v Exceli)

## Prihlásenie

Pri prvom otvorení appky po nasadení si nastavíš heslo (aspoň 8 znakov). Na serveri je uložené len ako
hash (PBKDF2), prihlásenie drží bezpečná cookie 90 dní. Po 10 zlých pokusoch je prihlásenie na 15 minút
zablokované.

Voliteľne: ak v Cloudflare nastavíš premennú `SETUP_CODE`, heslo pôjde prvýkrát nastaviť len s týmto kódom.

## Spustenie

Appka je samostatný Cloudflare Worker `nadcasy` (`src/index.js`) s D1 databázou `nadcasy`.
Tabuľky si server vytvorí sám pri prvej požiadavke.

Lokálne:

```bash
npm install
npm run dev
```

### Nasadenie na Cloudflare

**Cez GitHub (odporúčané, potom sa nasadzuje samo pri každej zmene):**
Cloudflare dashboard → *Workers & Pages* → *Create* → *Import a repository* → vyber `nadcasy`.
Build command nechaj prázdny, deploy command `npx wrangler deploy`.

**Ručne z počítača:**

```bash
npx wrangler login
npm run deploy
```

Appka dostane adresu `https://nadcasy.<subdoména-účtu>.workers.dev`.

Pracovnú dobu zmeníš vo `wrangler.jsonc` → `vars`: `DEFAULT_NORM_MIN` (norma v minútach), `DEFAULT_BREAK_MIN` (prestávka), `DEFAULT_START` a `DEFAULT_END` (predvyplnený príchod a odchod pri novom pracovnom dni).
