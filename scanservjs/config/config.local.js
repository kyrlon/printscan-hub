// scanservjs configuration overrides
// See https://github.com/sbs20/scanservjs/blob/master/packages/server/src/config.js
// for all available options.
const { execFile, execFileSync } = require('child_process');
const fs = require('fs');

// Folder shared with the hub (./data/shared): we write what was detected, the
// hub's Admin page writes which scanners to hide.
const SHARED = process.env.HUB_SHARED_DIR || '/hub-shared';
// Device ids carry a position ("airscan:e1:Name") that can change between
// searches; hide by the id without it ("airscan:Name").
const stableKey = id => id.replace(/^([a-z0-9]+):[ew]\d+:/i, '$1:');
let lastDetected = '';

// Which scanners people may use. The hub's Admin page writes
// {"approve": true, "shown": [keys]}: only scanners an admin turned on are offered,
// so devices that merely appear on the network don't. Older files ({"hidden": [keys]})
// are converted by the hub when it starts; until then they still apply.
// Returns a test: isHidden(key).
function readHidden() {
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(`${SHARED}/scanners-hidden.json`, 'utf8'));
  } catch (e) {
    data = { approve: true, shown: [] };   // no file yet: nothing has been turned on
  }
  if (data.approve) {
    const shown = new Set(data.shown || []);
    return { has: key => !shown.has(key) };
  }
  return new Set(data.hidden || []);
}

function writeDetected(devices, hidden) {
  const list = devices.map(d => {
    const name = d.id.split(':').slice(2).join(':') || d.id;
    const src = d.features['--source'], res = d.features['--resolution'];
    return {
      id: d.id, key: stableKey(d.id), name,
      url: esclUrls[name] || esclUrls[name.replace(/_/g, ' ')] || null,
      sources: (src && (src.hubOriginal || src.options)) || [],   // the scanner's own names
      resolutions: (res && res.options) || [],
      feeder: (src && src.hubFeeder) || null,
      hidden: hidden.has(stableKey(d.id)),
    };
  });
  const s = JSON.stringify(list);
  if (s === lastDetected) return;              // only write when something changed
  try {
    fs.mkdirSync(SHARED, { recursive: true });
    fs.writeFileSync(`${SHARED}/scanners-detected.json`,
                     JSON.stringify({ updated: new Date().toISOString(), devices: list }, null, 1));
    lastDetected = s;
  } catch (e) {
    console.warn(`Couldn't write ${SHARED}/scanners-detected.json: ${e.message}`);
  }
}

// Default scan area per paper size, in millimetres (SCAN_DEFAULT_PAPER in .env).
const PAPER = {
  letter: [215.9, 279.4],   // 8.5 x 11 in
  legal:  [215.9, 355.6],   // 8.5 x 14 in
  a4:     [210, 297],
  a5:     [148, 210],
  full:   null,             // the scanner's whole glass
};

// ---- Source (glass vs. document feeder) ------------------------------------
// SCAN_DEFAULT_SOURCE: auto | auto-duplex | flatbed | adf | duplex | remember
//   auto        feeder if it has paper, otherwise the glass (checked on page load)
//   remember    scanservjs' own behaviour: whatever was used last time
// Option names differ per scanner/backend, so match them loosely.
const SOURCE_MATCH = {
  flatbed: o => /flatbed|platen|glass/i.test(o),
  adf:     o => /adf|feeder|automatic/i.test(o) && !/duplex|back/i.test(o),
  duplex:  o => /duplex/i.test(o),
};

