#!/usr/bin/env node
/**
 * APR Scraper v19 — Systematic registry scraping for 100K+ records
 *
 * Strategy: Exhaustive 2-letter prefix search + common suffixes + cities
 * Uses the same visible browser + API interception as v18.
 *
 * ENV:
 *   SEARCH_TERMS  comma-separated (optional — if omitted, generates full set)
 *   SEARCH_MODE   "names" | "prefixes" | "cities" | "full" (default: "full")
 *   CONTEXT       mongodb context label (default: "v19")
 *   MONGO_URI     (default: mongodb://localhost:27017/apr_scraper)
 *   WAF_COOLDOWN  base cooldown seconds (default: 120)
 *   PROGRESS_FILE (default: /home/srl/Desktop/scrapper/progress-v19.json)
 *   REGISTAR_ID   0=all, 1=PD, 2=PR (default: 0)
 *   MAX_PER_SEARCH  max rows per search (default: 80)
 */

const { chromium } = require('playwright-extra');
const stealth = require('puppeteer-extra-plugin-stealth')();
const { MongoClient } = require('mongodb');
const fs = require('fs');

chromium.use(stealth);

const SEARCH_MODE = (process.env.SEARCH_MODE || 'full').toLowerCase();
const CONTEXT = process.env.CONTEXT || 'v19';
const MONGO_URI = process.env.MONGO_URI || 'mongodb://localhost:27017/apr_scraper';
const WAF_COOLDOWN = parseInt(process.env.WAF_COOLDOWN) || 120;
const PROGRESS_FILE = process.env.PROGRESS_FILE || '/home/srl/Desktop/scrapper/progress-v19.json';
const REGISTAR_ID = parseInt(process.env.REGISTAR_ID) || 0;
const MAX_PER_SEARCH = parseInt(process.env.MAX_PER_SEARCH) || 80;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function delay(min, max) { return sleep(Math.floor(Math.random() * (max - min)) + min); }

let db = null;
let intercepted = {};
let sessionExpired = false;
let ctx = null;
let page = null;

// === SEARCH TERM GENERATION ===

// Serbian 2-letter combinations (Latin, covers most names when site auto-converts)
const SERBIAN_PAIRS = [];
const chars = 'abćčdeefghijklmnoprsštuvž'; // common Serbian letters
for (const a of chars) {
  for (const b of chars) {
    SERBIAN_PAIRS.push(a + b);
  }
}
// Filter out very unusual combos — keep ~200 most useful
// Actually let's be strategic: use the most productive prefixes

// Common Serbian first names (short form for prefix matching)
const COMMON_FIRST_NAMES = [
  'mil', 'nik', 'dj', 'mar', 'nemanja', 'aleks', 'and', 'dan', 'mili', 'jelen',
  'dusan', 'mirosl', 'stefan', 'jovan', 'vuk', 'sava', 'vladim', 'petar', 'dragana',
  'ana', 'miodrag', 'boris', 'neboj', 'zoran', 'ljilj', 'dusank', 'brani', 'sneza',
  'jelic', 'oliver', 'tamara', 'srđan', 'ivana', 'dragan', 'ivan', 'slobodan',
  'zlatibor', 'vesna', 'mirjana', 'gorica', 'ljubiša', 'radmila', 'svetlana',
  'rada', 'milos', 'nevena', 'tatjana', 'bojan', 'ivan', 'snežana', 'veljko',
];

// Company suffixes
const SUFFIXES = [
  'doo', 'd. o. o.', 'doo elit', 'dooel', 'd.o.o.', 'doo plus',
  'pr', 'p.r.', 'pr ', 'jdp', 'j.d.p.', 'ooo', 'ad', 'a.d.',
  'a.d.s.', 'a. d. s.', 'zrt', 'a. d.', 'zadužbina', 'zadruga',
  'udruženje', 'zrt ad', 'jdp', 'zrt', 'a.d.',
];

