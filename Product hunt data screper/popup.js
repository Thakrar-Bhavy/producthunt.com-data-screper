// popup.js v7

const $ = id => document.getElementById(id);

// Elements
const btnStart  = $('btnStart'), btnStop = $('btnStop'), btnRetry = $('btnRetry');
const btnDL     = $('btnDL'),    btnClr  = $('btnClr');
const stxt      = $('stxt'),     badge   = $('badge');
const pb        = $('pb'),       pbwrap  = $('pbwrap');
const log       = $('log');
const cTotal    = $('cTotal'), cDone = $('cDone'), cLI = $('cLI'), cWeb = $('cWeb'), cMiss = $('cMiss');
const alertWarn = $('alertWarn'), alertRetry = $('alertRetry'), alertStop = $('alertStop');
const missingNum = $('missingNum'), fetchedSoFar = $('fetchedSoFar');
const concSel   = $('concurrency'), aiTog = $('aiToggle'), arTog = $('autoRetry');

function addLog(msg, cls = '') {
  const ph = log.querySelector('span[style]');
  if (ph) ph.remove();
  const p = document.createElement('p');
  p.textContent = msg;
  if (cls) p.className = cls;
  log.appendChild(p);
  log.scrollTop = log.scrollHeight;
  if (log.children.length > 120) log.removeChild(log.firstChild);
}

const BADGE = {
  scrape: ['⚡ SCRAPING',   'b-scrape'],
  ai:     ['🤖 AI LOOKUP',  'b-ai'],
  retry:  ['🔄 RETRYING',   'b-retry'],
  done:   ['✅ COMPLETE',    'b-done'],
  stopped:['⏹ STOPPED',     'b-stop'],
};
const PB_CLASS = { scrape:'scrape', ai:'ai', retry:'retry' };

function setPhase(phase) {
  if (!BADGE[phase]) { badge.style.display='none'; return; }
  const [txt, cls] = BADGE[phase];
  badge.textContent = txt;
  badge.className   = 'badge ' + cls;
  badge.style.display = 'inline-block';
  // Progress bar colour
  pb.className = 'pb ' + (PB_CLASS[phase] || 'scrape');
}

function refreshUI() {
  chrome.storage.local.get(
    ['results','isRunning','totalProducts','currentIndex','statusMsg','phase',
     'linkedInCount','missingCount','websiteCount','stopped'],
    d => {
      const results  = d.results || [];
      const total    = d.totalProducts || 0;
      const idx      = d.currentIndex  || 0;
      const li       = d.linkedInCount || 0;
      const missing  = d.missingCount  || 0;
      const websites = d.websiteCount  || 0;
      const running  = !!d.isRunning;
      const stopped  = !!d.stopped;

      cTotal.textContent = total;
      cDone.textContent  = results.length;
      cLI.textContent    = li;
      cWeb.textContent   = websites;
      cMiss.textContent  = missing;

      if (d.statusMsg) stxt.textContent = d.statusMsg;
      if (d.phase)     setPhase(d.phase);

      if (total > 0) {
        pbwrap.style.display = 'block';
        pb.style.width = Math.round((idx / total) * 100) + '%';
      }

      // Button states
      btnStart.style.display = running ? 'none' : 'block';
      btnStop.style.display  = running ? 'block' : 'none';
      btnStart.disabled  = running;
      btnRetry.disabled  = running || missing === 0;
      btnDL.disabled     = results.length === 0;

      // Alerts
      alertWarn.style.display  = (!running && results.length === 0) ? 'block' : 'none';
      alertRetry.style.display = (!running && missing > 0)          ? 'block' : 'none';
      alertStop.style.display  = (stopped && !running)              ? 'block' : 'none';

      missingNum.textContent   = missing;
      fetchedSoFar.textContent = results.length;
    }
  );
}

chrome.runtime.onMessage.addListener(msg => {
  if (msg.type === 'LOG')    addLog(msg.text, msg.style || '');
  if (msg.type === 'UPDATE') refreshUI();
});

// ── Start ──────────────────────────────────────────────────────────────────
btnStart.addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active:true, currentWindow:true });
  if (!tab.url?.includes('producthunt.com')) {
    stxt.textContent = '❌ Please open a Product Hunt leaderboard page first.';
    return;
  }
  log.innerHTML = '';
  addLog('🚀 Starting turbo scrape...', 'i');
  chrome.runtime.sendMessage({
    type: 'START_SCRAPE', tabId: tab.id,
    concurrency: parseInt(concSel.value),
    useAI: aiTog.checked,
    autoRetry: arTog.checked
  });
  btnStart.style.display = 'none';
  btnStop.style.display  = 'block';
});

// ── Stop ───────────────────────────────────────────────────────────────────
btnStop.addEventListener('click', () => {
  addLog('⏹ Stop requested — finishing current tabs...', 'w');
  chrome.runtime.sendMessage({ type: 'STOP_SCRAPE' });
  btnStop.disabled = true;
  btnStop.textContent = '⏹ Stopping...';
});

// ── Retry ──────────────────────────────────────────────────────────────────
btnRetry.addEventListener('click', () => {
  addLog('🔄 Retrying missing data...', 'r');
  chrome.runtime.sendMessage({
    type: 'RETRY_MISSING',
    concurrency: parseInt(concSel.value),
    useAI: aiTog.checked
  });
  btnStop.style.display  = 'block';
  btnStart.style.display = 'none';
  btnStop.disabled = false;
  btnStop.textContent = '⏹ Stop & Save Progress';
});

// ── Download ───────────────────────────────────────────────────────────────
btnDL.addEventListener('click', () => {
  chrome.storage.local.get(['results'], ({ results=[] }) => {
    if (!results.length) return;
    const H = ['SR','Product Name','Description','Category 1','Category 2','Category 3','Comments','Upvotes','Website','LinkedIn Page'];
    const rows = results.map((r,i) => [
      i+1, csv(r.name), csv(r.description),
      csv(r.cat1), csv(r.cat2), csv(r.cat3),
      r.comments||'', r.upvotes||'',
      csv(r.website), csv(r.linkedin||'')
    ]);
    const content = [H.join(','), ...rows.map(r=>r.join(','))].join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([content],{type:'text/csv'}));
    a.download = 'producthunt_scrape.csv';
    a.click();
  });
});

// ── Clear ──────────────────────────────────────────────────────────────────
btnClr.addEventListener('click', () => {
  chrome.storage.local.clear(() => {
    log.innerHTML = '<span style="color:#333">Cleared.</span>';
    ['cTotal','cDone','cLI','cWeb','cMiss'].forEach(id=>$(id).textContent='0');
    pbwrap.style.display='none'; badge.style.display='none';
    alertWarn.style.display='block'; alertRetry.style.display='none'; alertStop.style.display='none';
    stxt.textContent='Ready — go to a PH leaderboard page and click Start.';
    btnDL.disabled=true; btnRetry.disabled=true;
    btnStart.style.display='block'; btnStart.disabled=false;
    btnStop.style.display='none'; btnStop.disabled=false;
    btnStop.textContent='⏹ Stop & Save Progress';
  });
});

function csv(v) {
  if(!v) return '';
  const s=String(v);
  return (s.includes(',')||s.includes('"')||s.includes('\n')) ? '"'+s.replace(/"/g,'""')+'"' : s;
}

refreshUI();
setInterval(refreshUI, 1200);