// eSCL base URLs per scanner name: from AIRSCAN_DEVICES, plus auto-discovered ones.
const esclUrls = {};
(process.env.AIRSCAN_DEVICES || '').split(new RegExp(`[${process.env.DELIMITER || ';'}\\n]`)).forEach(entry => {
  const m = entry.match(/^\s*"?([^"=]+?)"?\s*=\s*([^,\s]+)\s*,\s*escl/i);
  if (m) esclUrls[m[1].trim()] = m[2];
});
// Every scanner address ever found on the network (eSCL and WSD), so the hub can
// tell whether a scanner is still there even when it only speaks WSD and has no
// status page. Written to scanners-seen.json after each search.
const seenUrls = {};
// IPv4 http first: IPv6 link-local addresses can't be used from another host.
const urlRank = u => (/^http:\/\/\d/.test(u) ? 0 : /^http:/.test(u) ? 1 : 2);
function discover() {
  // Lists 'Name = http://host/eSCL/, eSCL' or '..., WSD' (name may or may not be quoted).
  execFile('airscan-discover', { timeout: 20000 }, (err, stdout) => {
    if (err && !stdout) return;                // search didn't run: keep the last answer
    const now = {};
    (stdout || '').split('\n').forEach(line => {
      const m = line.match(/^\s*"?(.+?)"?\s*=\s*(\S+?)\s*,\s*(escl|wsd)\s*$/i);
      if (!m) return;
      const [, name, url, proto] = m, kind = proto.toLowerCase();
      if (kind === 'escl' && !esclUrls[name]) esclUrls[name] = url;
      const e = (now[name] = now[name] || {});
      if (!e[kind] || urlRank(url) < urlRank(e[kind])) e[kind] = url;
    });
    Object.keys(seenUrls).forEach(n => { seenUrls[n].seen = false; });
    Object.entries(now).forEach(([n, e]) => { seenUrls[n] = { ...seenUrls[n], ...e, seen: true }; });
    try {
      fs.mkdirSync(SHARED, { recursive: true });
      fs.writeFileSync(`${SHARED}/scanners-seen.json.tmp`,
                       JSON.stringify({ updated: new Date().toISOString(), devices: seenUrls }, null, 1));
      fs.renameSync(`${SHARED}/scanners-seen.json.tmp`, `${SHARED}/scanners-seen.json`);
    } catch (e) {
      console.warn(`Couldn't write ${SHARED}/scanners-seen.json: ${e.message}`);
    }
  });
}
discover();
// Often enough that a scanner switched off shows as such within a few minutes;
// a search takes about 5 s even on a Raspberry Pi.
setInterval(discover, 2 * 60 * 1000).unref();

// Ask the scanner whether paper is in the feeder. Synchronous (afterDevices is),
// with a short timeout so an offline scanner can't stall the page.
// The Scan page refreshes this every few seconds, so answers are cached briefly,
// and the scanner is left alone while a scan is running: some scanners (e.g.
// Brother over Wi-Fi) refuse the scan ("Invalid argument") if a status request
// arrives while it is starting.
const ADF_CACHE_MS = 15 * 1000;
const adfCache = {};
function scanRunning() {
  try {
    return fs.readdirSync('/proc').some(pid => {
      if (!/^\d+$/.test(pid)) return false;
      try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0].endsWith('scanimage'); }
      catch (e) { return false; }
    });
  } catch (e) {
    return false;
  }
}

function adfLoaded(baseUrl) {
  const hit = adfCache[baseUrl];
  if (hit && (Date.now() - hit.at < ADF_CACHE_MS || scanRunning())) return hit.loaded;
  if (!hit && scanRunning()) return null;
  const loaded = fetchAdfLoaded(baseUrl);
  adfCache[baseUrl] = { loaded, at: Date.now() };
  return loaded;
}

function fetchAdfLoaded(baseUrl) {
  const url = baseUrl.replace(/\/?$/, '/') + 'ScannerStatus';
  const script = `fetch(${JSON.stringify(url)},{signal:AbortSignal.timeout(2000)})` +
                 `.then(r=>r.text()).then(t=>process.stdout.write(t)).catch(()=>{})`;
  try {
    const xml = execFileSync(process.execPath, ['-e', script], { timeout: 3000, encoding: 'utf8' });
    const m = xml.match(/<scan:AdfState>([^<]+)</);
    return m ? m[1] === 'ScannerAdfLoaded' : null;
  } catch (e) {
    return null;
  }
}

function applySource(device) {
  const mode = (process.env.SCAN_DEFAULT_SOURCE || 'auto').toLowerCase();
  const feature = device.features['--source'];
  if (!feature || !Array.isArray(feature.options)) return;
  const pick = kind => feature.options.find(SOURCE_MATCH[kind]);

  // Feeder state for this device, shown under the Device field by hub-feeder.js.
  let loaded = null;
  if (pick('adf') || pick('duplex')) {
    const name = device.id.split(':').slice(2).join(':');
    const url = esclUrls[name] || esclUrls[name.replace(/_/g, ' ')];
    loaded = url ? adfLoaded(url) : null;
  }
  feature.hubFeeder = loaded === true ? 'loaded' : loaded === false ? 'empty' : null;
  feature.hubSourceMode = mode;
  if (mode === 'remember') return;

  let choice;
  if (mode.startsWith('auto')) {
    if (loaded === true) choice = pick(mode === 'auto-duplex' ? 'duplex' : 'adf') || pick('adf');
    else if (loaded === false) choice = pick('flatbed');
    // unknown (no eSCL URL / offline): leave scanservjs' default alone
  } else if (SOURCE_MATCH[mode]) {
    choice = pick(mode);
  }
  if (choice) {
    feature.default = choice;
    // Tells the patched client to start from this default instead of the
    // source remembered in the browser (see scanner/Dockerfile).
    feature.hubForceDefault = true;
  }
}