// Serbian cities/towns
const CITIES = [
  'beograd', 'novi sad', 'niš', 'kragujevac', 'novi paz', 'subotica', 'zrenjanin',
  'pančevo', 'čачak', 'kragujevac', 'kragujeva', 'leskovac', 'novi sad', 'umba',
  'valjevo', 'kraljevo', 'smederevo', 'kruševac', 'zaječar', 'užice', 'pirot',
  'sombor', 'zrenjanin', 'novi sad', 'inđija', 'sremska mitrovica', 'sremska',
  'ruma', 'požarevac', 'jagodina', 'vranje', 'prokuplje', 'paracin', 'paraćin',
  'lažane', 'lazarevac', 'sopnica', 'sremski', 'stara pazova', 'bela crkva',
  'beli most', 'beo grad', 'beočin', 'beočin', 'vranje', 'vršaц', 'vršac',
  'kikinda', 'zrenjanin', 'nova gorica', 'senta', 'temerin', 'čonoplja', 'čonoplja',
  'pantelej', 'pivnica', 'kadın', 'kadınje', 'kadınja', 'kadınje',
  'kikinda', 'bačka palanka', 'bačka topola', 'bačka', 'bač',
  'vrbas', 'vrbica', 'vrbica', 'vrbnjaca',
];

// Generate the full search set
function generateSearchTerms() {
  const terms = new Set();

  if (SEARCH_MODE === 'names' || SEARCH_MODE === 'full') {
    // Add common first name prefixes
    COMMON_FIRST_NAMES.forEach(n => terms.add(n));
  }

  if (SEARCH_MODE === 'prefixes' || SEARCH_MODE === 'full') {
    // Add 2-letter prefixes — these are THE key to hitting everything
    // Every Serbian business name starts with some letter, and 2-letter
    // prefixes will catch everything
    SERBIAN_PAIRS.forEach(p => terms.add(p));
  }

  if (SEARCH_MODE === 'cities' || SEARCH_MODE === 'full') {
    // Add city names
    CITIES.forEach(c => terms.add(c));
  }

  // Always add suffixes (they appear in business names)
  SUFFIXES.forEach(s => terms.add(s));

  // If explicit terms provided, use those instead
  if (process.env.SEARCH_TERMS) {
    const explicit = new Set();
    process.env.SEARCH_TERMS.split(',').map(s => s.trim()).forEach(t => explicit.add(t));
    return Array.from(explicit);
  }

  return Array.from(terms).sort();
}

// === PERSISTENT PROGRESS ===

