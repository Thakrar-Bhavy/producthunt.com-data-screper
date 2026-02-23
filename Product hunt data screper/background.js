// background.js v7 — Turbo parallel · Stop button · Smart retry · Mistral AI

const MISTRAL_KEY = 'TK0czk9BndH9kPA2rWzIqJWZIxiExCUJ';
const MISTRAL_URL = 'https://api.mistral.ai/v1/chat/completions';

// ── Global state ───────────────────────────────────────────────────────────
let state = {
  running:      false,
  stopped:      false,
  concurrency:  5,
  useAI:        true,
  autoRetry:    true,
  isRetryMode:  false,

  allProducts:  [],   // from leaderboard (pendingProds)
  results:      [],   // completed records
  nextIdx:      0,    // next allProducts index to open
  total:        0,

  linkedInCount: 0,
  websiteCount:  0,

  activeTabs:   new Map(), // tabId → { productIdx, isRetry, resultIdx }
  retryQueue:   [],        // result indices still needing retry
};

function reset() {
  // Close any lingering tabs
  for (const tabId of state.activeTabs.keys()) safeClose(tabId);
  state = {
    ...state,
    running: false, stopped: false, isRetryMode: false,
    allProducts: [], results: [], nextIdx: 0, total: 0,
    linkedInCount: 0, websiteCount: 0,
    activeTabs: new Map(), retryQueue: [],
  };
}

// ── Router ─────────────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg.type === 'START_SCRAPE') {
    reset();
    state.concurrency = msg.concurrency || 5;
    state.useAI       = msg.useAI !== false;
    state.autoRetry   = msg.autoRetry !== false;
    startScrape(msg.tabId);
  }
  if (msg.type === 'STOP_SCRAPE')   requestStop();
  if (msg.type === 'LEADERBOARD_DATA') onLeaderboardData(msg);
  if (msg.type === 'DETAIL_READY')  onDetailReady(msg.data, sender.tab?.id);
  if (msg.type === 'RETRY_MISSING') {
    state.concurrency = msg.concurrency || 5;
    state.useAI       = msg.useAI !== false;
    state.autoRetry   = false;
    startRetry();
  }
});

// ── PHASE 1 — Extract leaderboard ─────────────────────────────────────────
async function startScrape(tabId) {
  state.running = true;
  await save({ phase: 'scrape', statusMsg: 'Extracting product list...', isRunning: true, stopped: false });
  emit('LOG', { text: '📋 Extracting leaderboard products...', style: 'i' });

  try {
    await chrome.scripting.executeScript({ target: { tabId }, func: injected_extractLeaderboard });
  } catch (e) {
    emit('LOG', { text: '❌ Inject failed: ' + e.message, style: 'e' });
    await finish();
  }
}

function injected_extractLeaderboard() {
  const products = [], seen = new Set();
  document.querySelectorAll('section[data-test^="post-item-"]').forEach(sec => {
    try {
      const link = sec.querySelector('a[href^="/products/"]');
      if (!link) return;
      const href = link.getAttribute('href');
      if (!href || seen.has(href)) return;
      seen.add(href);

      const ns   = sec.querySelector('[data-test^="post-name-"]');
      const nl   = ns?.querySelector('a');
      const name = nl?.childNodes[0]?.textContent?.trim() || nl?.textContent?.trim() || link.textContent.trim();
      if (!name || name.length < 2) return;

      const desc  = sec.querySelector('span.text-base.text-secondary')?.textContent.trim() || '';
      const tags  = [...sec.querySelectorAll('a[href^="/topics/"]')].map(t=>t.textContent.trim()).filter(Boolean);
      const votes = sec.querySelector('button[data-test="vote-button"] p')?.textContent.trim() || '';
      let   comms = '';
      for (const b of sec.querySelectorAll('button[type="button"]')) {
        if (b.getAttribute('data-test') === 'vote-button') continue;
        const n = b.querySelector('p')?.textContent.trim() || '';
        if (/^\d+$/.test(n)) { comms = n; break; }
      }
      products.push({ name, description:desc, cat1:tags[0]||'', cat2:tags[1]||'', cat3:tags[2]||'',
        comments:comms, upvotes:votes, url:'https://www.producthunt.com'+href, website:'', linkedin:'' });
    } catch(_) {}
  });
  chrome.runtime.sendMessage({ type:'LEADERBOARD_DATA', products,
    debug:{ sections: document.querySelectorAll('section[data-test^="post-item-"]').length,
            links:    document.querySelectorAll('a[href^="/products/"]').length } });
}