// ---- Source names like a printer's own app ----------------------------------
// "Flatbed / ADF / ADF Duplex" become "Glass / Feeder, 1-sided / Feeder, 2-sided
// (flip on long edge | short edge)". The 2-sided choice only appears for scanners
// whose feeder scans both sides. The scan hook below maps the label back to the
// scanner's own name. Left alone when a scanner has several of one kind (e.g.
// left-aligned and centred feeders), where the names carry information.
const SIDES = {
  flatbed: 'Glass (flatbed)',
  adf: 'Feeder, 1-sided',
  long: 'Feeder, 2-sided (flip on long edge)',
  short: 'Feeder, 2-sided (flip on short edge)',
};
const sourceMap = {};          // device id -> { label: { source, flip } }
const SKIP_BLANK = 'Skip blank pages';

function sourceKind(o) {
  return SOURCE_MATCH.duplex(o) ? 'duplex' : SOURCE_MATCH.flatbed(o) ? 'flatbed'
       : SOURCE_MATCH.adf(o) ? 'adf' : null;
}

function friendlySources(device) {
  const f = device.features['--source'];
  if (!f || !Array.isArray(f.options)) return;
  const kinds = f.options.map(sourceKind);
  if (['flatbed', 'adf', 'duplex'].some(k => kinds.filter(x => x === k).length > 1)) return;
  const map = {};
  f.options.forEach((o, i) => {
    if (kinds[i] === 'duplex') {
      map[SIDES.long] = { source: o, flip: 'long' };
      map[SIDES.short] = { source: o, flip: 'short' };
    } else {
      map[kinds[i] ? SIDES[kinds[i]] : o] = { source: o, flip: null };
    }
  });
  const label = real => Object.keys(map).find(l => map[l].source === real) || real;
  f.default = label(f.default);
  f.hubOriginal = f.options;
  // A feeder that scans both sides needs no Batch choice: the Scan page sets it to
  // Auto and greys it out for these sources (hub-feeder.js). With a 1-sided feeder
  // Batch stays, because Collate is how you get both sides there.
  f.hubBatchLock = map[SIDES.long]
    ? Object.keys(map).filter(l => [SIDES.adf, SIDES.long, SIDES.short].includes(l)) : [];
  f.options = Object.keys(map);
  sourceMap[device.id] = map;
}

// ---- Around each scan ---------------------------------------------------------
// scanservjs has no hook before a scan, so wrap the method that builds the
// scanimage command line. It adds:
//  - the feeder scans the whole stack, not only its first page: with Batch "None"
//    scanservjs asks for a single page, which left the rest of the stack unscanned
//  - 2-sided, flip on short edge: every second page turned the right way up
//  - "Skip blank pages" (under Filters): feeder pages with next to no ink are dropped
//  - Batch "Manual" reviews before saving: each pass shows thumbnails of all pages
//    so far (Next adds pages, Rescan redoes the last pass, Finish saves), and works
//    with the feeder (a whole stack per pass)
// Wrapped in try/catch: if a scanservjs update moves these files, scanning still
// works, just without the extras.
try {
  const serverDir = require('path').dirname(require.main.filename);
  const ScanimageCommand = require(`${serverDir}/classes/scanimage-command`);
  const FileInfo = require(`${serverDir}/classes/file-info`);
  const q = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const scan = ScanimageCommand.prototype.scan;

  ScanimageCommand.prototype.scan = function (request) {
    const p = request.params || {};
    const pick = (sourceMap[p.deviceId] || {})[p.source] || { source: p.source, flip: null };
    const req = Object.assign(Object.create(Object.getPrototypeOf(request)), request,
                              { params: { ...p, source: pick.source } });
    if (p.source === undefined) delete req.params.source;
    if (p.isPreview) return scan.call(this, req);

    const feeder = !!pick.source && sourceKind(pick.source) !== null && sourceKind(pick.source) !== 'flatbed';
    const manual = req.batch === 'manual';
    // "Skip blank pages" is listed with the filters so it can be picked on the Scan
    // page, but it isn't an ImageMagick filter: take it out (of the request the scan
    // app finishes with, too) and drop blank pages here instead.
    const skipBlank = Array.isArray(request.filters) && request.filters.includes(SKIP_BLANK);
    if (skipBlank) {
      request.filters = request.filters.filter(f => f !== SKIP_BLANK);
      req.filters = request.filters;
    }
    // Batch "Auto" is what the Scan page sends for a 2-sided feeder (Batch locked),
    // so it must come through here too, or short-edge pages wouldn't be turned.
    if (!manual && !(feeder && ['none', 'auto'].includes(req.batch))) {
      return scan.call(this, req);           // collate modes, flatbed without review: as before
    }
    const dir = this.config.tempDirectory;
    const pass = req.index;
    let kind = 'single';
    if (feeder) {
      req.batch = 'auto';                    // scanimage --batch: every page in the feeder
      kind = 'batch';
    }
    const flip = pick.flip === 'short' ? 'short' : 'none';
    return `hub-scan-pass pre ${q(dir)} ${pass} && ${scan.call(this, req)}` +
           ` && hub-scan-pass post ${q(dir)} ${pass} ${kind} ${flip} ${manual ? 1 : 0} ${skipBlank ? 1 : 0}`;
  };

  // The review dialog shows the scan of this pass (~tmp-scan-0-NNNN.tif); give it
  // the thumbnail sheet instead when there is one. It's a .png, so it never ends
  // up in the saved file (scanservjs only collects the .tif pages).
  const toBuffer = FileInfo.prototype.toBuffer;
  FileInfo.prototype.toBuffer = function () {
    if (/~tmp-scan-0-\d{4}\.tif$/.test(this.fullname)) {
      const sheet = this.fullname.replace(/\.tif$/, '.review.png');
      if (fs.existsSync(sheet)) return fs.readFileSync(sheet);
    }
    return toBuffer.call(this);
  };
} catch (e) {
  console.warn(`PrintScan Hub scan extras are off (${e.message})`);
}