function loadProgress() {
  try { return JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf8')); }
  catch { return { terms: {}, totalDone: 0, totalFailed: 0, searchMode: SEARCH_MODE }; }
}
function saveProgress(prog) {
  fs.writeFileSync(PROGRESS_FILE, JSON.stringify(prog, null, 2));
}

async function isAlreadySaved(beid) {
  if (!db) return false;
  try {
    return !!(await db.findOne({ beid }));  // check ALL contexts (v18, v19, etc.)
  } catch { return false; }
}

async function save(rec) {
  if (!db) { console.log('  ⚠️ save: no db connection'); return; }
  try {
    await db.updateOne({ beid: rec.beid }, { $set: rec }, { upsert: true });
  } catch(e) { console.log('  ⚠️ save error: ' + e.message); }
}

// === BROWSER INIT & SEARCH ===

async function initBrowserForSearch(term) {
  if (ctx) { try { await ctx.close(); } catch {} }
  ctx = await chromium.launchPersistentContext('', {
    headless: false, slowMo: 50,
    viewport: { width: 1280, height: 900 },
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  page = await ctx.newPage();
  intercepted = {};
  sessionExpired = false;

  page.on('response', async (response) => {
    const url = response.url();
    if (sessionExpired) return;
    if (url.includes('/api/details/')) {
      try { intercepted[url] = await response.text(); } catch {}
    }
    if ((response.status() === 401 || response.status() === 403) && url.includes('/api/')) {
      try {
        const body = await response.text();
        if (body.includes('sesija') || body.includes('Sesija') || body.includes('session')) {
          sessionExpired = true;
        }
      } catch {}
    }
  });

  console.log('  Loading search page...');
  await page.goto('https://pretraga.apr.gov.rs/search', { waitUntil: 'networkidle', timeout: 30000 });
  await sleep(5000);

  const input = await page.$('input[type="text"]');
  if (!input) { console.log('❌ No input'); await ctx.close(); return null; }
  await input.fill(term);
  await sleep(2000);

  // Select Aktivаn
  const statusCtrl = page.locator('[class*="Search_dropdownControl"]').filter({ hasText: 'статус' });
  if (await statusCtrl.count() > 0) {
    await statusCtrl.first().click();
    await sleep(1000);
    const aktivn = page.locator('[role="option"]').filter({ hasText: 'Активан' });
    if (await aktivn.count() > 0) { await aktivn.first().click(); console.log('  ✅ Aktivаn selected'); }
  }

  // Select registar if not 0
  if (REGISTAR_ID !== 0) {
    const regCtrl = page.locator('[class*="Search_dropdownControl"]').filter({ hasText: 'регистар' });
    if (await regCtrl.count() > 0) {
      await regCtrl.first().click();
      await sleep(1000);
      const options = await page.locator('[role="option"]').all();
      const idMap = { 1: 'Привредних друштава', 2: 'Предузетника' };
      const target = idMap[REGISTAR_ID];
      if (target) {
        for (const opt of options) {
          const txt = (await opt.textContent()).trim();
          if (txt === target) { await opt.click(); console.log(`  ✅ Register: ${target}`); break; }
        }
      }
    }
  }

  await sleep(3000);

  // Click search
  const searchBtns = await page.$$('button');
  for (const btn of searchBtns) {
    const t = (await btn.textContent()).trim();
    if (t === 'Претражи') { await btn.click(); break; }
  }
  await sleep(8000);

  // Extract ALL row data
  const allRows = await page.evaluate(() => {
    const results = [];
    const rows = document.querySelectorAll('table tr');
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      const cells = row.querySelectorAll('td');
      results.push({
        maticniBroj: cells[0] ? cells[0].innerText.trim() : '',
        name: cells[1] ? cells[1].innerText.trim() : '',
        form: cells[2] ? cells[2].innerText.trim() : '',
        status: cells[3] ? cells[3].innerText.trim() : '',
      });
    }
    return results;
  });

  return allRows.slice(0, MAX_PER_SEARCH);
}

// === ROW PROCESSING ===

async function processRow(rowInfo) {
  Object.keys(intercepted).forEach(k => delete intercepted[k]);

  await page.evaluate((mb) => {
    const rows = document.querySelectorAll('table tr');
    for (const row of rows) {
      const cells = row.querySelectorAll('td');
      if (cells[0] && cells[0].innerText.trim() === mb) {
        const btn = row.querySelector('button');
        if (btn) btn.click();
        break;
      }
    }
  }, rowInfo.maticniBroj);

  let waits = 0;
  while (waits < 15 && !sessionExpired) { await sleep(1000); waits++; }
  if (sessionExpired) throw new Error('Session expired');

  const tabs = ['Пословни подаци', 'Подаци о адресама', 'Контакт подаци'];
  for (const tabName of tabs) {
    await page.evaluate((name) => {
      const btns = document.querySelectorAll('button');
      for (const b of btns) { if ((b.textContent || '').trim().includes(name)) { b.click(); break; } }
    }, tabName);
    await sleep(2500);
    if (sessionExpired) throw new Error('Session expired');
  }

  let detailData = null, ppData = null, kpData = null, paData = null;
  for (const [url, body] of Object.entries(intercepted)) {
    let parsed; try { parsed = JSON.parse(body); } catch { continue; }
    if (url.includes('/PoslovniPodaci')) ppData = parsed;
    else if (url.includes('/KontaktPodaci')) kpData = parsed;
    else if (url.includes('/PodaciOAdresama')) paData = parsed;
    else if (url.includes('/details/')) detailData = parsed;
  }

  let domData = {};
  try {
    domData = await page.evaluate(() => {
      const result = {};
      const tds = document.querySelectorAll('td');
      for (let j = 0; j < tds.length; j += 2) {
        const key = (tds[j] ? tds[j].innerText.trim() : '');
        const val = (tds[j + 1] ? tds[j + 1].innerText.trim() : '');
        if (key && val) result[key] = val;
      }
      return result;
    });
  } catch {}

  const beid = rowInfo.maticniBroj;
  const rec = {
    context: CONTEXT, beid,
    imeAdrese: rowInfo.name || 'N/A',
    preduzetnikIme: domData['Назив'] || 'N/A',
    pib: 'N/A', maticniBroj: beid,
    legalForm: rowInfo.form || 'N/A', status: rowInfo.status || 'N/A',
    registrationDate: domData['Датум оснивања/уписа у регистар'] || 'N/A',
    deletionDate: domData['Датум брисања из регистра'] || null,
    sifraDelatnosti: null, opisDelatnosti: null, tekuciRacun: null,
    phone: null, phone2: null, email: null, website: null,
    scrapedAt: new Date(),
    searchSource: 'apr-v19',
  };

  if (detailData && detailData.data && detailData.data.result) {
    const d = detailData.data.result;
    if (d.BusinessEntityRegisteredName) rec.imeAdrese = d.BusinessEntityRegisteredName;
    if (d.EnterpreneurTitle) rec.preduzetnikIme = d.EnterpreneurTitle;
    if (d.BusinessEntityRegistryCode) rec.pib = d.BusinessEntityRegistryCode;
    if (d.LegalForm) rec.legalForm = d.LegalForm;
    if (d.BusinessEntityRegistrationDate) rec.registrationDate = d.BusinessEntityRegistrationDate;
    if (d.BusinessEntityDeletionDate) rec.deletionDate = d.BusinessEntityDeletionDate;
  }

  if (ppData && ppData.data && ppData.data.result) {
    try {
      const pd = ppData.data.result;
      if (pd.BusinessActivityCode) rec.sifraDelatnosti = pd.BusinessActivityCode;
      if (pd.BusinessActivityDescription) rec.opisDelatnosti = pd.BusinessActivityDescription;
      if (pd.BusinessEntityTaxNumber) rec.pib = pd.BusinessEntityTaxNumber;
      if (pd.BankAccountNumbers && Array.isArray(pd.BankAccountNumbers)) rec.tekuciRacun = pd.BankAccountNumbers.join('; ');
    } catch {}
  }

  if (kpData && kpData.data && kpData.data.result) {
    try {
      const kd = kpData.data.result;
      if (kd.ContactDataTelephoneNumber1) rec.phone = kd.ContactDataTelephoneNumber1;
      if (kd.ContactDataTelephoneNumber2) rec.phone2 = kd.ContactDataTelephoneNumber2;
      if (kd.ContactDataWebAddress) rec.website = kd.ContactDataWebAddress;
    } catch {}
  }

  if (paData && paData.data && paData.data.result) {
    try {
      const ad = paData.data.result;
      if (ad.BusinessEntityDeliveryEmailAddress) rec.email = ad.BusinessEntityDeliveryEmailAddress;
    } catch {}
  }

  return rec;
}

// === RECOVERY ===

async function recoverSession(resumeIdx, searchIdx) {
  let retries = 0;
  const maxRetries = 5;
  let cooldown = WAF_COOLDOWN * 1000;
  const allTerms = generateSearchTerms();

  while (retries < maxRetries) {
    console.log('\n⏳ Waiting ' + (cooldown/1000) + 's cooldown (attempt ' + (retries+1) + '/' + maxRetries + ')...');
    await sleep(cooldown);
    console.log('🔄 Re-creating browser context...');

    try {
      const term = allTerms[searchIdx];
      const allRows = await initBrowserForSearch(term);
      if (allRows && allRows.length >= 1) {
        console.log('  ✅ Recovered! Resuming from row ' + (resumeIdx + 1));
        return { rows: allRows, idx: resumeIdx };
      }
    } catch(e) {
      console.log('  ❌ Re-init failed: ' + e.message.substring(0, 80));
    }

    retries++;
    cooldown = Math.min(cooldown * 1.5, 600000);
  }

  console.log('\n⛔ WAF still blocking after ' + maxRetries + ' retries.');
  return null;
}

// === MAIN ===

async function run() {
  console.log('=== APR Scraper v19 (Systematic, mode=' + SEARCH_MODE + ') ===\n');

  try {
    const client = new MongoClient(MONGO_URI);
    await client.connect();
    db = client.db('apr_scraper').collection('companies');
    console.log('✅ MongoDB connected\n');
  } catch (e) { console.log('⚠️ No MongoDB: ' + e.message + '\n'); }

  // Generate all search terms
  const allTerms = generateSearchTerms();
  console.log('📊 Generated ' + allTerms.length + ' search terms');
  console.log('   Mode: ' + SEARCH_MODE);
  console.log('   Context: ' + CONTEXT);
  console.log('   Registar ID: ' + REGISTAR_ID);
  console.log('   Progress file: ' + PROGRESS_FILE);

  let progress = loadProgress();
  console.log('📊 Progress file loaded\n');

  for (let searchIdx = 0; searchIdx < allTerms.length; searchIdx++) {
    const term = allTerms[searchIdx];
    const termKey = term;

    if (progress.terms[termKey] === 'done') {
      // Show progress every 50 terms
      if (searchIdx % 50 === 0) {
        const doneCount = Object.keys(progress.terms).filter(k => progress.terms[k] === 'done').length;
        console.log(`\n⏭️ Term ${searchIdx}/${allTerms.length} (${doneCount} done previously) — skipping completed`);
      }
      continue;
    }

    if (searchIdx % 20 === 0) {
      const doneCount = Object.keys(progress.terms).filter(k => progress.terms[k] === 'done').length;
      console.log(`\n⏭️ Progress: ${doneCount}/${searchIdx} terms done`);
    }

    let allRows;
    let resumeIdx = 0;

    if (progress.terms[termKey]) {
      resumeIdx = progress.terms[termKey].resumeIdx || 0;
      console.log('🔄 Resuming "' + term + '" from row ' + (resumeIdx + 1));
      const recovered = await recoverSession(resumeIdx, searchIdx);
      if (!recovered) break;
      allRows = recovered.rows;
      resumeIdx = recovered.idx;
    } else {
      console.log('--- Search: "' + term + '" ---');
      allRows = await initBrowserForSearch(term);
      if (!allRows || allRows.length < 1) {
        console.log('❌ No results for "' + term + '"');
        progress.terms[termKey] = 'done';
        saveProgress(progress);
        continue;
      }
      resumeIdx = 0;
    }

    console.log('Extracted ' + allRows.length + ' rows\n');

    let ok = 0, fail = 0, newRecords = 0, skipped = 0, termFailed = false;
    const savedBeids = new Set();
    for (const r of allRows) {
      if (await isAlreadySaved(r.maticniBroj)) savedBeids.add(r.maticniBroj);
    }

    for (let idx = 0; idx < allRows.length; idx++) {
      if (idx < resumeIdx) { ok++; continue; }

      // Recovery
      if (sessionExpired) {
        const recovered = await recoverSession(idx, searchIdx);
        if (!recovered) { termFailed = true; break; }
        const newRows = recovered.rows;
        const failedRow = allRows[idx];
        let newIdx = 0;
        if (failedRow && failedRow.maticniBroj) {
          for (let ni = 0; ni < newRows.length; ni++) {
            if (newRows[ni].maticniBroj === failedRow.maticniBroj) { newIdx = ni; break; }
          }
          if (!(newRows[newIdx] && newRows[newIdx].maticniBroj === failedRow.maticniBroj)) {
            newIdx = 0;
            for (let ni = 0; ni < newRows.length; ni++) {
              if (savedBeids.has(newRows[ni].maticniBroj)) { newIdx = ni + 1; }
              else break;
            }
          }
        }
        allRows = newRows;
        for (const r of allRows) {
          if (await isAlreadySaved(r.maticniBroj)) savedBeids.add(r.maticniBroj);
        }
        idx = newIdx;
        progress.terms[termKey] = { resumeIdx: idx };
        saveProgress(progress);
      }

      const rowInfo = allRows[idx];
      if (!rowInfo.maticniBroj) { ok++; continue; }

      if (savedBeids.has(rowInfo.maticniBroj)) {
        skipped++;
        ok++;
        resumeIdx = idx + 1;
        progress.terms[termKey] = { resumeIdx };
        saveProgress(progress);
        continue;
      }

      if (await isAlreadySaved(rowInfo.maticniBroj)) {
        savedBeids.add(rowInfo.maticniBroj);
        skipped++;
        ok++;
        resumeIdx = idx + 1;
        progress.terms[termKey] = { resumeIdx };
        saveProgress(progress);
        continue;
      }

      console.log('[' + (ok + fail + 1) + '/' + allRows.length + '] ' + rowInfo.name);

      try {
        const rec = await processRow(rowInfo);
        await save(rec);
        ok++;
        newRecords++;
        savedBeids.add(rowInfo.maticniBroj);
        resumeIdx = idx + 1;
        progress.terms[termKey] = { resumeIdx };
        progress.totalDone = (progress.totalDone || 0) + 1;
        saveProgress(progress);

        const parts = [];
        if (rec.sifraDelatnosti) parts.push('📊' + rec.sifraDelatnosti);
        if (rec.opisDelatnosti) parts.push('📝' + rec.opisDelatnosti.substring(0, 25));
        if (rec.tekuciRacun) parts.push('🏦' + rec.tekuciRacun.substring(0, 25));
        if (rec.email) parts.push('📧' + rec.email);
        if (rec.phone) parts.push('📞' + rec.phone);
        console.log('  APIs: ' + Object.keys(intercepted).length + ' | ' + (parts.length ? parts.join(' | ') : 'basic only'));

      } catch (e) {
        console.log('  ❌ ' + e.message.substring(0, 80));
        if (e.message.includes('Session expired') || e.message.includes('closed') || e.message.includes('Target')) {
          sessionExpired = true;
          continue;
        }
        fail++;
        resumeIdx = idx + 1;
        progress.terms[termKey] = { resumeIdx };
        progress.totalFailed = (progress.totalFailed || 0) + 1;
        saveProgress(progress);
      }

      if (!sessionExpired) {
        try { await page.goBack(); await sleep(3000); }
        catch { sessionExpired = true; }

        if (!sessionExpired) {
          const rowCount = await page.evaluate(() => document.querySelectorAll('table tr').length);
          if (rowCount < 2) {
            sessionExpired = true;
            console.log('  ⚠️ goBack returned blank/WAF page, re-init needed');
          }
        }
      }

      await delay(3000, 4500);
    }

    if (!termFailed) {
      progress.terms[termKey] = 'done';
    }
    saveProgress(progress);

    console.log('\n✅ Search "' + term + '": ' + ok + ' processed, ' + newRecords + ' new, ' + fail + ' failed, ' + skipped + ' dupes\n');

    if (ctx) { try { await ctx.close(); } catch {} ctx = null; }
    await sleep(10000);
  }

  // Final stats
  if (db) {
    await sleep(2000);
    const count = await db.countDocuments({ context: CONTEXT });
    const docs = await db.find({ context: CONTEXT }, { _id: 0, sifraDelatnosti: 1, tekuciRacun: 1, email: 1, phone: 1, phone2: 1, pib: 1 }).toArray();
    let hasBank = 0, hasPhone = 0, hasSifra = 0, hasEmail = 0, hasPib = 0;
    for (const d of docs) {
      if (d.tekuciRacun) hasBank++;
      if (d.phone || d.phone2) hasPhone++;
      if (d.sifraDelatnosti) hasSifra++;
      if (d.email) hasEmail++;
      if (d.pib && d.pib !== 'N/A') hasPib++;
    }
    console.log('========================================');
    console.log('FINAL STATS (context: ' + CONTEXT + ')');
    console.log('  Total:   ' + count);
    console.log('  PIB:     ' + hasPib);
    console.log('  Activity:' + hasSifra);
    console.log('  Bank:    ' + hasBank);
    console.log('  Email:   ' + hasEmail);
    console.log('  Phone:   ' + hasPhone);
    console.log('========================================');
  }

  console.log('\nClosing in 10s...');
  await sleep(10000);
  if (ctx) await ctx.close();
  if (db) await db.client.close();
  console.log('👋 Done');
}

run().catch(e => { console.error(e); process.exit(1); });