async function onLeaderboardData({ products=[], debug={} }) {
  emit('LOG', { text:`  ℹ️ sections:${debug.sections} links:${debug.links} parsed:${products.length}`, style:'i' });
  if (!products.length) {
    emit('LOG', { text:'❌ No products found. Reload extension + refresh PH page.', style:'e' });
    return finish();
  }
  state.allProducts = products;
  state.total       = products.length;
  await save({ totalProducts: state.total, statusMsg:`Scraping ${state.total} products (${state.concurrency} parallel tabs)...` });
  emit('LOG', { text:`✅ Found ${state.total} products! Launching ${state.concurrency} parallel tabs...`, style:'s' });
  emit('UPDATE');

  // Launch full initial batch at once for max speed
  const batch = Math.min(state.concurrency, state.total);
  const launches = [];
  for (let i = 0; i < batch; i++) launches.push(launchDetailTab());
  await Promise.all(launches);
}

// ── PHASE 2 — Parallel detail scraping ────────────────────────────────────
async function launchDetailTab(retryResultIdx = null) {
  if (state.stopped) return;

  let product, tabMeta;
  if (retryResultIdx !== null) {
    product = state.results[retryResultIdx];
    tabMeta = { isRetry: true, resultIdx: retryResultIdx };
  } else {
    if (state.nextIdx >= state.total) return;
    const idx = state.nextIdx++;
    product   = state.allProducts[idx];
    tabMeta   = { isRetry: false, productIdx: idx };
  }

  try {
    const tab = await chrome.tabs.create({ url: product.url, active: false });
    state.activeTabs.set(tab.id, tabMeta);
    if (!tabMeta.isRetry) {
      emit('LOG', { text:`🔍 [${tabMeta.productIdx+1}/${state.total}] ${product.name}` });
    } else {
      emit('LOG', { text:`🔄 Retry website: ${product.name}`, style:'r' });
    }
  } catch (e) {
    emit('LOG', { text:`⚠️ Tab open failed: ${e.message}`, style:'w' });
    await advance(retryResultIdx);
  }
}

// Detect when a detail tab finishes loading
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (!state.activeTabs.has(tabId)) return;
  if (info.status !== 'complete') return;
  if (!tab.url?.includes('producthunt.com/products/')) return;

  // Inject with retry: no big fixed delay — poll quickly
  let attempt = 0;
  const inject = async () => {
    attempt++;
    try {
      await chrome.scripting.executeScript({ target:{tabId}, func: injected_extractDetail });
    } catch(e) {
      if (attempt < 4) { await sleep(1200); await inject(); }
      else onDetailReady({ website:'' }, tabId);
    }
  };
  await sleep(1200); // minimum wait for React hydration
  await inject();
});

function injected_extractDetail() {
  function find() {
    // 1. Confirmed selector
    const b = document.querySelector('a[data-test="visit-website-button"]');
    if (b?.href) return b.href;
    // 2. Any visit-website data-test
    const a2 = document.querySelector('[data-test*="visit-website"]');
    if (a2?.href) return a2.href;
    // 3. PH redirect
    for (const a of document.querySelectorAll('a[href*="producthunt.com/r/"]'))
      if (a.href) return a.href;
    // 4. Labeled external link
    for (const a of document.querySelectorAll('a[target="_blank"]')) {
      const t = (a.textContent||'').trim().toLowerCase(), h = a.href||'';
      if (!h.includes('producthunt.com') && h.startsWith('http') &&
          (t.includes('visit')||t.includes('website')||t.includes('get it'))) return h;
    }
    // 5. Any external link in header/hero
    const hdr = document.querySelector('header,[class*="product-header"],[class*="hero"]');
    if (hdr) {
      const x = hdr.querySelector('a[href^="http"]:not([href*="producthunt.com"])');
      if (x?.href) return x.href;
    }
    return '';
  }

  const url = find();
  if (url) {
    chrome.runtime.sendMessage({ type:'DETAIL_READY', data:{ website:url } });
  } else {
    // One extra wait, then final attempt
    setTimeout(() => {
      chrome.runtime.sendMessage({ type:'DETAIL_READY', data:{ website: find() } });
    }, 2000);
  }
}