// The Scan page's device list shows device.name, which scanservjs sets to the
// raw SANE id ("airscan:e1:Brother ..."). Scanning uses device.id, so name is
// free to be a readable label: drop the backend/index prefix and HP's [MAC] tag,
// and say "(network)" only when the same model is also listed another way.
function friendlyNames(devices) {
  const label = d => {
    const m = d.id.match(/^airscan:[ew]\d+:(.+)$/i);
    if (!m) return d.id;                              // other backends: keep as is
    return m[1].replace(/\s*\[[0-9A-F]{6}\]/i, '').trim();
  };
  const base = n => n.replace(/\s*\(usb\)$/i, '').toLowerCase();
  const names = devices.map(label);
  devices.forEach((d, i) => {
    const dup = names.some((n, j) => j !== i && base(n) === base(names[i]));
    d.name = dup && !/\(usb\)$/i.test(names[i]) && names[i] !== d.id
      ? `${names[i]} (network)` : names[i];
  });
}

module.exports = {
  afterConfig(config) {
    // Internal port; people reach the scan page through the portal (/scan/app/),
    // which decides who can see which files. SCAN_BIND keeps it off the network.
    config.port = parseInt(process.env.SCAN_PORT || '8080', 10);
    config.host = process.env.SCAN_BIND || '127.0.0.1';

    // Shown in the Filters list; handled by the scan hook above, not by ImageMagick.
    if (Array.isArray(config.filters) && !config.filters.some(f => f.description === SKIP_BLANK)) {
      config.filters.push({ description: SKIP_BLANK, params: '' });
    }

    // Uncomment to set default file name:
    // config.defaultOutputFilename = 'scan-{date}-{time}';
  },

  // Runs every time the scan page loads (on a fresh copy of the cached device list).
  afterDevices(devices) {
    const key = (process.env.SCAN_DEFAULT_PAPER || 'letter').toLowerCase();
    const size = PAPER[key];
    if (size === undefined) {
      console.warn(`SCAN_DEFAULT_PAPER=${key} is unknown; use one of ${Object.keys(PAPER).join(', ')}`);
    }
    const hidden = readHidden();
    devices.forEach(device => {
      if (hidden.has(stableKey(device.id))) return;   // hidden: skip the feeder check etc.
      if (size) {
        ['-x', '-y'].forEach((name, i) => {
          const feature = device.features[name];
          if (!feature) return;
          const max = Array.isArray(feature.limits) ? feature.limits[1] : size[i];
          feature.default = Math.min(size[i], max);   // never larger than the glass
        });
        ['-l', '-t'].forEach(name => {
          if (device.features[name]) device.features[name].default = 0;
        });
      }
      applySource(device);
      friendlySources(device);
    });

    // Tell the hub what we found, then drop hidden scanners from the Scan page.
    // Never hide them all: the scan page needs at least one device.
    writeDetected(devices, hidden);
    const visible = devices.filter(d => !hidden.has(stableKey(d.id)));
    if (visible.length && visible.length < devices.length) {
      devices.splice(0, devices.length, ...visible);
    }
    friendlyNames(devices);
  }
};