async function onDetailReady(data, tabId) {
  const meta = state.activeTabs.get(tabId);
  if (meta === undefined) return;
  state.activeTabs.delete(tabId);
  safeClose(tabId); // ← close immediately

  let product;
  if (meta.isRetry) {
    product = state.results[meta.resultIdx];
    if (data.website && data.website !== '(not found)') product.website = data.website;
    else if (!product.website) product.website = '(not found)';
  } else {
    product = state.allProducts[meta.productIdx];
    product.website = data.website || '(not found)';
    state.results.push(product);
  }

  const found = product.website && product.website !== '(not found)';
  emit('LOG', { text:`  🌐 ${product.website}`, style: found ? 's' : 'e' });

  // Recount websites
  state.websiteCount = state.results.filter(r => r.website && r.website !== '(not found)').length;

  await save({ results: state.results, currentIndex: state.results.length,
               websiteCount: state.websiteCount,
               statusMsg: `[${state.results.length}/${state.total}] ${product.name}` });
  emit('UPDATE');

  if (!state.stopped) {
    await advance(meta.isRetry ? meta.resultIdx : null);
  } else if (state.activeTabs.size === 0) {
    await finish(); // all tabs drained after stop
  }
}

async function advance(retryResultIdxDone) {
  if (state.isRetryMode) {
    if (state.retryQueue.length > 0) {
      const next = state.retryQueue.shift();
      await launchDetailTab(next);
    } else if (state.activeTabs.size === 0) {
      await afterWebsiteRetry();
    }
  } else {
    if (state.nextIdx < state.total) {
      await launchDetailTab(); // keep pipeline full
    } else if (state.activeTabs.size === 0) {
      await phaseAI();
    }
  }
}

// ── PHASE 3 — Mistral AI LinkedIn ─────────────────────────────────────────
async function phaseAI() {
  if (state.stopped) return finish();

  emit('LOG', { text:`✅ All ${state.results.length} scraped! ${state.useAI ? 'Starting AI LinkedIn...' : 'Skipping AI.'}`, style:'s' });

  if (state.useAI) {
    await save({ phase:'ai', statusMsg:`AI LinkedIn lookup for ${state.results.length} companies...` });
    emit('UPDATE');
    await runLinkedInBatch(state.results);
  }

  const missing = calcMissing();
  if (state.autoRetry && missing > 0 && !state.stopped) {
    emit('LOG', { text:`🔄 Auto-retry: ${missing} missing records...`, style:'r' });
    await sleep(500);
    await startRetry();
  } else {
    await finish();
  }
}

async function runLinkedInBatch(targets) {
  // Run in parallel batches of 5 for maximum speed
  const BATCH = 5;
  for (let i = 0; i < targets.length; i += BATCH) {
    if (state.stopped) break;
    const slice = targets.slice(i, i + BATCH);
    await Promise.all(slice.map(p => aiLinkedIn(p)));
    state.linkedInCount = state.results.filter(r => r.linkedin?.includes('linkedin.com')).length;
    await save({ results: state.results, linkedInCount: state.linkedInCount });
    emit('UPDATE');
    if (i + BATCH < targets.length) await sleep(600); // brief gap between batches
  }
}

async function aiLinkedIn(product) {
  if (product.linkedin?.includes('linkedin.com')) return; // already found
  const prompt =
`Find the LinkedIn company page for this product. Reply ONLY in this exact format:
Company LinkedIn Page: https://www.linkedin.com/company/SLUG/

Product: ${product.name}
Description: ${product.description}
Categories: ${[product.cat1,product.cat2,product.cat3].filter(Boolean).join(', ')}
Website: ${product.website}

If not found, reply: Company LinkedIn Page: not found`;

  try {
    const res = await fetch(MISTRAL_URL, {
      method: 'POST',
      headers: { 'Content-Type':'application/json', 'Authorization':`Bearer ${MISTRAL_KEY}` },
      body: JSON.stringify({ model:'mistral-small-latest', max_tokens:80, temperature:0.1,
        messages:[{ role:'user', content:prompt }] })
    });
    if (!res.ok) { product.linkedin = product.linkedin || '(AI error)'; return; }
    const json  = await res.json();
    const text  = json.choices?.[0]?.message?.content || '';
    const match = text.match(/https?:\/\/(?:www\.)?linkedin\.com\/company\/[a-zA-Z0-9_%-]+\/?/i);
    if (match) {
      product.linkedin = match[0];
      emit('LOG', { text:`  🔗 ${product.name}: ${product.linkedin}`, style:'a' });
    } else {
      product.linkedin = product.linkedin || '(not found)';
      emit('LOG', { text:`  🔗 ${product.name}: LinkedIn not found` });
    }
  } catch(e) {
    product.linkedin = product.linkedin || '(error)';
    emit('LOG', { text:`  ⚠️ AI error: ${e.message}`, style:'w' });
  }
}

// ── PHASE 4 — Retry missing ────────────────────────────────────────────────
async function startRetry() {
  state.isRetryMode = true;
  state.running     = true;
  state.stopped     = false;
  state.activeTabs.clear();

  const websiteMissing  = state.results.map((r,i) => missingWeb(r)  ? i : -1).filter(i=>i>=0);
  const linkedInMissing = state.results.map((r,i) => missingLI(r)   ? i : -1).filter(i=>i>=0);

  emit('LOG', { text:`🔄 Retry: ${websiteMissing.length} websites + ${linkedInMissing.length} LinkedIn`, style:'r' });
  await save({ phase:'retry', isRunning:true, stopped:false,
    statusMsg:`Retrying ${websiteMissing.length} websites & ${linkedInMissing.length} LinkedIn...` });
  emit('UPDATE');

  if (websiteMissing.length > 0) {
    state.retryQueue = [...websiteMissing];
    // Launch parallel batch for retry
    const batch = Math.min(state.concurrency, state.retryQueue.length);
    const launches = [];
    for (let i = 0; i < batch; i++) {
      const idx = state.retryQueue.shift();
      launches.push(launchDetailTab(idx));
    }
    await Promise.all(launches);
  } else {
    await afterWebsiteRetry();
  }
}

async function afterWebsiteRetry() {
  // Retry LinkedIn for still-missing ones
  if (state.useAI && !state.stopped) {
    const liMissing = state.results.filter(r => missingLI(r));
    if (liMissing.length > 0) {
      emit('LOG', { text:`🤖 Retry LinkedIn for ${liMissing.length} companies...`, style:'a' });
      await runLinkedInBatch(liMissing);
    }
  }
  await finish();
}

// ── Stop ───────────────────────────────────────────────────────────────────
async function requestStop() {
  state.stopped = true;
  emit('LOG', { text:'⏹ Stop requested — completing open tabs...', style:'w' });
  await save({ statusMsg:'Stopping — draining active tabs...' });
  // activeTabs will drain naturally via onDetailReady → finish()
  if (state.activeTabs.size === 0) await finish();
}

// ── Finish ─────────────────────────────────────────────────────────────────
async function finish() {
  state.running    = false;
  state.isRetryMode = false;
  const missing    = calcMissing();
  state.linkedInCount = state.results.filter(r=>r.linkedin?.includes('linkedin.com')).length;
  state.websiteCount  = state.results.filter(r=>r.website && r.website!=='(not found)').length;

  await save({
    isRunning: false,
    stopped:   state.stopped,
    phase:     state.stopped ? 'stopped' : 'done',
    missingCount:  missing,
    linkedInCount: state.linkedInCount,
    websiteCount:  state.websiteCount,
    results:       state.results,
    statusMsg: state.stopped
      ? `⏹ Stopped — ${state.results.length} records saved (${missing} missing)`
      : `✅ Done! ${state.results.length} products · ${state.websiteCount} websites · ${state.linkedInCount} LinkedIn · ${missing} missing`
  });

  emit('LOG', { text: state.stopped
    ? `⏹ Stopped. ${state.results.length} records saved. Download CSV anytime.`
    : `🎉 Complete! ${state.results.length} products, ${state.websiteCount} websites, ${state.linkedInCount} LinkedIn.`,
    style: state.stopped ? 'w' : 's' });

  if (!state.stopped && missing > 0) {
    emit('LOG', { text:`⚠️ ${missing} still missing — click "Retry Missing" to fetch them.`, style:'r' });
  }
  emit('UPDATE');
}

// ── Helpers ────────────────────────────────────────────────────────────────
function missingWeb(r)  { return !r.website  || ['(not found)','(error)',''].includes(r.website); }
function missingLI(r)   { return !r.linkedin || !r.linkedin.includes('linkedin.com'); }
function calcMissing()  { return state.results.filter(r => missingWeb(r) || missingLI(r)).length; }

async function save(extra={}) {
  await chrome.storage.local.set({
    isRunning:     state.running,
    results:       state.results,
    totalProducts: state.total,
    currentIndex:  state.results.length,
    linkedInCount: state.linkedInCount,
    websiteCount:  state.websiteCount,
    ...extra
  });
}

function safeClose(tabId) { chrome.tabs.remove(tabId).catch(()=>{}); }
function sleep(ms) { return new Promise(r=>setTimeout(r,ms)); }
function emit(type, payload={}) {
  chrome.runtime.sendMessage({ type, ...payload }).catch(()=>{});
}
