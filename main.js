const { app, BrowserWindow, Menu, Tray, nativeImage, shell, Notification, ipcMain, protocol, session, clipboard, net } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

// Writes through a temp file and a rename, so a crash or power cut mid-write
// leaves the previous file intact instead of a truncated one.
function writeFileAtomic(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

// Reads a JSON file. Missing → null. Unreadable or corrupt → the file is kept as
// <file>.corrupt-<time> (so the next save can't destroy what's left of it), the
// problem is recorded in damagedFiles, and null is returned.
const damagedFiles = [];
function readJsonFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return null; text = null; }
  try { if (text !== null) return JSON.parse(text); } catch {}
  const backup = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  try { fs.copyFileSync(file, backup); } catch {}
  damagedFiles.push({ file, backup });
  console.error('[settings] could not read', file, '— kept a copy as', backup);
  return null;
}

// ── Profile system ─────────────────────────────────────────────────────────
// Must run before any other requires so logger/watch/notes inherit LIT_USERDATA.

const BASE_USERDATA = app.getPath('userData');
const PROFILES_FILE = path.join(BASE_USERDATA, 'profiles.json');

function loadProfiles() {
  const p = readJsonFile(PROFILES_FILE);
  return p && typeof p === 'object' && p.list ? p : null;
}

function saveProfiles(p) {
  writeFileAtomic(PROFILES_FILE, JSON.stringify(p, null, 2));
}

// Applies one change to profiles.json as it is on disk now, not to the copy read
// at startup: other instances (one per --profile) may have changed it since, and
// saving the stale copy threw their changes away, e.g. a profile created there.
function updateProfiles(change) {
  const fresh = loadProfiles();
  if (fresh) profiles = fresh;
  change(profiles);
  saveProfiles(profiles);
}

// profiles.json was damaged: list the profile folders that exist, so no profile
// disappears from the menu (display names fall back to the folder names).
function rebuildProfiles() {
  let ids = [];
  try {
    ids = fs.readdirSync(path.join(BASE_USERDATA, 'profiles'), { withFileTypes: true })
      .filter(d => d.isDirectory()).map(d => d.name);
  } catch {}
  if (!ids.length) return null;
  const p = { active: ids.includes('default') ? 'default' : ids[0], list: {} };
  for (const id of ids) p.list[id] = { name: id === 'default' ? 'Default' : id };
  saveProfiles(p);
  return p;
}

function slugify(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') ||
         `p${Date.now()}`;
}

// First-run migration: move the old flat layout into profiles/default/
function migrateToProfiles() {
  const defaultDir = path.join(BASE_USERDATA, 'profiles', 'default');
  fs.mkdirSync(defaultDir, { recursive: true });
  for (const name of ['settings.json', 'user.css', 'user.js', 'logs', 'page-source']) {
    const src = path.join(BASE_USERDATA, name);
    const dst = path.join(defaultDir, name);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      try { fs.renameSync(src, dst); } catch {}
    }
  }
  const p = { active: 'default', list: { default: { name: 'Default' } } };
  saveProfiles(p);
  return p;
}

let profiles = loadProfiles();
if (!profiles && fs.existsSync(PROFILES_FILE)) profiles = rebuildProfiles();
if (!profiles) profiles = migrateToProfiles();

// Guard against a stale active profile
if (!profiles.list[profiles.active]) {
  profiles.active = Object.keys(profiles.list)[0] || 'default';
  if (!profiles.list[profiles.active]) profiles.list[profiles.active] = { name: 'Default' };
  saveProfiles(profiles);
}

// --profile <id> selects a profile for simultaneous multi-instance use.
// Packaged app:  LitChat --profile alice              (works directly)
// npm dev:       npm start -- --profile alice         (-- stops npm consuming the flag)
//                LIT_PROFILE_SELECT=alice npm start   (env var alternative)
const CLI_PROFILE = app.commandLine.getSwitchValue('profile') ||
                    (() => { const i = process.argv.indexOf('--profile'); return i !== -1 ? process.argv[i + 1] : ''; })() ||
                    process.env.LIT_PROFILE_SELECT || '';
const ACTIVE_ID   = CLI_PROFILE && profiles.list[CLI_PROFILE] ? CLI_PROFILE : profiles.active;
const PROFILE_DIR = path.join(BASE_USERDATA, 'profiles', ACTIVE_ID);
fs.mkdirSync(PROFILE_DIR, { recursive: true });

// Set before any other requires so preload scripts inherit it
process.env.LIT_USERDATA = PROFILE_DIR;
process.env.LIT_PROFILE  = ACTIVE_ID;

// ── End profile system ─────────────────────────────────────────────────────

// ── Single instance (per profile) ──────────────────────────────────────────
// Electron's requestSingleInstanceLock() is keyed on userData, which every profile
// shares, so it would break simultaneous --profile instances. Instead each profile
// owns a small local IPC endpoint: a second launch of the same profile connects to
// it, asks the running instance to show its window, and exits. Without this, users
// who lost the window to the tray (Windows 11 hides tray icons by default) would
// relaunch, get a second process fighting over the same session, and have to kill
// everything from Task Manager.
const net_ = require('net');
// Keyed on the profile dir (which includes the user's home), so it's unique per
// user and per profile. Lives in tmpdir rather than PROFILE_DIR because Unix socket
// paths are capped at ~104 bytes and macOS userData paths can blow past that.
const INSTANCE_KEY = require('crypto').createHash('sha1').update(PROFILE_DIR).digest('hex').slice(0, 16);
const INSTANCE_ENDPOINT = process.platform === 'win32'
  ? `\\\\.\\pipe\\litchat-${INSTANCE_KEY}`
  : path.join(os.tmpdir(), `litchat-${INSTANCE_KEY}.sock`);
let instanceServer = null;

function restoreMainWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// Resolves true if this process should run (it now owns the endpoint), false if a
// running instance for this profile was told to show itself and we should quit.
function claimInstance() {
  return new Promise(resolve => {
    let settled = false;
    const done = v => { if (!settled) { settled = true; resolve(v); } };

    const listen = () => {
      if (process.platform !== 'win32') { try { fs.unlinkSync(INSTANCE_ENDPOINT); } catch {} }
      instanceServer = net_.createServer(sock => {
        let buf = '';
        sock.setEncoding('utf8');
        sock.on('data', d => {
          buf += d;
          if (buf.includes('show')) { restoreMainWindow(); sock.end('ok\n'); }
        });
        sock.on('error', () => {});
      });
      instanceServer.on('error', e => { console.warn('[instance] listen failed:', e.message); instanceServer = null; done(true); });
      instanceServer.listen(INSTANCE_ENDPOINT, () => done(true));
    };

    const client = net_.connect(INSTANCE_ENDPOINT);
    const giveUp = setTimeout(() => { client.destroy(); listen(); }, 1500);
    client.on('connect', () => {
      // A primary answered. Without this, a slow app.whenReady() (>1.5 s) let the
      // fallback run listen(), which unlinks the primary's socket before we exit.
      clearTimeout(giveUp);
      client.write('show\n');
      // Wait briefly for the ack so the write is flushed before we exit.
      const exitTimer = setTimeout(() => { client.destroy(); done(false); }, 1000);
      client.on('data', () => { clearTimeout(exitTimer); client.destroy(); done(false); });
    });
    client.on('error', () => { clearTimeout(giveUp); listen(); }); // ECONNREFUSED / ENOENT: nobody home
  });
}
const instanceClaim = claimInstance();

function releaseInstance() {
  if (!instanceServer) return; // secondary instance: never touch the primary's endpoint
  try { instanceServer.close(); } catch {}
  if (process.platform !== 'win32') { try { fs.unlinkSync(INSTANCE_ENDPOINT); } catch {} }
  instanceServer = null;
}
app.on('will-quit', releaseInstance);

const { extractMessages, extractPresence: parsePresence, writeMessages } = require('./logger');
const { isBoshRequest, isLiteroticaUrl } = require('./bosh-filter');
const { isChatUrl, hasOrigin, AUTH_ORIGIN, WWW_ORIGIN } = require('./origins');
const { isPermissionAllowed } = require('./permissions');
const { guardLocalWindow, isFromLocalPage } = require('./local-window');
const { MAX_HIDDEN_ROOMS, isRoomJid, sanitizePageError, createRateLimiter } = require('./page-input');
const { messagesWithPeer, rewriteLogs, msgSig, peerName, roomOf, withoutLoggedReplays } = require('./logstore');
const { parsePhotoBody } = require('./media-parse');
const { loadWatchList, saveWatchList } = require('./watch');
const { loadIgnoreList, saveIgnoreList, addTo: addIgnore, removeFrom: removeIgnore, normNick } = require('./ignore');
const { loadCaps, saveCaps, recordCap, hasCap } = require('./caps');
const { capsHandshakeStep } = require('./caps-handshake');
const { logSenderNick } = require('./ignore-page');
const { buildChatContextMenu, urlFromSelection, menuLabelUrl, canOpenPageInBrowser, copyTextSafely } = require('./context-menu');
const { friendlyFetchError } = require('./friendly-error');
const stories = require('./stories-api');
const { parseLinkMeta } = require('./link-meta');
const { OUTSIDE_PARTITION, linkSessionKind, leavesSession } = require('./link-session');
const { isPreviewableUrl, isPreviewImageUrl, previewImageUrl } = require('./preview-guard');
const { fetchGuarded, pinnedRequest, USER_AGENT: PREVIEW_USER_AGENT, HTML_TYPE: PREVIEW_HTML_TYPE, IMAGE_TYPE: PREVIEW_IMAGE_TYPE } = require('./preview-fetch');
const { loadWrittenTo, saveWrittenTo, autoReplyTracker, recordSent, recordFromHistory, autoloadAllowed, autoloadMode, peerKey } = require('./written-to');
const { markupBody, plainTitle, createNotifyLimiter, takeNotification, foldedSummary, summaryNotification } = require('./notify-guard');
const { initialHistory, addToHistory, modelMessages, llamaChatMessages, replyDelay, MAX_REPLIES: MAX_AWAY_REPLIES,
  cleanReply, createReplyLimits, canTrack, reserveReply, MAX_PEOPLE: MAX_AWAY_PEOPLE, MAX_REPLY_TOKENS, MAX_LOCAL_TOKENS } = require('./away-reply');
const updaterPolicy = require('./updater-policy');

const USER_CSS        = path.join(PROFILE_DIR, 'user.css');
const USER_JS         = path.join(PROFILE_DIR, 'user.js');
const SOURCE_DIR      = path.join(PROFILE_DIR, 'page-source');
const SETTINGS_FILE   = path.join(PROFILE_DIR, 'settings.json');
const THUMBS_DIR      = path.join(PROFILE_DIR, 'thumbs');
const PHOTO_META_FILE = path.join(PROFILE_DIR, 'photo-meta.json');
const THEMES_DIR    = path.join(__dirname, 'themes');

function getThemeFile(theme) {
  return path.join(THEMES_DIR, `${theme || 'dark'}.css`);
}

function getPartition(id) {
  // Keep the original partition for 'default' so existing cookies are preserved
  return id === 'default' ? 'persist:litchat' : `persist:litchat-${id}`;
}

const PARTITION = getPartition(ACTIVE_ID);

const THEMES = [
  { id: 'dark',            label: 'Dark' },
  { id: 'dark-warm',       label: 'Dark — Warm' },
  { id: 'dark-teal',       label: 'Dark — Teal' },
  { id: 'light',           label: 'Light' },
  { id: 'warm-rose',       label: 'Warm Rose' },
  { id: 'blue-steel',      label: 'Blue Steel' },
  { id: 'sage',            label: 'Sage' },
  { id: 'lavender',        label: 'Lavender' },
  { id: 'nord',            label: 'Nord' },
  { id: 'dracula',         label: 'Dracula' },
  { id: 'gruvbox',         label: 'Gruvbox' },
  { id: 'catppuccin',      label: 'Catppuccin Mocha' },
  { id: 'tokyo-night',     label: 'Tokyo Night' },
  { id: 'rose-pine',       label: 'Rosé Pine' },
  { id: 'solarized-dark',  label: 'Solarized Dark' },
  { id: 'solarized-light', label: 'Solarized Light' },
  { id: 'ocean',           label: 'Ocean' },
  { id: 'rose',            label: 'Rose' },
  { id: 'forest',          label: 'Forest' },
  { id: 'amethyst',        label: 'Amethyst' },
  { id: 'amber',           label: 'Amber' },
  { id: 'midnight',        label: 'Midnight' },
];

function loadSettings() {
  const s = readJsonFile(SETTINGS_FILE);
  if (!s || typeof s !== 'object') return { theme: 'dark' };
  // Migrate darkMode boolean → theme string
  if (s.darkMode !== undefined && !s.theme) {
    s.theme = s.darkMode ? 'dark' : 'light';
    delete s.darkMode;
  }
  return s;
}
function saveSettings() {
  writeFileAtomic(SETTINGS_FILE, JSON.stringify(settings, null, 2));
}

const settings = loadSettings();

// photo-meta: maps image hash → { nativeUrl } for linked images so thumbnails survive album expiry
let photoMeta = {};
try { photoMeta = JSON.parse(fs.readFileSync(PHOTO_META_FILE, 'utf8')); } catch {}
function savePhotoMeta() {
  try { fs.writeFileSync(PHOTO_META_FILE, JSON.stringify(photoMeta)); } catch {}
}
let cssKeys = []; // keys returned by insertCSS; needed to remove on theme change

let watchList = loadWatchList();           // Set of lowercased nicks to watch
let ignoreList = loadIgnoreList();         // Map lowercased nick → display name (see ignore.js)
let peerCaps   = loadCaps();               // Map lowercased nick → { name, version, lastSeen } (see caps.js)
const writtenTo = loadWrittenTo();         // Set of lowercased nicks sent a private message (see written-to.js)
const autoReplies = autoReplyTracker();    // away replies on their way out, which don't count as writing to someone
// Lists saved before v0.9.29 can name people who don't run LitChat: a bounced
// hello was recorded as theirs (see onMessage in injectCaps), and a listed peer
// is never greeted again, so a wrong entry stayed wrong. Nothing tells those
// entries from real ones, so start the list over once. Real peers are found
// again by the handshake the next time a private chat with them opens.
if (!settings.peerCapsReset) {
  peerCaps.clear();
  try { saveCaps(peerCaps); } catch (e) { console.warn('[caps] could not reset the peer list:', e.message); }
  settings.peerCapsReset = true;
  saveSettings();
}
const isIgnored = nick => ignoreList.has(normNick(nick));
let onlineWatched = new Map();             // watched nick → Set of rooms we can see them in (this page load)
let presenceNotifyReady = false;           // false during startup roster flood
const joinedRooms = new Set();             // rooms whose own-join presence arrived this page load
let awayLimits = createReplyLimits();      // away-reply limits across senders, this away session

const ROOM_IDLE_MS        = 5 * 60 * 1000;  // 5-minute idle window for room notifications
const KEYWORD_COOLDOWN_MS = 60 * 1000;      // min gap between keyword alerts for the same room
const roomLastJoin        = new Map();       // roomJid → timestamp of last join notification sent
const roomLastMessage     = new Map();       // roomJid → timestamp of last message notification sent
const roomLastKeyword     = new Map();       // roomJid → timestamp of last keyword notification sent
let myLitUsername = settings.prefs?.litUsername || null;  // local-part of our own JID
const picpubExpiredTokens = new Set();     // tokens confirmed dead via HEAD check this session

// litpic:// is used for proxied PicPub image URLs with owner-token auth
protocol.registerSchemesAsPrivileged([
  { scheme: 'litpic', privileges: { bypassCSP: true } },
]);
let awayConversations = new Map();         // per-sender LLM away-reply state (see queueLlmAwayReply)

// Auto-updater state — read by createAppMenu() to reflect current status
let updateState = 'idle';   // 'idle' | 'checking' | 'downloading' | 'ready' | 'failed' | 'elsewhere' | 'available' (notify mode)
let updateVersion = null;
let _autoUpdater = null;
// Each release's page carries its CHANGELOG.md section as the release notes.
const RELEASES_URL = 'https://github.com/joeuser12/litchat/releases';

// electron-builder's portable target sets these when its self-extracting exe runs.
// A portable copy has no install location to update in place: letting electron-updater
// run would download the NSIS installer and quietly turn the portable exe the user
// placed somewhere deliberately into an ordinary installed app. Updates are manual there.
const IS_PORTABLE = !!process.env.PORTABLE_EXECUTABLE_FILE;
// 'auto', 'notify' or 'none'; see updateMode in updater-policy.js.
const UPDATE_MODE = updaterPolicy.updateMode({ isPackaged: app.isPackaged, platform: process.platform, isPortable: IS_PORTABLE });

// Windows only shows an app's notifications when the app's AppUserModelID
// matches a Start Menu shortcut carrying the same ID. The installer creates that
// shortcut with build.appId from package.json; without setting the same ID here,
// Windows dropped every notification without a word. (The packaged package.json
// has no build section, so the ID is repeated here rather than read from it.)
const WINDOWS_APP_ID = 'com.literotica.chat';
if (process.platform === 'win32') app.setAppUserModelId(WINDOWS_APP_ID);

// The portable build has no installer and so no Start Menu shortcut, which leaves
// Windows nothing to tie its notifications to. Keep one, "Lit Chat (portable)",
// pointing at the exe the user runs (updated if the exe moves). Its own name, so
// it never replaces the installed version's "Lit Chat" shortcut.
function ensurePortableShortcut() {
  if (process.platform !== 'win32' || !IS_PORTABLE) return;
  try {
    const lnk = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Lit Chat (portable).lnk');
    const target = process.env.PORTABLE_EXECUTABLE_FILE;
    let current = null;
    try { current = shell.readShortcutLink(lnk); } catch { /* none yet */ }
    if (current && current.target === target && current.appUserModelId === WINDOWS_APP_ID) return;
    shell.writeShortcutLink(lnk, current ? 'replace' : 'create',
      { target, appUserModelId: WINDOWS_APP_ID, description: 'Lit Chat' });
  } catch (e) {
    console.warn('[notifications] could not create the Start Menu shortcut:', e.message);
  }
}

let tray = null;
let trayMinimizeHintShown = false;

// Must be set before app is ready to prevent BOSH keepalive starvation
// when the window is minimized or hidden.
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

// Low Memory Mode — auto-enable the first time this profile ever runs on a machine at or
// below the threshold, but never touch it again afterward so an explicit user choice (either
// way) always sticks. lowMemoryModeAutoDetected is a one-shot flag consumed after app-ready
// to show a single explanatory notification.
const LOW_MEM_THRESHOLD_BYTES = 4 * 1024 * 1024 * 1024; // matches the 4GB report that prompted this feature
if (settings.prefs?.lowMemoryMode === undefined && os.totalmem() <= LOW_MEM_THRESHOLD_BYTES) {
  if (!settings.prefs) settings.prefs = {};
  settings.prefs.lowMemoryMode = true;
  settings.prefs.lowMemoryModeAutoDetected = true;
  saveSettings();
}

// Low Memory Mode — must also be applied before app is ready (disableHardwareAcceleration
// has no effect once the GPU process has already spun up).
if (settings.prefs?.lowMemoryMode) app.disableHardwareAcceleration();

const CHAT_URL = 'https://chat.literotica.com';

function nickOf(jid) {
  if (!jid) return jid;
  const slash = jid.indexOf('/');
  if (slash !== -1) return jid.slice(slash + 1) || jid;
  const at = jid.indexOf('@');
  return at !== -1 ? jid.slice(0, at) : jid;
}

function notifyRoomMessages(messages) {
  if (!presenceNotifyReady) return;
  const keywords = (settings.prefs?.keywords || []).map(k => k.toLowerCase()).filter(Boolean);
  for (const m of messages) {
    if (m.type !== 'groupchat' || m.direction !== 'received' || m.delayed) continue;
    const slash = (m.from || '').indexOf('/');
    if (slash === -1) continue;
    const roomJid  = unescapeJid(m.from.slice(0, slash));
    const msgNick  = m.from.slice(slash + 1);
    if (myLitUsername && msgNick === myLitUsername) continue;
    if (isIgnored(msgNick)) continue;
    const roomName = settings.favourites?.[roomJid]?.name || roomJid.split('@')[0];
    const body     = m.body || '';
    const bodyDisp = body.length > 80 ? body.slice(0, 80) + '…' : body;

    // Per-room activity notification (5-min idle gate)
    const fav = settings.favourites?.[roomJid];
    if (fav?.notifyMessage) {
      const last = roomLastMessage.get(roomJid) || 0;
      roomLastMessage.set(roomJid, Date.now());
      if (Date.now() - last >= ROOM_IDLE_MS) {
        sendNotification({ title: roomName, body: `${msgNick}: ${bodyDisp}` });
      }
    }

    // Keyword notification (fires regardless of favourites / idle window)
    if (keywords.length && body) {
      const lc = body.toLowerCase();
      const hit = keywords.find(k => lc.includes(k));
      if (hit) {
        const lastKw = roomLastKeyword.get(roomJid) || 0;
        if (Date.now() - lastKw >= KEYWORD_COOLDOWN_MS) {
          roomLastKeyword.set(roomJid, Date.now());
          sendNotification({ title: `Keyword "${hit}" — ${roomName}`, body: `${msgNick}: ${bodyDisp}` });
        }
      }
    }
  }
}

// A private chat pane's data-roomjid is the sender's full JID with the room part
// unescaped ("literotica lobby@conference…/Nick"), while stanzas carry it escaped
// ("literotica\20lobby@…/Nick"). The nick is a resource, which is never escaped.
function paneJidOf(from) {
  if (!from) return null;
  const slash = from.indexOf('/');
  return slash === -1 ? unescapeJid(from) : unescapeJid(from.slice(0, slash)) + from.slice(slash);
}

// Room a MUC private message came through ("nudist" from
// "nudist@conference…/Nick"), unescaped; null for a bare-JID sender.
function pmRoomOf(from) {
  if (!from || from.indexOf('/') === -1) return null;
  const bare = unescapeJid(from.slice(0, from.indexOf('/')));
  return settings.favourites?.[bare]?.name || bare.split('@')[0] || null;
}

async function notifyDMs(messages) {
  // Most batches carry no DM at all; don't ask the page for its active tab then.
  if (!messages.some(m => m.type === 'chat' && m.direction === 'received')) return;
  // If the window is focused and the sender's DM pane is the active tab,
  // the user is already reading — skip the notification.
  let activePaneJid = null;
  if (win && !win.isDestroyed() && win.isFocused()) {
    try {
      activePaneJid = await win.webContents.executeJavaScript(
        `(function(){ var t = document.querySelector('#chat-tabs li.active[data-roomjid]'); return t ? t.dataset.roomjid : null; })()`
      );
    } catch {}
  }
  for (const m of messages) {
    if (m.type !== 'chat' || m.direction !== 'received') continue;
    // Ignored sender: no notification and no away/LLM auto-reply either.
    if (isIgnored(nickOf(m.from))) continue;
    if (activePaneJid && paneJidOf(m.from) === activePaneJid) continue;
    const nick = nickOf(m.from);
    const room = pmRoomOf(m.from);
    if (takeNotification(dmNotifyLimit, nick, Date.now())) {
      sendNotification({
        title: room ? `DM from ${nick} (${room})` : `DM from ${nick}`,
        body: (m.body || '').length > 120 ? m.body.slice(0, 120) + '…' : (m.body || ''),
      });
    } else {
      scheduleDmSummary();
    }
    // Only a message that arrived live is answered, not one delivered late
    // (offline storage, delay-stamped) or in the login flood before
    // presenceNotifyReady.
    if (settings.prefs?.away && m.from && m.body && !m.delayed && presenceNotifyReady) {
      const awayMsg = settings.prefs.awayMessage || "I'm currently away.";
      if (awayMsg.startsWith('llama-server:') || awayMsg.startsWith('openrouter:')) {
        queueLlmAwayReply(m.from, m.body);
      } else {
        queueStaticAwayReply(m.from, awayMsg);
      }
    }
  }
}

// DM notifications past the rate limit are shown as one summary when the
// limiter's window ends (see notify-guard.js).
const dmNotifyLimit = createNotifyLimiter();
let dmSummaryTimer = null;
function scheduleDmSummary() {
  if (dmSummaryTimer) return;
  dmSummaryTimer = setTimeout(() => {
    dmSummaryTimer = null;
    const summary = foldedSummary(dmNotifyLimit, Date.now());
    if (summary) sendNotification(summaryNotification(summary));
  }, dmNotifyLimit.windowMs);
}

// The person an away reply goes to: their nick, the same through any room or
// resource (see away-reply.js).
const awayPerson = jid => normNick(nickOf(jid));

function awayLimitReached(who) {
  if (awayLimits.logged) return;
  awayLimits.logged = true;
  console.warn('[away] reply limit reached (first refused:', who + ')');
}

// Static reply: one per person, within the limits across senders.
function queueStaticAwayReply(toJid, msg) {
  const person = awayPerson(toJid);
  if (awayLimits.people.has(person)) return;
  const wait = reserveReply(awayLimits, person, Date.now());
  if (wait === null) { awayLimitReached(toJid); return; }
  const limits = awayLimits;
  setTimeout(() => {
    if (settings.prefs?.away && awayLimits === limits) sendAwayReply(toJid, msg);
  }, wait);
}

function sendAwayReply(toJid, msg) {
  autoReplies.note(toJid, msg);
  win.webContents.executeJavaScript(`
    (function() {
      try {
        if (typeof Candy === 'undefined') throw new Error('Candy not defined');
        var conn = Candy.Core.getConnection();
        if (!conn) throw new Error('No connection');
        var stanza = $msg({to: ${JSON.stringify(toJid)}, type: 'chat'}).c('body').t(${JSON.stringify(msg)});
        conn.send(stanza.tree ? stanza.tree() : stanza);
        return 'ok';
      } catch(e) { return 'ERR: ' + e.message; }
    })();
  `).then(r => { if (r !== 'ok') console.error('[away] sendAwayReply:', r); })
    .catch(e => console.error('[away] executeJavaScript failed:', e.message));
}

function loadSystemPrompt() {
  const file = path.join(PROFILE_DIR, 'system-prompt.json');
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed === 'string') return parsed;
      if (typeof parsed.system  === 'string') return parsed.system;
      if (typeof parsed.content === 'string') return parsed.content;
    } catch {}
    return raw; // plain-text fallback
  } catch { return null; }
}

function parseLlamaEndpoint(awayMsg) {
  // "llama-server:/path/to/sock"  → { socketPath }
  // "llama-server:host:port"      → { host, port }
  const spec = awayMsg.slice('llama-server:'.length).trim();
  if (spec.startsWith('/')) return { socketPath: spec };
  const lastColon = spec.lastIndexOf(':');
  if (lastColon !== -1) {
    return { host: spec.slice(0, lastColon), port: parseInt(spec.slice(lastColon + 1), 10) || 8080 };
  }
  return { host: spec, port: 8080 };
}

// llama-server's model family, per endpoint. A failed detection is not cached,
// so a server that was down for the first DM is detected properly later.
const llamaArchByEndpoint = new Map();
async function detectLlamaArch(endpoint) {
  const key = JSON.stringify(endpoint);
  if (llamaArchByEndpoint.has(key)) return llamaArchByEndpoint.get(key);
  const http = require('http');
  return new Promise(resolve => {
    const opts = {
      path: '/v1/models',
      method: 'GET',
      ...(endpoint.socketPath
        ? { socketPath: endpoint.socketPath }
        : { hostname: endpoint.host, port: endpoint.port }),
    };
    const req = http.request(opts, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        let id;
        try { id = (JSON.parse(data).data?.[0]?.id || '').toLowerCase(); }
        catch { resolve('chatml'); return; }
        const arch = id.includes('gemma') ? 'gemma' : id.includes('qwen3') ? 'qwen3' : 'chatml';
        llamaArchByEndpoint.set(key, arch);
        console.log('[away/llama] detected arch:', arch);
        resolve(arch);
      });
    });
    req.setTimeout(10_000, () => req.destroy(new Error('timed out')));
    req.on('error', () => resolve('chatml'));
    req.end();
  });
}

// A local model can be slow, but a request that never answers must not leave
// that sender's replies stuck behind it forever.
const LLM_TIMEOUT_MS = 120_000;

// The OpenAI-style chat endpoint: llama-server applies the model's own chat
// template to role-tagged messages, so nothing in a DM can pose as another turn.
async function callLlamaServer(endpoint, messages) {
  const http = require('http');
  const arch = await detectLlamaArch(endpoint);
  const body = JSON.stringify({
    messages: llamaChatMessages(arch, messages),
    stream: false,
    max_tokens: MAX_LOCAL_TOKENS,
    ...(arch === 'qwen3' ? { chat_template_kwargs: { enable_thinking: false } } : {}),
  });
  const opts = {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    ...(endpoint.socketPath
      ? { socketPath: endpoint.socketPath }
      : { hostname: endpoint.host, port: endpoint.port }),
  };
  return new Promise((resolve, reject) => {
    const req = http.request(opts, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          const reply = cleanReply(parsed.choices?.[0]?.message?.content);
          if (!reply) console.error('[away/llama] unexpected response:', JSON.stringify(parsed).slice(0, 300));
          resolve(reply || '');
        } catch (e) { reject(e); }
      });
    });
    req.setTimeout(LLM_TIMEOUT_MS, () => req.destroy(new Error('llama-server timed out')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function loadOpenRouterKey() {
  try { return fs.readFileSync(path.join(PROFILE_DIR, 'openrouter.key'), 'utf8').trim(); }
  catch { return null; }
}

async function callOpenRouter(model, apiKey, messages) {
  const https = require('https');
  const body = JSON.stringify({ model, messages, stream: false, max_tokens: MAX_REPLY_TOKENS });
  const opts = {
    hostname: 'openrouter.ai',
    path: '/api/v1/chat/completions',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'Authorization': `Bearer ${apiKey}`,
      'HTTP-Referer': 'https://github.com/joeuser12/litchat',
      'X-Title': 'Lit Chat',
    },
  };
  return new Promise((resolve, reject) => {
    const req = https.request(opts, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          const reply = cleanReply(parsed.choices?.[0]?.message?.content);
          if (!reply) console.error('[away/openrouter] unexpected response:', JSON.stringify(parsed).slice(0, 300));
          resolve(reply);
        } catch (e) { reject(e); }
      });
    });
    req.setTimeout(LLM_TIMEOUT_MS, () => req.destroy(new Error('OpenRouter timed out')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function loadDMHistory(toJid) {
  const slash = toJid.indexOf('/');
  const target = slash !== -1 ? toJid.slice(slash + 1) : toJid.split('@')[0];
  return messagesWithPeer(target).slice(-10).map(m => ({
    role: m.direction === 'sent' ? 'assistant' : 'user',
    content: m.body || '',
  }));
}

// LLM away-replies (llama-server or OpenRouter). awayConversations holds one
// state per sender JID: { history, inFlight, timer, lastReplyAt, replies }. It
// is cleared when away mode is turned off. Replies are paced per sender (see
// away-reply.js); a DM that arrives while one is running or queued is added to
// the history and answered by the next reply.
function queueLlmAwayReply(toJid, userText) {
  let st = awayConversations.get(toJid);
  if (!st) {
    if (awayConversations.size >= MAX_AWAY_PEOPLE || !canTrack(awayLimits, awayPerson(toJid))) {
      awayLimitReached(toJid);
      return;
    }
    st = { history: initialHistory(loadDMHistory(toJid), userText), inFlight: false, timer: null, lastReplyAt: 0, replies: 0 };
    awayConversations.set(toJid, st);
  }
  addToHistory(st.history, { role: 'user', content: userText });
  scheduleLlmAwayReply(toJid, st);
}

function scheduleLlmAwayReply(toJid, st) {
  const now = Date.now();
  const pace = replyDelay(st, now);
  if (pace === null) {
    if (st.replies >= MAX_AWAY_REPLIES && !st.capLogged) {
      st.capLogged = true;
      console.warn('[away] reply limit reached for', toJid);
    }
    return;
  }
  // The limits across senders: per person, in total, and spaced out.
  const delay = reserveReply(awayLimits, awayPerson(toJid), now, now + pace);
  if (delay === null) { awayLimitReached(toJid); return; }
  st.timer = setTimeout(() => {
    st.timer = null;
    runLlmAwayReply(toJid, st).catch(e => console.error('[away] error:', e.message));
  }, delay);
}

async function runLlmAwayReply(toJid, st) {
  if (!settings.prefs?.away || awayConversations.get(toJid) !== st) return;
  const awayMsg = settings.prefs.awayMessage || '';
  const isLlama = awayMsg.startsWith('llama-server:');
  if (!isLlama && !awayMsg.startsWith('openrouter:')) return;
  const messages = modelMessages(loadSystemPrompt(), st.history);
  const lastAnswered = st.history[st.history.length - 1];
  let reply = '';
  st.inFlight = true;
  try {
    if (isLlama) {
      const endpoint = parseLlamaEndpoint(awayMsg);
      console.log('[away/llama] calling endpoint', endpoint, 'for', toJid);
      reply = await callLlamaServer(endpoint, messages);
    } else {
      const model = awayMsg.slice('openrouter:'.length).trim();
      const apiKey = loadOpenRouterKey();
      if (!apiKey) { console.error('[away/openrouter] no key found at openrouter.key'); return; }
      console.log('[away/openrouter] calling', model, 'for', toJid);
      reply = await callOpenRouter(model, apiKey, messages);
    }
  } finally {
    st.inFlight = false;
    st.lastReplyAt = Date.now();
  }
  console.log('[away] got reply:', reply.slice(0, 80));
  // Away turned off, or off and on again, while the model was working.
  if (!reply || !settings.prefs?.away || awayConversations.get(toJid) !== st) return;
  st.replies++;
  // DMs that arrived meanwhile stay after this reply, and get the next one.
  const i = st.history.lastIndexOf(lastAnswered);
  st.history.splice(i === -1 ? st.history.length : i + 1, 0, { role: 'assistant', content: reply });
  sendAwayReply(toJid, reply);
  if (st.history[st.history.length - 1].role === 'user') scheduleLlmAwayReply(toJid, st);
}

// Decodes XEP-0106 JID escaping (e.g. \20 → space) used in XMPP stanza from/to attributes.
// Room hrefs in Candy's UI use plain characters; BOSH stanzas use the escaped form.
function unescapeJid(jid) {
  return jid
    .replace(/\\20/g, ' ')
    .replace(/\\22/g, '"')
    .replace(/\\26/g, '&')
    .replace(/\\27/g, "'")
    .replace(/\\2f/g, '/')
    .replace(/\\3a/g, ':')
    .replace(/\\3c/g, '<')
    .replace(/\\3e/g, '>')
    .replace(/\\40/g, '@')
    .replace(/\\5c/g, '\\');
}

// Presence stanzas of a BOSH XML body (parsed structurally in logger.js), with
// the lowercased nick each one is about. isSelf marks a MUC self-join reflection.
function extractPresence(xml) {
  return parsePresence(xml).map(p => ({ nick: nickOf(p.from).toLowerCase(), ...p }));
}

// Unescaped room JID of a MUC presence's from ("room@conference…/Nick").
function roomOfPresence(from) {
  const slash = (from || '').indexOf('/');
  return slash === -1 ? null : unescapeJid(from.slice(0, slash));
}

function handlePresence(presences) {
  if (!presences.length) return;
  // Joining a room delivers every occupant's presence and then our own (status
  // 110), so a room's presences only mean "someone came or went" once our own
  // has been seen. Rooms whose own presence is in this batch count as joining
  // too, in case the server splits or reorders the roster.
  const joiningNow = new Set();
  for (const p of presences) {
    if (p.isSelf && p.type === 'available') joiningNow.add(roomOfPresence(p.from));
  }
  for (const p of presences) {
    const { nick, type, from } = p;
    const room = roomOfPresence(from);
    const live = presenceNotifyReady && !joiningNow.has(room) && joinedRooms.has(room);

    if (p.isSelf) {
      if (type === 'available') joinedRooms.add(room);
      else joinedRooms.delete(room);
    }

    // We left this room: we can no longer see who is in it, which says nothing
    // about whether they are online. Forget it for everyone, silently.
    if (p.isSelf && type === 'unavailable') {
      for (const [n, rooms] of onlineWatched) {
        rooms.delete(room);
        if (!rooms.size) onlineWatched.delete(n);
      }
    }

    // Watch list: online/offline notifications for specific users, tracked per
    // room — someone in two rooms who leaves one is still online. A roster flood
    // still records who is where, silently.
    if (watchList.has(nick) && !p.isSelf) {
      const rooms = onlineWatched.get(nick) || new Set();
      const wasOnline = rooms.size > 0;
      if (type === 'available') rooms.add(room); else rooms.delete(room);
      if (rooms.size) onlineWatched.set(nick, rooms); else onlineWatched.delete(nick);
      if (live && !wasOnline && rooms.size)
        sendNotification({ title: 'Now online', body: nick });
      else if (live && wasOnline && !rooms.size)
        sendNotification({ title: 'Went offline', body: nick });
    }

    // Suppress notifications for message history delivered after we join a room.
    // Stamp the idle timers so the post-join history flood doesn't trigger alerts.
    if (type === 'available' && p.isSelf) {
      const slash = (from || '').indexOf('/');
      if (slash !== -1) {
        const roomJid = unescapeJid(from.slice(0, slash));
        roomLastMessage.set(roomJid, Date.now());
        roomLastKeyword.set(roomJid, Date.now());
      }
    }

    // Room join notifications — skip our own join reflection (MUC status 110)
    if (type === 'available' && live && !p.isSelf) {
      const slash = (from || '').indexOf('/');
      if (slash !== -1) {
        const roomJid  = unescapeJid(from.slice(0, slash));
        const joinNick = from.slice(slash + 1);
        const fav = settings.favourites?.[roomJid];
        if (fav?.notifyJoin) {
          const last = roomLastJoin.get(roomJid) || 0;
          if (Date.now() - last >= ROOM_IDLE_MS) {
            roomLastJoin.set(roomJid, Date.now());
            const name = fav.name || roomJid.split('@')[0];
            sendNotification({ title: name, body: `${joinNick} joined` });
          }
        }
      }
    }
  }
}

let win;
let logWin  = null;
let roomWin = null;
let storiesWin = null;
let readyPoll = null;
let pageLoadGen = 0;          // bumped on every chat page load; async work from an older load stops
// Startup retries, reset when the chat is up (see did-finish-load): reloads for the
// login-form race, and automatic clicks through the "Enter Chat As" landing page.
const MAX_LOGIN_RETRIES = 3;
const MAX_AUTO_ENTERS   = 3;
let loginRetries = 0;
let autoEnters = 0;

// Floor for both the live window and any restored geometry. Linux WMs report
// transitional (sometimes near-zero) sizes while a window maximizes, minimizes or
// hides, and a saved sliver came back as a window that was nothing but a title bar.
const MIN_WIN_WIDTH  = 640;
const MIN_WIN_HEIGHT = 400;

function savedWindowBounds() {
  const ws = settings.windowState;
  if (!ws) return {};
  const width  = Math.round(ws.width);
  const height = Math.round(ws.height);
  if (!Number.isFinite(width)  || width  < MIN_WIN_WIDTH)  return {};
  if (!Number.isFinite(height) || height < MIN_WIN_HEIGHT) return {};
  if (!Number.isFinite(ws.x) || !Number.isFinite(ws.y)) return { width, height };
  const x = Math.round(ws.x), y = Math.round(ws.y);
  const { screen } = require('electron');
  const visible = screen.getAllDisplays().some(d =>
    x < d.bounds.x + d.bounds.width  && x + width  > d.bounds.x &&
    y < d.bounds.y + d.bounds.height && y + height > d.bounds.y
  );
  // Off-screen position (monitor unplugged): keep the size, let the WM place it.
  return visible ? { width, height, x, y } : { width, height };
}

let winStateSaveTimer = null;
function scheduleWindowStateSave() {
  clearTimeout(winStateSaveTimer);
  winStateSaveTimer = setTimeout(saveWindowStateNow, 500);
}

// On close the window still exists, so save now: the debounced save used to
// fire after it was destroyed and return early, losing a move or resize made
// just before closing.
function saveWindowStateOnClose() {
  clearTimeout(winStateSaveTimer);
  saveWindowStateNow();
}

function saveWindowStateNow() {
  if (!win || win.isDestroyed()) return;
  // Only a plain, visible window has geometry worth recording. Minimized, hidden
  // and full-screen windows report junk on Linux, and isMaximized() can still be
  // false mid-transition — so record the maximized flag from the dedicated
  // maximize/unmaximize events' own state and never overwrite the restore size
  // with whatever the WM happened to report during the animation.
  if (win.isMinimized() || win.isFullScreen() || !win.isVisible()) return;
  if (win.isMaximized()) {
    if (!settings.windowState?.maximized) {
      settings.windowState = { ...(settings.windowState || {}), maximized: true };
      saveSettings();
    }
    return;
  }
  const [x, y] = win.getPosition();
  const [width, height] = win.getSize();
  if (width < MIN_WIN_WIDTH || height < MIN_WIN_HEIGHT) return;
  settings.windowState = { width, height, x, y, maximized: false };
  saveSettings();
}

// Minimize to tray is only safe where a tray icon actually exists to click. Most
// Linux desktops (GNOME without an extension) have no tray at all, so hiding there
// makes the window vanish with no way back short of relaunching — default it off.
function minimizeToTrayPref() {
  return settings.prefs?.minimizeToTray ?? (process.platform !== 'linux');
}

function createWindow() {
  const profileName  = profiles.list[ACTIVE_ID]?.name || 'Default';
  const multiProfile = Object.keys(profiles.list).length > 1;

  win = new BrowserWindow({
    width: 1280,
    height: 900,
    minWidth: MIN_WIN_WIDTH,
    minHeight: MIN_WIN_HEIGHT,
    ...savedWindowBounds(),
    title: multiProfile ? `Lit Chat — ${profileName}` : 'Lit Chat',
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
      partition: PARTITION,
      spellcheck: !settings.prefs?.lowMemoryMode,
    },
  });

  if (settings.windowState?.maximized) win.maximize();

  win.on('resize',     scheduleWindowStateSave);
  win.on('move',       scheduleWindowStateSave);
  win.on('maximize',   scheduleWindowStateSave);
  win.on('unmaximize', scheduleWindowStateSave);
  win.on('close',      saveWindowStateOnClose);

  win.on('minimize', () => {
    // No tray icon (setupTray failed, or the desktop has no tray host) means
    // hiding would strand the window, so stay in the taskbar instead.
    if (!minimizeToTrayPref() || !tray) return;
    win.hide();
    if (!trayMinimizeHintShown) {
      trayMinimizeHintShown = true;
      new Notification({
        title: 'Lit Chat is still running',
        body: process.platform === 'win32'
          ? 'Click the tray icon (it may be under the ^ arrow by the clock) or launch Lit Chat again to bring it back.'
          : 'Click the tray icon or launch Lit Chat again to bring it back.',
      }).show();
    }
  });

  loginRetries = 0;
  autoEnters = 0;
  // Ensure the partition's cookie store is fully loaded from disk BEFORE the first
  // navigation. Otherwise the initial request can race ahead of the lazy cookie-store
  // load and Literotica serves the logged-out login form. Awaiting a cookies.get()
  // forces the store into the network service's memory so the navigation sends our
  // session cookies. (did-finish-load also keeps a one-shot reload as a safety net.)
  session.fromPartition(PARTITION).cookies.get({}).catch(() => {}).finally(() => {
    if (win && !win.isDestroyed()) win.loadURL(CHAT_URL);
  });


  win.webContents.on('did-finish-load', async () => {
    // A login from the site's fallback page (where a wrong password leads) ends
    // on www.literotica.com; bring the window back to the chat.
    try {
      const here = new URL(win.webContents.getURL());
      if (here.origin === WWW_ORIGIN && !here.pathname.startsWith('/authenticate')) {
        win.loadURL(CHAT_URL).catch(() => {});
        return;
      }
    } catch {}
    injectStanzaGuard();
    // As early as the stanza guard, so the ignore hooks are in before Candy
    // shows a message; it waits in the page for Candy (see ensureIgnoreInPage).
    injectIgnore().catch(() => {});
    // Detect server error pages (e.g. 500 Internal Server Error) and auto-reload
    // instead of leaving the user staring at a blank or cryptic error screen.
    const pageText = await win.webContents.executeJavaScript(
      'document.body ? document.body.innerText.trim() : ""'
    ).catch(() => '');
    if (/^(internal server error|bad gateway|service unavailable|gateway timeout)$/i.test(pageText) ||
        /^[45]\d\d\b/.test(pageText)) {
      win.webContents.executeJavaScript(`
        (function() {
          document.head.innerHTML = '<style>' +
            'body{margin:0;background:#181820;color:#ccc;font-family:sans-serif;' +
            'display:flex;align-items:center;justify-content:center;height:100vh;text-align:center}' +
            'button{background:#7c5cbf;border:none;color:#fff;padding:8px 22px;' +
            'border-radius:6px;cursor:pointer;font-size:14px;margin-top:16px}' +
            'button:hover{background:#9b7de0}</style>';
          document.body.innerHTML =
            '<div><div style="font-size:44px;margin-bottom:14px">⚠️</div>' +
            '<div style="font-size:17px;margin-bottom:6px">Server error</div>' +
            '<div style="color:#888;margin-bottom:4px">Reloading in <span id="_rc">5</span>s…</div>' +
            '<button onclick="clearInterval(window._rt);location.reload()">Reload now</button></div>';
          var n = 5;
          window._rt = setInterval(function() {
            var el = document.getElementById('_rc');
            if (el) el.textContent = --n;
            if (n <= 0) { clearInterval(window._rt); location.reload(); }
          }, 1000);
        })();
      `).catch(() => {});
      return;
    }

    // Cookie/session race: on the first navigation the request can fire before the
    // partition's cookie store has finished loading from disk, so Literotica serves
    // the logged-out login form even though we have a valid session. A reload sends
    // the now-loaded cookies. Detect the login form (it has a password field, which
    // the logged-in landing page does not) and reload — only while the site's
    // `authenticated` cookie is present, so a genuinely logged-out user just sees
    // the form. One reload was not always enough, and users had to press Ctrl+R, so
    // it retries a few times with a growing pause.
    const loggedOut = await win.webContents.executeJavaScript(
      `!!document.querySelector('input[type=password]')`
    ).catch(() => false);
    if (loggedOut && loginRetries < MAX_LOGIN_RETRIES) {
      const auth = await session.fromPartition(PARTITION)
        .cookies.get({ url: CHAT_URL, name: 'authenticated' }).catch(() => []);
      if (auth.length > 0) {
        loginRetries++;
        console.warn(`[login] login form despite a saved session; reloading (${loginRetries}/${MAX_LOGIN_RETRIES})`);
        setTimeout(async () => {
          if (!win || win.isDestroyed()) return;
          // The cookie can outlive the real session, and then the form is genuine:
          // once the user starts filling it in, stop reloading it under them.
          const typing = await win.webContents.executeJavaScript(`(function() {
            var a = document.activeElement;
            return !!(a && /^(INPUT|TEXTAREA)$/.test(a.tagName)) ||
              Array.from(document.querySelectorAll('input[type=password], input[type=text], input[type=email]')).some(function(i) { return i.value; });
          })()`).catch(() => false);
          if (typing) { loginRetries = MAX_LOGIN_RETRIES; return; }
          win.webContents.reload();
        }, 1000 * loginRetries);
        return;
      }
    }

    // Logged in, the site stops at a landing page with an "Enter Chat As <nick>"
    // link on every start. Follow it. If the site bounces back here, the server
    // usually still holds the previous session (it takes up to a minute to let
    // go, and one account can't be in twice), so later tries wait 30 s each; after
    // a few the button is left to the user.
    if (!loggedOut && autoEnters < MAX_AUTO_ENTERS) {
      const enterHref = await win.webContents.executeJavaScript(`(function() {
        var a = Array.from(document.querySelectorAll('a[href]')).find(function(a) { return /enter chat as/i.test(a.innerText); });
        return a ? a.href : null;
      })()`).catch(() => null);
      let target = null;
      if (enterHref && isChatUrl(enterHref)) target = enterHref;
      const landingUrl = win.webContents.getURL();   // a delayed try only runs if the user is still here
      if (target) {
        const delay = autoEnters === 0 ? 0 : 30_000;
        autoEnters++;
        setTimeout(() => {
          if (win && !win.isDestroyed() && win.webContents.getURL() === landingUrl) win.loadURL(target).catch(() => {});
        }, delay);
        if (delay) console.warn(`[login] back at the landing page; entering again in 30 s (${autoEnters}/${MAX_AUTO_ENTERS})`);
        return;
      }
    }

    if (readyPoll) { clearInterval(readyPoll); readyPoll = null; }
    const gen = ++pageLoadGen;
    presenceNotifyReady = false;
    onlineWatched.clear();
    joinedRooms.clear();

    if (settings.zoomLevel) win.webContents.setZoomLevel(settings.zoomLevel);

    fs.mkdirSync(PROFILE_DIR, { recursive: true });

    // Migrate old seeded user.css (unmodified copy of bundled theme) to a blank
    // customisation starter so the bundled theme can be injected fresh each update.
    const OLD_SEED_HEADER = '/* Custom overrides — injected on every page load. Ctrl+R to preview changes. */';
    const CUSTOM_STARTER  =
      '/* Lit Chat — personal CSS overrides\n' +
      '   Add your rules here to customise the theme. Ctrl+R to preview changes. */\n';
    if (!fs.existsSync(USER_CSS)) {
      fs.writeFileSync(USER_CSS, CUSTOM_STARTER);
    } else if (fs.readFileSync(USER_CSS, 'utf8').startsWith(OLD_SEED_HEADER)) {
      fs.writeFileSync(USER_CSS, CUSTOM_STARTER); // wipe unmodified seed
    }

    await applyPageCss();

    if (fs.existsSync(USER_JS)) {
      win.webContents.executeJavaScript(fs.readFileSync(USER_JS, 'utf8')).catch(() => {});
    }

    // Always strip ads and simplify the site header
    await win.webContents.insertCSS(
      '#SuperHeader{display:none!important}' +
      '.clearfix.C_fv>*:not(.C_fw){display:none!important}' +
      '#BreadCrumbComponent{display:none!important}' +
      '.s_cH{display:none!important}' +
      '.a_a{display:none!important}' +
      '.SAAWidget__container{display:none!important}' +
      '.C_fw{display:flex!important;align-items:center!important;flex-direction:row!important}' +
      '#HeaderComponent .container{padding-top:6px!important;padding-bottom:6px!important}' +
      '.page.clearfix{margin-top:0!important;padding-top:0!important}' +
      '#headerLogoWrap a{pointer-events:none!important;cursor:default!important}' +
      '#candy #chat-statusmessage-control.lit-room-hide{opacity:0.35!important}' +
      '.room-pane.lit-hide-status .infomessage{display:none!important}' +
      '.room-pane.lit-hide-status .message-pane li:has(.infomessage){display:none!important;border:none!important}'
    );

    // Poll for the chat UI to be ready (login complete + Candy initialised).
    // #roomPanel-tab only exists once the user is logged in and the room bar has rendered.
    // A tick can take longer than 500 ms when the renderer is busy starting Candy;
    // without the busy flag, queued ticks could each see ready=true and run all of
    // the setup below (auto-join, every inject) more than once.
    let tries = 0;
    let busy = false;
    let thisPoll;
    thisPoll = readyPoll = setInterval(async () => {
      if (busy) return;
      busy = true;
      let ready = false;
      try {
        ready = await win.webContents.executeJavaScript(
          `!!document.querySelector('#roomPanel-tab')`
        );
      } catch {}
      busy = false;
      tries++;
      if (readyPoll !== thisPoll || gen !== pageLoadGen) { clearInterval(thisPoll); return; }
      if (ready || tries > 240) { // give up after ~2 min
        clearInterval(thisPoll);
        readyPoll = null;
        if (!ready) return;
        loginRetries = 0;
        autoEnters = 0;
        const autoJoins = Object.entries(settings.favourites || {})
          .filter(([, v]) => v.autoJoin);
        (async () => {
          // Candy's startup often connects, drops the connection ("Disconnecting...")
          // and connects again ~10 s later. A join started in between opens a room
          // panel that never fills, so the first room was the one lost. Wait for the
          // connection, and give any room that still failed one more try at the end.
          // A reload starts its own auto-join, so this one stops at the next step.
          const stale = () => gen !== pageLoadGen;
          await waitForChatReady();
          const failed = [];
          for (const [jid] of autoJoins) {
            if (stale()) return;
            if (!(await joinRoom(jid))) failed.push(jid);
            await new Promise(r => setTimeout(r, 1500)); // let the site settle between joins
          }
          if (failed.length && !stale()) {
            console.warn('[autojoin] retrying:', failed.join(', '));
            await waitForChatReady();
            for (const jid of failed) {
              if (stale()) return;
              if (!(await joinRoom(jid))) console.warn('[autojoin] could not join', jid);
              await new Promise(r => setTimeout(r, 1500));
            }
          }
        })();
        // Suppress presence notifications briefly while the initial roster flood passes
        setTimeout(() => { if (gen === pageLoadGen) presenceNotifyReady = true; }, 5000);
        ensureIgnoreInPage(gen);
        pushWatchListToPage();
        injectCaps();
        injectNavButtons();
        setupPerRoomStatus();
        injectEmojiPicker();
        injectMediaParser();
        injectDMHistory();
        injectPMRoomLabels();
        injectImageSharing();
        // After readyPoll succeeds the BOSH connection may still be stalled (e.g.
        // because an existing browser session holds the slot). Watch for rooms to
        // appear; if none show up within 30 s, surface a dismissible hint.
        win.webContents.executeJavaScript(`
          (function() {
            var id = 'lit-bosh-hint';
            if (document.querySelector('#chat-tabs li[data-roomjid]')) return;
            var timer = setTimeout(function() {
              if (document.querySelector('#chat-tabs li[data-roomjid]')) return;
              if (document.getElementById(id)) return;
              var d = document.createElement('div');
              d.id = id;
              d.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;background:#b45309;color:#fff;padding:10px 130px 10px 14px;font-size:13px;font-family:sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.4);line-height:1.5';
              d.innerHTML = '<strong>⚠ Connection stuck…</strong> If you have Literotica open in a browser tab, close it and wait up to a minute — the server may still think you are connected.';
              var reload = document.createElement('button');
              reload.textContent = 'Reload';
              reload.style.cssText = 'position:absolute;top:50%;right:48px;transform:translateY(-50%);background:#fff;border:none;font-size:12px;font-weight:bold;cursor:pointer;color:#b45309;padding:3px 10px;border-radius:3px;line-height:1.6';
              reload.onclick = function() { window.location.reload(); };
              d.appendChild(reload);
              var x = document.createElement('button');
              x.textContent = '✕';
              x.style.cssText = 'position:absolute;top:50%;right:12px;transform:translateY(-50%);background:none;border:none;font-size:18px;cursor:pointer;color:#fff;padding:0;line-height:1';
              x.onclick = function() { d.remove(); };
              d.appendChild(x);
              document.body.appendChild(d);
            }, 30000);
            var tabs = document.querySelector('#chat-tabs');
            if (!tabs) return;
            var obs = new MutationObserver(function() {
              if (document.querySelector('#chat-tabs li[data-roomjid]')) {
                clearTimeout(timer); obs.disconnect();
                var el = document.getElementById(id); if (el) el.remove();
              }
            });
            obs.observe(tabs, { childList: true, subtree: true });
          })()
        `).catch(() => {});
      }
    }, 500);
  });

  // All links open in a child window; the main chat window never navigates away
  win.webContents.setWindowOpenHandler(({ url }) => {
    openLinkWindow(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    try {
      if (isChatUrl(url)) return;
      // Logging in: the site's script normally logs in with a fetch() to
      // auth.literotica.com, but if it doesn't take over, the landing page's form
      // POSTs there as a navigation. Diverting that into a link window would load
      // the URL without the form data, so let it through, and only outside the
      // chat itself: a literotica link clicked in a room still opens its own window.
      if (hasOrigin(url, AUTH_ORIGIN) && !isInChat()) return;
      e.preventDefault();
      openLinkWindow(url);
    } catch { e.preventDefault(); }
  });

  // Electron has no default context menu, so give the chat window one for copy and
  // paste and for copying a link address. If the page handles the right-click itself
  // (photo thumbnails do) Electron never emits this event.
  win.webContents.on('context-menu', (_e, params) => {
    const template = buildChatContextMenu(params, { copyText: t => copyTextSafely(clipboard, t), openUrl: openExternalSafe });
    if (template.length) Menu.buildFromTemplate(template).popup({ window: win });
  });
}

const CUSTOM_LIGHT_IDS = new Set(['light', 'solarized-light', 'warm-rose', 'blue-steel', 'sage', 'lavender']);

function isLightTheme() {
  return CUSTOM_LIGHT_IDS.has(settings.theme || 'dark');
}

const DIALOG_LIGHT_CSS = `
  body, #toolbar, #tabs, .tab-btn.active, #notes-panel, .date-sep,
  .ctx-header, .ctx-messages, .ctx-group { background: revert; color: revert; border-color: revert; }
  body        { background: #f8f8fc !important; color: #1a1a2a !important; }
  #toolbar    { background: #eeeef4 !important; border-color: #d8d8e4 !important; }
  #tabs       { background: #eeeef4 !important; border-color: #d8d8e4 !important; }
  .tab-btn    { background: none !important; border-color: #d8d8e4 !important; color: #888 !important; }
  .tab-btn.active { background: #f8f8fc !important; color: #1a1a2a !important; border-color: #d8d8e4 !important; }
  .tab        { color: #888 !important; }
  .tab.active { color: #7c5cbf !important; border-color: #7c5cbf !important; }
  .search-input, #filter { background: #ffffff !important; border-color: #d0d0dc !important; color: #1a1a2a !important; }
  .search-input::placeholder, #filter::placeholder { color: #aaa !important; }
  #refresh-btn { background: #e8e8f0 !important; border-color: #d0d0dc !important; color: #444 !important; }
  #refresh-btn:hover { border-color: #7c5cbf !important; color: #1a1a2a !important; }
  #messages   { background: #f8f8fc !important; }
  .placeholder, #empty { color: #aaa !important; }
  .ctx-group  { border-color: #d8d8e4 !important; }
  .ctx-header { background: #eeeef4 !important; }
  .ctx-header:hover { background: #e4e4f0 !important; }
  .ctx-badge.dm   { background: #ede0fc !important; color: #7c5cbf !important; }
  .ctx-badge.room { background: #d8edf8 !important; color: #2879b5 !important; }
  .ctx-title  { color: #333 !important; }
  .ctx-count, .ctx-chevron, .ctx-del { color: #aaa !important; }
  .ctx-messages { background: #f8f8fc !important; }
  .sent     { background: #e8dff8 !important; }
  .received { background: #ddeef8 !important; }
  .date-sep { background: #e8e8f0 !important; color: #aaa !important; }
  mark      { background: #fff0b0 !important; color: #7a5000 !important; }
  .msg-link { color: #5050cc !important; }
  .msg-link:hover { color: #6060dd !important; }
  #notes-panel { background: #eeeef4 !important; border-color: #d8d8e4 !important; }
  #notes-panel textarea { background: #ffffff !important; border-color: #d0d0dc !important; color: #1a1a2a !important; }
  .room-row { border-color: #e8e8f0 !important; }
  .room-row:hover { background: #efeffa !important; }
  .room-count { color: #aaa !important; }
  .aj-label   { color: #aaa !important; }
  .aj-label.on { color: #7c5cbf !important; }
  ::-webkit-scrollbar-track { background: #eeeef4 !important; }
  ::-webkit-scrollbar-thumb { background: #d0d0dc !important; }
  ::-webkit-scrollbar-thumb:hover { background: #b8b8cc !important; }
`;

function injectDialogTheme(wc) {
  if (isLightTheme()) wc.insertCSS(DIALOG_LIGHT_CSS).catch(() => {});
}

// True while the main window shows the chat itself (not the landing or login page).
function isInChat() {
  try {
    const here = win.webContents.getURL();
    return isChatUrl(here) && new URL(here).pathname.startsWith('/chat');
  } catch { return false; }
}

function disconnectAndReload() {
  if (!win || win.isDestroyed()) return;
  // Ask Strophe/Candy to send a proper BOSH terminate before reloading so the
  // server closes the session immediately instead of making us wait for timeout.
  win.webContents.executeJavaScript(`
    new Promise(function(resolve) {
      try {
        var conn = Candy && Candy.Core && Candy.Core.getConnection && Candy.Core.getConnection();
        if (conn && conn.connected) {
          conn.options.sync = true; // send terminate synchronously if possible
          conn.disconnect('reload');
          setTimeout(resolve, 800);
        } else { resolve(); }
      } catch(e) { resolve(); }
    })
  `).catch(() => {}).finally(() => win.webContents.reload());
}

function openLogViewer() {
  if (logWin && !logWin.isDestroyed()) {
    logWin.focus();
    return;
  }
  logWin = new BrowserWindow({
    width: 700,
    height: 600,
    title: 'Chat Logs',
    parent: win,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      preload: path.join(__dirname, 'log-viewer-preload.js'),
    },
  });
  // Links in logged messages open as link windows; the window itself stays put.
  guardLocalWindow(logWin.webContents, { file: 'log-viewer.html', openLink: openLinkWindow });
  logWin.loadFile('log-viewer.html');
  logWin.webContents.once('did-finish-load', () => injectDialogTheme(logWin.webContents));
  logWin.on('closed', () => { logWin = null; });
}

// The IPC calls behind each of the app's own windows answer only that window's page.
const liveContents = (w) => (w && !w.isDestroyed() ? w.webContents : null);
const fromLogViewer = (e) => isFromLocalPage(e, liveContents(logWin), 'log-viewer.html');
const fromRoomManager = (e) => isFromLocalPage(e, liveContents(roomWin), 'rooms.html');
const fromStoriesWindow = (e) => isFromLocalPage(e, liveContents(storiesWin), 'stories.html');

async function savePageSource() {
  fs.mkdirSync(SOURCE_DIR, { recursive: true });

  // Full rendered DOM
  const html = await win.webContents.executeJavaScript(
    'document.documentElement.outerHTML'
  );
  fs.writeFileSync(path.join(SOURCE_DIR, 'page.html'), html);

  // Fetch each stylesheet from inside the app session (bypasses CDN CORS restrictions)
  const sheetUrls = await win.webContents.executeJavaScript(
    'Array.from(document.styleSheets).map(s => s.href).filter(Boolean)'
  );
  const cssChunks = [];
  for (const url of sheetUrls) {
    try {
      const resp = await win.webContents.session.fetch(url);
      const text = await resp.text();
      cssChunks.push(`/* === ${url} === */\n${text}`);
    } catch (e) {
      cssChunks.push(`/* === ${url} (failed: ${e.message}) === */`);
    }
  }
  fs.writeFileSync(path.join(SOURCE_DIR, 'styles.css'), cssChunks.join('\n\n'));
}


function setupPerRoomStatus() {
  win.webContents.executeJavaScript(`
    (async function() {
      var btn = document.getElementById('chat-statusmessage-control');
      if (!btn || btn.dataset.litPatched) return;
      btn.dataset.litPatched = '1';

      function getActiveJid() {
        var t = document.querySelector('#chat-tabs li.active[data-roomjid]');
        return t ? t.dataset.roomjid : null;
      }

      function getPaneFor(jid) {
        return document.querySelector('.room-pane[data-roomjid=' + JSON.stringify(jid) + ']');
      }

      async function applyPref(pane) {
        var hidden = await window.litChat.getStatusHidden(pane.dataset.roomjid);
        pane.classList.toggle('lit-hide-status', hidden);
      }

      // Apply saved prefs to all already-open room panes
      var panes = document.querySelectorAll('.room-pane[data-roomjid]');
      for (var i = 0; i < panes.length; i++) await applyPref(panes[i]);

      // CandyChat controls rendering via an internal flag toggled by its click handler.
      // The button starts unchecked (hide mode). Fire one real click BEFORE adding our
      // intercept so CandyChat switches its internal state to "show".
      if (!btn.classList.contains('checked')) {
        btn.click();
      }

      // From here on, capture every click before CandyChat's bubble-phase handler
      // so CandyChat stays permanently in "show all" mode. Per-room hiding is
      // handled entirely by the .lit-hide-status CSS class on the room pane.
      btn.addEventListener('click', async function(e) {
        e.stopImmediatePropagation();
        var jid = getActiveJid();
        if (!jid) return;
        var nowHidden = !(await window.litChat.getStatusHidden(jid));
        await window.litChat.setStatusHidden(jid, nowHidden);
        var pane = getPaneFor(jid);
        if (pane) pane.classList.toggle('lit-hide-status', nowHidden);
        // Dim the button icon when this room is hiding status messages
        btn.classList.toggle('lit-room-hide', nowHidden);
      }, { capture: true });

      // Sync button dim state when switching rooms
      var tabList = document.getElementById('chat-tabs');
      if (tabList) {
        new MutationObserver(async function() {
          var jid = getActiveJid();
          if (!jid) return;
          var hidden = await window.litChat.getStatusHidden(jid);
          btn.classList.toggle('lit-room-hide', hidden);
        }).observe(tabList, { attributes: true, subtree: true, attributeFilter: ['class'] });
      }

      // Apply pref when a new room pane is added (joining a room mid-session)
      var roomsEl = document.getElementById('chat-rooms');
      if (roomsEl) {
        new MutationObserver(function(muts) {
          muts.forEach(function(m) {
            m.addedNodes.forEach(function(n) {
              if (n.nodeType === 1 && n.dataset && n.dataset.roomjid) applyPref(n);
            });
          });
        }).observe(roomsEl, { childList: true });
      }
    })();
  `).catch(() => {});
}

// Shared photo-message parser for the page. Must be injected before
// injectDMHistory / injectImageSharing, which both call window._litParsePhoto.
function injectMediaParser() {
  win.webContents.executeJavaScript(
    'window._litParsePhoto = ' + parsePhotoBody.toString() + ';'
  ).catch(() => {});
}

// ── Keep Candy's stanza handlers alive ─────────────────────────────────────
// Strophe removes any handler that throws, for good ("Removing Strophe handlers
// due to uncaught exception"). Candy registers its message and presence
// handlers once per connection, and a lot runs synchronously inside them: the
// whole render path and every candy:view.* hook, including the site's plugins.
// So one exception anywhere in there stops all messages from showing until the
// app is restarted, while logger.js, which reads the network traffic, keeps
// logging them. Reported from the field (September 2026). One reproducible
// trigger: a message for a room JID missing from Candy.View.Pane.Chat.rooms (a
// groupchat line for a room just left, or a DM whose private room refused to
// open) makes Candy's own Message.show throw a TypeError.
//
// Patch Strophe.Handler.prototype.run so a persistent handler (user handler,
// no stanza id) that throws is kept, and report the error to page-errors.log
// in the profile folder. One-shot IQ callbacks (they have an id) keep
// Strophe's behaviour. The prototype is shared, so this survives reconnects.
// Strophe loads a little after did-finish-load, so poll for it.
// NOTE: injected template — keep it free of backslashes and regex literals.
function injectStanzaGuard() {
  win.webContents.executeJavaScript(`
    (function() {
      if (window._litStanzaGuard) return;
      window._litStanzaGuard = true;
      var tries = 0;
      (function install() {
        var H = window.Strophe && window.Strophe.Handler;
        if (!H || !H.prototype || typeof H.prototype.run !== 'function') {
          if (++tries < 600) setTimeout(install, 200);
          return;
        }
        var run = H.prototype.run;
        H.prototype.run = function(elem) {
          try {
            return run.call(this, elem);
          } catch (e) {
            if (!this.user || this.id != null) throw e;
            try {
              var h = String(this.handler);
              window.litChat.pageError({
                what: 'stanza handler threw; kept it registered',
                error: String(e && e.message || e),
                stack: String(e && e.stack || ''),
                stanza: elem ? {
                  name: elem.nodeName,
                  type: elem.getAttribute('type'),
                  from: elem.getAttribute('from'),
                } : null,
                handler: h.slice(0, 80),
              });
            } catch (e2) { /* reporting is best-effort */ }
            return true;
          }
        };
      })();
    })();
  `).catch(() => {});
}

// Invisible LitChat-to-LitChat capability discovery.
//
// The site offers no capability discovery, and every session — browser or app —
// binds the resource "/Candy", so there is no way to tell from a JID whether the
// person you are talking to is running this app. Two instances therefore greet
// each other in band: a <message type='chat'> carrying ONLY a custom child and
// no <body> at all.
//
// Why that is invisible to everyone else (checked against the site's shipped
// candy.min.js 1.7.1): Candy's room message handler returns early for any stanza
// without a <body>, and for a bodyless stanza that also has no chat-state child
// the early return short-circuits before it triggers candy:core.message. So
// nothing renders, no private-chat tab opens and the notifications plugin — which
// binds candy:view.message.after-show — never fires. A vanilla Candy user sees
// nothing whatsoever. (lit-monkeypatch.js only overrides increaseUnreadMessages,
// so it is not on this path.)
//
// Receiving goes through our own Strophe handler rather than the BOSH/CDP logger,
// because logger.js drops stanzas with no <body> and because only one CDP client
// can attach at a time (DevTools steals the slot).
//
// JID handling is the subtle part. XMPP wants XEP-0106-escaped JIDs, and a JID
// read back out of the DOM is NOT escaped — sending to one produced bounced
// stanzas in June 2026 for every room whose name contains a space. So this code
// never builds a JID: it only ever sends to a JID exactly as it arrived on a
// stanza, and learns those from inbound presence and messages.
//
// NOTE: injected template — keep it free of backslashes and regex literals.
function injectCaps() {
  win.webContents.executeJavaScript(`
    (function() {
      if (window._litCapsActive) return 'already-active';
      if (typeof Candy === 'undefined' || typeof $msg === 'undefined') return 'no-candy';
      window._litCapsActive = true;

      var NS = 'litchat:caps:0';
      var VERSION = '1';
      var BS = String.fromCharCode(92);   // backslash, kept out of the template

      var wireJid = {};   // lowercased nick -> full JID exactly as seen on the wire
      var peers   = {};   // lowercased nick -> peer's protocol version
      var greeted = {};   // lowercased nick -> we have sent them a hello this session
      var acked   = new Map(); // lowercased nick -> we have answered their hello (see caps-handshake.js)
      var ACK_LIMIT = 500;
      var armedOn = null; // the Strophe.Connection our handlers are attached to
      var hMsg    = null; // Strophe.Handler objects, kept so we can tell whether
      var hPres   = null; // they are still registered (see arm() below)
      var stats   = { sent: 0, recv: 0, msgsSeen: 0, bodyless: 0, rearms: 0, last: null };

      // Undo XEP-0106 escaping in a JID's node part (spaces are the common case).
      function unescapeNode(s) {
        var pairs = [['20', ' '], ['22', '"'], ['26', '&'], ['27', "'"], ['2f', '/'],
                     ['3a', ':'], ['3c', '<'], ['3e', '>'], ['40', '@']];
        var out = String(s == null ? '' : s);
        for (var i = 0; i < pairs.length; i++) {
          out = out.split(BS + pairs[i][0]).join(pairs[i][1]);
        }
        return out.split(BS + '5c').join(BS);
      }

      // Mirrors nickOf() in main.js: the resource if there is one, else the node.
      // Resources carry the nick unescaped; a bare JID's node may be escaped.
      function nickOf(jid) {
        var s = String(jid == null ? '' : jid);
        var slash = s.indexOf('/');
        if (slash !== -1) return s.slice(slash + 1).trim().toLowerCase();
        var at = s.indexOf('@');
        return unescapeNode(at !== -1 ? s.slice(0, at) : s).trim().toLowerCase();
      }

      function capsChild(stanza) {
        if (stanza.getElementsByTagNameNS) {
          var byNs = stanza.getElementsByTagNameNS(NS, 'x');
          if (byNs && byNs.length) return byNs[0];
        }
        var kids = stanza.childNodes || [];
        for (var i = 0; i < kids.length; i++) {
          var k = kids[i];
          if (k.nodeType === 1 && k.getAttribute && k.getAttribute('xmlns') === NS) return k;
        }
        return null;
      }

      function hasBody(stanza) {
        var kids = stanza.childNodes || [];
        for (var i = 0; i < kids.length; i++) {
          var k = kids[i];
          if (k.nodeType === 1 && String(k.nodeName).toLowerCase() === 'body') return true;
        }
        return false;
      }

      // Sends to 'to' verbatim — it must be a JID that came off the wire.
      function sendCaps(to, kind) {
        try {
          var conn = Candy.Core.getConnection();
          if (!conn || !to) return false;
          var m = $msg({ to: to, type: 'chat' }).c('x', { xmlns: NS, v: VERSION, t: kind });
          conn.send(m.tree ? m.tree() : m);
          stats.sent++;
          return true;
        } catch (e) { return false; }
      }

      // Who runs LitChat is known (peers, saved via capsSeen) but no longer shown
      // in the UI: the roster's green dot confused people. The handshake still
      // runs, and the peer list still stops us re-greeting people we know.
      function record(nick, version) {
        if (!nick) return;
        peers[nick] = String(version == null ? '?' : version);
        try {
          if (window.litChat && window.litChat.capsSeen) window.litChat.capsSeen(nick, peers[nick]);
        } catch (e) { /* reporting is best-effort */ }
      }

      // Users on LitChat's ignore list get no hello or ack: either would tell
      // someone the user is ignoring that they run LitChat. Without the ignore
      // filter in the page (it failed to install; see ensureIgnoreInPage) the
      // list is unknown, so nobody is greeted or answered.
      function ignored(nick) {
        try { return !window._litIgnore || !!window._litIgnore.has(nick); } catch (e) { return true; }
      }

      ${capsHandshakeStep.toString()}

      function onCaps(stanza, x, from) {
        var nick = nickOf(from);
        if (!nick) return;
        var kind = x.getAttribute('t');
        var version = x.getAttribute('v') || '?';
        var type = stanza.getAttribute('type');
        stats.recv++;
        stats.last = { nick: nick, kind: kind, type: type, v: version, at: new Date().toISOString() };
        var step = capsHandshakeStep(acked, { type: type, kind: kind, nick: nick, ignored: ignored(nick) }, ACK_LIMIT);
        if (!step.record) { stats.dropped = (stats.dropped || 0) + 1; return; }
        if (kind === 'hello') greeted[nick] = true;   // they opened; no need for us to greet them
        record(nick, version);
        if (step.ack) sendCaps(from, 'ack');          // reply to the exact JID we were given
      }

      // Strophe removes a handler that returns anything falsy, so this must
      // return true on every path — including when something throws.
      function onMessage(stanza) {
        try {
          // ejabberd bounces a stanza to an absent occupant (or one refusing PMs) as
          // type='error' with our own <x t='hello'/> still inside and from= that
          // occupant. It says nothing about them: without this check the bounce was
          // taken for their hello, recorded them as a LitChat user and got acked.
          if (stanza.getAttribute('type') === 'error') { stats.bounced = (stats.bounced || 0) + 1; return true; }
          var from = stanza.getAttribute('from');
          if (from) wireJid[nickOf(from)] = from;
          stats.msgsSeen++;
          if (!hasBody(stanza)) stats.bodyless++;
          var x = capsChild(stanza);
          if (x) { onCaps(stanza, x, from); return true; }
          // A real DM from someone we have not greeted: greet them now. This is
          // the common discovery path, and it costs no extra stanza to strangers
          // beyond the people the user is actually talking to.
          if (from && hasBody(stanza) && stanza.getAttribute('type') === 'chat') {
            var nick = nickOf(from);
            if (nick && !greeted[nick] && !peers[nick] && !ignored(nick)) {
              greeted[nick] = true;
              sendCaps(from, 'hello');
            }
          }
        } catch (e) { /* never let a throw unregister us */ }
        return true;
      }

      function onPresence(stanza) {
        try {
          var from = stanza.getAttribute('from');
          var type = stanza.getAttribute('type');
          if (!from || type === 'error') return true;
          var nick = nickOf(from);
          // Leaving one room must not leave the wire table pointing at a JID that no
          // longer exists while they are still in another room.
          if (type === 'unavailable') { if (wireJid[nick] === from) delete wireJid[nick]; }
          else wireJid[nick] = from;
        } catch (e) { /* ignore */ }
        return true;
      }

      // Greet the peer of an open DM pane, for the case where we message first.
      // The pane's data-roomjid is unescaped, so it is only used to find the nick;
      // the JID we send to comes from the wire table.
      function greetPane(pane) {
        try {
          var jid = pane.getAttribute('data-roomjid');
          if (!jid) return;
          var slash = jid.indexOf('/');
          if (slash === -1 && jid.indexOf('@conference.') !== -1) return;  // a real room
          var nick = slash !== -1 ? jid.slice(slash + 1).trim().toLowerCase()
                                  : unescapeNode(jid.split('@')[0]).trim().toLowerCase();
          if (!nick || greeted[nick] || peers[nick] || ignored(nick)) return;
          var wire = wireJid[nick];
          if (!wire) return;   // no wire-form JID yet; the inbound path will cover it
          greeted[nick] = true;
          sendCaps(wire, 'hello');
        } catch (e) { /* ignore */ }
      }

      function sweepPanes() {
        var panes = document.querySelectorAll('.room-pane[data-roomjid]');
        for (var i = 0; i < panes.length; i++) greetPane(panes[i]);
      }

      // Re-arming cannot key on the connection object's identity. Strophe empties
      // conn.handlers on reset/(re)connect while keeping the SAME Connection
      // object, so handlers added before the session finished establishing are
      // silently dropped and an identity check never notices — the handlers are
      // simply gone for the rest of the session. Instead keep the Strophe.Handler
      // objects addHandler() hands back and re-add them whenever they are no
      // longer in the connection's live or pending list.
      function isLive(conn, h) {
        if (!h) return false;
        var lists = [conn.handlers || [], conn.addHandlers || []];
        for (var i = 0; i < lists.length; i++) {
          if (lists[i].indexOf(h) !== -1) return true;
        }
        return false;
      }

      function arm() {
        try {
          var conn = Candy.Core.getConnection();
          if (!conn || typeof conn.addHandler !== 'function') return false;
          if (conn === armedOn && isLive(conn, hMsg) && isLive(conn, hPres)) return true;
          armedOn = conn;
          stats.rearms++;
          hMsg  = conn.addHandler(onMessage, null, 'message', null, null, null);
          hPres = conn.addHandler(onPresence, null, 'presence', null, null, null);
          return true;
        } catch (e) { return false; }
      }

      arm();
      // Re-arm the moment Candy reports a (re)established session: Strophe drops
      // the handlers on reconnect, and waiting for the poll left up to 10 s in
      // which a peer's hello was lost for the whole session (neither side
      // retries). The poll stays as a fallback.
      try {
        window.jQuery(Candy).on('candy:core.chat.connection.litcaps', function(e, args) {
          var st = args && args.status;
          if (st === Strophe.Status.CONNECTED || st === Strophe.Status.ATTACHED) {
            arm();
            setTimeout(arm, 1000);   // in case Strophe resets handlers after announcing
          }
        });
      } catch (e) { /* the poll below still re-arms */ }
      setInterval(arm, 10000);
      sweepPanes();

      // Peers learned in earlier sessions, so they aren't greeted again.
      try {
        if (window.litChat && window.litChat.capsList) {
          window.litChat.capsList().then(function(list) {
            for (var i = 0; i < list.length; i++) {
              var n = String(list[i].name || '').trim().toLowerCase();
              if (n && !peers[n]) peers[n] = String(list[i].version || '?');
            }
          }).catch(function() {});
        }
      } catch (e) { /* ignore */ }

      try {
        var host = document.querySelector('#chat-rooms');
        if (host && window.MutationObserver) {
          new MutationObserver(function() { sweepPanes(); }).observe(host, { childList: true });
        }
      } catch (e) { /* pane sweep is best-effort */ }

      // Diagnostics, and the probe used to verify server routing.
      window._litCaps = {
        peers:   function() { return JSON.parse(JSON.stringify(peers)); },
        wire:    function() { return JSON.parse(JSON.stringify(wireJid)); },
        stats:   function() { return JSON.parse(JSON.stringify(stats)); },
        armed:   function() {
          try {
            var conn = Candy.Core.getConnection();
            return !!conn && isLive(conn, hMsg) && isLive(conn, hPres);
          } catch (e) { return false; }
        },
        selfJid: function() {
          try { return Candy.Core.getUser().getEscapedJid(); } catch (e) { return null; }
        },
        probe:   function(to) { return sendCaps(to, 'hello'); }
      };
      return 'ok';
    })();
  `).then(r => { if (r !== 'ok' && r !== 'already-active') console.warn('[caps] inject:', r); })
    .catch(e => console.error('[caps] inject failed:', e.message));
}

// Once the chat UI is up, Candy is loaded and the ignore filter should be in
// place within moments. If it is not, every message from an ignored user would
// show, so retry for a while and then say so in page-errors.log.
async function ensureIgnoreInPage(gen) {
  let state = 'not run';
  for (let i = 0; i < 20; i++) {
    if (gen !== pageLoadGen || !win || win.isDestroyed()) return;
    state = await injectIgnore().catch(e => 'inject failed: ' + e.message);
    if (state === 'active') return;
    await new Promise(r => setTimeout(r, 500));
  }
  if (gen !== pageLoadGen) return;
  console.warn('[ignore] not active in the page:', state);
  appendErrorLog({ what: 'ignore list not active in the page; ignored users are not hidden', error: String(state) });
}

// LitChat's own ignore, replacing Candy's native one. Native ignore stores
// room-occupant JIDs (room@conference/Nick) in a per-session server privacy
// list and Candy never filters client-side, so it only held in the room where
// it was clicked. Here the list is keyed by nick (= Literotica account name),
// lives in the profile (ignore.js) and is enforced in the page at Candy's own
// before-show hook — every room, private messages, all sessions.
// The roster popup menu's Ignore/Unignore entries are re-pointed at this list,
// so the UI users already know keeps working.
// NOTE: injected template — keep it free of backslashes and regex literals.
function injectIgnore() {
  return win.webContents.executeJavaScript(`
    (function(initial) {
      if (window._litIgnoreActive) return 'active';
      // The bridge only exists on the chat host; the login pages never get one.
      if (!window.litChat) return 'no-bridge';
      // The list comes with the script, so it is in force from the first hook
      // on. A change made before install lands here too (pushIgnoreListToPage).
      window._litIgnorePending = initial;
      if (!window._litIgnoreWaiting) {
        // Candy and jQuery load a little after did-finish-load: wait for them,
        // so the hooks are in place before Candy shows its first message. An
        // install that throws is undone and tried again a little later.
        var tries = 0;
        window._litIgnoreWaiting = true;
        (function attempt() {
          if (typeof Candy !== 'undefined' && window.jQuery) {
            try {
              install();
              window._litIgnoreActive = true;
              window._litIgnoreError = null;
              window._litIgnoreWaiting = false;
              return;
            } catch (e) {
              try { window.jQuery(Candy).off('.litignore'); } catch (e2) {}
              window._litIgnore = undefined;
              window._litIgnoreError = String(e && e.message || e);
            }
          }
          if (++tries < 1200) setTimeout(attempt, window._litIgnoreError ? 1000 : 100);
          else window._litIgnoreWaiting = false;
        })();
      }
      if (window._litIgnoreActive) return 'active';
      return window._litIgnoreError ? 'error: ' + window._litIgnoreError : 'waiting';

      function install() {
        var jq = window.jQuery;
        var names = new Set();   // lowercased nicks

        function norm(s) { return String(s == null ? '' : s).trim().toLowerCase(); }
        function has(nick) { var n = norm(nick); return !!n && names.has(n); }
        function resourceOf(jid) { try { return Strophe.getResourceFromJid(jid) || ''; } catch (e) { return ''; } }

        var style = document.getElementById('lit-ignore-style') || document.createElement('style');
        style.id = 'lit-ignore-style';
        // Second rule: the site gives the roster name a fixed 110px and floats the
        // 19px icons right, so a third icon (ignore, next to a moderator/owner star
        // and the menu arrow) wraps onto the next line whenever the row is a little
        // narrower, e.g. once the roster has a scrollbar. Size the name to what is
        // left after three icons instead.
        // The history block injectDMHistory adds to a private tab is one <li>
        // holding a list of its own; its entries are hidden the same way.
        style.textContent = 'ul.message-pane > li.lit-ignored, .lit-dm-history li.lit-ignored { display: none !important; }' +
          ' #candy .roster-pane .user.status-ignored .label { width: calc(100% - 60px) !important; text-overflow: ellipsis; }';
        document.head.appendChild(style);

        // ── Enforcement: Candy's own hooks (a false return is honoured) ─────────
        // Suppressing here also skips unread counters and the site's notification
        // plugin, which both run after this hook.
        jq(Candy).on('candy:view.message.before-show.litignore', function(e, a) {
          if (a && has(a.name)) return false;
        });
        // An incoming private message from an ignored nick must not open/flash a tab.
        jq(Candy).on('candy:view.private-room.before-open.litignore', function(e, a) {
          if (a && has(a.roomName)) return false;
        });
        // Stamp the (uncropped) sender nick on every message rendered from now on,
        // so sweep() can match exactly instead of by the cropped display name.
        jq(Candy).on('candy:view.message.before-render.litignore', function(e, a) {
          if (a && typeof a.template === 'string' && a.template.indexOf('data-lit-nick') === -1) {
            a.template = a.template.replace('<li', '<li data-lit-nick="{{name}}"');
          }
        });

        // ── Already-rendered messages (room history that arrived before this
        // script, or messages from someone who is ignored only now) ─────────────
        function cropNick(n) {
          try { return Candy.Util.crop(n, Candy.View.getOptions().crop.message.nickname); } catch (e) { return n; }
        }
        function sweep() {
          var cropped = new Set();
          names.forEach(function(n) { cropped.add(norm(cropNick(n))); });
          document.querySelectorAll('ul.message-pane > li').forEach(function(li) {
            if (li.hasAttribute('data-lit-owned')) return;
            var hit, nick = li.getAttribute('data-lit-nick');
            if (nick !== null) {
              hit = has(nick);
            } else {
              var label = li.querySelector(':scope > div > a.label');
              hit = !!label && cropped.has(norm(label.textContent));
            }
            li.classList.toggle('lit-ignored', hit);
          });
          // DM history entries carry the sender's nick (see logSenderNick); the
          // user's own entries carry none and stay.
          document.querySelectorAll('.lit-dm-history li[data-lit-nick]').forEach(function(li) {
            li.classList.toggle('lit-ignored', has(li.getAttribute('data-lit-nick')));
          });
          // Lets the history block recount what it shows.
          try { document.dispatchEvent(new CustomEvent('lit-ignore-changed')); } catch (e) {}
        }

        // ── Roster: ignore icon for that nick in every room ─────────────────────
        function markRosterUser(el) {
          var ig = has(el.getAttribute('data-nick'));
          if (ig) el.classList.add('status-ignored');
          else if (el._litIgnored) el.classList.remove('status-ignored');
          el._litIgnored = ig;
        }
        function syncRoster() {
          document.querySelectorAll('.roster-pane .user[data-nick]').forEach(markRosterUser);
        }
        jq(Candy).on('candy:view.roster.after-update.litignore', function(e, a) {
          var el = a && a.element && a.element[0];
          if (el && el.getAttribute) markRosterUser(el);
        });

        // ── Roster popup menu: Ignore / Unignore drive LitChat's list ───────────
        function info(text) {
          try {
            var cur = Candy.View.getCurrent().roomJid;
            if (cur) Candy.View.Pane.Chat.infoMessage(cur, 'Ignore:', text);
          } catch (e) {}
        }
        function change(nick, add) {
          var p = add ? window.litChat.ignoreUser(nick) : window.litChat.unignoreUser(nick);
          Promise.resolve(p).then(function(changed) {
            if (!changed) return;
            info(add
              ? 'You are now ignoring ' + nick + ' in all rooms and private messages.'
              : 'You are no longer ignoring ' + nick + '.');
          }).catch(function() {});
        }
        jq(Candy).on('candy:view.roster.context-menu.litignore', function(e, a) {
          var ml = a && a.menulinks;
          if (!ml) return;
          function notMe(user, me) { return me.getNick() !== user.getNick(); }
          ml.ignore = jq.extend({ 'class': 'ignore', label: jq.i18n._('ignoreActionLabel') }, ml.ignore, {
            requiredPermission: function(user, me) { return notMe(user, me) && !has(user.getNick()); },
            callback: function(ev, roomJid, user) { change(user.getNick(), true); }
          });
          ml.unignore = jq.extend({ 'class': 'unignore', label: jq.i18n._('unignoreActionLabel') }, ml.unignore, {
            requiredPermission: function(user, me) { return notMe(user, me) && has(user.getNick()); },
            callback: function(ev, roomJid, user) { change(user.getNick(), false); }
          });
          if (ml['private'] && typeof ml['private'].requiredPermission === 'function') {
            var origPriv = ml['private'].requiredPermission;
            ml['private'].requiredPermission = function(user, me, elem) {
              return !has(user.getNick()) && origPriv(user, me, elem);
            };
          }
        });

        // ── Candy's native (room-scoped) privacy list ───────────────────────────
        // Read with real result/error callbacks — Candy's own calls have none.
        var PRIVACY = 'jabber:iq:privacy';
        function getNative(cb) {
          var c = Candy.Core.getConnection();
          if (!c || !c.connected) return cb(null);
          // Own watchdog: right after a (re)connect Strophe can report connected
          // while the BOSH session is still stalled; an IQ sent then gets neither
          // a reply nor Strophe's own timeout callback.
          var done = false;
          function finish(v) { if (done) return; done = true; clearTimeout(timer); cb(v); }
          var timer = setTimeout(function() { finish(null); }, 15000);
          try {
            c.sendIQ(
              $iq({ type: 'get' }).c('query', { xmlns: PRIVACY }).c('list', { name: 'ignore' }).tree(),
              function(res) {
                var vals = [];
                jq(res).find('item').each(function() {
                  var it = jq(this);
                  if (it.attr('action') === 'deny' && it.attr('type') === 'jid' && it.attr('value')) vals.push(it.attr('value'));
                });
                finish(vals);
              },
              function() { finish(null); }
            );
          } catch (e) { finish(null); }
        }
        // Existing native ignores carry over once (main keeps the "imported" flag).
        // Retried until the session is really up; it can take a minute to reconnect.
        function importNative(attempt) {
          attempt = attempt || 1;
          window._litIgnore.nativeImport = 'pending (attempt ' + attempt + ')';
          getNative(function(vals) {
            window._litIgnore.nativeImport = vals ? 'fetched ' + vals.length : 'fetch failed (attempt ' + attempt + ')';
            if (!vals) {
              if (attempt < 12) setTimeout(function() { importNative(attempt + 1); }, 20000);
              return;
            }
            var nicks = vals.map(resourceOf).filter(Boolean);
            window.litChat.importNativeIgnores(nicks);
          });
        }
        // Unignoring in LitChat must also drop native entries for that nick, or the
        // server would keep blocking them in the one room where they were ignored.
        // Built from a fresh, successful GET (never from Candy's in-memory copy,
        // which is empty early in a session) and with all nicks in one write.
        // Removals run one at a time: each reads the whole server list and writes it
        // back, so a second unignore whose read came before the first one's write
        // put the first nick back on the list.
        var nativeQueue = Promise.resolve();
        function removeNative(nicks) {
          nativeQueue = nativeQueue.then(function() {
            return new Promise(function(done) { removeNativeNow(nicks, done); });
          });
        }
        function removeNativeNow(nicks, done) {
          var gone = new Set(nicks.map(norm));
          getNative(function(vals) {
            if (!vals) return done();
            var keep = vals.filter(function(v) { return !gone.has(norm(resourceOf(v))); });
            if (keep.length === vals.length) return done();
            var iq = $iq({ type: 'set' }).c('query', { xmlns: PRIVACY }).c('list', { name: 'ignore' });
            if (keep.length) {
              keep.forEach(function(v, i) {
                iq.c('item', { type: 'jid', value: v, action: 'deny', order: String(i) }).c('message').up().up();
              });
            } else {
              iq.c('item', { action: 'allow', order: '0' }).up();
            }
            // Same watchdog as getNative: a stalled session may call neither callback,
            // which would hold up every later removal.
            var finished = false;
            var timer = setTimeout(finish, 15000);
            function finish() { if (finished) return; finished = true; clearTimeout(timer); done(); }
            try {
              Candy.Core.getConnection().sendIQ(iq.tree(), function() {
                try {
                  var mem = Candy.Core.getUser().getPrivacyList('ignore');
                  for (var i = mem.length - 1; i >= 0; i--) {
                    if (gone.has(norm(resourceOf(mem[i])))) mem.splice(i, 1);
                  }
                } catch (e) {}
                finish();
              }, function() {
                console.warn('[lit-ignore] could not update the native privacy list');
                finish();
              }, 10000);
            } catch (e) { finish(); }
          });
        }

        window._litIgnore = {
          has: has,
          set: function(list) {
            var next = new Set((list || []).map(norm).filter(Boolean));
            var removed = [];
            names.forEach(function(n) { if (!next.has(n)) removed.push(n); });
            names = next;
            sweep();
            syncRoster();
            if (removed.length) removeNative(removed);
          }
        };

        window._litIgnore.set(window._litIgnorePending);
        // Only the one-time carry-over of native ignores; never worth undoing the filter for.
        try { importNative(); } catch (e) {}
      }
    })(${JSON.stringify([...ignoreList.values()])});
  `);
}

// A private chat tab reads "@Nick"; add the room the PM came through, taken from
// the tab's data-roomjid ("nudist@conference…/Nick", room part already unescaped).
// The same nick PMing from two rooms gets two tabs, so this also tells them apart.
function injectPMRoomLabels() {
  win.webContents.executeJavaScript(`
    (function() {
      if (window._litPMRoomLabels) return;
      window._litPMRoomLabels = true;
      var css = document.createElement('style');
      css.textContent = '#chat-tabs .lit-pm-room{opacity:.65;font-size:.9em}';
      document.head.appendChild(css);

      function label(li) {
        if (li.dataset.roomtype !== 'chat') return false;
        var jid = li.dataset.roomjid || '';
        var at = jid.indexOf('@');
        var a = li.querySelector(':scope > a.label');
        if (at < 1 || !a || a.querySelector('.lit-pm-room')) return false;
        var span = document.createElement('span');
        span.className = 'lit-pm-room';
        span.textContent = ' (' + jid.slice(0, at) + ')';
        a.appendChild(span);
        a.title = a.textContent;   // full text when fitTabs crops the tab
        return true;
      }
      function scan() {
        var changed = false;
        document.querySelectorAll('#chat-tabs > li[data-roomtype="chat"]').forEach(function(li) {
          if (label(li)) changed = true;
        });
        // Candy sized the tabs for the shorter label; re-fit for the longer one.
        if (changed) try { Candy.View.Pane.Chat.fitTabs(); } catch (e) {}
      }
      (function arm() {
        var tabs = document.getElementById('chat-tabs');
        if (!tabs) { setTimeout(arm, 1000); return; }
        scan();
        new MutationObserver(scan).observe(tabs, { childList: true, subtree: true });
      })();
    })();
  `).catch(() => {});
}

function injectDMHistory() {
  win.webContents.executeJavaScript(`
    (function() {
      if (window._litDMHistoryActive) return;
      window._litDMHistoryActive = true;

      function escHtml(s) {
        // Quotes must be escaped too: this output is spliced into attribute values
        // (href="…", data-pu="…"), and a partner-controlled URL containing a quote
        // would otherwise break out of the attribute and inject event handlers.
        return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
                        .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
      }
      // Logs written before 2026-05-27 (commit 251b985) stored bodies with XML
      // entities intact; logger.js has unescaped at write time since. This
      // display-time pass is kept for those older lines. Cost: a message in
      // which someone literally typed "&amp;" shows as "&" — accepted.
      function unescXml(s) {
        return s.replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&amp;/g,'&');
      }
      function fmtTs(iso) {
        var d = new Date(iso);
        return d.toLocaleDateString([], {month:'short',day:'numeric'}) + ' ' +
               d.toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'});
      }

      ${logSenderNick.toString()}
      function isIgnoredNick(nick) {
        try { return !!nick && !!(window._litIgnore && window._litIgnore.has(nick)); } catch (e) { return false; }
      }
      function historyLabel(n) {
        return '▸ ' + n + ' previous message' + (n !== 1 ? 's' : '');
      }
      // Entries from someone on the ignore list are hidden, like their live
      // messages; the ignore script's sweep() keeps that up to date when the
      // list changes, and this recounts each block afterwards. A block with
      // nothing left to show is hidden as a whole.
      function refreshHistoryCounts() {
        document.querySelectorAll('.lit-dm-history').forEach(function(block) {
          var shown = block.querySelectorAll('details > ul > li:not(.lit-ignored)').length;
          var label = block.querySelector('.lit-dm-count');
          if (label) label.textContent = historyLabel(shown);
          block.style.display = shown ? '' : 'none';
        });
      }
      document.addEventListener('lit-ignore-changed', refreshHistoryCounts);

      // autoload: whether direct images from other hosts may load by themselves
      // in this chat (see mayAutoload in injectImageSharing).
      function buildHistory(messages, myNick, autoload, peer) {
        var shown = 0;
        var items = messages.map(function(m) {
          function nickOf(jid) { var s=jid.indexOf('/'); return s!==-1?jid.slice(s+1):jid.split('@')[0]; }
          var sender = m.direction === 'sent'
            ? (myNick || 'me')
            : nickOf(m.from || '');
          var body = escHtml(unescXml(m.body || ''));
          // Render photo messages inline
          var IMG_S = 'max-width:280px;max-height:280px;object-fit:contain;border-radius:6px;display:block;margin:4px 0;cursor:pointer';
          // Photo formats are recognised by the shared parser (media-parse.js),
          // the same one the live-message enhancer uses.
          var photo = window._litParsePhoto ? window._litParsePhoto(m.body || '') : null;
          // Format A: linked native — "📷 https://picpub.art/hash.ext"
          if (photo && photo.kind === 'native' && photo.whole) {
            var nurl = escHtml(photo.url);
            body = '<a href="' + nurl + '" target="_blank" style="display:inline-block">' +
                   '<img src="' + nurl + '" loading="lazy" decoding="async" style="' + IMG_S + '" title="Click to view image"></a>';
          } else if (m._photoExpired) {
            var THUMB_S = 'max-width:96px;max-height:96px;object-fit:contain;border-radius:4px;' +
              'opacity:0.55;display:block;margin:4px 0;cursor:default';
            var isExpiredVideo = /\\.(?:mp4|webm|mov|mkv|avi)#?/i.test(m.body || '');
            body = m._thumbSrc
              ? '<img src="' + m._thumbSrc + '" style="' + THUMB_S + '" title="Expired photo">'
              : '<span style="color:#444;font-style:italic">' + (isExpiredVideo ? '📹 (video expired)' : '📷 (photo expired)') + '</span>';
          } else {
            // Format B: uploaded — "📷 View photo: https://picpub.art/v/TOKEN#HASH"
            if (photo && photo.kind === 'album') {
              var pToken = escHtml(photo.token), pHash = escHtml(photo.hash);
              var pFull = escHtml(photo.fullUrl);
              var pLitpic = escHtml(photo.litpicSrc);
              if (photo.isVideo) {
                // <img> can't decode video — render a real player instead of a broken thumbnail.
                // preload="none": up to 100 of these render at once; fetching even
                // metadata for each is a burst of range requests through the proxy.
                body = '<video src="' + pLitpic + '" controls preload="none" ' +
                       'data-lp-token="' + pToken + '" data-lp-hash="' + pHash + '" ' +
                       'oncontextmenu="window.litChat&&window.litChat.photoContextMenu(this.dataset.lpToken,this.dataset.lpHash);return false;" ' +
                       'style="' + IMG_S + '"></video>';
              } else {
                body = '<a href="' + pFull + '" target="_blank" ' +
                       'data-pt="' + pToken + '" data-ph="' + pHash + '" data-pu="' + pFull + '" ' +
                       'onclick="var t=this.dataset.pt,h=this.dataset.ph,u=this.dataset.pu;if(window._litOpenAlbum){window._litOpenAlbum(t,h,u);return false;}" ' +
                       'style="display:inline-block">' +
                       '<img src="' + pLitpic + '" loading="lazy" decoding="async" ' +
                       'data-lp-token="' + pToken + '" data-lp-hash="' + pHash + '" ' +
                       'oncontextmenu="window.litChat&&window.litChat.photoContextMenu(this.dataset.lpToken,this.dataset.lpHash);return false;" ' +
                       'style="' + IMG_S + '" title="Click to open album"></a>';
              }
            } else {
              // linkify
              body = body.replace(/(https?:\\/\\/[^\\s<>"']+)/g,
                '<a href="$1" target="_blank" style="color:#818cf8;text-decoration:underline">$1</a>');
              // Format C: direct image URL (or a native PicPub link with other text
              // around it) — show it inline under the message text. The text link is
              // hidden once the image loads; if it fails, the image is dropped and the
              // link stays (see populatePaneInner).
              if (photo && (photo.kind === 'image' || photo.kind === 'native')) {
                var curl = escHtml(photo.url);
                if (autoload || /^https:\\/\\/picpub\\.art\\//i.test(photo.url)) {
                  body += inlineImgHtml(curl);
                } else {
                  var chost = photo.url;
                  try { chost = new URL(photo.url).hostname; } catch (e) {}
                  body += '<span class="lit-deferred" role="button" tabindex="0" data-lit-defer-url="' + curl + '" ' +
                          'data-lit-defer-peer="' + escHtml(peer) + '" ' +
                          'title="Not loaded automatically: loading it tells ' + escHtml(chost) + ' your IP address." ' +
                          'style="display:block;width:fit-content;margin:4px 0;padding:3px 9px;border-radius:5px;' +
                          'background:rgba(124,92,191,0.16);color:#a99be0;font-size:12px;cursor:pointer;user-select:none">' +
                          '\\u{1F5BC} Load image from ' + escHtml(chost) + '</span>';
                }
              }
            }
          }
          var senderKey = logSenderNick(m);
          var hidden = isIgnoredNick(senderKey);
          if (!hidden) shown++;
          return '<li style="padding:3px 8px;border-bottom:1px solid rgba(255,255,255,0.04);list-style:none"' +
            (senderKey ? ' data-lit-nick="' + escHtml(senderKey) + '"' : '') +
            (hidden ? ' class="lit-ignored"' : '') + '>' +
            '<small style="color:#4a4870;margin-right:6px">' + escHtml(fmtTs(m.ts)) + '</small>' +
            '<span style="color:#818cf8;font-weight:600;margin-right:6px">' + escHtml(sender) + '</span>' +
            '<span style="color:#cccaee">' + body + '</span>' +
            '</li>';
        });
        // data-lit-owned: this <li> is app-injected, not a Candy message. The
        // live-message enhancer (injectImageSharing) skips anything carrying it —
        // without that it treated the whole history as ONE message, appended the
        // oldest photo's thumbnail at the bottom and hid every in-place image.
        return '<li style="list-style:none;padding:0;margin:0' + (shown ? '' : ';display:none') + '" class="lit-dm-history" data-lit-owned="history">' +
          '<details open>' +
          '<summary style="cursor:pointer;padding:6px 8px;color:#4a4870;font-size:11px;' +
            'background:rgba(0,0,0,0.25);letter-spacing:0.05em;user-select:none">' +
            '<span class="lit-dm-count">' + historyLabel(shown) + '</span>' +
          '</summary>' +
          '<ul style="margin:0;padding:0;background:rgba(0,0,0,0.15)">' +
            items.join('') +
          '</ul>' +
          '</details>' +
          '</li>';
      }

      function inlineImgHtml(curl) {
        return '<a href="' + curl + '" target="_blank" style="display:block;width:fit-content">' +
               '<img src="' + curl + '" loading="lazy" decoding="async" data-lit-inline-url="1" ' +
               'style="max-width:280px;max-height:280px;object-fit:contain;border-radius:6px;display:block;margin:4px 0;cursor:pointer" ' +
               'title="Click to view image"></a>';
      }
      // Inline direct-image URLs: once the image is showing, hide the raw URL
      // link in that same message; a dead image degrades back to just the link.
      function wireInlineImg(img) {
        var wrap = img.closest('a'), li = img.closest('li'), src = img.getAttribute('src');
        img.addEventListener('load', function() {
          li.querySelectorAll('a').forEach(function(a) {
            if (a === wrap || a.querySelector('img,video')) return;
            if ((a.getAttribute('href') || '').indexOf(src) === 0) a.style.display = 'none';
          });
        }, { once: true });
        img.addEventListener('error', function() { wrap.remove(); }, { once: true });
      }

      async function populatePane(pane) {
        if (pane._litHistoryDone || pane._litHistoryPending) return;

        var jid = pane.dataset.roomjid || '';
        // DMs from group chat rooms use the format room@server/Nick
        // Plain DMs use user@server — both are DMs (not a conference room tab)
        var slash = jid.indexOf('/');
        var username = slash !== -1 ? jid.slice(slash + 1) : jid.split('@')[0];
        // A conference room tab has NO resource (no '/'), AND no '@' local-part nick
        // Skip if it looks like a bare room JID (has @conference. but no resource)
        if (slash === -1 && jid.indexOf('@conference.') !== -1) return;
        if (!username) return;

        // _litHistoryDone is only set once history is actually in the DOM (or
        // there is none); an earlier version set it up front, so a pane whose
        // message list wasn't built yet silently never got its history.
        if (!pane._litOpenedAt) pane._litOpenedAt = Date.now();
        pane._litHistoryPending = true;
        try {
          await populatePaneInner(pane, username);
        } finally {
          pane._litHistoryPending = false;
        }
      }

      async function populatePaneInner(pane, username) {
        var messages = await window.litChat.dmHistory(username).catch(function() { return []; });
        if (!messages.length) { pane._litHistoryDone = true; return; }

        // My own nick — the sender of 'sent' messages
        function nickOf(jid) {
          var s = jid.indexOf('/');
          if (s !== -1) return jid.slice(s + 1);
          return jid.split('@')[0];
        }
        // Our own nick, for 'sent' messages. The logged stanzas can't tell us:
        // Candy sends messages without a from=, so this always fell back to "me".
        var myNick = null;
        try { myNick = Candy.Core.getUser().getNick(); } catch (e) {}

        var msgPane = pane.querySelector('ul.message-pane, ul[class*="message"]');
        // Candy may not have finished building the pane — retry for a few seconds
        for (var tries = 0; !msgPane && tries < 10; tries++) {
          await new Promise(function(r) { setTimeout(r, 300); });
          msgPane = pane.querySelector('ul.message-pane, ul[class*="message"]');
        }
        if (!msgPane) return;

        // The message that opened this pane is shown live below, and by the time
        // history is fetched it is usually in the log as well: leave out recent
        // entries whose text the pane already shows.
        var liveText = Array.from(msgPane.children)
          .filter(function(li) { return !li.classList.contains('lit-dm-history'); })
          .map(function(li) { return li.textContent; }).join('\\n');
        messages = messages.filter(function(m) {
          if (!(Date.parse(m.ts) >= pane._litOpenedAt - 60000)) return true;
          var body = unescXml(m.body || '').trim();
          return !body || liveText.indexOf(body) === -1;
        });
        if (!messages.length) { pane._litHistoryDone = true; return; }

        // Asked after dmHistory, which has just noted whether the user wrote in it.
        var peer = username.trim().toLowerCase();
        var autoload = window.litChat.mayAutoload
          ? await window.litChat.mayAutoload(peer).catch(function() { return false; }) : false;
        var html = buildHistory(messages, myNick, autoload, peer);
        msgPane.insertAdjacentHTML('afterbegin', html);
        pane._litHistoryDone = true;
        // A proxied thumbnail that fails to load (album expired since the last
        // check, PicPub down) becomes a placeholder instead of a broken image.
        msgPane.querySelectorAll('.lit-dm-history img[data-lp-token]').forEach(function(img) {
          img.addEventListener('error', function() {
            var wrap = img.closest('a') || img;
            var ph = document.createElement('span');
            ph.style.cssText = 'color:#444;font-style:italic';
            ph.textContent = '\u{1F4F7} (photo unavailable)';
            wrap.replaceWith(ph);
          }, { once: true });
        });
        msgPane.querySelectorAll('.lit-dm-history img[data-lit-inline-url]').forEach(wireInlineImg);
        // Held-back images load on a click, or when the main process allows it
        // (window._litAutoloadAllowed in injectImageSharing).
        msgPane.querySelectorAll('.lit-dm-history .lit-deferred[data-lit-defer-url]').forEach(function(ph) {
          ph._litLoad = function() {
            if (!ph.isConnected) return;
            var tmp = document.createElement('div');
            tmp.innerHTML = inlineImgHtml(escHtml(ph.dataset.litDeferUrl));
            var a = tmp.firstChild;
            ph.replaceWith(a);
            wireInlineImg(a.querySelector('img'));
          };
          ph.addEventListener('click', function(e) { e.preventDefault(); e.stopPropagation(); ph._litLoad(); });
          ph.addEventListener('keydown', function(e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); ph._litLoad(); } });
        });
        // Scroll the containing pane to the bottom so live messages are visible
        var scroller = msgPane.closest('.message-pane-wrapper') || msgPane.parentElement;
        if (scroller) scroller.scrollTop = scroller.scrollHeight;
      }

      // Populate any already-open DM panes (e.g. DMs from a previous session reopened)
      document.querySelectorAll('.room-pane[data-roomjid]').forEach(populatePane);

      // Watch for new DM panes
      var roomsEl = document.getElementById('chat-rooms');
      if (roomsEl) {
        new MutationObserver(function(muts) {
          muts.forEach(function(mut) {
            mut.addedNodes.forEach(function(n) {
              if (n.nodeType === 1 && n.dataset && n.dataset.roomjid) populatePane(n);
            });
          });
        }).observe(roomsEl, { childList: true });
      }
    })();
  `).catch(() => {});
}

const FONT_SIZES = [
  { px: 13, label: 'Small' },
  { px: 15, label: 'Medium' },
  { px: 17, label: 'Large' },
  { px: 19, label: 'X-Large' },
];

function fontSizeCSS(px) {
  return `#candy .message-pane,#candy .message-pane li,#candy .message-pane li span,#candy .message-pane li div{font-size:${px}px!important}`;
}

// Width of the sender-name column to the left of each chat message. Candy hard-codes
// 110px, which clips longer Literotica usernames. The label floats inside the row's
// left padding (padding = width + 20px gutter, label pulled back by the same amount).
const NAME_WIDTHS = [
  { px: 110, label: 'Normal' },
  { px: 150, label: 'Wide' },
  { px: 200, label: 'Extra Wide' },
  { px: 260, label: 'Widest' },
];
const DEFAULT_NAME_WIDTH = 150;

// Watched users in the room roster: tinted row, accent bar and bold name in the
// accent colour. The bar is an inset shadow, not a border, so the row keeps its
// width and the icons on the right don't wrap.
function watchedRosterCSS() {
  const [fg, bar, bg] = isLightTheme()
    ? ['#8a5200', '#d08a00', 'rgba(208,138,0,0.13)']
    : ['#ffc547', '#ffc547', 'rgba(255,197,71,0.11)'];
  return `#candy .roster-pane .user.lit-watched{background-color:${bg}!important;box-shadow:inset 3px 0 0 ${bar}}` +
         `#candy .roster-pane .user.lit-watched:hover{background-color:${bg.replace(/[\d.]+\)$/, '0.24)')}!important}` +
         `#candy .roster-pane .user.lit-watched .label{color:${fg}!important;font-weight:600}`;
}

function nameColCSS(px) {
  const pad = px + 20;
  return `#candy .message-pane .label{width:${px}px!important;margin-left:-${pad}px!important}` +
         `#candy .message-pane li>div{padding-left:${pad}px!important}`;
}

// The app menu's hidden Reload and Zoom shortcuts reach every window: on Windows
// and Linux each child window without a menu of its own gets the app menu, and on
// macOS the menu is shared. They act on the focused window (Electron passes it to
// click); only the chat window reloads via disconnectAndReload and keeps its zoom
// in settings. Before, Ctrl+R in a Stories or link window dropped the chat session.
function isChatWindow(focused) {
  return !focused || focused === win;
}
function reloadFocused(_item, focused) {
  if (isChatWindow(focused)) disconnectAndReload();
  else if (!focused.isDestroyed()) focused.webContents.reload();
}
function zoomFocused(delta) {
  return (_item, focused) => {
    if (isChatWindow(focused)) { adjustZoom(delta); return; }
    if (focused.isDestroyed()) return;
    const wc = focused.webContents;
    wc.setZoomLevel(delta === 0 ? 0 : wc.getZoomLevel() + delta);
  };
}

function adjustZoom(delta) {
  const level = delta === 0 ? 0 : win.webContents.getZoomLevel() + delta;
  win.webContents.setZoomLevel(level);
  settings.zoomLevel = win.webContents.getZoomLevel();
  saveSettings();
}

function removeLogoBg() {
  win.webContents.executeJavaScript(`
    (function() {
      var img = document.querySelector('#headerLogoWrap img');
      if (!img) return;
      function process() {
        try {
          if (!img.dataset.litOrigSrc) img.dataset.litOrigSrc = img.src;
          var c = document.createElement('canvas');
          c.width = img.naturalWidth; c.height = img.naturalHeight;
          if (!c.width || !c.height) { setTimeout(process, 200); return; }
          var ctx = c.getContext('2d');
          ctx.drawImage(img, 0, 0);
          var id = ctx.getImageData(0, 0, c.width, c.height);
          var d = id.data;
          for (var i = 0; i < d.length; i += 4) {
            if (d[i] > 200 && d[i+1] > 200 && d[i+2] > 200) d[i+3] = 0;
          }
          ctx.putImageData(id, 0, 0);
          img.src = c.toDataURL('image/png');
          img.style.filter = '';
        } catch(e) {
          img.style.filter = 'invert(1)';
        }
      }
      if (img.complete && img.naturalWidth) process();
      else img.addEventListener('load', process, { once: true });
    })();
  `).catch(() => {});
}

// Each emoji: [glyph, search keywords]. Serialised once here: it is about 2,000
// entries, and rebuilding and stringifying it on every page load was wasted work.
const EMOJI_CATS = [
  { icon: '😊', title: 'Faces', emoji: [
    ['😀','grin happy smile face'],['😃','happy smile open mouth'],['😄','grin squint happy'],
    ['😁','grin teeth happy'],['😆','laugh squint happy'],['😅','sweat smile nervous'],
    ['🤣','rofl rolling floor laughing'],['😂','joy tears laughing cry'],
    ['🙂','smile slight'],['🙃','upside down smile'],['🙂‍↕️','nodding yes'],['🙂‍↔️','shaking no'],
    ['😉','wink'],['😊','smile blush'],['😇','angel halo innocent'],
    ['😍','heart eyes love adore'],['🤩','star eyes wow amazing starstruck'],
    ['😘','kiss blow love'],['🥰','love hearts smiling'],['😋','yummy delicious tongue'],
    ['😗','kissing'],['😙','kissing smiling eyes'],['😚','kissing closed eyes'],
    ['🥹','holding back tears moved grateful'],['🥲','smiling tear bittersweet'],
    ['🥸','disguised incognito glasses'],
    ['😛','tongue out'],['😜','winking tongue'],['🤪','crazy zany silly'],['😝','tongue squint'],
    ['🤑','money mouth rich'],['🤗','hug hugging arms'],['🤭','hand mouth giggle oops'],
    ['🫣','peeking eye peek shy'],['🫢','gasp hand over mouth shocked'],
    ['🫡','saluting face respect'],['🫠','melting dissolve'],
    ['🫥','dotted line face invisible hidden'],['🫤','diagonal mouth meh unsure'],
    ['🤫','shush quiet secret'],['🤔','thinking hmm ponder'],
    ['🤐','zipper mouth silent zip'],['🤨','raised eyebrow suspicious'],
    ['😐','neutral blank'],['😑','expressionless'],['😶','no mouth silent'],
    ['😏','smirk sly'],['😒','unamused unhappy'],['🙄','eye roll annoyed'],
    ['😬','grimace nervous'],['🤥','lying pinocchio'],['😌','relieved content'],
    ['😔','pensive sad'],['😪','sleepy tired'],['🤤','drool hungry'],['😴','sleep zzz tired'],
    ['😷','mask sick face'],['🤒','sick fever ill'],['🤕','injured bandage hurt'],
    ['🤢','nausea sick gross'],['🤮','vomit puke sick'],['🤧','sneeze sick cold'],
    ['🥵','hot sweating overheated'],['🥶','cold freezing ice'],['🥴','woozy drunk dizzy'],
    ['😵','dizzy faint'],['😵‍💫','dizzy spiral eyes'],['😮‍💨','exhale sigh breathe relief'],
    ['😶‍🌫️','face in clouds spaced out'],['🫩','bags under eyes tired exhausted'],
    ['🤯','exploding head mind blown'],['🤠','cowboy hat western'],
    ['🥳','party celebration festive'],['😎','cool sunglasses'],['🤓','nerd glasses smart'],
    ['🧐','monocle fancy detective'],['😕','confused unsure'],['😟','worried anxious'],
    ['🙁','slight frown sad'],['☹️','frown sad unhappy'],['😮','open mouth surprised'],
    ['😯','hushed surprised'],['😲','astonished shocked'],['😳','flushed embarrassed red'],
    ['🥺','pleading begging puppy eyes'],['😦','frowning open mouth'],['😧','anguished pain'],
    ['😨','fearful scared afraid'],['😰','anxious sweat cold fear'],['😥','sad relieved'],
    ['😢','cry tear sad'],['😭','sob crying loudly'],['😱','scream fear horror'],
    ['😖','confounded frustrated'],['😣','persevere struggle pain'],['😞','disappointed sad'],
    ['😓','sweat downcast'],['😩','weary tired exhausted'],['😫','tired drained'],
    ['🥱','yawn tired bored'],['😤','steam nose triumph frustrated'],
    ['😡','angry pouting rage mad'],['😠','angry mad'],['🤬','swear cursing angry'],
    ['😈','devil evil smiling demon horns mischief imp satan'],
    ['👿','devil angry imp evil horns demon goblin satan'],
    ['💀','skull death dead'],['☠️','skull crossbones death poison danger'],
    ['💩','poop shit'],['🤡','clown'],['👹','ogre oni japanese monster'],['👺','goblin oni demon red'],
    ['👻','ghost boo spooky'],['👽','alien ufo extraterrestrial'],
    ['👾','alien monster game space invader'],['🤖','robot'],
    ['🫨','shaking face vibrate tremble'],
    ['😺','cat grinning'],['😸','cat grin smile'],['😹','cat joy tears laugh'],
    ['😻','cat heart eyes love'],['😼','cat smirk wry'],['😽','cat kiss'],
    ['🙀','cat weary shocked'],['😿','cat cry sad'],['😾','cat pouting angry'],
    ['🫪','distorted face anxiety panic shocked surprised'],
    ['🫯','fight cloud argument brawl disagreement ruckus'],
  ]},
  { icon: '👋', title: 'Gestures', emoji: [
    ['👋','wave hello goodbye'],['🤚','raised back hand stop'],
    ['🖐️','hand five fingers spread'],['✋','raised hand stop high five'],
    ['🖖','vulcan spock live long prosper'],['👌','ok okay perfect'],
    ['🤌','pinched fingers italian chef kiss'],['🤏','pinching hand small'],
    ['✌️','peace victory two fingers'],['🤞','crossed fingers luck hope'],
    ['🤟','love you hand rock'],['🤘','horns rock metal sign'],
    ['🤙','call me shaka hang loose'],['👈','point left'],['👉','point right'],
    ['👆','point up'],['🖕','middle finger rude'],['👇','point down'],
    ['☝️','index point up one'],['👍','thumbs up good yes like approve'],
    ['👎','thumbs down bad no dislike'],['✊','fist bump raise power'],
    ['👊','oncoming fist punch'],['🤛','left fist bump'],['🤜','right fist bump'],
    ['👏','clap applause bravo'],['🙌','raising hands celebrate hooray'],
    ['👐','open hands'],['🤲','palms up together'],['🤝','handshake deal'],
    ['🙏','pray thank you please namaste'],['✍️','write pen sign'],
    ['💅','nail polish fancy manicure'],['💪','flex muscle strong arm'],['🦾','mechanical arm prosthetic'],
    ['👀','eyes look watching see'],['👁️','eye see'],['👄','lips mouth'],['💋','kiss lips'],
    ['🫦','biting lip'],['🫶','heart hands love'],['🫰','finger snap'],
    ['🫸','push right hand'],['🫷','push left hand'],
  ]},
  { icon: '👤', title: 'People', emoji: [
    ['🤦','facepalm disbelief exasperation ugh'],['🤦‍♀️','woman facepalm'],['🤦‍♂️','man facepalm'],
    ['🤷','shrug idk dunno whatever'],['🤷‍♀️','woman shrug'],['🤷‍♂️','man shrug'],
    ['💁','info tipping hand sassy gossip'],['💁‍♀️','woman tipping hand sassy'],['💁‍♂️','man tipping hand'],
    ['🙅','no gesture forbidden stop'],['🙅‍♀️','woman no gesture'],['🙅‍♂️','man no gesture'],
    ['🙆','ok gesture yes'],['🙆‍♀️','woman ok gesture'],['🙆‍♂️','man ok gesture'],
    ['🙋','raise hand question volunteer'],['🙋‍♀️','woman raise hand'],['🙋‍♂️','man raise hand'],
    ['🙇','bow apology respect'],['🙇‍♀️','woman bowing'],['🙇‍♂️','man bowing'],
    ['🙎','pout disappointed frown'],['🙍','frown annoyed disgruntled'],
    ['💆','massage relaxed spa headache'],['💇','haircut barber salon'],
    ['🤳','selfie phone camera'],['🕴️','suit levitate business person'],
    ['👶','baby infant newborn'],['🧒','child kid young'],
    ['👦','boy child son'],['👧','girl child daughter'],
    ['🧑','person adult'],['👩','woman adult lady'],['👨','man adult'],
    ['🧓','older person elderly grandparent'],['👴','old man elderly grandpa'],['👵','old woman elderly grandma'],
    ['🧠','brain smart intelligent mind'],['🫀','anatomical heart organ cardiology'],
    ['🫁','lungs breath breathe'],['🦷','tooth teeth dentist'],
    ['🦻','ear hear accessibility'],['👂','ear hear listen'],['👃','nose smell sniff'],
    ['🦵','leg kick knee'],['🦶','foot feet'],['👅','tongue lick taste'],
    ['🫆','fingerprint detective clue identity'],['👣','footprints barefoot tracks'],
    ['🫂','hug embrace comfort friendship'],['💏','kiss couple romance love'],
    ['🧑‍🤝‍🧑','people holding hands friends couple'],
    ['👤','person shadow silhouette user'],['👥','people group users'],['🗣️','speak talk voice'],
    ['🧙','mage wizard witch magic fantasy'],['🧚','fairy fairytale fantasy myth'],
    ['🧛','vampire blood dracula halloween'],['🧜','mermaid merman creature fairytale'],
    ['🧝','elf fantasy enchantment'],['🧞','genie djinn jinn fantasy'],
    ['🧟','zombie dead apocalypse halloween horror'],['🧌','troll monster fantasy'],['🥷','ninja assassin fighter'],
    ['🛌','sleep bed rest goodnight'],['🤱','breastfeed baby nursing'],
    ['🕵️','detective spy investigate mystery'],['👷','construction worker hardhat build'],
    ['💂','guard soldier royal'],['🤴','prince royal crown fairytale'],['👸','princess royal crown fairytale'],
    ['🦲','bald hairless'],['🦱','curly hair afro'],['🦰','red hair ginger redhead'],['🦳','white hair gray old'],
  ]},
  { icon: '❤️', title: 'Hearts', emoji: [
    ['❤️','red heart love'],['🧡','orange heart'],['💛','yellow heart'],
    ['💚','green heart'],['💙','blue heart'],['💜','purple heart'],
    ['🩷','pink heart'],['🩵','light blue heart'],['🩶','grey gray heart'],
    ['🖤','black heart dark evil'],['🤍','white heart pure'],['🤎','brown heart'],
    ['💔','broken heart sad'],['❣️','heart exclamation'],['💕','two hearts'],
    ['💞','revolving hearts'],['💓','beating heart'],['💗','growing heart'],
    ['💖','sparkling heart'],['💘','heart arrow cupid love'],
    ['💝','heart ribbon gift'],['💟','heart decoration'],
    ['❤️‍🔥','heart fire passion desire'],['❤️‍🩹','mending heart heal repair'],
    ['😍','heart eyes love adore'],['🥰','love hearts smiling'],['😘','kiss blow love'],
    ['💑','couple love'],['👫','couple man woman'],['💌','love letter mail'],
    ['💍','ring engagement wedding'],['💒','wedding chapel'],['🌹','rose flower love'],
    ['🥀','wilted rose flower dead dying'],['🌷','tulip flower'],['💐','bouquet flowers'],
    ['🎀','ribbon bow pink'],['🎁','gift present'],
  ]},
  { icon: '🐶', title: 'Animals', emoji: [
    ['🐶','dog puppy'],['🐱','cat kitten'],['🐭','mouse'],['🐹','hamster'],
    ['🐰','rabbit bunny'],['🦊','fox'],['🐻','bear'],['🐼','panda'],
    ['🐨','koala'],['🐯','tiger'],['🦁','lion'],['🐮','cow moo'],
    ['🐷','pig oink'],['🐸','frog'],['🐵','monkey'],['🙈','see no evil monkey'],
    ['🙉','hear no evil monkey'],['🙊','speak no evil monkey'],
    ['🐔','chicken hen'],['🐧','penguin'],['🐦','bird'],['🦆','duck'],
    ['🦅','eagle'],['🦉','owl'],['🦇','bat'],['🐺','wolf'],
    ['🐴','horse'],['🦄','unicorn magic'],['🐝','bee honey'],['🦋','butterfly'],
    ['🐌','snail slow'],['🐞','ladybug beetle'],['🐜','ant'],['🐢','turtle slow'],
    ['🐍','snake'],['🦎','lizard'],['🐙','octopus'],['🦑','squid'],
    ['🦀','crab'],['🐡','blowfish'],['🐠','tropical fish'],['🐟','fish'],
    ['🐬','dolphin'],['🐳','whale'],['🦈','shark'],['🦭','seal'],
    ['🦓','zebra'],['🐘','elephant'],['🦏','rhinoceros rhino'],['🐪','camel'],
    ['🦒','giraffe'],['🦬','bison buffalo'],['🐎','horse racing'],
    ['🐑','sheep ewe'],['🐐','goat'],['🦌','deer'],
    ['🐕','dog'],['🐩','poodle dog'],['🐈','cat'],
    ['🦚','peacock'],['🦜','parrot'],['🕊️','dove peace bird'],
    ['🐇','rabbit bunny'],['🦝','raccoon'],['🦦','otter'],
    ['🐁','mouse rat'],['🐿️','chipmunk squirrel'],['🦔','hedgehog'],['🐾','paw print animal'],
    ['🦋','butterfly'],['🐛','caterpillar bug'],['🦗','cricket bug'],['🦟','mosquito bug'],
    ['🪿','goose bird'],['🦤','dodo bird extinct'],['🪶','feather bird light'],
    ['🫏','donkey mule'],['🫎','moose elk deer'],['🪽','wing bird fly'],
    ['🪼','jellyfish ocean sea'],['🐦‍⬛','black bird crow raven'],
    ['🐻‍❄️','polar bear arctic'],['🐒','monkey'],['🐽','pig nose snout'],
    ['🐤','baby chick yellow'],['🐣','hatching chick egg'],['🐥','chick bird front'],
    ['🐗','boar wild pig'],['🐅','tiger big cat'],['🐆','leopard big cat spots'],
    ['🦍','gorilla ape'],['🦧','orangutan ape primate'],['🦣','mammoth prehistoric elephant'],
    ['🦛','hippopotamus hippo'],['🐫','two hump camel bactrian'],['🦘','kangaroo marsupial'],
    ['🐃','water buffalo'],['🐂','ox bull'],['🐄','cow dairy'],['🐖','pig sow'],
    ['🐏','ram sheep male'],['🦙','llama alpaca'],
    ['🦮','guide dog service'],['🐕‍🦺','service dog'],['🐈‍⬛','black cat'],
    ['🐓','rooster cock'],['🦃','turkey thanksgiving'],['🦢','swan elegant'],['🦩','flamingo pink'],
    ['🦨','skunk smell stinky'],['🦡','badger honey'],['🦫','beaver dam'],['🦥','sloth slow lazy'],
    ['🐀','rat rodent'],
    ['🪱','worm earthworm'],['🪰','fly insect'],['🪲','beetle bug'],['🪳','cockroach roach'],
    ['🕷️','spider arachnid'],['🕸️','spider web cobweb'],['🦂','scorpion arachnid'],
    ['🦖','t-rex tyrannosaurus dinosaur'],['🦕','sauropod brontosaurus dinosaur'],
    ['🦐','shrimp prawn'],['🦞','lobster seafood'],['🐊','crocodile alligator reptile'],
    ['🐉','dragon mythical'],['🐲','dragon face'],['🐦‍🔥','phoenix firebird mythical'],
    ['🫍','orca killer whale marine ocean'],
  ]},
  { icon: '🌺', title: 'Nature', emoji: [
    ['💐','bouquet flowers'],['🌸','cherry blossom flower pink'],['💮','white flower'],
    ['🌹','rose flower red'],['🥀','wilted rose flower dead dying'],['🌺','hibiscus flower'],
    ['🌻','sunflower yellow'],['🌼','blossom flower yellow'],['🌷','tulip flower pink'],
    ['🌱','seedling plant sprout grow'],['🌿','herb leaf plant green'],['☘️','shamrock clover ireland'],
    ['🍀','four leaf clover luck'],['🍃','leaves wind'],['🍂','fallen leaf autumn'],
    ['🍁','maple leaf autumn canada red'],['🌾','sheaf grain wheat'],['🌵','cactus desert'],
    ['🎄','christmas tree holiday'],['🌲','evergreen tree pine'],['🌳','deciduous tree'],
    ['🌴','palm tree tropical beach'],['🌙','crescent moon night'],['☀️','sun sunny warm'],
    ['🌤️','partly cloudy sun'],['⛅','partly cloudy'],['🌦️','rain sun cloud'],
    ['🌧️','rain cloud wet'],['🌩️','lightning storm'],['⛈️','thunderstorm'],
    ['🌪️','tornado cyclone wind'],['❄️','snowflake cold winter ice'],
    ['☃️','snowman winter snow'],['🌈','rainbow colorful'],['🌊','wave ocean sea water'],
    ['🌋','volcano eruption fire'],['⛰️','mountain peak'],['🏔️','snow mountain peak'],
    ['🏝️','island tropical beach'],['🌅','sunrise morning'],['🌄','mountain sunrise'],
    ['⭐','star yellow'],['🌟','glowing star shine'],['✨','sparkle shine magic'],['💫','dizzy star spin'],
    ['🌕','full moon'],['🌑','new moon dark night'],['🌠','shooting star wish'],
    ['🌌','milky way galaxy space stars'],['🌀','cyclone spiral'],['🌬️','wind blow cold'],
    ['💧','droplet water'],['💦','water splash'],['🫧','bubbles foam'],
    ['🔥','fire flame hot'],['⚡','lightning bolt energy'],['☄️','comet meteor asteroid'],
    ['🪻','hyacinth flower purple'],['🪷','lotus flower'],
    ['🍄','mushroom fungus'],['🍄‍🟫','brown mushroom fungus'],
    ['🐚','spiral shell seashell'],['🪸','coral reef ocean'],['🪨','rock stone'],
    ['🪾','leafless tree bare'],['🪵','log wood timber'],['🪴','potted plant indoor'],
    ['🎍','pine decoration bamboo'],['🎋','tanabata tree bamboo'],
    ['🪺','nest with eggs bird'],['🪹','empty nest bird'],
    ['🌞','sun with face sunny'],['🌝','full moon face'],['🌛','first quarter moon face'],
    ['🌜','last quarter moon face'],['🌚','new moon face dark'],
    ['🌖','waning gibbous moon'],['🌗','last quarter moon'],['🌘','waning crescent moon'],
    ['🌒','waxing crescent moon'],['🌓','first quarter moon'],['🌔','waxing gibbous moon'],
    ['🌎','globe earth americas'],['🌍','globe earth africa europe'],['🌏','globe earth asia'],
    ['🪐','planet saturn ringed'],
    ['🌥️','cloud sun partly'],['☁️','cloud overcast'],['🌨️','cloud snow snowing'],
    ['⛄','snowman no snow'],['☔','umbrella rain'],['☂️','umbrella open'],['🌫️','fog mist haze'],
    ['🐋','whale large ocean'],
  ]},
  { icon: '🍕', title: 'Food & Drink', emoji: [
    ['🍎','apple red fruit'],['🍊','orange tangerine fruit'],['🍋','lemon yellow sour'],
    ['🍇','grapes fruit purple'],['🍓','strawberry fruit red'],['🍒','cherry fruit red'],
    ['🍑','peach fruit'],['🥭','mango tropical fruit'],['🍍','pineapple fruit tropical'],
    ['🥝','kiwi fruit green'],['🍅','tomato red'],['🥦','broccoli green'],['🥬','leafy green vegetable'],
    ['🥒','cucumber green'],['🌽','corn maize yellow'],['🥕','carrot orange'],['🥐','croissant bread pastry'],
    ['🍞','bread loaf'],['🥖','baguette bread french'],['🧀','cheese'],['🥚','egg'],
    ['🍳','egg frying cooking breakfast'],['🥞','pancakes stack breakfast'],['🧇','waffle breakfast'],
    ['🥓','bacon breakfast'],['🥩','meat steak beef'],['🍗','chicken drumstick'],
    ['🍖','meat bone'],['🌭','hot dog sausage'],['🍔','hamburger burger'],
    ['🍟','french fries chips'],['🍕','pizza'],['🌮','taco mexican'],['🌯','burrito wrap'],
    ['🥙','falafel wrap pita'],['🍱','bento box japanese'],['🍣','sushi japanese'],
    ['🍤','shrimp fried tempura'],['🍜','noodles ramen soup'],['🍝','spaghetti pasta italian'],
    ['🍛','curry rice spicy'],['🍚','rice bowl'],['🍙','rice ball onigiri japanese'],
    ['🥮','mooncake chinese'],['🍡','dango sweet japanese'],['🧁','cupcake sweet'],
    ['🍰','cake slice birthday'],['🎂','birthday cake celebrate'],['🍮','pudding custard flan'],
    ['🍭','lollipop candy sweet'],['🍬','candy sweet'],['🍫','chocolate bar sweet'],
    ['🍿','popcorn movie snack'],['🍩','doughnut donut sweet'],['🍪','cookie sweet bake'],
    ['🌰','chestnut nut'],['🥜','peanut nut'],['🫛','pea pod vegetable green'],['🫚','ginger root spice'],['🍵','tea green cup hot'],
    ['☕','coffee hot cup morning'],['🫖','teapot tea'],
    ['🍺','beer mug drink'],['🍻','cheers beer clinking toast'],['🥂','champagne toast cheers celebrate'],
    ['🍷','wine glass red drink'],['🥃','whiskey tumbler spirit drink'],['🍸','cocktail martini drink'],
    ['🍹','tropical drink cocktail'],['🧃','juice box'],['🥤','cup straw drink soda'],
    ['🧋','bubble tea boba drink'],['🍾','champagne bottle celebrate'],
    ['🍏','green apple fruit'],['🍐','pear fruit'],['🍋‍🟩','lime green citrus'],
    ['🍌','banana fruit'],['🍉','watermelon fruit'],['🫐','blueberries fruit'],['🍈','melon honeydew'],
    ['🥥','coconut tropical'],['🍆','eggplant aubergine vegetable'],['🥑','avocado'],
    ['🌶️','hot pepper chili spicy'],['🫑','bell pepper capsicum'],['🫒','olive'],
    ['🧄','garlic'],['🧅','onion shallot'],['🥔','potato'],['🫜','root vegetable'],['🍠','sweet potato roasted'],
    ['🥯','bagel bread'],['🥨','pretzel bread'],['🧈','butter dairy'],
    ['🦴','bone dog'],['🫓','flatbread pita naan'],['🥪','sandwich'],['🧆','falafel'],['🫔','tamale wrap'],
    ['🥗','salad green'],['🥘','paella shallow pan stew'],['🫕','fondue pot'],
    ['🥫','canned food tin'],['🫙','jar preserve'],['🍲','stew pot food'],
    ['🥟','dumpling gyoza'],['🦪','oyster seafood'],
    ['🍘','rice cracker'],['🍥','fish cake swirl narutomaki'],['🥠','fortune cookie'],
    ['🍢','oden skewer'],['🍧','shaved ice dessert'],['🍨','ice cream dessert'],
    ['🍦','soft serve ice cream'],['🥧','pie shortcake dessert'],
    ['🫘','beans legumes'],['🍯','honey pot sweet'],
    ['🥛','milk glass drink'],['🫗','pouring liquid drink'],['🍼','baby bottle milk'],
    ['🧉','mate drink herbal'],['🍶','sake japanese rice wine'],
    ['🧊','ice cube cold'],['🥄','spoon utensil'],['🍴','fork knife utensil'],
    ['🍽️','fork knife plate utensil'],['🥣','bowl spoon cereal'],['🥡','takeout box chinese'],
    ['🥢','chopsticks asian'],['🧂','salt shaker seasoning'],
  ]},
  { icon: '🎉', title: 'Fun & Activities', emoji: [
    ['🎉','party celebrate confetti'],['🎊','confetti ball celebrate'],
    ['🎈','balloon party'],['🎁','gift present wrap'],['🎀','ribbon bow'],
    ['🎆','fireworks celebrate'],['🎇','sparkler firework'],
    ['🎭','theater drama masks arts'],['🎨','art paint palette creative'],
    ['🎪','circus tent performance'],['🎢','roller coaster theme park'],
    ['🎡','ferris wheel fair'],['🎠','carousel merry go round'],
    ['🎯','bullseye target dart aim'],['🎳','bowling pins'],['🎲','dice game chance'],
    ['🎮','game controller video gaming'],['🎰','slot machine gamble luck'],
    ['🃏','joker card game wild'],['🀄','mahjong game tiles'],['♟️','chess pawn strategy'],
    ['🎸','guitar music rock'],['🎹','piano keyboard music'],['🎻','violin music strings'],
    ['🥁','drum music percussion'],['🎺','trumpet music brass'],['🪊','trombone brass instrument jazz slide music'],['🪗','accordion music'],['🪈','flute music woodwind'],['🪇','maracas music shaker'],
    ['🎤','microphone sing karaoke'],['🎧','headphones music listen'],
    ['🎬','clapper film movie action'],['🎟️','ticket event admission'],
    ['🏆','trophy win champion'],['🥇','gold medal first place'],
    ['🥈','silver medal second place'],['🥉','bronze medal third place'],['🏅','medal award'],
    ['⚽','soccer football sport'],['🏀','basketball sport'],['🏈','football american sport'],
    ['⚾','baseball sport'],['🎾','tennis sport'],['🏸','badminton sport'],
    ['🏊','swimming swim sport'],['🏄','surf wave sport'],['🚴','cycling bike sport'],
    ['🧘','yoga meditate calm'],['🤸','gymnastics cartwheel'],
    ['💃','dance woman'],['🕺','dance man'],
    ['🎃','halloween pumpkin jack lantern spooky'],['🎄','christmas tree holiday'],
    ['🎑','moon viewing japanese'],['🎐','wind chime'],['🧨','firecracker chinese new year'],
    ['🪅','piñata party'],['🪆','nesting doll matryoshka russian'],['🪄','magic wand trick'],
    ['🥎','softball baseball sport'],['🏐','volleyball sport'],['🏉','rugby football sport'],
    ['🥏','flying disc frisbee'],['🎱','billiards pool eight ball'],['🪀','yo-yo toy'],
    ['🏓','table tennis ping pong'],['🏒','ice hockey stick puck'],['🏑','field hockey stick'],
    ['🥍','lacrosse stick'],['🏏','cricket bat ball'],['🪃','boomerang throw'],
    ['🥅','goal net sport'],['⛳','golf hole flag'],['🪁','slingshot catapult'],
    ['🛝','playground slide'],['🏹','bow arrow archery'],['🎣','fishing rod fish'],
    ['🤿','diving mask snorkel scuba'],['🥊','boxing glove punch'],['🥋','martial arts kimono karate'],
    ['🎽','running shirt athletics'],['🛹','skateboard skate'],['🛼','roller skate'],
    ['🛷','sled sledge'],['⛸️','ice skate figure skating'],['🥌','curling stone'],
    ['🎿','ski skiing snow'],['⛷️','skier skiing'],['🏂','snowboarder snowboard'],
    ['🪂','parachute skydive'],['🏋️','weight lifting gym'],['🤼','wrestling sport'],
    ['⛹️','basketball bouncing sport'],['🤺','fencing sword sport'],['🤾','handball sport'],
    ['🏌️','golf golfer'],['🏇','horse racing jockey'],['🤽','water polo sport'],
    ['🚣','rowing boat row'],['🧗','climbing rock wall'],['🚵','mountain biking cycling'],
    ['🎖️','military medal award'],['🏵️','rosette award decoration'],['🎗️','ribbon awareness'],
    ['🎫','ticket stub event'],['🤹','juggling circus performance'],['🩰','ballet shoe dance'],
    ['🫟','splatter liquid'],['🎼','musical score sheet music'],['🪘','long drum bongo'],
    ['🎷','saxophone sax jazz'],['🪕','banjo string music'],['🪉','harp string music'],
    ['🧩','puzzle piece jigsaw'],
  ]},
  { icon: '💫', title: 'Symbols', emoji: [
    ['✅','check mark done yes correct'],['❌','cross mark no wrong incorrect'],
    ['❓','question mark unknown'],['❗','exclamation mark important'],['‼️','double exclamation urgent'],
    ['💯','hundred percent perfect score'],['🔥','fire hot trending lit'],['⚡','lightning bolt fast energy'],
    ['💧','water drop'],['💨','dash wind blow'],['💎','diamond gem jewel precious'],
    ['🔮','crystal ball magic fortune'],['🧿','nazar evil eye amulet protection'],
    ['💡','light bulb idea'],['🕯️','candle flame light romantic'],['⚠️','warning caution danger'],
    ['🚫','no prohibited banned'],['⛔','stop no entry'],['🔞','no under 18 adult explicit'],
    ['💤','sleep zzz tired'],['💢','anger symbol frustrated'],['💥','explosion boom impact'],
    ['💦','water sweat splash'],['💫','dizzy star spin'],
    ['💬','speech bubble chat message'],['💭','thought bubble thinking'],['🗯️','anger bubble shout'],
    ['✉️','envelope mail letter send'],['📩','email incoming'],
    ['📱','phone mobile cell'],['💻','laptop computer'],['⌚','watch clock time'],
    ['📷','camera photo picture'],['🔑','key unlock access'],['🔒','lock secure private'],
    ['🔔','bell notification alert'],['📢','loudspeaker announce'],
    ['♥️','heart suit card'],['♠️','spade suit card'],
    ['♦️','diamond suit card'],['♣️','club suit card'],
    ['🔴','red circle'],['🟠','orange circle'],['🟡','yellow circle'],
    ['🟢','green circle'],['🔵','blue circle'],['🟣','purple circle'],
    ['⚫','black circle'],['⚪','white circle'],
    ['🏳️','white flag surrender'],['🏴','black flag pirate'],['🚩','red flag warning'],
    ['🆗','ok button'],['🆙','up button'],['🆒','cool button'],['🆕','new button fresh'],
    ['🆓','free button gratis'],['🔅','dim brightness low'],['🔆','bright brightness high'],
    ['📶','signal bars wifi'],['🛜','wireless wifi signal'],['♾️','infinity forever'],['⚜️','fleur de lis gold'],
    ['🪯','khanda sikh symbol'],['🪭','folding fan hand'],['🪮','hair pick comb afro'],
    ['🔱','trident symbol poseidon'],['☯️','yin yang balance'],['☮️','peace symbol'],
    ['✝️','cross christian'],['☪️','star crescent muslim'],['🕉️','om hindu'],
    ['☸️','dharma wheel buddhist'],['✡️','star of david jewish'],
    ['🔯','dotted six-pointed star'],['🕎','menorah hanukkah jewish'],
    ['☦️','orthodox cross christian'],['🛐','place of worship religion'],
    ['⛎','ophiuchus zodiac'],['♈','aries zodiac'],['♉','taurus zodiac'],
    ['♊','gemini zodiac'],['♋','cancer zodiac'],['♌','leo zodiac'],
    ['♍','virgo zodiac'],['♎','libra zodiac'],['♏','scorpio zodiac'],
    ['♐','sagittarius zodiac'],['♑','capricorn zodiac'],['♒','aquarius zodiac'],
    ['♓','pisces zodiac'],
    ['🆔','id button'],['⚛️','atom science'],['☢️','radioactive hazard'],['☣️','biohazard'],
    ['📴','phone off'],['📳','vibration mode'],
    ['🈶','japanese not free'],['🈚','japanese free'],['🈸','japanese apply'],
    ['🈺','japanese open'],['🈷️','japanese monthly'],['✴️','eight pointed star'],
    ['🆚','vs versus'],['🉐','japanese bargain'],['㊙️','japanese secret'],
    ['㊗️','japanese congratulations'],['🈴','japanese passing'],['🈵','japanese no vacancy'],
    ['🈹','japanese discount'],['🈲','japanese prohibited'],
    ['🅰️','blood type a'],['🅱️','blood type b'],['🆎','ab blood type'],
    ['🆑','cl button'],['🅾️','blood type o'],['🆘','sos emergency'],
    ['⭕','hollow red circle'],['🛑','stop sign octagon'],['📛','name badge'],
    ['♨️','hot springs onsen'],['🚷','no pedestrians'],['🚯','no littering'],
    ['🚳','no bicycles'],['🚱','non-potable water'],['📵','no mobile phones'],
    ['🚭','no smoking'],['❕','white exclamation'],['❔','white question'],['⁉️','exclamation question'],
    ['〽️','part alternation mark'],['🚸','children crossing'],
    ['🔰','beginner japanese'],['♻️','recycling recycle'],
    ['🈯','japanese reserved'],['💹','chart yen'],['❇️','sparkle star'],
    ['✳️','eight spoked asterisk'],['❎','cross mark button'],['🌐','globe internet web'],
    ['💠','diamond blue'],['Ⓜ️','circled m metro'],
    ['🏧','atm cash machine'],['🚾','water closet wc restroom'],
    ['♿','wheelchair accessible disability'],['🅿️','parking'],['🛗','elevator lift'],
    ['🈳','japanese vacancy'],['🈂️','japanese service charge'],
    ['🛂','passport control'],['🛃','customs'],['🛄','baggage claim'],['🛅','left luggage'],
    ['🚹','mens bathroom'],['🚺','womens bathroom'],['🚼','baby bathroom'],
    ['🚻','restroom bathroom'],['🚮','litter bin'],['🎦','cinema film'],
    ['🔣','input symbols'],['ℹ️','information'],['🔤','abc letters'],
    ['🔡','abc lowercase'],['🔠','abc uppercase'],['🆖','ng not good'],
    ['0️⃣','zero keycap'],['1️⃣','one keycap'],['2️⃣','two keycap'],
    ['3️⃣','three keycap'],['4️⃣','four keycap'],['5️⃣','five keycap'],
    ['6️⃣','six keycap'],['7️⃣','seven keycap'],['8️⃣','eight keycap'],
    ['9️⃣','nine keycap'],['🔟','ten keycap'],['🔢','1234 numbers'],
    ['#️⃣','hash keycap number'],['*️⃣','asterisk keycap'],
    ['⏏️','eject button'],['▶️','play button'],['⏸️','pause button'],
    ['⏯️','play pause toggle'],['⏹️','stop button'],['⏺️','record button'],
    ['⏭️','next track skip'],['⏮️','previous track'],['⏩','fast forward'],
    ['⏪','rewind fast back'],['⏫','fast up'],['⏬','fast down'],
    ['◀️','reverse left'],['🔼','up button'],['🔽','down button'],
    ['➡️','right arrow'],['⬅️','left arrow'],['⬆️','up arrow'],['⬇️','down arrow'],
    ['↗️','up right arrow'],['↘️','down right arrow'],['↙️','down left arrow'],['↖️','up left arrow'],
    ['↕️','up down arrow'],['↔️','left right arrow'],
    ['↪️','left arrow curving right'],['↩️','right arrow curving left'],
    ['⤴️','right arrow curving up'],['⤵️','right arrow curving down'],
    ['🔀','shuffle random'],['🔁','repeat loop'],['🔂','repeat once'],
    ['🔄','counterclockwise refresh'],['🔃','clockwise arrows'],
    ['🎵','musical note'],['🎶','musical notes'],
    ['➕','plus add'],['➖','minus subtract'],['➗','divide division'],
    ['✖️','multiply times cross'],['🟰','equals sign'],['💲','dollar sign'],
    ['💱','currency exchange'],['™️','trademark tm'],['©️','copyright'],['®️','registered'],
    ['〰️','wavy dash'],['➰','curly loop'],['➿','double curly loop'],
    ['🔚','end back arrow'],['🔙','back arrow'],['🔛','on arrow'],
    ['🔝','top arrow'],['🔜','soon arrow'],['✔️','check mark heavy'],['☑️','check box tick'],
    ['🔘','radio button'],
    ['🟤','brown circle'],['🔺','red triangle up'],['🔻','red triangle down'],
    ['🔸','small orange diamond'],['🔹','small blue diamond'],
    ['🔶','large orange diamond'],['🔷','large blue diamond'],
    ['🔳','white square button'],['🔲','black square button'],
    ['▪️','black small square'],['▫️','white small square'],
    ['◾','black medium small square'],['◽','white medium small square'],
    ['◼️','black medium square'],['◻️','white medium square'],
    ['⬛','black large square'],['⬜','white large square'],
    ['🟧','orange square'],['🟦','blue square'],['🟥','red square'],
    ['🟫','brown square'],['🟪','purple square'],['🟩','green square'],['🟨','yellow square'],
    ['🔈','speaker low'],['🔇','muted speaker'],['🔉','speaker medium'],
    ['🔊','speaker loud volume'],['🔕','bell muted no'],['📣','megaphone cheer'],
    ['🗨️','speech bubble left'],
    ['🎴','flower playing card'],
    ['🕐','one oclock time'],['🕑','two oclock time'],['🕒','three oclock time'],
    ['🕓','four oclock time'],['🕔','five oclock time'],['🕕','six oclock time'],
    ['🕖','seven oclock time'],['🕗','eight oclock time'],['🕘','nine oclock time'],
    ['🕙','ten oclock time'],['🕚','eleven oclock time'],['🕛','twelve oclock time'],
    ['🕜','one thirty time'],['🕝','two thirty time'],['🕞','three thirty time'],
    ['🕟','four thirty time'],['🕠','five thirty time'],['🕡','six thirty time'],
    ['🕢','seven thirty time'],['🕣','eight thirty time'],['🕤','nine thirty time'],
    ['🕥','ten thirty time'],['🕦','eleven thirty time'],['🕧','twelve thirty time'],
    ['♀️','female sign woman'],['♂️','male sign man'],['⚧','transgender symbol'],
    ['⚕️','medical symbol caduceus'],
  ]},
  { icon: '📱', title: 'Objects', emoji: [
    ['⌚','watch clock wrist'],['📱','phone mobile cell'],['📲','phone arrow call'],
    ['💻','laptop computer'],['⌨️','keyboard type'],['🖥️','desktop monitor computer'],
    ['🖨️','printer'],['🖱️','mouse computer'],['🖲️','trackball'],
    ['🕹️','joystick game controller'],['🗜️','clamp compression'],
    ['💽','minidisc floppy old'],['💾','floppy disk save old'],['💿','cd disc'],
    ['📀','dvd disc'],['📼','videocassette vhs tape'],
    ['📷','camera photo'],['📸','camera flash selfie'],['📹','video camera film'],
    ['🎥','movie camera cinema'],['📽️','film projector cinema'],['🎞️','film strip frames'],
    ['📞','telephone receiver'],['☎️','telephone old rotary'],['📟','pager beeper'],
    ['📠','fax machine'],['📺','television tv screen'],['📻','radio'],
    ['🎙️','studio microphone podcast'],['🎚️','level slider audio'],['🎛️','control knobs audio'],
    ['🧭','compass navigation'],['⏱️','stopwatch timer'],['⏲️','timer clock'],
    ['⏰','alarm clock wake'],['🕰️','mantelpiece clock'],['⌛','hourglass done'],
    ['⏳','hourglass sand time'],['📡','satellite dish antenna signal'],
    ['🔋','battery charge'],['🪫','low battery dead'],['🔌','plug electric power'],
    ['💡','light bulb idea'],['🔦','flashlight torch'],['🕯️','candle flame light'],
    ['🪔','oil lamp diya'],['🧯','fire extinguisher safety'],['🛢️','oil drum barrel'],
    ['💸','money wings flying cash'],['💵','dollar bill usd'],['💴','yen bill jpy'],
    ['💶','euro bill eur'],['💷','pound sterling gbp'],['🪙','coin money'],
    ['💰','money bag cash'],['💳','credit card payment'],['🪪','id card identity badge'],
    ['💎','gem diamond jewel'],['🪎','treasure chest gems gold loot wealth prize'],['⚖️','balance scale justice'],['🪜','ladder climb'],
    ['🧰','toolbox tools'],['🪛','screwdriver tool'],['🔧','wrench spanner tool'],
    ['🔨','hammer tool'],['⚒️','hammer pick tool'],['🛠️','hammer wrench repair'],
    ['⛏️','pick axe mine'],['🪏','trowel garden'],['🪚','saw wood carpentry'],
    ['🔩','bolt nut screw'],['⚙️','gear cog settings'],['🪤','mousetrap snap'],
    ['🧱','brick wall building'],['⛓️','chain link'],['⛓️‍💥','broken chain free freedom'],['🧲','magnet attract'],
    ['🔫','gun pistol water squirt'],['💣','bomb explosion'],['🪓','axe hatchet chop'],
    ['🔪','knife kitchen dagger'],['🗡️','dagger sword'],['⚔️','crossed swords battle'],
    ['🛡️','shield protect defend'],['🚬','cigarette smoking'],
    ['⚰️','coffin funeral death'],['🪦','gravestone tombstone rip'],
    ['⚱️','urn funeral ashes'],['🏺','amphora ancient vase'],
    ['🔮','crystal ball magic fortune'],['📿','prayer beads rosary'],
    ['🧿','nazar evil eye amulet'],['🪬','hamsa hand protection'],['💈','barber pole hair'],
    ['⚗️','alembic chemistry flask'],['🔭','telescope astronomy space'],
    ['🔬','microscope science lab'],['🕳️','hole empty'],
    ['🩻','x-ray scan medical'],['🩹','bandage plaster wound'],['🩺','stethoscope doctor'],
    ['💊','pill medicine tablet drug'],['💉','syringe injection needle'],
    ['🩸','blood drop medical'],['🧬','dna genetics'],
    ['🦠','microbe germ bacteria virus'],['🧫','petri dish lab culture'],
    ['🧪','test tube lab experiment'],['🌡️','thermometer temperature fever'],
    ['🧹','broom sweep clean'],['🪠','plunger toilet unclog'],
    ['🧺','basket laundry'],['🧻','toilet paper roll'],['🚽','toilet bathroom'],
    ['🚰','faucet tap water'],['🚿','shower bathroom'],['🛁','bathtub bath'],
    ['🧼','soap clean wash'],['🪥','toothbrush teeth'],['🪒','razor shave'],
    ['🧽','sponge clean scrub'],['🪣','bucket pail water'],['🧴','lotion cream bottle'],
    ['🛎️','bell service hotel'],['🔑','key unlock door'],['🗝️','old key antique'],
    ['🚪','door entry exit'],['🪑','chair seat furniture'],['🛋️','couch sofa furniture'],
    ['🛏️','bed sleep furniture'],['🧸','teddy bear toy stuffed'],
    ['🖼️','picture frame art painting'],['🪞','mirror reflection'],['🪟','window'],
    ['🛍️','shopping bags retail'],['🛒','shopping cart trolley'],
    ['🎈','balloon party'],['🎏','carp streamer decoration'],['🎎','japanese dolls hina'],
    ['🏮','red lantern chinese'],['🪩','disco ball dance party'],['🧧','red envelope hongbao'],
    ['✉️','envelope mail letter'],['📩','email incoming'],['📨','incoming envelope'],
    ['📧','email electronic mail'],['📥','inbox tray'],['📤','outbox tray'],
    ['📦','package box parcel'],['🏷️','label tag price'],['🪧','placard sign'],
    ['📪','mailbox empty closed'],['📫','mailbox full closed'],
    ['📬','mailbox full open'],['📭','mailbox empty open'],
    ['📮','postbox pillar red'],['📯','postal horn bugle'],
    ['📜','scroll ancient document'],['📃','page curl document'],['📄','page document'],
    ['📑','bookmark tabs document'],['🧾','receipt bill payment'],
    ['📊','bar chart graph data'],['📈','chart up growth'],['📉','chart down decline'],
    ['🗒️','notepad spiral memo'],['🗓️','calendar spiral planner'],
    ['📆','tearoff calendar date'],['📅','calendar date'],['🗑️','wastebasket trash delete'],
    ['📇','card index rolodex'],['🗃️','card file box'],['🗳️','ballot box vote'],
    ['🗄️','file cabinet drawer'],['📋','clipboard document'],
    ['📁','file folder'],['📂','open folder files'],['🗂️','card index dividers'],
    ['🗞️','newspaper rolled'],['📰','newspaper press'],
    ['📓','notebook'],['📔','notebook cover'],['📒','ledger book'],
    ['📕','book red closed'],['📗','book green'],['📘','book blue'],
    ['📙','book orange'],['📚','books stack library'],['📖','open book read'],
    ['🔖','bookmark'],['🧷','safety pin'],['🔗','link chain hyperlink'],
    ['📎','paperclip attach'],['🖇️','paperclips linked'],
    ['📐','triangular ruler geometry'],['📏','ruler measure'],['🧮','abacus calculate'],
    ['📌','pushpin pinned map'],['📍','round pushpin location'],['✂️','scissors cut'],
    ['🖊️','pen write'],['🖋️','fountain pen write'],['✒️','black nib pen'],
    ['🖌️','paintbrush art'],['🖍️','crayon color draw'],['📝','memo note write'],
    ['✏️','pencil write draw'],['🔍','magnifying glass search left'],
    ['🔎','magnifying glass search right'],['🔏','locked pen'],
    ['🔐','locked key secure'],['🔒','locked secure'],['🔓','unlocked open'],
  ]},
  { icon: '✈️', title: 'Travel & Places', emoji: [
    ['🚗','automobile car driving vehicle'],['🚕','taxi cab car'],['🚙','car suv automobile'],['🛻','pickup truck'],
    ['🚐','minibus van'],['🚌','bus transit'],['🚎','trolleybus'],
    ['🏎️','racing car formula one'],['🚓','police car cop'],['🚑','ambulance emergency'],
    ['🚒','fire truck engine'],['🚚','delivery truck'],['🚛','articulated lorry semi truck'],
    ['🚜','tractor farm'],['🛴','kick scooter'],['🚲','bicycle bike'],
    ['🛵','motor scooter moped'],['🏍️','motorcycle motorbike'],['🛺','auto rickshaw tuk tuk'],
    ['🛞','wheel tire'],['🚨','siren police light emergency'],
    ['🚔','oncoming police car'],['🚍','oncoming bus'],['🚘','oncoming car'],['🚖','oncoming taxi'],
    ['🦯','white cane blind mobility'],['🦽','manual wheelchair disability'],
    ['🦼','motorized wheelchair disability'],['🩼','crutch mobility aid'],
    ['🚡','aerial tramway cable car'],['🚠','mountain cableway'],['🚟','suspension railway'],
    ['🚃','railway car train'],['🚋','tram car'],['🚞','mountain railway'],
    ['🚝','monorail'],['🚄','bullet train shinkansen high speed'],['🚅','bullet train fast'],
    ['🚈','light rail'],['🚂','steam locomotive train'],['🚆','train'],
    ['🚇','metro subway underground'],['🚊','tram streetcar'],['🚉','station train'],
    ['✈️','airplane plane flight travel'],['🛫','takeoff departure airplane'],
    ['🛬','landing arrival airplane'],['🛩️','small plane aircraft'],
    ['💺','seat airplane chair'],['🛰️','satellite space orbit'],
    ['🚀','rocket space launch'],['🛸','ufo flying saucer'],['🚁','helicopter'],
    ['🛶','canoe kayak boat'],['⛵','sailboat sailing'],['🚤','speedboat motorboat'],
    ['🛥️','motor boat'],['🛳️','passenger ship cruise'],['⛴️','ferry boat'],
    ['🚢','ship cruise liner'],['🛟','life ring preserver safety'],
    ['⚓','anchor ship port'],['🪝','hook crane'],['⛽','fuel pump gas station'],
    ['🚧','construction barrier roadwork'],['🚦','traffic light vertical'],
    ['🚥','traffic light horizontal'],['🚏','bus stop'],['🗺️','world map travel'],
    ['🗿','moai easter island statue'],['🗽','statue of liberty new york'],
    ['🗼','tokyo tower japan'],['🏰','castle european'],['🏯','japanese castle'],
    ['🏟️','stadium arena sports'],['⛲','fountain park'],['⛱️','umbrella beach sun'],
    ['🏖️','beach sand ocean'],['🏜️','desert dry arid'],['🗻','mount fuji japan'],
    ['🏕️','camping tent outdoors'],['⛺','tent camping'],
    ['🏠','house home'],['🏡','house garden home'],['🏘️','houses neighborhood'],
    ['🏚️','derelict house abandoned'],['🛖','hut cabin'],['🏗️','building construction'],
    ['🏭','factory industrial'],['🏢','office building'],['🏬','department store shopping'],
    ['🏣','japanese post office'],['🏤','post office'],['🏥','hospital medical'],
    ['🏦','bank finance'],['🏨','hotel lodging'],['🏪','convenience store shop'],
    ['🏫','school education'],['🏩','love hotel'],['🏛️','classical building pillars'],
    ['⛪','church christian'],['🕌','mosque islam muslim'],['🕍','synagogue jewish'],
    ['🛕','hindu temple'],['🕋','kaaba mecca islam'],['⛩️','shinto shrine japanese'],
    ['🛤️','railway track'],['🛣️','motorway highway road'],['🗾','japan map island'],
    ['🏞️','national park landscape'],['🌇','sunset city buildings'],
    ['🌆','city at dusk buildings'],['🏙️','cityscape skyline'],
    ['🌃','night city stars'],['🌉','bridge night city'],['🌁','foggy bridge'],
  ]},
  { icon: '👗', title: 'Clothing', emoji: [
    ['🧥','coat jacket outerwear'],['🥼','lab coat doctor'],['🦺','safety vest hi-vis'],
    ['👔','necktie dress shirt suit'],['👗','dress woman'],['👘','kimono japanese'],
    ['🥻','sari india'],['👙','bikini swimwear'],['🩱','one-piece swimsuit'],
    ['👚','womens top clothes'],['👕','t-shirt tee'],['👖','jeans pants denim'],
    ['🩲','briefs underwear'],['🩳','shorts'],
    ['👠','high heel shoe stiletto'],['👡','sandal womens shoe'],['👢','boot womans'],
    ['👞','oxford dress shoe mens'],['👟','sneaker trainer running shoe'],
    ['🥾','hiking boot trail'],['🩴','thong sandal flip flop'],['🥿','flat shoe ballet'],
    ['🧦','socks'],['🧤','gloves mittens'],['🧣','scarf'],
    ['🎩','top hat fancy'],['🧢','baseball cap hat billed'],['👒','sun hat womans'],
    ['🎓','graduation cap mortarboard'],['⛑️','rescue helmet hard hat'],['🪖','military helmet'],
    ['👑','crown king queen royal'],
    ['👓','glasses spectacles'],['🕶️','sunglasses cool shades'],['🥽','goggles safety'],
    ['👜','handbag purse'],['👛','coin purse wallet'],['👝','clutch bag pouch'],
    ['💼','briefcase work business'],['🎒','backpack rucksack school'],['🧳','luggage suitcase travel'],
    ['🌂','umbrella closed rain'],
    ['🪢','knot rope'],['🧶','yarn ball wool knit'],['🧵','thread sewing needle'],['🪡','sewing needle thread'],
  ]},
  { icon: '🚩', title: 'Flags', emoji: [
    ['🏳️','white flag surrender'],['🏴','black flag'],['🏴‍☠️','pirate flag skull crossbones jolly roger'],
    ['🏁','chequered flag racing finish'],['🚩','red flag warning'],
    ['🏳️‍🌈','rainbow flag pride lgbtq gay'],['🏳️‍⚧️','transgender flag trans pride'],
    ['🎌','crossed flags japan'],
    ['🇺🇳','united nations un'],
    ['🇦🇫','afghanistan'],['🇦🇽','aland islands'],['🇦🇱','albania'],['🇩🇿','algeria'],
    ['🇦🇸','american samoa'],['🇦🇩','andorra'],['🇦🇴','angola'],['🇦🇮','anguilla'],
    ['🇦🇶','antarctica'],['🇦🇬','antigua barbuda'],['🇦🇷','argentina'],
    ['🇦🇲','armenia'],['🇦🇼','aruba'],['🇦🇺','australia'],['🇦🇹','austria'],['🇦🇿','azerbaijan'],
    ['🇧🇸','bahamas'],['🇧🇭','bahrain'],['🇧🇩','bangladesh'],['🇧🇧','barbados'],
    ['🇧🇾','belarus'],['🇧🇪','belgium'],['🇧🇿','belize'],['🇧🇯','benin'],['🇧🇲','bermuda'],
    ['🇧🇹','bhutan'],['🇧🇴','bolivia'],['🇧🇦','bosnia herzegovina'],['🇧🇼','botswana'],
    ['🇧🇷','brazil'],['🇮🇴','british indian ocean territory'],['🇻🇬','british virgin islands'],
    ['🇧🇳','brunei'],['🇧🇬','bulgaria'],['🇧🇫','burkina faso'],['🇧🇮','burundi'],
    ['🇰🇭','cambodia'],['🇨🇲','cameroon'],['🇨🇦','canada'],['🇮🇨','canary islands'],
    ['🇨🇻','cape verde cabo verde'],['🇧🇶','caribbean netherlands'],['🇰🇾','cayman islands'],
    ['🇨🇫','central african republic car'],['🇹🇩','chad'],['🇨🇱','chile'],['🇨🇳','china'],
    ['🇨🇽','christmas island'],['🇨🇨','cocos keeling islands'],['🇨🇴','colombia'],
    ['🇰🇲','comoros'],['🇨🇬','congo republic'],['🇨🇩','congo democratic republic drc'],
    ['🇨🇰','cook islands'],['🇨🇷','costa rica'],['🇨🇮','ivory coast cote divoire'],
    ['🇭🇷','croatia'],['🇨🇺','cuba'],['🇨🇼','curacao'],['🇨🇾','cyprus'],['🇨🇿','czech czechia'],
    ['🇩🇰','denmark'],['🇩🇯','djibouti'],['🇩🇲','dominica'],['🇩🇴','dominican republic'],
    ['🇪🇨','ecuador'],['🇪🇬','egypt'],['🇸🇻','el salvador'],['🇬🇶','equatorial guinea'],
    ['🇪🇷','eritrea'],['🇪🇪','estonia'],['🇸🇿','eswatini swaziland'],['🇪🇹','ethiopia'],
    ['🇪🇺','european union eu europe'],
    ['🇫🇰','falkland islands malvinas'],['🇫🇴','faroe islands'],['🇫🇯','fiji'],
    ['🇫🇮','finland'],['🇫🇷','france'],['🇬🇫','french guiana'],['🇵🇫','french polynesia'],
    ['🇹🇫','french southern territories'],
    ['🇬🇦','gabon'],['🇬🇲','gambia'],['🇬🇪','georgia'],['🇩🇪','germany'],['🇬🇭','ghana'],
    ['🇬🇮','gibraltar'],['🇬🇷','greece'],['🇬🇱','greenland'],['🇬🇩','grenada'],
    ['🇬🇵','guadeloupe'],['🇬🇺','guam'],['🇬🇹','guatemala'],['🇬🇬','guernsey'],
    ['🇬🇳','guinea'],['🇬🇼','guinea-bissau'],['🇬🇾','guyana'],
    ['🇭🇹','haiti'],['🇭🇳','honduras'],['🇭🇰','hong kong'],['🇭🇺','hungary'],
    ['🇮🇸','iceland'],['🇮🇳','india'],['🇮🇩','indonesia'],['🇮🇷','iran'],['🇮🇶','iraq'],
    ['🇮🇪','ireland'],['🇮🇲','isle of man'],['🇮🇱','israel'],['🇮🇹','italy'],
    ['🇯🇲','jamaica'],['🇯🇵','japan'],['🇯🇪','jersey'],['🇯🇴','jordan'],
    ['🇰🇿','kazakhstan'],['🇰🇪','kenya'],['🇰🇮','kiribati'],['🇽🇰','kosovo'],
    ['🇰🇼','kuwait'],['🇰🇬','kyrgyzstan'],
    ['🇱🇦','laos'],['🇱🇻','latvia'],['🇱🇧','lebanon'],['🇱🇸','lesotho'],['🇱🇷','liberia'],
    ['🇱🇾','libya'],['🇱🇮','liechtenstein'],['🇱🇹','lithuania'],['🇱🇺','luxembourg'],
    ['🇲🇴','macao macau'],['🇲🇰','north macedonia'],['🇲🇬','madagascar'],['🇲🇼','malawi'],
    ['🇲🇾','malaysia'],['🇲🇻','maldives'],['🇲🇱','mali'],['🇲🇹','malta'],
    ['🇲🇭','marshall islands'],['🇲🇶','martinique'],['🇲🇷','mauritania'],['🇲🇺','mauritius'],
    ['🇾🇹','mayotte'],['🇲🇽','mexico'],['🇫🇲','micronesia'],['🇲🇩','moldova'],
    ['🇲🇨','monaco'],['🇲🇳','mongolia'],['🇲🇪','montenegro'],['🇲🇸','montserrat'],
    ['🇲🇦','morocco'],['🇲🇿','mozambique'],['🇲🇲','myanmar burma'],
    ['🇳🇦','namibia'],['🇳🇷','nauru'],['🇳🇵','nepal'],['🇳🇱','netherlands holland'],
    ['🇳🇨','new caledonia'],['🇳🇿','new zealand'],['🇳🇮','nicaragua'],['🇳🇪','niger'],
    ['🇳🇬','nigeria'],['🇳🇺','niue'],['🇳🇫','norfolk island'],['🇰🇵','north korea'],
    ['🇲🇵','northern mariana islands'],['🇳🇴','norway'],
    ['🇴🇲','oman'],
    ['🇵🇰','pakistan'],['🇵🇼','palau'],['🇵🇸','palestine'],['🇵🇦','panama'],
    ['🇵🇬','papua new guinea png'],['🇵🇾','paraguay'],['🇵🇪','peru'],['🇵🇭','philippines'],
    ['🇵🇳','pitcairn islands'],['🇵🇱','poland'],['🇵🇹','portugal'],['🇵🇷','puerto rico'],
    ['🇶🇦','qatar'],
    ['🇷🇪','reunion'],['🇷🇴','romania'],['🇷🇺','russia'],['🇷🇼','rwanda'],
    ['🇧🇱','saint barthelemy'],['🇸🇭','saint helena'],['🇰🇳','saint kitts nevis'],
    ['🇱🇨','saint lucia'],['🇵🇲','saint pierre miquelon'],['🇻🇨','saint vincent grenadines'],
    ['🇼🇸','samoa'],['🇸🇲','san marino'],['🇸🇹','sao tome principe'],['🇨🇶','sark'],
    ['🇸🇦','saudi arabia'],['🇸🇳','senegal'],['🇷🇸','serbia'],['🇸🇨','seychelles'],
    ['🇸🇱','sierra leone'],['🇸🇬','singapore'],['🇸🇽','sint maarten'],['🇸🇰','slovakia'],
    ['🇸🇮','slovenia'],['🇸🇧','solomon islands'],['🇸🇴','somalia'],['🇿🇦','south africa'],
    ['🇬🇸','south georgia south sandwich islands'],['🇰🇷','south korea'],['🇸🇸','south sudan'],
    ['🇪🇸','spain'],['🇱🇰','sri lanka'],['🇸🇩','sudan'],['🇸🇷','suriname'],
    ['🇸🇪','sweden'],['🇨🇭','switzerland'],['🇸🇾','syria'],
    ['🇹🇼','taiwan'],['🇹🇯','tajikistan'],['🇹🇿','tanzania'],['🇹🇭','thailand'],
    ['🇹🇱','timor-leste east timor'],['🇹🇬','togo'],['🇹🇰','tokelau'],['🇹🇴','tonga'],
    ['🇹🇹','trinidad tobago'],['🇹🇳','tunisia'],['🇹🇷','turkey turkiye'],
    ['🇹🇲','turkmenistan'],['🇹🇨','turks caicos islands'],['🇹🇻','tuvalu'],
    ['🇺🇬','uganda'],['🇺🇦','ukraine'],['🇦🇪','united arab emirates uae'],
    ['🇬🇧','united kingdom uk britain'],['🏴󠁧󠁢󠁥󠁮󠁧󠁿','england'],['🏴󠁧󠁢󠁳󠁣󠁴󠁿','scotland'],['🏴󠁧󠁢󠁷󠁬󠁳󠁿','wales'],
    ['🇺🇸','united states usa america'],['🇻🇮','us virgin islands'],['🇺🇲','us outlying islands'],
    ['🇺🇾','uruguay'],['🇺🇿','uzbekistan'],
    ['🇻🇺','vanuatu'],['🇻🇦','vatican city holy see'],['🇻🇪','venezuela'],['🇻🇳','vietnam'],
    ['🇼🇫','wallis futuna'],['🇪🇭','western sahara'],
    ['🇾🇪','yemen'],
    ['🇿🇲','zambia'],['🇿🇼','zimbabwe'],
    ['🇦🇨','ascension island'],['🇧🇻','bouvet island'],['🇨🇵','clipperton island'],
    ['🇪🇦','ceuta melilla'],['🇩🇬','diego garcia'],['🇭🇲','heard mcdonald islands'],
    ['🇲🇫','saint martin'],['🇸🇯','svalbard jan mayen'],['🇹🇦','tristan da cunha'],
  ]},
  { icon: 'ツ', title: 'Text Art', type: 'text', emoji: [
    ['╰⋃╯',                          'penis'],
    ['(ᶅ͒)',                           'vagina'],
    ['（ ͜•人 ͜•）',                   'boobs'],
    ['（ ͜.人 ͜.）',                   'large boobs'],
    ['( . 人 . )',                     'saggy boobs'],
    ['(‿ˠ‿)',                          'ass'],
    ['𝔾𝕆𝕆𝔻 𝔹𝕆𝕐',                  'good boy'],
    ['𝔾𝕆𝕆𝔻 𝔾𝕀ℝ𝕃',                 'good girl'],
    ['b( • )( • )bies',               'boobies'],
    ['𝒫𝓁ℯ𝒶𝓈ℯ 𝒹𝒶𝒹𝒹𝓎',             'please daddy'],
    ['✨ 𝓦𝓮𝓵𝓬𝓸𝓂𝓮 ✨',              'welcome'],
    ['★𝒲ℯ𝓉 𝒹𝓇ℯ𝒶𝓂𝓈★',             'wet dreams'],
    ['¯\\_(ツ)_/¯',                   'ascii shrug'],
    ['ᕦ(ò_óˇ)ᕤ',                     'flex'],
    ['⚞^. .^⚟',                      'ascii cat'],
    ['𝄃𝄂𝄀𝄁𝄃𝄂𝄂𝄃',                  'barcode'],
    ['𒅌',                             'ascii shark'],
    ['𝓴𝓲𝓼𝓼 𝓶𝒆 𝓹𝓵𝒆𝓪𝓼𝒆',          'kiss me please'],
    ['¡ᶠᶸᶜᵏᵧₒᵤ!',                    'fuck you'],
    ['ℬ𝒾𝓽𝓬𝒽',                       'bitch'],
    ['𓆩🖤𓆪',                         'winged heart'],
    ['I ♡ ( . )( . )',                'i love boobs'],
    ['(,,•᷄ࡇ•᷅ ,,)?',               'confused'],
    ['kiss my ( ㅅ )',                 'kiss my ass'],
    ['⁶🤷⁷',                          '67'],
    ['♡𝑰 𝒍𝒐𝒗𝒆 𝒚𝒐𝒖𝒖♡',             'i love you'],
    ['₊𖥔 ℓo͟v͟ꫀ ყoυ! ۪ ׄ໑୧ ׅ𖥔ׄ', 'love you'],
    ['꧁Good morning ꧂',              'good morning'],
    ['ه 🅾 𝐈𝐧𝐬𝐭𝐚𝐠𝐫𝐚𝐦 ★',          'instagram'],
    ['𝓑𝓮𝓼𝓽𝓲𝓮🌹',                    'bestie'],
    ['୧⍤⃝💐',                        'carrying flowers'],
    ['𝐆𝐨𝐨𝐝 𝐍.ᐟ𝐠𝐡𝐭✨️🌛',           'good night'],
  ]},
];
const EMOJI_CATS_JSON = JSON.stringify(EMOJI_CATS);

function injectEmojiPicker() {

  const showFavEmoji = settings.prefs?.showFavEmoji !== false;
  win.webContents.executeJavaScript(`(function() {
    if (document.getElementById('lit-emoji-picker')) return;

    // Sync server-side preference to localStorage
    localStorage.setItem('lit_emoji_favs_on', ${JSON.stringify(showFavEmoji ? '1' : '0')});

    var CATS = ${EMOJI_CATS_JSON};

    var s = document.createElement('style');
    s.textContent =
      '#lit-emoji-picker{position:fixed;width:340px;background:#1a1a2a;border:1px solid #3a3a4a;' +
      'border-radius:10px;box-shadow:0 8px 32px rgba(0,0,0,0.6);z-index:99999;' +
      'display:none;flex-direction:column;overflow:hidden;font-family:system-ui,sans-serif;}' +
      '#lit-emoji-search-wrap{padding:6px 6px 4px;background:#0f0f17;flex-shrink:0;}' +
      '#lit-emoji-search{width:100%;padding:5px 9px;background:#1a1a2a;border:1px solid #3a3a4a;' +
      'border-radius:6px;color:#e0e0e8;font-size:13px;outline:none;box-sizing:border-box;}' +
      '#lit-emoji-search:focus{border-color:#7c5cbf;}' +
      '#lit-emoji-search::placeholder{color:#555;}' +
      '#lit-emoji-tabs{display:flex;background:#0f0f17;padding:4px;gap:2px;flex-shrink:0;}' +
      '.lit-emoji-tab{flex:1;padding:5px 0;text-align:center;cursor:pointer;border-radius:5px;' +
      'font-size:15px;opacity:0.5;transition:opacity 0.12s,background 0.12s;}' +
      '.lit-emoji-tab:hover{opacity:0.85;}' +
      '.lit-emoji-tab.active{opacity:1;background:#2a2a3a;}' +
      '#lit-emoji-grid{display:flex;flex-wrap:wrap;padding:6px;gap:1px;' +
      'max-height:220px;overflow-y:auto;scrollbar-width:thin;scrollbar-color:#2a2a3a #0f0f17;}' +
      '#lit-emoji-grid::-webkit-scrollbar{width:6px;}' +
      '#lit-emoji-grid::-webkit-scrollbar-track{background:#0f0f17;}' +
      '#lit-emoji-grid::-webkit-scrollbar-thumb{background:#2a2a3a;border-radius:3px;}' +
      '.lit-emoji-item{font-size:20px;width:34px;height:34px;display:flex;align-items:center;' +
      'justify-content:center;cursor:pointer;border-radius:4px;transition:background 0.1s;line-height:1;}' +
      '.lit-emoji-item:hover{background:#2a2a3a;}' +
      '.lit-emoji-none{color:#555;font-size:12px;padding:16px;width:100%;text-align:center;}' +
      '#lit-emoji-trigger{cursor:pointer;width:auto!important;font-size:13px;line-height:16px;opacity:0.7;transition:opacity 0.15s;}' +
      '#lit-emoji-trigger:hover{opacity:1;}' +
      '#lit-emoji-grid.text-mode{flex-direction:column;flex-wrap:nowrap;gap:1px;}' +
      '.lit-emoji-text-item{width:100%;padding:4px 8px;cursor:pointer;border-radius:4px;' +
      'display:flex;align-items:center;gap:8px;box-sizing:border-box;min-height:28px;}' +
      '.lit-emoji-text-item:hover{background:#2a2a3a;}' +
      '.lit-emoji-text-name{font-size:10px;color:#666;min-width:86px;flex-shrink:0;white-space:nowrap;' +
      'text-transform:uppercase;letter-spacing:0.4px;}' +
      '.lit-emoji-text-val{font-size:12px;color:#c8c8d8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;}';
    document.head.appendChild(s);

    var picker = document.createElement('div');
    picker.id = 'lit-emoji-picker';
    var searchWrap = document.createElement('div');
    searchWrap.id = 'lit-emoji-search-wrap';
    var searchInput = document.createElement('input');
    searchInput.id = 'lit-emoji-search';
    searchInput.type = 'text';
    searchInput.placeholder = 'Search emoji…';
    searchInput.autocomplete = 'off';
    searchWrap.appendChild(searchInput);
    var tabs = document.createElement('div');
    tabs.id = 'lit-emoji-tabs';
    var grid = document.createElement('div');
    grid.id = 'lit-emoji-grid';
    picker.appendChild(searchWrap);
    picker.appendChild(tabs);
    picker.appendChild(grid);
    document.body.appendChild(picker);

    // Flat list for search: [{e, n, type}]
    var ALL = [];
    CATS.forEach(function(cat) {
      cat.emoji.forEach(function(pair) {
        ALL.push({ e: pair[0], n: pair[1], type: cat.type || 'emoji' });
      });
    });

    function renderEmoji(pairs, catType) {
      grid.innerHTML = '';
      grid.classList.toggle('text-mode', catType === 'text');
      if (!pairs.length) {
        var none = document.createElement('div');
        none.className = 'lit-emoji-none';
        none.textContent = 'No results';
        grid.appendChild(none);
        return;
      }
      pairs.forEach(function(pair) {
        var e = Array.isArray(pair) ? pair[0] : pair.e;
        var n = Array.isArray(pair) ? pair[1] : pair.n;
        var itype = pair.type || catType || 'emoji';
        if (itype === 'text') {
          var row = document.createElement('div');
          row.className = 'lit-emoji-text-item';
          row.title = e;
          var nameEl = document.createElement('span');
          nameEl.className = 'lit-emoji-text-name';
          nameEl.textContent = n;
          var valEl = document.createElement('span');
          valEl.className = 'lit-emoji-text-val';
          valEl.textContent = e;
          row.appendChild(nameEl);
          row.appendChild(valEl);
          row.addEventListener('click', function(ev) { ev.stopPropagation(); insertEmoji(e); });
          grid.appendChild(row);
        } else {
          var span = document.createElement('span');
          span.className = 'lit-emoji-item';
          span.textContent = e;
          span.title = n || e;
          span.addEventListener('click', function(ev) { ev.stopPropagation(); insertEmoji(e); });
          grid.appendChild(span);
        }
      });
      grid.scrollTop = 0;
    }

    function showCategory(idx) {
      tabs.querySelectorAll('.lit-emoji-tab').forEach(function(t, i) {
        t.classList.toggle('active', i === idx);
      });
      renderEmoji(CATS[idx].emoji, CATS[idx].type);
    }

    searchInput.addEventListener('input', function(e) {
      e.stopPropagation();
      var q = searchInput.value.trim().toLowerCase();
      if (!q) { showCategory(currentCat); return; }
      tabs.querySelectorAll('.lit-emoji-tab').forEach(function(t) { t.classList.remove('active'); });
      var results = ALL.filter(function(item) {
        return item.e === q || item.n.indexOf(q) !== -1;
      });
      renderEmoji(results);
    });

    searchInput.addEventListener('click', function(e) { e.stopPropagation(); });
    searchInput.addEventListener('keydown', function(e) { e.stopPropagation(); });

    var currentCat = 0;
    CATS.forEach(function(cat, i) {
      var tab = document.createElement('div');
      tab.className = 'lit-emoji-tab';
      tab.textContent = cat.icon;
      tab.title = cat.title;
      tab.addEventListener('click', function(e) {
        e.stopPropagation();
        searchInput.value = '';
        currentCat = i;
        showCategory(i);
      });
      tabs.appendChild(tab);
    });

    showCategory(0);

    function getInput() {
      var panes = document.querySelectorAll('.room-pane');
      for (var i = 0; i < panes.length; i++) {
        if (panes[i].offsetParent !== null) {
          var inp = panes[i].querySelector('input[name="message"]');
          if (inp) return inp;
        }
      }
      return document.querySelector('input[name="message"]');
    }

    function insertEmoji(emoji) {
      var input = getInput();
      if (!input) return;
      var start = input.selectionStart != null ? input.selectionStart : input.value.length;
      var end   = input.selectionEnd   != null ? input.selectionEnd   : input.value.length;
      input.value = input.value.slice(0, start) + emoji + input.value.slice(end);
      var pos = start + emoji.length;
      input.setSelectionRange(pos, pos);
      input.focus();
      input.dispatchEvent(new Event('input',  { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      trackEmoji(emoji);
      updateFavBar();
    }

    function trackEmoji(emoji) {
      try {
        var freq = JSON.parse(localStorage.getItem('lit_emoji_freq') || '{}');
        freq[emoji] = (freq[emoji] || 0) + 1;
        localStorage.setItem('lit_emoji_freq', JSON.stringify(freq));
      } catch(e) {}
    }

    function topEmoji(n) {
      try {
        var freq = JSON.parse(localStorage.getItem('lit_emoji_freq') || '{}');
        return Object.entries(freq)
          .sort(function(a, b) { return b[1] - a[1]; })
          .slice(0, n)
          .map(function(entry) { return entry[0]; });
      } catch(e) { return []; }
    }

    function updateFavBar(bar) {
      bar = bar || document.getElementById('lit-emoji-favs');
      if (!bar) return;
      var top = topEmoji(10);
      bar.innerHTML = '';
      if (!top.length) return;
      top.forEach(function(e) {
        var sp = document.createElement('span');
        sp.textContent = e;
        var entry = ALL.find(function(item) { return item.e === e; });
        sp.title = entry ? entry.n : e;
        sp.style.cssText = 'font-size:16px;cursor:pointer;line-height:24px;opacity:0.7;padding:0 2px;transition:opacity 0.1s;';
        sp.addEventListener('mouseover', function() { sp.style.opacity = '1'; });
        sp.addEventListener('mouseout',  function() { sp.style.opacity = '0.7'; });
        sp.addEventListener('click', function(ev) { ev.stopPropagation(); insertEmoji(e); });
        bar.appendChild(sp);
      });
    }

    function setupFavBar() {
      if (document.getElementById('lit-emoji-favs')) return;
      var toolbar = document.getElementById('chat-toolbar');
      if (!toolbar) return;
      var isOn = localStorage.getItem('lit_emoji_favs_on') !== '0';
      var bar = document.createElement('div');
      bar.id = 'lit-emoji-favs';
      // Use position:fixed so we can anchor to the left edge of the viewport
      // at the same vertical position as the toolbar, without touching its layout.
      bar.style.cssText = 'position:fixed;display:' + (isOn ? 'flex' : 'none') +
                          ';align-items:center;gap:2px;padding:0 6px;z-index:10000;pointer-events:auto;';
      document.body.appendChild(bar);

      function positionBar() {
        var rect = toolbar.getBoundingClientRect();
        if (!rect.height) return;
        bar.style.top    = rect.top + 'px';
        bar.style.height = rect.height + 'px';
        bar.style.left   = '6px';
        // Clamp width so bar never reaches the toolbar itself
        bar.style.maxWidth = Math.max(0, rect.left - 12) + 'px';
      }
      positionBar();
      window.addEventListener('resize', positionBar);
      new ResizeObserver(positionBar).observe(toolbar);

      if (isOn) updateFavBar(bar);
    }

    function togglePicker(triggerEl) {
      if (picker.style.display === 'flex') {
        picker.style.display = 'none';
        searchInput.value = '';
        showCategory(currentCat);
        return;
      }
      var rect = triggerEl.getBoundingClientRect();
      // Measure the real size: a hard-coded 308px (the CSS says 340px) let the
      // picker's right edge run off-screen next to the window's right edge.
      picker.style.visibility = 'hidden';
      picker.style.display = 'flex';
      var pw = picker.offsetWidth, ph = picker.offsetHeight;
      picker.style.visibility = '';
      var top  = rect.top - ph - 6;
      if (top < 8) top = rect.bottom + 6;
      var left = rect.left + rect.width / 2 - pw / 2;
      if (left < 8) left = 8;
      if (left + pw > window.innerWidth - 8) left = window.innerWidth - pw - 8;
      picker.style.top  = top  + 'px';
      picker.style.left = left + 'px';
      picker.style.display = 'flex';
      setTimeout(function() { searchInput.focus(); }, 50);
    }

    function setupTrigger() {
      if (document.getElementById('lit-emoji-trigger')) return;
      var orig = document.getElementById('emoticons-icon');
      if (!orig) return;
      // Clone to strip the site's own event listeners; inherit all computed styles via same tag+class
      var el = orig.cloneNode(false);
      el.id = 'lit-emoji-trigger';
      el.title = 'Emoji';
      el.textContent = '🙂';
      orig.parentNode.replaceChild(el, orig);
      el.addEventListener('click', function(e) { e.stopPropagation(); togglePicker(el); });
    }

    document.addEventListener('click', function(e) {
      // Closed already: nothing to do. This runs for every click in the app, and
      // used to rebuild the whole emoji grid each time.
      if (picker.style.display !== 'flex') return;
      if (!picker.contains(e.target) && e.target.id !== 'lit-emoji-trigger') {
        picker.style.display = 'none';
        searchInput.value = '';
        showCategory(currentCat);
      }
    }, true);

    document.addEventListener('keydown', function(e) {
      if (e.key === 'Escape' && picker.style.display === 'flex') {
        picker.style.display = 'none';
        searchInput.value = '';
        showCategory(currentCat);
        e.stopPropagation();
      }
    }, true);

    window._litInsertEmoji = insertEmoji;
    window._litUpdateFavBar = updateFavBar;

    setupTrigger();
    setupFavBar();
    new MutationObserver(function() {
      if (!document.getElementById('lit-emoji-trigger')) setupTrigger();
      if (!document.getElementById('lit-emoji-favs')) setupFavBar();
    }).observe(document.body, { childList: true, subtree: true });
  })();`).catch(() => {});
}

function injectNavButtons() {
  const LIGHT_THEME_IDS = new Set(['light', 'solarized-light', 'warm-rose', 'blue-steel', 'sage', 'lavender']);
  const isDark = !LIGHT_THEME_IDS.has(settings.theme || 'dark');
  const awayOn = settings.prefs?.away ?? false;
  win.webContents.executeJavaScript(`
    (function() {
      if (document.getElementById('lit-nav-btns')) return;
      var fw = document.querySelector('.C_fw');
      if (!fw) {
        // The buttons go into the site's header; without it there is nowhere to put
        // them. Record that, so a report of "the buttons are gone" can be diagnosed.
        try {
          window.litChat.pageError({ what: 'nav buttons not added: site header (.C_fw) not found',
            error: location.href, header: !!document.getElementById('HeaderComponent') });
        } catch (e) {}
        return;
      }
      var wrap = document.createElement('div');
      wrap.id = 'lit-nav-btns';
      wrap.style.cssText = 'display:inline-flex;align-items:center;gap:8px;margin-left:16px;';
      var isDark = ${JSON.stringify(isDark)};
      var baseColor  = isDark ? '#aaa'  : '#555';
      var hoverColor = isDark ? '#fff'  : '#000';
      var baseBorder = isDark ? '#333'  : '#ccc';
      var hoverBorder = isDark ? '#666' : '#999';
      function mkBtn(label) {
        var s = document.createElement('span');
        s.textContent = label;
        s.setAttribute('role', 'button');
        s.style.cssText = 'color:' + baseColor + ';cursor:pointer;font-size:13px;padding:4px 10px;' +
                          'border:1px solid ' + baseBorder + ';border-radius:4px;display:inline-block;' +
                          'user-select:none;white-space:nowrap;';
        s.addEventListener('mouseover', function() { s.style.color=hoverColor; s.style.borderColor=hoverBorder; });
        s.addEventListener('mouseout',  function() { s.style.color=baseColor;  s.style.borderColor=baseBorder; });
        return s;
      }
      // Use capture=true so we intercept before any ancestor capture-phase handler the site may have
      function armBtn(el, action) {
        ['mousedown', 'mouseup', 'click'].forEach(function(t) {
          el.addEventListener(t, function(e) {
            e.stopPropagation();
            e.stopImmediatePropagation();
            e.preventDefault();
            if (t === 'click') action();
          }, true);
        });
      }

      var roomsBtn   = mkBtn('Rooms');
      var logsBtn    = mkBtn('Logs');
      var profileBtn = mkBtn('My Profile');

      // Away button — built manually so hover respects the active state
      var awayActive = ${JSON.stringify(awayOn)};
      var awayBtn = document.createElement('span');
      awayBtn.textContent = 'Away';
      awayBtn.setAttribute('role', 'button');
      awayBtn.style.cssText = 'cursor:pointer;font-size:13px;padding:4px 10px;' +
        'border:1px solid;border-radius:4px;display:inline-block;user-select:none;white-space:nowrap;';
      var BASE_BTN_CSS = 'cursor:pointer;font-size:13px;padding:4px 10px;border:1px solid;' +
        'border-radius:4px;display:inline-block;user-select:none;white-space:nowrap;transition:none;';
      // On, the button is filled (reverse highlight) in a solid colour that stands
      // out in every theme. Every theme styles these buttons with !important
      // (colour, border, background: transparent), which overrode the old "on"
      // colours entirely and left only the bold text; inline !important wins over
      // a stylesheet's. Off, the theme styles it like the other buttons. Hovering
      // keeps the fill.
      function applyAwayStyle(on, hover) {
        awayActive = on;
        awayBtn.title = on ? 'Away mode is on: click to turn it off' : 'Turn away mode on';
        awayBtn.style.cssText = BASE_BTN_CSS + (on
          ? 'color:#fff !important;font-weight:bold;border-color:#9d174d !important;' +
            'background:' + (hover ? '#be185d' : '#db2777') + ' !important;'
          : 'color:' + (hover ? hoverColor : baseColor) + ';border-color:' + (hover ? hoverBorder : baseBorder) + ';background:none;');
      }
      awayBtn.addEventListener('mouseover', function() { applyAwayStyle(awayActive, true); });
      awayBtn.addEventListener('mouseout',  function() { applyAwayStyle(awayActive, false); });
      applyAwayStyle(awayActive);

      window._litSetAway = function(on) { applyAwayStyle(on); };

      armBtn(roomsBtn,   function() { window.litChat && window.litChat.openRooms(); });
      armBtn(logsBtn,    function() { window.litChat && window.litChat.openLogs(); });
      armBtn(profileBtn, function() { window.litChat && window.litChat.openLitProfile(); });
      armBtn(awayBtn,    function() {
        window.litChat && window.litChat.toggleAway()
          .then(function(on) { applyAwayStyle(on); })
          .catch(function(e) { console.error('[away-btn] toggleAway failed:', e); });
      });

      // Stories: opens the Stories window for the tab on screen (see ui:openStories).
      var storiesBtn = mkBtn('Stories');
      armBtn(storiesBtn, function() { window.litChat && window.litChat.openStories(); });

      wrap.appendChild(roomsBtn);
      wrap.appendChild(logsBtn);
      wrap.appendChild(profileBtn);
      wrap.appendChild(awayBtn);
      wrap.appendChild(storiesBtn);
      fw.appendChild(wrap);
    })();
  `).catch(() => {});
}


// Candy only renders its room list inside the native "Choose a room" modal, so
// our Rooms window and joinRoom() open that modal to read or click the list.
// This keeps it invisible while we do, so the user sees only our chooser.
// quiet(true) hides the modal; quiet(false) closes it and unhides it after
// Candy's fade-out has finished.
const QUIET_ROOM_PANEL_JS = `
  window.__litQuietRoomPanel = window.__litQuietRoomPanel || function(on) {
    if (!document.getElementById('lit-quiet-roompanel-css')) {
      var st = document.createElement('style');
      st.id = 'lit-quiet-roompanel-css';
      st.textContent = 'body.lit-quiet-roompanel #chat-modal, body.lit-quiet-roompanel #chat-modal-overlay { visibility: hidden !important; }';
      document.head.appendChild(st);
    }
    clearTimeout(window.__litQuietRoomPanelTimer);
    if (on) { document.body.classList.add('lit-quiet-roompanel'); return; }
    try { Candy.View.Pane.Chat.Modal.hide(); } catch (e) {
      var m = document.getElementById('chat-modal'), o = document.getElementById('chat-modal-overlay');
      if (m) m.style.display = 'none';
      if (o) o.style.display = 'none';
    }
    window.__litQuietRoomPanelTimer = setTimeout(function() {
      document.body.classList.remove('lit-quiet-roompanel');
    }, 600);
  };
`;

// Resolves once room joins can work: a room tab exists (Candy has joined something),
// or Strophe is connected and authenticated and Candy's status dialog ("Connecting...",
// "Disconnecting...") has been closed for 2 s. Gives up waiting after 90 s.
function waitForChatReady() {
  return win.webContents.executeJavaScript(`
    new Promise(function(resolve) {
      var start = Date.now(), calmSince = 0;
      (function check() {
        if (document.querySelector('#chat-tabs li[data-roomjid]')) { resolve('tab'); return; }
        var conn = null;
        try { conn = Candy.Core.getConnection(); } catch (e) {}
        var modal = document.getElementById('chat-modal');
        var modalUp = modal && getComputedStyle(modal).display !== 'none';
        if (conn && conn.connected && conn.authenticated && !modalUp) {
          if (!calmSince) calmSince = Date.now();
          else if (Date.now() - calmSince >= 2000) { resolve('connected'); return; }
        } else {
          calmSince = 0;
        }
        if (Date.now() - start > 90000) { resolve('timeout'); return; }
        setTimeout(check, 200);
      })();
    })
  `).catch(() => 'error');
}

// Joins and the Rooms window's list read all drive Candy's single room-panel
// modal (and the one quiet-panel timer); run concurrently, one would close the
// modal under another. They go through this queue one at a time. The time cap
// keeps a call whose page was reloaded mid-way from blocking the queue for good.
let roomPanelQueue = Promise.resolve();
function withRoomPanel(fn, fallback, capMs = 60_000) {
  const run = roomPanelQueue.then(() => new Promise(resolve => {
    const timer = setTimeout(() => resolve(fallback), capMs);
    Promise.resolve().then(fn).then(
      v => { clearTimeout(timer); resolve(v); },
      () => { clearTimeout(timer); resolve(fallback); });
  }));
  roomPanelQueue = run;
  return run;
}

// Resolves true once the room's tab is in the room bar, false if the join gave up.
function joinRoom(jid) {
  return withRoomPanel(() => joinRoomNow(jid), false);
}

function joinRoomNow(jid) {
  return win.webContents.executeJavaScript(
    `${QUIET_ROOM_PANEL_JS}
     new Promise(function(resolve) {
       var jid = ${JSON.stringify(jid)};

       // 1. Already in the roombar — nothing to do.
       // By the time we get here, Candy.Core.getUser() has confirmed auth, so a tab
       // in the roombar means the room is genuinely joined (not just a stale restored element).
       if (document.querySelector('li[data-roomjid=' + JSON.stringify(jid) + '] a.label')) {
         resolve(true); return;
       }

       // Any Candy dialog other than our (hidden) room list: a status or nick
       // dialog the user has open, or Candy reporting on this join (banned, room
       // full, password needed). Those are the user's to see, never ours to hide.
       function foreignModalUp() {
         var modal = document.getElementById('chat-modal');
         if (!modal || getComputedStyle(modal).display === 'none') return false;
         return !modal.querySelector('ul.simplePaginationChatRoomList');
       }
       function reveal() {
         clearTimeout(window.__litQuietRoomPanelTimer);
         document.body.classList.remove('lit-quiet-roompanel');
       }
       function dismiss() {
         if (foreignModalUp()) reveal();
         else window.__litQuietRoomPanel(false);
       }

       function waitForTab(timeoutMs) {
         var deadline = Date.now() + (timeoutMs || 8000);
         var poll = setInterval(function() {
           if (document.querySelector('li[data-roomjid=' + JSON.stringify(jid) + '] a.label')) {
             clearInterval(poll); dismiss(); resolve(true);
           } else if (Date.now() > deadline) {
             clearInterval(poll); dismiss();
             console.warn('[join] gave up waiting for tab, falling back to UI click:', jid);
             tryViaUI();
           }
         }, 100);
       }

       // 2. Try Candy's programmatic join — bypasses pagination entirely.
       // NOTE: disabled — if the server rejects this stanza, Candy marks the room
       // as failed internally and the subsequent UI-click fallback also silently fails.
       // Going straight to path 3 keeps Candy's state clean for the first attempt.
       // Re-enable if path 3 proves too slow for rooms that do work via direct join.
       //
       // try {
       //   var act = typeof Candy !== 'undefined' && Candy.Core &&
       //             Candy.Core.Action && Candy.Core.Action.Jabber &&
       //             Candy.Core.Action.Jabber.Room;
       //   if (act && typeof act.Join === 'function') {
       //     act.Join(jid);
       //     waitForTab(8000);
       //     return;
       //   }
       // } catch(e) {}

       // 3. Room panel UI — open it if not already open, search across pages
       function tryViaUI() {
         var tryClickInList = function() {
           var links = document.querySelectorAll('ul.simplePaginationChatRoomList li a');
           for (var i = 0; i < links.length; i++) {
             var href = (links[i].getAttribute('href') || '').replace(/^#/, '');
             if (href === jid) {
               links[i].click();
               return true;
             }
           }
           return false;
         };

         // Click the pagination "next page" control
         var seenPages = new Set();
         function advancePage() {
           var items = document.querySelectorAll('#roomPanel li, #chat-rooms li, .simplePagination li');
           var foundCurrent = false;
           for (var i = 0; i < items.length; i++) {
             var cls = items[i].className || '';
             if (/current/i.test(cls)) { foundCurrent = true; continue; }
             if (foundCurrent && !(/disabled|prev/i.test(cls))) {
               var a = items[i].querySelector('a');
               if (a) {
                 var key = a.textContent.trim();
                 if (seenPages.has(key)) return false;
                 seenPages.add(key);
                 a.click();
                 return true;
               }
             }
           }
           return false;
         }
         // Only open the panel if the room list isn't already visible —
         // clicking the tab when it's already open would toggle it closed
         if (!document.querySelector('ul.simplePaginationChatRoomList li a')) {
           window.__litQuietRoomPanel(true);
           document.querySelector('#roomPanel-tab a.label')?.click();
         }

         // The site deletes empty rooms daily, so a favourite may not exist when we
         // come to join it. Once the room list has been up for a moment without it,
         // create it the way the panel's own "Start a New Chat Room" box does (the
         // site's handler asks its room bot, which creates the room and invites us).
         function createRoom() {
           var name = jid.split('@')[0];
           var input = document.getElementById('let_me_input');
           var button = document.getElementById('let_me_button');
           if (!input || !button || !name || name.indexOf('"') !== -1) return false;
           console.warn('[join] not in the room list; creating it:', jid);
           input.value = name;
           button.click();
           return true;
         }

         var tries = 0;
         var clickedLink = false;
         var clickAttempts = 0;
         var waitTicks = 80;        // how long to wait for the tab once the join is sent
         var listSeenAt = -1;       // tick at which the room list first had entries
         var poll = setInterval(function() {
           // After clicking the link, wait for the tab — retry the click every 3 s if needed
           if (clickedLink) {
             if (document.querySelector('li[data-roomjid=' + JSON.stringify(jid) + '] a.label')) {
               clearInterval(poll); dismiss(); resolve(true); return;
             }
             // Candy answered the join with a dialog: show it now rather than after
             // the timeout, and keep watching in case the join still goes through.
             if (foreignModalUp()) { reveal(); if (tries++ > waitTicks) { clearInterval(poll); resolve(false); } return; }
             if (++tries > waitTicks) {
               console.warn('[join] tab never appeared after click for:', jid);
               clearInterval(poll); dismiss(); resolve(false); return;
             }
             // Retry the click every 30 ticks (3 s) in case the first click was lost
             if (tries % 30 === 0 && clickAttempts < 3) {
               ++clickAttempts;
               tryClickInList();
             }
             return;
           }
           if (tryClickInList()) {
             clickedLink = true; clickAttempts = 1; tries = 0; return;
           }
           tries++;
           if (tries % 20 === 0) advancePage();
           // The previous room-panel action (a join, or the Rooms window reading the
           // list) can still be closing the panel when this one starts: the list we
           // saw then vanishes and never comes back. If the panel is closed and has
           // no list, open it again.
           if (tries % 20 === 10 && !document.querySelector('ul.simplePaginationChatRoomList li a')) {
             var modal = document.getElementById('chat-modal');
             if (modal && getComputedStyle(modal).display === 'none') {
               window.__litQuietRoomPanel(true);
               var tab = document.querySelector('#roomPanel-tab a.label');
               if (tab) tab.click();
             }
           }
           // Only a list that has stayed up counts as proof the room is missing.
           if (!document.querySelector('ul.simplePaginationChatRoomList li a')) listSeenAt = -1;
           else if (listSeenAt < 0) listSeenAt = tries;
           if (listSeenAt >= 0 && tries - listSeenAt >= 15 && createRoom()) {
             // Treat it like a clicked link, with more time for the bot's invite
             // and no re-clicks of a list the room isn't in.
             clickedLink = true; clickAttempts = 3; tries = 0; waitTicks = 150;
             return;
           }
           if (tries > 100) {
             clearInterval(poll);
             console.warn('[join] gave up on:', jid,
               '— visible rooms:', Array.from(
                 document.querySelectorAll('ul.simplePaginationChatRoomList li a')
               ).map(function(a){ return (a.getAttribute('href')||'').replace(/^#/,''); }));
             dismiss(); resolve(false);
           }
         }, 100);
       }

       // Don't open the room list over another dialog (it would be hidden with
       // it and then closed): wait for it to go, and give up if it stays.
       var waitStart = Date.now();
       (function whenClear() {
         if (!foreignModalUp()) { tryViaUI(); return; }
         if (Date.now() - waitStart > 20000) {
           console.warn('[join] another dialog stayed open; not joining', jid);
           resolve(false); return;
         }
         setTimeout(whenClear, 200);
       })();
     })`
  ).then(Boolean, () => false);
}

// Link windows show whatever anyone in chat links to, and every window.open from
// them lands here too. Only web pages open: the main process would otherwise load
// file:, litpic: or custom-scheme URLs that the requesting page could not open
// itself. The cap stops a page from spawning windows in a loop.
const MAX_LINK_WINDOWS = 12;
const linkWindows = new Set();

function urlProtocol(u) {
  try { return new URL(u).protocol; } catch { return null; }
}

// Hands a link to the OS. Only web and mail links: a page could otherwise name
// file:, smb: or any protocol handler installed on the system.
function openExternalSafe(u) {
  if (['http:', 'https:', 'mailto:'].includes(urlProtocol(u))) shell.openExternal(u).catch(() => {});
}

function openLinkWindow(url) {
  const protocol = urlProtocol(url);
  if (protocol === 'mailto:') { openExternalSafe(url); return; }
  if (protocol !== 'http:' && protocol !== 'https:') { console.warn('[links] not opening', url.slice(0, 100)); return; }
  if (linkWindows.size >= MAX_LINK_WINDOWS) { console.warn('[links] too many link windows open'); return; }
  const title = new URL(url).hostname;
  // literotica.com keeps the chat's session (already logged in); any other site
  // gets an in-memory session of its own (see link-session.js).
  const kind = linkSessionKind(url);
  const w = new BrowserWindow({
    width: 900,
    height: 700,
    parent: win,
    title,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      ...(kind === 'chat' ? { partition: PARTITION } : { session: outsideLinkSession() }),
    },
  });
  linkWindows.add(w);
  w.on('closed', () => linkWindows.delete(w));
  w.loadURL(url).catch(() => {});   // failed loads and downloads show in the window itself
  wireLinkContents(w.webContents, w);
  // A page never takes its window to the other kind of site, by a link, a script
  // or a server redirect: that address opens in a new window with the right
  // session, and a window that never showed a page of its own (a redirecting
  // short link, say) closes.
  let shownPage = false;
  w.webContents.on('did-navigate', () => { shownPage = true; });
  const keepSession = (e, navUrl, isMainFrame) => {
    if (isMainFrame === false || !leavesSession(kind, navUrl)) return;
    e.preventDefault();
    openLinkWindow(navUrl);
    if (!shownPage && !w.isDestroyed()) w.close();
  };
  w.webContents.on('will-redirect', (e, navUrl, _inPlace, isMainFrame) => keepSession(e, e.url || navUrl, e.isMainFrame ?? isMainFrame));
  w.webContents.on('will-navigate', (e, navUrl) => keepSession(e, e.url || navUrl, true));
  w.webContents.on('will-navigate', (_e, navUrl) => {
    // Allow navigation within the child window (browsing around the site)
    // Update the title as the user navigates
    w.webContents.once('did-finish-load', () => {
      try { w.setTitle(new URL(w.webContents.getURL()).hostname); } catch { /* ignore */ }
    });
  });
}

// The session for link windows outside literotica.com, set up on first use. In
// memory only, with nothing granted beyond what any page may have, and a plain
// Chrome user agent: Electron's default names the app to every site opened.
let _outsideLinkSession = null;
function outsideLinkSession() {
  if (_outsideLinkSession) return _outsideLinkSession;
  const sess = session.fromPartition(OUTSIDE_PARTITION);
  const allowed = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock']);
  sess.setPermissionRequestHandler((_wc, permission, callback) => callback(allowed.has(permission)));
  sess.setPermissionCheckHandler((_wc, permission) => allowed.has(permission));
  sess.setUserAgent(PREVIEW_USER_AGENT);
  _outsideLinkSession = sess;
  return sess;
}

// Right-click menu and popup handling for a page browsed like a link window: the link
// windows themselves, and the story <webview> in the Stories window (hostWin is the
// window the menu pops up over).
function wireLinkContents(wc, hostWin) {
  // Electron provides no context menu by default — build one so right-click works
  // (copy text/links/images, navigation, paste into form fields, etc.).
  wc.on('context-menu', (_e, params) => {
    const template = [];
    const sep = () => { if (template.length && template[template.length - 1].type !== 'separator') template.push({ type: 'separator' }); };

    if (params.linkURL) {
      template.push(
        { label: 'Open Link in New Window', click: () => openLinkWindow(params.linkURL) },
        { label: 'Open Link in Browser', click: () => openExternalSafe(params.linkURL) },
        { label: 'Copy Link Address', click: () => copyTextSafely(clipboard, params.linkURL) },
      );
    } else {
      // A selected address that isn't a link: profile bios show URLs as plain text,
      // and in the profile editor (the toolbar's Profile button) inside an editable
      // field, which is why this isn't limited to non-editable text.
      const url = urlFromSelection(params.selectionText);
      if (url) template.push(
        { label: `Open "${menuLabelUrl(url)}" in Browser`, click: () => openExternalSafe(url) },
        { label: `Open "${menuLabelUrl(url)}" in New Window`, click: () => openLinkWindow(url) },
      );
    }

    if (params.mediaType === 'image' && params.srcURL) {
      sep();
      template.push(
        { label: 'Copy Image', click: () => wc.copyImageAt(params.x, params.y) },
        { label: 'Copy Image Address', click: () => copyTextSafely(clipboard, params.srcURL) },
        { label: 'Save Image As…', click: () => wc.downloadURL(params.srcURL) },
      );
    }

    if (params.isEditable) {
      sep();
      template.push(
        { role: 'cut', enabled: params.editFlags.canCut },
        { role: 'copy', enabled: params.editFlags.canCopy },
        { role: 'paste', enabled: params.editFlags.canPaste },
        { role: 'selectAll' },
      );
    } else if (params.selectionText) {
      sep();
      template.push({ role: 'copy' }, { role: 'selectAll' });
    }

    // Watch a user — only offer this when we can actually identify a user:
    // a username-shaped text selection, or a Literotica profile URL, which look
    // like https://www.literotica.com/authors/<username>. Otherwise it would
    // clutter every link/page.
    let watchGuess = '';
    const selTrim = (params.selectionText || '').trim();
    if (/^[A-Za-z0-9_.-]{2,30}$/.test(selTrim)) {
      watchGuess = selTrim;
    } else {
      const candidate = params.linkURL || wc.getURL();
      let host = '';
      try { host = new URL(candidate).hostname; } catch { /* not a URL */ }
      if (/(?:^|\.)literotica\.com$/i.test(host)) {
        const m = /\/authors\/([A-Za-z0-9_.-]+)/i.exec(candidate);
        if (m) watchGuess = m[1];
      }
    }
    if (watchGuess) {
      sep();
      template.push({ label: `Watch "${watchGuess}"`, click: () => addWatchedUserViaPrompt(hostWin, watchGuess) });
      template.push(isIgnored(watchGuess)
        ? { label: `Unignore "${watchGuess}"`, click: () => unignoreUser(watchGuess) }
        : { label: `Ignore "${watchGuess}"`, click: () => ignoreUser(watchGuess) });
    }

    sep();
    template.push(
      { label: 'Back', enabled: wc.canGoBack(), click: () => wc.goBack() },
      { label: 'Forward', enabled: wc.canGoForward(), click: () => wc.goForward() },
      { label: 'Reload', click: () => wc.reload() },
    );
    // Not for pages that need the login only this app has (see canOpenPageInBrowser).
    if (canOpenPageInBrowser(wc.getURL()))
      template.push({ label: 'Open This Page in Browser', click: () => openExternalSafe(wc.getURL()) });
    sep();
    template.push({ label: 'Inspect Element', click: () => wc.inspectElement(params.x, params.y) });

    Menu.buildFromTemplate(template).popup({ window: hostWin });
  });
  // Links inside the page open in new child windows
  wc.setWindowOpenHandler(({ url: u }) => {
    openLinkWindow(u);
    return { action: 'deny' };
  });
}

// ── Story search ─────────────────────────────────────────────────────────────
// Search box and Random in the toolbar open one Stories window: result cards from
// stories.picpub.art, and the story itself in a <webview> under the same header.
// Requests go through net.fetch here because the search API sends no CORS headers.

const STORIES_TIMEOUT_MS = 15000;

async function storiesFetchJson(url) {
  const res = await net.fetch(url, { signal: AbortSignal.timeout(STORIES_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Story search failed: ${res.status} ${res.statusText}`);
  return res.json();
}

function openStoriesWindow(opts = {}) {
  const run = { q: opts.q || '', random: !!opts.random, category: opts.category || '' };
  if (storiesWin && !storiesWin.isDestroyed()) {
    storiesWin.webContents.send('stories:run', run);
    storiesWin.show();
    storiesWin.focus();
    return;
  }
  storiesWin = new BrowserWindow({
    width: 900,
    height: 760,
    title: 'Stories',
    parent: win,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      webviewTag: true,
      preload: path.join(__dirname, 'stories-preload.js'),
    },
  });
  const wc = storiesWin.webContents;
  // The story <webview> gets no preload or Node, only http(s) pages, and the chat's
  // session so the Literotica login carries over, as in link windows.
  wc.on('will-attach-webview', (e, webPreferences, params) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    if (!/^https?:\/\//i.test(params.src || '') || params.partition !== PARTITION) e.preventDefault();
  });
  wc.on('did-attach-webview', (_e, guest) => {
    wireLinkContents(guest, storiesWin);
    // Keys typed in the story go to the guest page, so Esc-to-results is caught here.
    guest.on('before-input-event', (e, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape' && !input.alt && !input.control && !input.meta && !input.shift) {
        e.preventDefault();
        wc.send('stories:back');
      }
    });
  });
  // The Stories page itself never navigates; links in it open as link windows.
  guardLocalWindow(wc, { file: 'stories.html', openLink: openLinkWindow, webviews: true });
  wc.on('context-menu', (_e, params) => {
    const template = buildChatContextMenu(params, { copyText: (t) => copyTextSafely(clipboard, t) });
    if (template.length) Menu.buildFromTemplate(template).popup({ window: storiesWin });
  });
  storiesWin.loadFile('stories.html', { query: {
    dark: isLightTheme() ? '0' : '1',
    partition: PARTITION,
    q: run.q,
    random: run.random ? '1' : '0',
    category: run.category,
  } });
  storiesWin.on('closed', () => { storiesWin = null; });
}

// The Stories button picks what to show from the active tab and rooms.txt (see there).
// Read on every click so an edit to it applies without a restart.
function loadRoomMap() {
  try { return stories.parseRoomMap(fs.readFileSync(path.join(__dirname, 'rooms.txt'), 'utf8')); }
  catch { return new Map(); }
}

// Name of the room on screen, or '' for a private chat or no room.
async function activeRoomName() {
  try {
    return await win.webContents.executeJavaScript(`(function() {
      var jid = Candy.View.getCurrent().roomJid;
      var pane = jid && Candy.View.Pane.Chat.rooms[jid];
      if (!pane || pane.type !== 'groupchat') return '';
      var room = Candy.Core.getRoom(jid);
      return (room && room.getName()) || pane.name || '';
    })()`);
  } catch { return ''; }
}

ipcMain.on('ui:openStories', async () => {
  openStoriesWindow(stories.storyOptsForRoom(await activeRoomName(), loadRoomMap()));
});

ipcMain.handle('stories:search', async (e, opts) => {
  if (!fromStoriesWindow(e)) return { error: 'not allowed from this page' };
  try {
    return stories.normalizeResponse(await storiesFetchJson(stories.buildSearchUrl(opts || {})));
  } catch (e) {
    return { error: friendlyFetchError(e, 'Story search') };
  }
});

let storyCategories = null; // fetched once per session
ipcMain.handle('stories:categories', async (e) => {
  if (!fromStoriesWindow(e)) return [];
  if (storyCategories) return storyCategories;
  try {
    const json = await storiesFetchJson(stories.categoriesUrl());
    const list = Array.isArray(json.categories) ? json.categories.filter(c => typeof c === 'string') : [];
    if (list.length) storyCategories = list;
    return list;
  } catch { return []; }
});

function openRoomManager() {
  if (roomWin && !roomWin.isDestroyed()) { roomWin.focus(); return; }
  roomWin = new BrowserWindow({
    width: 480,
    height: 640,
    title: 'Rooms',
    parent: win,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'rooms-preload.js'),
    },
  });
  guardLocalWindow(roomWin.webContents, { file: 'rooms.html' });
  roomWin.loadFile('rooms.html');
  roomWin.webContents.once('did-finish-load', () => injectDialogTheme(roomWin.webContents));
  roomWin.on('closed', () => { roomWin = null; });
}

ipcMain.handle('rooms:list', (e) => fromRoomManager(e) ? withRoomPanel(async () => {
  try {
    // Open the room panel invisibly, read the list, close it again. If the
    // user has the native panel open themselves, read it and leave it alone.
    // If some other Candy modal is up, don't queue the room panel behind it
    // (Candy would pop it up as soon as that modal closes).
    return await win.webContents.executeJavaScript(`
      ${QUIET_ROOM_PANEL_JS}
      new Promise((resolve) => {
        const read = () => Array.from(document.querySelectorAll('ul.simplePaginationChatRoomList li a')).map(a => ({
          jid:   (a.getAttribute('href') || '').replace(/^#/, ''),
          name:  a.querySelector('.roomName')?.textContent?.trim() ?? '',
          count: parseInt(a.querySelector('.roomCounter')?.textContent) || 0,
        })).filter(r => r.jid && r.name);

        const modal = document.getElementById('chat-modal');
        const modalUp = modal && getComputedStyle(modal).display !== 'none';
        if (modalUp) { resolve(read()); return; }

        window.__litQuietRoomPanel(true);
        document.querySelector('#roomPanel-tab a.label')?.click();
        let tries = 0;
        (function attempt() {
          const items = read();
          if (items.length || tries++ > 49) {
            window.__litQuietRoomPanel(false);
            resolve(items);
          } else {
            setTimeout(attempt, 100);
          }
        })();
      })
    `);
  } catch { return []; }
}, []) : []);

ipcMain.on('rooms:join',  (e, jid) => { if (!fromRoomManager(e)) return; restoreMainWindow(); joinRoom(jid); });
ipcMain.on('ui:openRooms', () => openRoomManager());

// Errors caught in the chat page (see injectStanzaGuard), appended to
// <profile>/page-errors.log so a user can send it with a bug report.
const PAGE_ERRORS_FILE = path.join(PROFILE_DIR, 'page-errors.log');
// The same error tends to repeat for every stanza of a burst (e.g. groupchat
// lines for a room just left), and each used to cost a synchronous stat and
// append. Now each distinct error is written at most once a minute, with a count
// of the repeats in between, and the writes are asynchronous and in order.
const pageErrorsSeen = new Map();   // "what|error" → { last, repeats }
let pageErrorWrites = Promise.resolve();
// The page is remote content: reports are checked from the right page, bounded in
// size and shape (page-input.js), and at most 30 a minute are written.
const pageErrorRate = createRateLimiter(30, 60_000);
ipcMain.on('page:error', (e, raw) => {
  try {
    if (!fromChatPage(e)) return;
    const info = sanitizePageError(raw);
    if (!info) return;
    const key = `${info.what}|${info.error}`;
    const now = Date.now();
    const seen = pageErrorsSeen.get(key);
    if (seen && now - seen.last < 60_000) { seen.repeats++; return; }
    const repeats = seen ? seen.repeats : 0;
    pageErrorsSeen.delete(key);
    pageErrorsSeen.set(key, { last: now, repeats: 0 });
    if (pageErrorsSeen.size > 200) pageErrorsSeen.delete(pageErrorsSeen.keys().next().value);
    if (!pageErrorRate()) return;
    appendErrorLog({ ...info, ...(repeats ? { repeatsInLastMinute: repeats } : {}) });
  } catch { /* logging must never break the app */ }
});

// Appends one entry to page-errors.log (rotated at 512 KB), asynchronously and
// in order. Also used for problems outside the page, such as a notification the
// system refused, so one file holds what a bug report needs.
function appendErrorLog(info) {
  const line = JSON.stringify({ at: new Date().toISOString(), version: app.getVersion(), ...info });
  pageErrorWrites = pageErrorWrites.then(async () => {
    try {
      if ((await fs.promises.stat(PAGE_ERRORS_FILE)).size > 512 * 1024)
        await fs.promises.rename(PAGE_ERRORS_FILE, PAGE_ERRORS_FILE + '.old');
    } catch { /* no file yet */ }
    await fs.promises.appendFile(PAGE_ERRORS_FILE, line + '\n');
  }).catch(() => { /* logging must never break the app */ });
}
ipcMain.on('ui:openLogs',  () => openLogViewer());
ipcMain.on('ui:openLitProfile', () => openLinkWindow('https://www.literotica.com/my/#/user/profile'));

ipcMain.handle('prefs:toggleAway', () => {
  if (!settings.prefs) settings.prefs = {};
  settings.prefs.away = !settings.prefs.away;
  if (!settings.prefs.away) { awayLimits = createReplyLimits(); awayConversations.clear(); }
  saveSettings();
  createAppMenu();
  updateTray();
  return settings.prefs.away; // returned to renderer so button can update its style
});

ipcMain.handle('ignore:list', () => [...ignoreList.values()]);
ipcMain.handle('ignore:add', (_e, name) => ignoreUser(name));
ipcMain.handle('ignore:remove', (_e, name) => unignoreUser(name));
ipcMain.handle('ignore:importNative', (_e, names) => importNativeIgnores(names));

// A peer's LitChat handshake reached us (see injectCaps). Repeat handshakes with
// an already-known peer are the common case, so only touch the disk on a change.
ipcMain.handle('caps:seen', (_e, nick, version) => {
  if (recordCap(peerCaps, nick, version)) {
    saveCaps(peerCaps);
    console.log('[caps] peer runs LitChat:', normNick(nick), 'v' + version);
  }
  return true;
});
ipcMain.handle('caps:list', () => [...peerCaps.values()]);
ipcMain.handle('caps:has', (_e, nick) => hasCap(peerCaps, nick));

ipcMain.handle('status:getHidden', (e, jid) =>
  fromChatPage(e) && isRoomJid(jid) && Object.hasOwn(settings.hideStatusRooms || {}, jid));
// Stored in settings.json, so only room JIDs, and a bounded number of them.
ipcMain.handle('status:setHidden', (e, jid, hidden) => {
  if (!fromChatPage(e) || !isRoomJid(jid)) return false;
  if (!settings.hideStatusRooms) settings.hideStatusRooms = {};
  const known = Object.hasOwn(settings.hideStatusRooms, jid);
  if (hidden && !known && Object.keys(settings.hideStatusRooms).length >= MAX_HIDDEN_ROOMS) return false;
  if (hidden) settings.hideStatusRooms[jid] = true;
  else delete settings.hideStatusRooms[jid];
  saveSettings();
});

// Partner-owned album tokens confirmed live by a HEAD check, with the time of
// that check. Without this every DM pane open re-HEAD-checked every live token
// in the last 100 messages before history could render.
const picpubLiveTokens = new Map();   // token → ms timestamp of last confirmation
const PICPUB_LIVE_TTL_MS = 10 * 60 * 1000;
const PICPUB_CHECK_BUDGET_MS = 3000;  // max total wait before history renders regardless

// The log viewer's deletes (see rewriteLogs for why they run here).
ipcMain.handle('logs:deleteMessages', (e, sigs) => {
  if (!fromLogViewer(e) || !Array.isArray(sigs)) return false;
  const sigSet = new Set(sigs.filter(x => typeof x === 'string'));
  rewriteLogs(m => !sigSet.has(msgSig(m)));
  return true;
});
ipcMain.handle('logs:deleteGroup', (e, username, room) => {
  if (!fromLogViewer(e)) return false;
  if (typeof username !== 'string' || !username || (room !== null && typeof room !== 'string')) return false;
  const target = username.toLowerCase();
  rewriteLogs(m => {
    if (peerName(m) !== target) return true;
    if (room === null) return roomOf(m) !== null;   // keep non-DMs
    return roomOf(m) !== room;                       // keep other rooms
  });
  return true;
});

// The IPC calls that hand out DM history or act on our PicPub albums answer only
// the chat page itself, in the main window (preload.js exposes them nowhere else
// either), and only over https (see origins.js).
function fromChatPage(e) {
  try { return !!win && e.sender === win.webContents && isChatUrl(e.senderFrame.url); }
  catch { return false; }
}

ipcMain.handle('logs:dmHistory', async (e, username) => {
  if (!fromChatPage(e)) return [];
  const msgs = messagesWithPeer(username);
  // The history is read anyway: it also tells whether the user ever wrote to them.
  if (recordFromHistory(writtenTo, username, msgs, settings.prefs?.awayMessage || "I'm currently away."))
    noteWrittenTo([peerKey(username)]);
  const now = Date.now() / 1000;
  const photoRe = /\u{1F4F7} View photo: https:\/\/picpub\.art\/v\/([a-f0-9]+)(?:\?[^#\s"'<>]*)?#(\w+(?:\.\w+)*)/u;
  // Copy before annotating: the log store hands out its cached objects.
  const recent = msgs.slice(-100).map(m => ({ ...m }));
  const toCheck = new Set();
  for (const m of recent) {
    const match = photoRe.exec(m.body || '');
    if (!match) continue;
    const token = match[1];
    const album = settings.picpubAlbums?.[token];
    if (album) {
      if (album.expiresAt < now) m._photoExpired = true;
    } else if (picpubExpiredTokens.has(token)) {
      m._photoExpired = true;
    } else if ((picpubLiveTokens.get(token) || 0) > Date.now() - PICPUB_LIVE_TTL_MS) {
      // recently confirmed live — nothing to do
    } else {
      toCheck.add(token);
    }
  }
  // HEAD-check tokens we don't own (partner's uploads) in parallel, but never
  // let PicPub being slow hold up the history: whatever hasn't answered within
  // the budget is treated as live (the history <img> swaps to a placeholder on
  // load error anyway), and the check keeps running to warm the caches.
  if (toCheck.size) {
    const checks = Promise.all([...toCheck].map(async token => {
      try {
        const res = await picpubFetch(`https://picpub.art/v/${token}`, { method: 'HEAD' }, 5_000);
        if (res.status === 404 || res.status === 410) picpubExpiredTokens.add(token);
        else picpubLiveTokens.set(token, Date.now());
      } catch { /* network error — assume still live, re-check next time */ }
    }));
    await Promise.race([checks, new Promise(r => setTimeout(r, PICPUB_CHECK_BUDGET_MS))]);
    // Second pass: annotate now that we have results
    for (const m of recent) {
      if (m._photoExpired) continue;
      const match = photoRe.exec(m.body || '');
      if (match && picpubExpiredTokens.has(match[1])) m._photoExpired = true;
    }
  }
  // Attach thumbnail source for expired photo messages
  await Promise.all(recent.map(async m => {
    if (!m._photoExpired) return;
    const match = photoRe.exec(m.body || '');
    if (!match) return;
    const hash = match[2];
    const meta = photoMeta[hash];
    const isVideo = /\.(mp4|webm|mov|mkv|avi)$/i.test(hash);
    if (!isVideo && meta?.nativeUrl) {
      m._thumbSrc = `https://picpub.art/96x96/${hash}`;
    } else if (!isVideo) {
      const src = await thumbDataUrl(hash);
      if (src) m._thumbSrc = src;
    }
  }));
  return recent;
});

ipcMain.handle('rooms:getFavourites', (e) => fromRoomManager(e) ? (settings.favourites ?? {}) : {});

ipcMain.handle('rooms:setFavourite', (e, jid, name, val) => {
  if (!fromRoomManager(e)) return;
  if (!settings.favourites) settings.favourites = {};
  if (val) settings.favourites[jid] = {
    name,
    autoJoin:      settings.favourites[jid]?.autoJoin      ?? false,
    notifyJoin:    settings.favourites[jid]?.notifyJoin    ?? false,
    notifyMessage: settings.favourites[jid]?.notifyMessage ?? false,
  };
  else delete settings.favourites[jid];
  saveSettings();
});

ipcMain.handle('rooms:setAutoJoin', (e, jid, val) => {
  if (!fromRoomManager(e) || !settings.favourites?.[jid]) return;
  settings.favourites[jid].autoJoin = val;
  saveSettings();
});

ipcMain.handle('rooms:setNotifyJoin', (e, jid, val) => {
  if (!fromRoomManager(e) || !settings.favourites?.[jid]) return;
  settings.favourites[jid].notifyJoin = val;
  saveSettings();
});

ipcMain.handle('rooms:setNotifyMessage', (e, jid, val) => {
  if (!fromRoomManager(e) || !settings.favourites?.[jid]) return;
  settings.favourites[jid].notifyMessage = val;
  saveSettings();
});


// Inserts the theme, user.css and size CSS into the chat page, removing what the
// previous run inserted. Runs are queued: page load and theme or text-size
// changes used to interleave on cssKeys, and the keys that got lost left an old
// theme or font size layered under the new one until the next reload. Removing
// keys from before a reload is a harmless no-op.
let cssQueue = Promise.resolve();
function applyPageCss() {
  const run = cssQueue.then(async () => {
    const old = cssKeys;
    cssKeys = [];
    for (const k of old) await win.webContents.removeInsertedCSS(k).catch(() => {});
    const theme = settings.theme || 'dark';
    // Themes that supply their own CSS (everything except the bare 'light' which needs none)
    const CUSTOM_LIGHT = new Set(['solarized-light', 'warm-rose', 'blue-steel', 'sage', 'lavender']);
    if (theme !== 'light') {
      // Always inject the bundled theme first so app updates reach everyone
      const themePath = getThemeFile(theme);
      if (fs.existsSync(themePath))
        cssKeys.push(await win.webContents.insertCSS(fs.readFileSync(themePath, 'utf8')));
    }
    cssKeys.push(await win.webContents.insertCSS(watchedRosterCSS()));
    // Then layer the user's personal overrides on top — with every theme; plain
    // Light (which has no theme file) used to skip them.
    if (fs.existsSync(USER_CSS))
      cssKeys.push(await win.webContents.insertCSS(fs.readFileSync(USER_CSS, 'utf8')));
    if (theme !== 'light') {
      // Remove the baked-in white background from the logo PNG via canvas pixel manipulation.
      // CSS mix-blend-mode cannot cross GPU compositing layer boundaries so JS is required.
      removeLogoBg();
    }
    // For dark-background themes, force the logo SVG paths white regardless of
    // whether the Literotica site itself has dark_theme active (they're independent).
    // Light themes handle logo colour in their own CSS.
    if (theme !== 'light' && !CUSTOM_LIGHT.has(theme)) {
      cssKeys.push(await win.webContents.insertCSS(
        '#headerLogo path{fill:white!important}' +
        '#headerLogo .logo__l,#headerLogo .logo__r{fill:#4a89f3!important}'
      ));
    }
    const fsPx = settings.prefs?.fontSize;
    if (fsPx && fsPx !== 15)
      cssKeys.push(await win.webContents.insertCSS(fontSizeCSS(fsPx)));
    const nameW = settings.prefs?.nameColWidth ?? DEFAULT_NAME_WIDTH;
    if (nameW !== 110)
      cssKeys.push(await win.webContents.insertCSS(nameColCSS(nameW)));
  }).catch(e => console.error('[theme] could not apply CSS:', e.message));
  cssQueue = run;
  return run;
}

async function setTheme(theme) {
  settings.theme = theme;
  saveSettings();
  await applyPageCss();
  if (theme === 'light') {
    // Restore original logo src if we previously replaced it
    win.webContents.executeJavaScript(`
      (function() {
        var img = document.querySelector('#headerLogoWrap img');
        if (img && img.dataset.litOrigSrc) { img.src = img.dataset.litOrigSrc; img.style.filter = ''; }
      })();
    `).catch(() => {});
  }
  // Re-inject nav buttons with updated theme colours
  await win.webContents.executeJavaScript(
    `var e=document.getElementById('lit-nav-btns');if(e)e.remove();`
  ).catch(() => {});
  injectNavButtons();
  createAppMenu();
}

function switchProfile(id) {
  const { dialog } = require('electron');
  const name = profiles.list[id]?.name || id;
  dialog.showMessageBox(win, {
    type: 'question',
    buttons: ['Switch', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    title: 'Switch Profile',
    message: `Switch to "${name}"?`,
    detail: 'The app will restart to load the new profile.',
  }).then(({ response }) => {
    // Electron already moved the radio check to the clicked profile; put it back.
    if (response !== 0) { createAppMenu(); return; }
    if (CLI_PROFILE) {
      // Relaunch replacing the --profile arg so this window switches profiles
      const baseArgs = process.argv.slice(1).filter((a, i, arr) =>
        a !== '--profile' && arr[i - 1] !== '--profile'
      );
      app.relaunch(updaterPolicy.relaunchOptions({ args: [...baseArgs, '--profile', id] }));
    } else {
      updateProfiles(p => { p.active = id; });
      app.relaunch(updaterPolicy.relaunchOptions());
    }
    app.quit();
  });
}

function createProfile() {
  const dialogWin = new BrowserWindow({
    width: 360,
    height: 145,
    parent: win,
    modal: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    title: 'New Profile',
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'profile-dialog-preload.js'),
    },
  });
  dialogWin.setMenu(null);
  const dialogContents = dialogWin.webContents;
  guardLocalWindow(dialogContents, { file: 'profile-dialog.html' });
  dialogWin.loadFile('profile-dialog.html');

  const onName = (e, name) => {
    if (!isFromLocalPage(e, dialogContents, 'profile-dialog.html')) return;
    if (typeof name !== 'string' || !name.trim()) return;
    ipcMain.removeListener('profile:new-name', onName);   // one profile per dialog
    name = name.trim();
    let id;
    updateProfiles(p => {
      id = slugify(name);
      let n = 2;
      while (p.list[id]) id = `${slugify(name)}-${n++}`;
      p.list[id] = { name };
    });
    fs.mkdirSync(path.join(BASE_USERDATA, 'profiles', id), { recursive: true });
    createAppMenu();
  };

  // Not once(): a message from anywhere else must not use up the dialog's answer.
  ipcMain.on('profile:new-name', onName);
  dialogWin.on('closed', () => ipcMain.removeListener('profile:new-name', onName));
}

function playNotificationSound() {
  if (settings.prefs?.notificationSound === false) return;
  win.webContents.executeJavaScript(`
    (function() {
      try {
        // One context for every chime: a new one each time was never closed, and
        // each kept an audio output stream and rendering thread alive.
        var ctx = window.__litChimeCtx || (window.__litChimeCtx = new AudioContext());
        if (ctx.state === 'suspended') ctx.resume();
        [523.25, 659.25].forEach(function(freq, i) {
          var osc = ctx.createOscillator();
          var gain = ctx.createGain();
          osc.connect(gain); gain.connect(ctx.destination);
          osc.type = 'sine';
          osc.frequency.value = freq;
          var t = ctx.currentTime + i * 0.13;
          gain.gain.setValueAtTime(0, t);
          gain.gain.linearRampToValueAtTime(0.12, t + 0.01);
          gain.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
          osc.start(t); osc.stop(t + 0.35);
        });
      } catch(e) {}
    })()
  `).catch(() => {});
}

// Windows reports a notification it won't show through 'failed'; record why.
function notificationFailed(_e, error) {
  console.warn('[notifications] the system did not show a notification:', error);
  appendErrorLog({ what: 'notification not shown', error: String(error) });
}

// Returns the Electron Notification when one is shown that way (not on Linux,
// where notify-send is used), so a caller can watch it.
function sendNotification({ title, body }) {
  if (settings.prefs?.notifications === false) return null;
  playNotificationSound();
  const { execFile } = require('child_process');

  if (process.platform === 'linux') {
    // Electron's Notification silently fails on many Linux setups; prefer notify-send.
    // Pass D-Bus session env vars so notify-send can reach the notification daemon.
    const env = Object.assign({}, process.env);
    // '--' ends the options: title and body are remote text, and a DM of "--help"
    // or "-w" was parsed as an option (no notification, or one that blocks).
    // The body is read as markup by most daemons, so it is escaped (and the
    // title kept free of markup characters): see notify-guard.js.
    execFile('notify-send', ['--app-name=Lit Chat', '--', plainTitle(title), markupBody(body)], { env }, err => {
      if (err) {
        // notify-send failed — fall back to Electron
        if (Notification.isSupported()) {
          // silent: the chime above is the sound (and respects its setting);
          // otherwise Windows and macOS played theirs as well.
          const n = new Notification({ title, body, silent: true });
          n.on('click', restoreMainWindow);   // also un-minimizes (show() alone left it minimized)
          n.show();
        }
      }
    });
    return null;
  }

  if (Notification.isSupported()) {
    const n = new Notification({ title, body, silent: true });   // see above
    n.on('click', restoreMainWindow);   // also un-minimizes (show() alone left it minimized)
    n.on('failed', notificationFailed);
    n.show();
    return n;
  }
  return null;
}

// Menu: Send Test Notification. Says why nothing appears when the reason is one
// the app can see: notifications turned off here, not supported, or refused by
// Windows (which then usually means its notification settings).
function sendTestNotification() {
  const { dialog } = require('electron');
  if (settings.prefs?.notifications === false) {
    dialog.showMessageBox(win, { type: 'info', message: 'Notifications are turned off.',
      detail: 'Tick "Notifications" in this menu to turn them on, then try again.' });
    return;
  }
  if (process.platform !== 'linux' && !Notification.isSupported()) {
    dialog.showMessageBox(win, { type: 'warning', message: 'This system does not support notifications.' });
    return;
  }
  const n = sendNotification({ title: 'Lit Chat test notification', body: 'If you can see this, notifications work.' });
  if (n) n.on('failed', (_e, error) => {
    dialog.showMessageBox(win, { type: 'warning', message: 'Windows did not show the test notification.',
      detail: `${error}\n\nCheck Windows Settings → System → Notifications: notifications on, ` +
        'Do not disturb off, and Lit Chat allowed in the list of apps.' });
  });
}

function buildPhotoAlbumsSubmenu() {
  const now = Date.now() / 1000;
  const entries = Object.entries(settings.dmAlbumsByPartner || {})
    .map(([partner, token]) => {
      const album = settings.picpubAlbums?.[token];
      return (album && album.expiresAt > now) ? { partner, token, album } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.partner.localeCompare(b.partner));

  if (!entries.length) return [{ label: 'No active albums', enabled: false }];

  return entries.map(({ partner, token, album }) => {
    let expiry;
    if (album.singleUse) {
      expiry = 'single use';
    } else {
      const secs = album.expiresAt - now;
      const h = Math.floor(secs / 3600);
      const m = Math.floor((secs % 3600) / 60);
      expiry = h > 0 ? `${h}h ${m}m` : `${m}m`;
    }
    return {
      label: `${partner} — ${album.singleUse ? expiry : `expires in ${expiry}`}`,
      submenu: [
        { label: 'Delete Album', click: async () => {
          const { response } = await require('electron').dialog.showMessageBox(win, {
            type: 'warning',
            buttons: ['Delete', 'Cancel'],
            defaultId: 1,
            message: `Delete album for ${partner}?`,
            detail: 'This removes all photos from the album. Shared links will stop working.',
          });
          if (response !== 0) return;
          // Keep the owner token unless PicPub confirms the album is gone: without
          // it the album can't be deleted later, and its links stay live until expiry.
          let error = null;
          try {
            const res = await picpubFetch(`https://picpub.art/v/api/albums/${token}`, {
              method: 'DELETE',
              headers: { 'X-Owner-Token': album.ownerToken },
            });
            if (!res.ok && res.status !== 404 && res.status !== 410) error = `PicPub answered ${res.status} ${res.statusText}`.trim();
          } catch (e) {
            error = friendlyFetchError(e);
          }
          if (error) {
            require('electron').dialog.showMessageBox(win, {
              type: 'error',
              message: `Couldn't delete the album for ${partner}.`,
              detail: `${error}\n\nThe album is still listed, so you can try again.`,
            });
            return;
          }
          invalidateDMAlbum(partner, token);
          createAppMenu();
        }},
      ],
    };
  });
}

// Reusable single-field prompt rendered as an overlay inside the given window's page.
// Resolves to the entered string, or null if cancelled.
function promptDialog(targetWin, label, defaultValue = '') {
  if (!targetWin || targetWin.isDestroyed()) return Promise.resolve(null);
  return targetWin.webContents.executeJavaScript(`
    new Promise(function(resolve) {
      var overlay = document.createElement('div');
      overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.72);z-index:2147483647;display:flex;align-items:center;justify-content:center;';
      var box = document.createElement('div');
      box.style.cssText = 'background:#1a1a2a;border:1px solid #3a3a4a;border-radius:10px;padding:20px 20px 16px;width:380px;font-family:system-ui,sans-serif;box-shadow:0 8px 32px rgba(0,0,0,0.6);';
      var lbl = document.createElement('div');
      lbl.textContent = ${JSON.stringify(label)};
      lbl.style.cssText = 'color:#aaa;font-size:12px;margin-bottom:8px;letter-spacing:0.04em;text-transform:uppercase;';
      var inp = document.createElement('input');
      inp.type = 'text';
      inp.value = ${JSON.stringify(defaultValue)};
      inp.style.cssText = 'width:100%;padding:8px 10px;background:#0f0f17;border:1px solid #3a3a4a;border-radius:6px;color:#e0e0e8;font-size:14px;outline:none;box-sizing:border-box;';
      inp.addEventListener('focus', function() { inp.style.borderColor='#7c5cbf'; });
      inp.addEventListener('blur',  function() { inp.style.borderColor='#3a3a4a'; });
      var btns = document.createElement('div');
      btns.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:14px;';
      var cancel = document.createElement('button');
      cancel.textContent = 'Cancel';
      cancel.style.cssText = 'padding:6px 16px;background:transparent;border:1px solid #3a3a4a;border-radius:6px;color:#aaa;cursor:pointer;font-size:13px;';
      var save = document.createElement('button');
      save.textContent = 'Save';
      save.style.cssText = 'padding:6px 18px;background:#7c5cbf;border:none;border-radius:6px;color:#fff;cursor:pointer;font-size:13px;';
      function done(v) { try { document.body.removeChild(overlay); } catch(e){} resolve(v); }
      cancel.onclick = function() { done(null); };
      save.onclick   = function() { done(inp.value); };
      inp.addEventListener('keydown', function(e) {
        if (e.key === 'Enter')  { e.preventDefault(); done(inp.value); }
        if (e.key === 'Escape') { e.preventDefault(); done(null); }
      });
      btns.appendChild(cancel); btns.appendChild(save);
      box.appendChild(lbl); box.appendChild(inp); box.appendChild(btns);
      overlay.appendChild(box);
      document.body.appendChild(overlay);
      setTimeout(function() { inp.focus(); inp.select(); }, 30);
    })
  `).catch(() => null);
}

// ── Watched users ────────────────────────────────────────────────────────────
// The main process owns the watch list: `watchList` is the live copy, and every
// change (the menu, or the log viewer via watch:set) goes through here and is
// saved. It used to be re-read from disk on every presence batch and menu build
// to catch the log viewer writing the file behind main's back.
function watchUser(name) {
  const u = (name || '').trim().toLowerCase();
  if (!u || watchList.has(u)) return false;
  watchList.add(u);
  saveWatchList(watchList);
  createAppMenu();
  pushWatchListToPage();
  return true;
}

function unwatchUser(name) {
  const u = (name || '').trim().toLowerCase();
  if (!watchList.delete(u)) return;
  saveWatchList(watchList);
  onlineWatched.delete(u);
  createAppMenu();
  pushWatchListToPage();
}

ipcMain.handle('watch:set', (e, name, watched) => {
  if (!fromLogViewer(e) || typeof name !== 'string') return false;
  if (watched) watchUser(name); else unwatchUser(name);
  return watchList.has(name.trim().toLowerCase());
});

// Marks watched users in every room's roster with .lit-watched (styled by
// watchedRosterCSS). Injected once per page load; later calls only update the list.
// NOTE: injected template — keep it free of backslashes and regex literals.
function pushWatchListToPage() {
  if (!win || win.isDestroyed()) return;
  win.webContents.executeJavaScript(`
    (function(list) {
      if (typeof Candy === 'undefined' || !window.jQuery) return;
      if (!window._litWatch) {
        var names = new Set();
        function mark(el) {
          var nick = String(el.getAttribute('data-nick') || '').trim().toLowerCase();
          el.classList.toggle('lit-watched', !!nick && names.has(nick));
        }
        function sync() {
          document.querySelectorAll('.roster-pane .user[data-nick]').forEach(mark);
        }
        window.jQuery(Candy).on('candy:view.roster.after-update.litwatch', function(e, a) {
          var el = a && a.element && a.element[0];
          if (el && el.getAttribute) mark(el);
        });
        window._litWatch = {
          set: function(l) { names = new Set(l); sync(); }
        };
      }
      window._litWatch.set(list);
    })(${JSON.stringify([...watchList])});0
  `).catch(() => {});
}

// Prompt for a username (pre-filled with a best guess) and add it to the watch list.
async function addWatchedUserViaPrompt(targetWin, prefill = '') {
  const name = await promptDialog(targetWin || win, 'Watch user (presence notifications)', prefill);
  if (name && name.trim()) watchUser(name);
}

// ── Ignored users ────────────────────────────────────────────────────────────
// LitChat owns the ignore list (ignore.js); the page-side filter lives in
// injectIgnore(). Every change is saved, reflected in the menu and pushed to
// the page so it takes effect immediately in all rooms and private chats.
function pushIgnoreListToPage() {
  if (!win || win.isDestroyed()) return;
  win.webContents.executeJavaScript(
    // Before the page filter is installed, leave the list for it to start from.
    '(function(l) { if (window._litIgnore) window._litIgnore.set(l); else window._litIgnorePending = l; })(' +
      JSON.stringify([...ignoreList.values()]) + ');0'
  ).catch(() => {});
}

function commitIgnoreList() {
  saveIgnoreList(ignoreList);
  createAppMenu();
  pushIgnoreListToPage();
}

function ignoreUser(name) {
  if (myLitUsername && normNick(name) === normNick(myLitUsername)) return false;
  if (!addIgnore(ignoreList, name)) return false;
  commitIgnoreList();
  return true;
}

function unignoreUser(name) {
  if (!removeIgnore(ignoreList, name)) return false;
  commitIgnoreList();
  return true;
}

// One-time merge of whatever was ignored through Candy's native (room-scoped)
// privacy list, so existing ignores carry over and now apply everywhere.
function importNativeIgnores(names) {
  if (settings.ignoreNativeImported) return 0;
  let added = 0;
  for (const n of Array.isArray(names) ? names : []) {
    if (myLitUsername && normNick(n) === normNick(myLitUsername)) continue;
    if (addIgnore(ignoreList, n)) added++;
  }
  settings.ignoreNativeImported = true;
  saveSettings();
  if (added) commitIgnoreList();
  return added;
}

async function addIgnoredUserViaPrompt(targetWin, prefill = '') {
  const name = await promptDialog(targetWin || win, 'Ignore user (all rooms and private messages)', prefill);
  if (name && name.trim()) ignoreUser(name);
}

function buildIgnoredUsersSubmenu() {
  const users = [...ignoreList.values()].sort((a, b) => a.localeCompare(b));
  const items = users.length
    ? users.map((u) => ({
        label: u,
        type: 'checkbox',
        checked: true,
        click: () => unignoreUser(u), // unchecking removes the ignore
      }))
    : [{ label: '(no ignored users)', enabled: false }];
  items.push({ type: 'separator' }, { label: 'Add User…', click: () => addIgnoredUserViaPrompt(win) });
  return items;
}

function buildWatchedUsersSubmenu() {
  const users = [...watchList].sort();
  const items = users.length
    ? users.map((u) => ({
        label: u,
        type: 'checkbox',
        checked: true,
        click: () => unwatchUser(u), // unchecking removes the watch
      }))
    : [{ label: '(no watched users)', enabled: false }];
  items.push({ type: 'separator' }, { label: 'Add User…', click: () => addWatchedUserViaPrompt(win) });
  return items;
}

function createAppMenu() {
  const currentTheme = settings.theme || 'dark';
  const themeItems = THEMES.map(({ id, label }) => ({
    label,
    type: 'radio',
    checked: currentTheme === id,
    click: () => setTheme(id),
  }));

  const profileItems = [
    ...Object.entries(profiles.list).map(([id, { name }]) => ({
      label: name,
      type: 'radio',
      checked: id === ACTIVE_ID,
      click: () => { if (id !== ACTIVE_ID) switchProfile(id); },
    })),
    { type: 'separator' },
    { label: 'New Profile…', click: () => createProfile() },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: '☰ Lit Chat',
      submenu: [
        // ── Chat ────────────────────────────────────────────────────────────
        { label: 'Manage Rooms…',    click: () => openRoomManager() },
        { label: 'Photo Albums',     submenu: buildPhotoAlbumsSubmenu() },
        { label: 'View Logs',        click: () => openLogViewer() },
        { label: 'Edit Lit Profile', click: () => openLinkWindow('https://www.literotica.com/my/#/user/profile') },
        { type: 'separator' },
        // ── Away / status ────────────────────────────────────────────────────
        {
          label: 'Away',
          type: 'checkbox',
          checked: settings.prefs?.away ?? false,
          click: (menuItem) => {
            if (!settings.prefs) settings.prefs = {};
            settings.prefs.away = menuItem.checked;
            saveSettings();
            if (!menuItem.checked) { awayLimits = createReplyLimits(); awayConversations.clear(); }
            createAppMenu();
            updateTray();
            if (win && !win.isDestroyed())
              win.webContents.executeJavaScript(`if (window._litSetAway) window._litSetAway(${menuItem.checked});`).catch(() => {});
          },
        },
        {
          label: 'Set Away Message…',
          click: async () => {
            const current = settings.prefs?.awayMessage || "I'm currently away.";
            const result = await win.webContents.executeJavaScript(`
              new Promise(function(resolve) {
                var overlay = document.createElement('div');
                overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.72);z-index:999999;display:flex;align-items:center;justify-content:center;';
                var box = document.createElement('div');
                box.style.cssText = 'background:#1a1a2a;border:1px solid #3a3a4a;border-radius:10px;padding:20px 20px 16px;width:380px;font-family:system-ui,sans-serif;box-shadow:0 8px 32px rgba(0,0,0,0.6);';
                var lbl = document.createElement('div');
                lbl.textContent = 'Away message';
                lbl.style.cssText = 'color:#aaa;font-size:12px;margin-bottom:8px;letter-spacing:0.04em;text-transform:uppercase;';
                var inp = document.createElement('input');
                inp.type = 'text';
                inp.value = ${JSON.stringify(current)};
                inp.style.cssText = 'width:100%;padding:8px 10px;background:#0f0f17;border:1px solid #3a3a4a;border-radius:6px;color:#e0e0e8;font-size:14px;outline:none;box-sizing:border-box;';
                inp.addEventListener('focus', function() { inp.style.borderColor='#7c5cbf'; });
                inp.addEventListener('blur',  function() { inp.style.borderColor='#3a3a4a'; });
                var btns = document.createElement('div');
                btns.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:14px;';
                var cancel = document.createElement('button');
                cancel.textContent = 'Cancel';
                cancel.style.cssText = 'padding:6px 16px;background:transparent;border:1px solid #3a3a4a;border-radius:6px;color:#aaa;cursor:pointer;font-size:13px;';
                var save = document.createElement('button');
                save.textContent = 'Save';
                save.style.cssText = 'padding:6px 18px;background:#7c5cbf;border:none;border-radius:6px;color:#fff;cursor:pointer;font-size:13px;';
                function done(v) { document.body.removeChild(overlay); resolve(v); }
                cancel.onclick = function() { done(null); };
                save.onclick   = function() { done(inp.value); };
                inp.addEventListener('keydown', function(e) {
                  if (e.key === 'Enter')  { e.preventDefault(); done(inp.value); }
                  if (e.key === 'Escape') { e.preventDefault(); done(null); }
                });
                btns.appendChild(cancel); btns.appendChild(save);
                box.appendChild(lbl); box.appendChild(inp); box.appendChild(btns);
                overlay.appendChild(box);
                document.body.appendChild(overlay);
                setTimeout(function() { inp.focus(); inp.select(); }, 30);
              })
            `).catch(() => null);
            if (result !== null && result !== undefined) {
              if (!settings.prefs) settings.prefs = {};
              settings.prefs.awayMessage = result;
              saveSettings();
            }
          },
        },
        { type: 'separator' },
        // ── Notifications ────────────────────────────────────────────────────
        {
          label: 'Notifications',
          type: 'checkbox',
          checked: settings.prefs?.notifications !== false,
          click: (menuItem) => {
            if (!settings.prefs) settings.prefs = {};
            settings.prefs.notifications = menuItem.checked;
            saveSettings();
          },
        },
        {
          label: 'Notification Sound',
          type: 'checkbox',
          checked: settings.prefs?.notificationSound !== false,
          click: (menuItem) => {
            if (!settings.prefs) settings.prefs = {};
            settings.prefs.notificationSound = menuItem.checked;
            saveSettings();
          },
        },
        { label: 'Send Test Notification', click: () => sendTestNotification() },
        {
          label: 'Keyword Alerts…',
          click: async () => {
            const current = (settings.prefs?.keywords || []).join('\n');
            const result = await win.webContents.executeJavaScript(`
              new Promise(function(resolve) {
                var overlay = document.createElement('div');
                overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.72);z-index:999999;display:flex;align-items:center;justify-content:center;';
                var box = document.createElement('div');
                box.style.cssText = 'background:#1a1a2a;border:1px solid #3a3a4a;border-radius:10px;padding:20px 20px 16px;width:380px;font-family:system-ui,sans-serif;box-shadow:0 8px 32px rgba(0,0,0,0.6);';
                var lbl = document.createElement('div');
                lbl.textContent = 'Keyword alerts — one per line, case-insensitive';
                lbl.style.cssText = 'color:#aaa;font-size:12px;margin-bottom:8px;letter-spacing:0.04em;text-transform:uppercase;';
                var hint = document.createElement('div');
                hint.textContent = 'Notifies whenever a room message contains any of these words (all rooms, 60s cooldown per room).';
                hint.style.cssText = 'color:#666;font-size:11px;margin-bottom:10px;line-height:1.4;';
                var ta = document.createElement('textarea');
                ta.value = ${JSON.stringify(current)};
                ta.rows = 6;
                ta.placeholder = 'e.g.\\nai_joe\\nyour name\\nhello';
                ta.style.cssText = 'width:100%;padding:8px 10px;background:#0f0f17;border:1px solid #3a3a4a;border-radius:6px;color:#e0e0e8;font-size:14px;outline:none;box-sizing:border-box;resize:vertical;font-family:inherit;';
                ta.addEventListener('focus', function() { ta.style.borderColor='#7c5cbf'; });
                ta.addEventListener('blur',  function() { ta.style.borderColor='#3a3a4a'; });
                var btns = document.createElement('div');
                btns.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:14px;';
                var cancel = document.createElement('button');
                cancel.textContent = 'Cancel';
                cancel.style.cssText = 'padding:6px 16px;background:transparent;border:1px solid #3a3a4a;border-radius:6px;color:#aaa;cursor:pointer;font-size:13px;';
                var save = document.createElement('button');
                save.textContent = 'Save';
                save.style.cssText = 'padding:6px 18px;background:#7c5cbf;border:none;border-radius:6px;color:#fff;cursor:pointer;font-size:13px;';
                function done(v) { document.body.removeChild(overlay); resolve(v); }
                cancel.onclick = function() { done(null); };
                save.onclick   = function() { done(ta.value); };
                ta.addEventListener('keydown', function(e) {
                  if (e.key === 'Escape') { e.preventDefault(); done(null); }
                });
                btns.appendChild(cancel); btns.appendChild(save);
                box.appendChild(lbl); box.appendChild(hint); box.appendChild(ta); box.appendChild(btns);
                overlay.appendChild(box);
                document.body.appendChild(overlay);
                setTimeout(function() { ta.focus(); }, 30);
              })
            `).catch(() => null);
            if (result !== null && result !== undefined) {
              if (!settings.prefs) settings.prefs = {};
              settings.prefs.keywords = result.split('\n').map(k => k.trim()).filter(Boolean);
              saveSettings();
            }
          },
        },
        { label: 'Watched Users', submenu: buildWatchedUsersSubmenu() },
        { label: 'Ignored Users', submenu: buildIgnoredUsersSubmenu() },
        { type: 'separator' },
        // ── Appearance ───────────────────────────────────────────────────────
        { label: 'Theme',     submenu: themeItems },
        {
          label: 'Text Size',
          submenu: FONT_SIZES.map(({ px, label }) => ({
            label,
            type: 'checkbox',
            checked: (settings.prefs?.fontSize ?? 15) === px,
            click: async () => {
              if (!settings.prefs) settings.prefs = {};
              settings.prefs.fontSize = px;
              saveSettings();
              await setTheme(settings.theme || 'dark');
            },
          })),
        },
        {
          label: 'Name Column',
          submenu: NAME_WIDTHS.map(({ px, label }) => ({
            label,
            type: 'checkbox',
            checked: (settings.prefs?.nameColWidth ?? DEFAULT_NAME_WIDTH) === px,
            click: async () => {
              if (!settings.prefs) settings.prefs = {};
              settings.prefs.nameColWidth = px;
              saveSettings();
              await setTheme(settings.theme || 'dark');
            },
          })),
        },
        {
          label: 'Show Favourite Emoji Bar',
          type: 'checkbox',
          checked: settings.prefs?.showFavEmoji !== false,
          click: (menuItem) => {
            if (!settings.prefs) settings.prefs = {};
            settings.prefs.showFavEmoji = menuItem.checked;
            saveSettings();
            const on = menuItem.checked;
            win.webContents.executeJavaScript(`
              localStorage.setItem('lit_emoji_favs_on', '${on ? '1' : '0'}');
              var bar = document.getElementById('lit-emoji-favs');
              if (bar) {
                bar.style.display = '${on ? 'flex' : 'none'}';
                if (${on} && window._litUpdateFavBar) window._litUpdateFavBar(bar);
              }
            `).catch(() => {});
          },
        },
        { type: 'separator' },
        // ── Photos ───────────────────────────────────────────────────────────
        { label: 'Load Links and Images in Private Chats', submenu: buildLinkAutoloadSubmenu() },
        {
          label: 'Photo Link Duration',
          submenu: [
            { ttl: 'single_use', label: 'Single use (expires after recipient views)' },
            { ttl: '1m', label: '1 minute' },
            { ttl: '5m', label: '5 minutes' },
            { ttl: '30m', label: '30 minutes' },
            { ttl: '1h', label: '1 hour' },
            { ttl: '6h', label: '6 hours' },
            { ttl: '24h', label: '24 hours' },
            { ttl: '7d', label: '7 days' },
          ].map(({ ttl, label }) => ({
            label,
            type: 'checkbox',
            checked: (settings.prefs?.photoTtl ?? '1h') === ttl,
            click: () => {
              if (!settings.prefs) settings.prefs = {};
              settings.prefs.photoTtl = ttl;
              saveSettings();
              createAppMenu();
            },
          })),
        },
        {
          label: 'Watermark IP on Shared Photos',
          type: 'checkbox',
          checked: settings.prefs?.watermarkIp ?? false,
          click: (menuItem) => {
            if (!settings.prefs) settings.prefs = {};
            settings.prefs.watermarkIp = menuItem.checked;
            saveSettings();
          },
        },
        {
          label: 'Minimize to Tray',
          type: 'checkbox',
          enabled: !!tray,
          checked: minimizeToTrayPref() && !!tray,
          click: (menuItem) => {
            if (!settings.prefs) settings.prefs = {};
            settings.prefs.minimizeToTray = menuItem.checked;
            saveSettings();
          },
        },
        { type: 'separator' },
        // ── Performance ──────────────────────────────────────────────────────
        {
          label: 'Low Memory Mode',
          type: 'checkbox',
          checked: settings.prefs?.lowMemoryMode ?? false,
          click: (menuItem) => {
            const { dialog } = require('electron');
            const enabling = menuItem.checked;
            dialog.showMessageBox(win, {
              type: 'question',
              buttons: ['Restart Now', 'Cancel'],
              defaultId: 0,
              cancelId: 1,
              title: 'Low Memory Mode',
              message: `${enabling ? 'Enable' : 'Disable'} Low Memory Mode?`,
              detail: 'Turns off GPU-accelerated rendering and spellcheck to reduce RAM usage. Best for machines with 4GB of RAM or less. The app needs to restart to apply this.',
            }).then(({ response }) => {
              if (response !== 0) { createAppMenu(); return; } // revert checkbox visual state
              if (!settings.prefs) settings.prefs = {};
              settings.prefs.lowMemoryMode = enabling;
              saveSettings();
              app.relaunch(updaterPolicy.relaunchOptions());
              app.quit();
            });
          },
        },
        { type: 'separator' },
        // ── Account ──────────────────────────────────────────────────────────
        { label: 'Profile', submenu: profileItems },
        { type: 'separator' },
        // ── App ──────────────────────────────────────────────────────────────
        (() => {
          if (UPDATE_MODE === 'none') return { label: 'Check for Updates (dev build)', enabled: false };
          if (UPDATE_MODE === 'notify') {
            // macOS and portable builds can't update themselves in place (see
            // updateMode in updater-policy.js) — link to releases instead.
            return {
              label: updateState === 'available' ? `Get ${updateVersion} on GitHub…` : 'Get Updates on GitHub…',
              click: () => openExternalSafe(`${RELEASES_URL}/latest`),
            };
          }
          if (updateState === 'ready')       return { label: `Install Update (${updateVersion})…`, click: () => _autoUpdater.quitAndInstall() };
          if (updateState === 'downloading') return { label: `Downloading ${updateVersion}…`, enabled: false };
          if (updateState === 'checking')    return { label: 'Checking for Updates…', enabled: false };
          if (updateState === 'elsewhere')   return { label: 'Updates Are Checked by Another Profile', enabled: false };
          return {
            label: updateState === 'failed' ? 'Check for Updates (last check failed)' : 'Check for Updates',
            click: checkForUpdatesNow,
          };
        })(),
        { label: 'What\'s New…', click: () => shell.openExternal(RELEASES_URL).catch(() => {}) },
        {
          label: 'About Lit Chat',
          click: () => {
            const { dialog } = require('electron');
            dialog.showMessageBox(win, {
              type: 'info',
              title: 'Lit Chat',
              message: `Lit Chat v${app.getVersion()}`,
              detail: 'An Electron wrapper for chat.literotica.com\nBy ai_joe',
            });
          },
        },
        { type: 'separator' },
        { label: 'Reload',    accelerator: 'CmdOrCtrl+R',       click: reloadFocused,     visible: false },
        { label: 'ZoomIn',    accelerator: 'CmdOrCtrl+shift+=', click: zoomFocused(+0.5), visible: false },
        { label: 'ZoomIn2',   accelerator: 'CmdOrCtrl+=',       click: zoomFocused(+0.5), visible: false },
        { label: 'ZoomOut',   accelerator: 'CmdOrCtrl+shift+-', click: zoomFocused(-0.5), visible: false },
        { label: 'ZoomOut2',  accelerator: 'CmdOrCtrl+-',       click: zoomFocused(-0.5), visible: false },
        { label: 'ZoomReset', accelerator: 'CmdOrCtrl+shift+0', click: zoomFocused(0),    visible: false },
        { label: 'ZoomReset2',accelerator: 'CmdOrCtrl+0',       click: zoomFocused(0),    visible: false },
        { label: 'DevTools',  click: () => win.webContents.openDevTools() },
        { label: 'Quit',      accelerator: 'CmdOrCtrl+Q', click: () => app.quit() },
      ],
    },
    // macOS routes Cmd+C/V/X/A/Z through the Edit menu's items, so with no Edit menu
    // those shortcuts do nothing in the page. Windows and Linux handle them natively,
    // so their menu bar stays as it is.
    ...(process.platform === 'darwin' ? [{ role: 'editMenu' }] : []),
  ]));
}

function updateTray() {
  if (!tray) return;
  const away = settings.prefs?.away ?? false;
  tray.setContextMenu(Menu.buildFromTemplate([
    {
      label: 'Away', type: 'checkbox', checked: away,
      click: () => {
        if (!settings.prefs) settings.prefs = {};
        settings.prefs.away = !settings.prefs.away;
        if (!settings.prefs.away) { awayLimits = createReplyLimits(); awayConversations.clear(); }
        saveSettings();
        createAppMenu();
        updateTray();
        // Sync the nav button in the renderer
        if (win && !win.isDestroyed())
          win.webContents.executeJavaScript(
            `if (window._litSetAway) window._litSetAway(${settings.prefs.away});`
          ).catch(() => {});
      },
    },
    { type: 'separator' },
    { label: 'Show', click: restoreMainWindow },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]));
}

function setupTray() {
  // Linux desktops without a StatusNotifier/AppIndicator host can throw here. That
  // must not abort the rest of app-ready, and it must leave tray null so the
  // minimize handler knows not to hide the window.
  try {
    const iconPath = path.join(__dirname, 'build', 'icon.png');
    const icon = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
    tray = new Tray(icon);
    tray.setToolTip('Lit Chat');
    updateTray();
    tray.on('click', restoreMainWindow);
  } catch (err) {
    tray = null;
    console.warn('[tray] unavailable, minimize to tray disabled:', err?.message || err);
  }
  createAppMenu();   // refresh the Minimize to Tray item now that tray state is known
}

// Shared by every profile's process: only the lock holder checks and downloads,
// and a new version is announced once, not once per profile.
const UPDATE_LOCK_FILE   = path.join(BASE_USERDATA, 'updater.lock');
const UPDATE_NOTICE_FILE = path.join(BASE_USERDATA, 'update-notice.json');
const UPDATE_CHECK_EVERY_MS = 4 * 60 * 60 * 1000;
const updateErrorsSeen = new Map();
let holdsUpdateLock = false;
let lastUpdateCheck = 0;

// Failed checks and downloads go to page-errors.log (once a day per message), and
// the menu says the last check failed. No dialog: an offline machine fails every check.
function recordUpdateError(err) {
  const message = String(err?.message || err).split('\n')[0].slice(0, 300);
  console.error('[updater]', message);
  if (updaterPolicy.shouldRecordError(updateErrorsSeen, message))
    appendErrorLog({ what: 'update check failed', mode: UPDATE_MODE, error: message });
  if (UPDATE_MODE === 'auto' && updateState !== 'ready') { updateState = 'failed'; createAppMenu(); }
}

function checkForUpdatesNow() {
  if (!holdsUpdateLock) holdsUpdateLock = updaterPolicy.acquireLock(UPDATE_LOCK_FILE);
  if (!holdsUpdateLock) return;
  lastUpdateCheck = Date.now();
  getAutoUpdater().checkForUpdates().catch(recordUpdateError);
}

function announceUpdate(version) {
  const announced = updaterPolicy.loadAnnounced(UPDATE_NOTICE_FILE);
  if (!updaterPolicy.shouldAnnounce({ latest: version, current: app.getVersion(), announced })) return;
  updaterPolicy.saveAnnounced(UPDATE_NOTICE_FILE, version);
  const { dialog } = require('electron');
  dialog.showMessageBox(win, {
    type: 'info',
    buttons: ['Open Releases Page', 'Later'],
    defaultId: 0,
    cancelId: 1,
    title: 'Update Available',
    message: `Lit Chat ${version} is available.`,
    detail: 'This copy of Lit Chat can\'t update itself. Download the new version from the releases page. ' +
            'The Lit Chat menu links there too.',
  }).then(({ response }) => {
    if (response === 0) openExternalSafe(`${RELEASES_URL}/tag/v${encodeURIComponent(version)}`);
  }).catch(() => {});
}

function getAutoUpdater() {
  if (_autoUpdater) return _autoUpdater;
  const { autoUpdater } = require('electron-updater');
  _autoUpdater = autoUpdater;
  // In 'notify' mode electron-updater only reads the release's update manifest.
  autoUpdater.autoDownload = UPDATE_MODE === 'auto';
  autoUpdater.autoInstallOnAppQuit = UPDATE_MODE === 'auto';

  autoUpdater.on('checking-for-update', () => {
    if (UPDATE_MODE !== 'auto') return;
    updateState = 'checking';
    createAppMenu();
  });

  autoUpdater.on('update-available', info => {
    updateVersion = info.version;
    if (UPDATE_MODE === 'notify') {
      updateState = 'available';
      createAppMenu();
      announceUpdate(info.version);
      return;
    }
    updateState = 'downloading';
    createAppMenu();
    sendNotification({
      title: 'Update downloading',
      body: `Lit Chat ${info.version} is downloading in the background.`,
    });
  });

  autoUpdater.on('update-not-available', () => {
    updateState = 'idle';
    createAppMenu();
  });

  autoUpdater.on('update-downloaded', info => {
    updateState = 'ready';
    updateVersion = info.version;
    createAppMenu();
    const { dialog } = require('electron');
    // Any button closes the box; after What's New the Install Update menu item
    // is still there.
    dialog.showMessageBox(win, {
      type: 'info',
      buttons: ['Restart & Update', 'What\'s New', 'Later'],
      defaultId: 0,
      cancelId: 2,
      title: 'Update Ready',
      message: `Lit Chat ${info.version} is ready to install.`,
      detail: 'Restart now to apply the update, or install it the next time you quit.',
    }).then(({ response }) => {
      if (response === 0) autoUpdater.quitAndInstall();
      if (response === 1) shell.openExternal(`${RELEASES_URL}/tag/v${info.version}`).catch(() => {});
    });
  });

  autoUpdater.on('error', recordUpdateError);
  return autoUpdater;
}

// Runs at startup and every HEARTBEAT_MS: take or refresh the updater lock, and
// as the holder check on startup and then every 4 hours until an update is
// downloaded. With the update already on disk, electron-updater re-fires
// update-available and update-downloaded on each check, which would repeat the
// notification and dialog. A process that loses the lock stops checking; one
// that gains it (the holder quit or died) starts.
function updaterTick() {
  holdsUpdateLock = updaterPolicy.acquireLock(UPDATE_LOCK_FILE);
  if (!holdsUpdateLock) {
    if (updateState === 'idle' || updateState === 'failed') { updateState = 'elsewhere'; createAppMenu(); }
    return;
  }
  if (updateState === 'elsewhere') { updateState = 'idle'; createAppMenu(); }
  if (updateState === 'ready') return;
  if (Date.now() - lastUpdateCheck >= UPDATE_CHECK_EVERY_MS) checkForUpdatesNow();
}

function setupAutoUpdater() {
  if (UPDATE_MODE === 'none') return;
  app.on('will-quit', () => updaterPolicy.releaseLock(UPDATE_LOCK_FILE));
  updaterTick();
  setInterval(updaterTick, updaterPolicy.HEARTBEAT_MS);
}

// ── PicPub photo sharing ─────────────────────────────────────────────────────

// Every PicPub API call goes through here so a stalled connection surfaces as
// an error instead of leaving "Uploading image…" on screen forever. These
// bodies are small JSON, so a whole-request deadline is fine. (The litpic://
// proxy in app.whenReady is the exception: it streams images/video, so it only
// bounds the wait for response headers.)
//
// net.fetch (Chromium's network stack) rather than Node's fetch, like the litpic://
// proxy: it is the stack the chat itself uses, so it follows the system proxy and
// certificate settings (Node's does not), and a failure says why ("net::ERR_...")
// where Node's says only "fetch failed".
const PICPUB_TIMEOUT_MS = 15_000;
function picpubFetch(url, opts = {}, timeoutMs = PICPUB_TIMEOUT_MS) {
  return net.fetch(url, { ...opts, signal: opts.signal || AbortSignal.timeout(timeoutMs) });
}

// Forgets one album, by default the partner's current one. The partner mapping is
// only dropped if it still points at that album: a new album may have replaced it
// while a dialog or request was pending.
function invalidateDMAlbum(partnerUsername, token = settings.dmAlbumsByPartner?.[partnerUsername]) {
  if (token && settings.picpubAlbums) delete settings.picpubAlbums[token];
  if (token && settings.dmAlbumsByPartner?.[partnerUsername] === token) delete settings.dmAlbumsByPartner[partnerUsername];
  saveSettings();
}

const albumCreates = new Map();   // partner → in-flight createDMAlbum() promise

async function getOrCreateDMAlbum(partnerUsername) {
  const token = settings.dmAlbumsByPartner?.[partnerUsername];
  const existing = token && settings.picpubAlbums?.[token];
  if (existing && existing.expiresAt > Date.now() / 1000 + 120) {
    return { token, ownerToken: existing.ownerToken, viewUrl: `https://picpub.art/v/${token}` };
  }
  // Two quick drops to a new partner must not each create an album (the second
  // would silently orphan the first): share a single in-flight creation.
  let inflight = albumCreates.get(partnerUsername);
  if (!inflight) {
    inflight = createDMAlbum(partnerUsername).finally(() => albumCreates.delete(partnerUsername));
    albumCreates.set(partnerUsername, inflight);
  }
  return inflight;
}

async function createDMAlbum(partnerUsername) {
  const res = await picpubFetch('https://picpub.art/v/api/albums', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      literotica_user: myLitUsername || 'user',
      ttl: settings.prefs?.photoTtl ?? '1h',
      options: {
        show_chat: false,
        ...(settings.prefs?.watermarkIp ? { watermark_ip: true } : {}),
      },
    }),
  });
  if (!res.ok) throw new Error(`PicPub create failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  if (!settings.picpubAlbums) settings.picpubAlbums = {};
  if (!settings.dmAlbumsByPartner) settings.dmAlbumsByPartner = {};
  settings.picpubAlbums[data.token] = { ownerToken: data.owner_token, expiresAt: data.expires_at, literoticaUser: myLitUsername || 'user', ...(data.single_use ? { singleUse: true } : {}) };
  settings.dmAlbumsByPartner[partnerUsername] = data.token;
  saveSettings();
  createAppMenu();
  return { token: data.token, ownerToken: data.owner_token, viewUrl: data.view_url };
}

// The multipart body for an upload, built once from the received chunks. Each
// chunk is released as soon as it is copied, so memory peaks at about one copy
// of the file (Buffer.concat held the chunks and the body, two copies, and a
// retry into a new album made a third). A retry reuses the same body.
function buildUploadBody(chunks, filename, mimeType) {
  const ct = mimeType || 'application/octet-stream';
  const boundary = '----LitPicBoundary' + Date.now().toString(16);
  const CRLF = '\r\n';
  // Encoded the way browsers do for form uploads (WHATWG): a '"' ended the
  // quoted filename early and a line break split the header, so a file named
  // like that broke the upload.
  const safeName = filename.replace(/"/g, '%22').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  const head = Buffer.from(
    `--${boundary}${CRLF}` +
    `Content-Disposition: form-data; name="files[]"; filename="${safeName}"${CRLF}` +
    `Content-Type: ${ct}${CRLF}${CRLF}`
  );
  const tail = Buffer.from(`${CRLF}--${boundary}--${CRLF}`);
  const body = Buffer.allocUnsafe(head.length + chunks.reduce((n, c) => n + c.length, 0) + tail.length);
  let off = head.copy(body, 0);
  for (let i = 0; i < chunks.length; i++) {
    off += chunks[i].copy(body, off);
    chunks[i] = null;
  }
  tail.copy(body, off);
  // file: the file's bytes inside the body, cleaned there in place (stripMetadata)
  return { body, file: body.subarray(head.length, off), contentType: `multipart/form-data; boundary=${boundary}` };
}

async function uploadToAlbum(album, upload) {
  // 30s plus ~1s per 100KB (a 100KB/s floor) so large videos on slow links still get through
  const timeoutMs = 30_000 + Math.ceil(upload.body.length / 100_000) * 1000;
  return picpubFetch(`https://picpub.art/v/api/albums/${album.token}/upload`, {
    method: 'POST',
    headers: {
      'X-Owner-Token': album.ownerToken,
      'Content-Type': upload.contentType,
    },
    body: upload.body,
  }, timeoutMs);
}

// Uploads arrive from the renderer in chunks (picpub:uploadChunk) and are then
// committed by picpub:upload. Earlier versions shipped the whole file as one
// Uint8Array in a single invoke(): the renderer serialised the entire file in one
// IPC message (a UI freeze for the duration) and the main process deserialised it,
// copied it again with Buffer.from(), then again with Buffer.concat() — 4–5 full
// copies alive at once, which on 4GB machines was enough to swap and read as a
// hang. Chunking keeps the renderer's footprint at one chunk and the main
// process at one assembled copy.
//
// We deliberately never read from file.path: drags materialised into temp files
// (screenshot tools, browsers) can leave a stale/reused path whose on-disk content
// is the *previous* drag, which then dedupes server-side to an older album image.
// Limits on chunk size and type, uploads open at once and bytes held: upload-limits.js.
const { createUploadStore, thumbFromDataUrl, MAX_UPLOAD_BYTES } = require('./upload-limits');
const { stripMetadata } = require('./strip-metadata');
const pendingUploads = createUploadStore();
// Drops uploads abandoned mid-transfer (page reloaded or crashed).
setInterval(() => pendingUploads.sweep(), 60 * 1000);
const uploadSenders = new WeakSet();   // pages whose leftovers are dropped when they close

ipcMain.handle('picpub:uploadChunk', (e, uploadId, chunk) => {
  if (!fromChatPage(e)) return false;
  const wc = e.sender;
  if (!uploadSenders.has(wc)) {
    uploadSenders.add(wc);
    const id = wc.id;
    wc.once('destroyed', () => pendingUploads.dropSender(id));
  }
  return pendingUploads.addChunk(wc.id, uploadId, chunk);
});

ipcMain.handle('picpub:uploadAbort', (e, uploadId) => { pendingUploads.abort(e.sender.id, uploadId); });

ipcMain.handle('picpub:upload', async (e, partnerUsername, fileName, mimeType, uploadId) => {
  if (!fromChatPage(e)) return { ok: false, error: 'not allowed from this page' };
  const pending = pendingUploads.take(e.sender.id, uploadId);
  try {
    if (!pending || !pending.bytes) throw new Error('Dropped file is empty');
    const filename = path.basename(String(fileName || 'image'));
    let upload = buildUploadBody(pending.chunks, filename, mimeType);
    // Location, camera and capture time come out before anything is sent; a file
    // that cannot be cleaned throws and is not sent. Video is cleaned in place.
    const cleaned = stripMetadata(upload.file, { inPlace: true });
    if (cleaned !== upload.file) upload = buildUploadBody([cleaned], filename, mimeType);
    let album = await getOrCreateDMAlbum(partnerUsername);
    let res = await uploadToAlbum(album, upload);
    // Album was deleted server-side while our cache still considered it valid — retry once
    if (res.status === 404 || res.status === 410) {
      // Only forget this album: a concurrent upload may already have replaced it.
      invalidateDMAlbum(partnerUsername, album.token);
      album = await getOrCreateDMAlbum(partnerUsername);
      res = await uploadToAlbum(album, upload);
    }
    if (!res.ok) throw new Error(`Upload failed: ${res.status} ${await res.text()}`);
    const data2 = await res.json();
    const added = data2.added?.[0];
    if (!added) throw new Error('No file returned from upload');
    // 200 (not 201) means the server deduplicated: these bytes already exist in
    // the album and `added` is the pre-existing entry, not a new image.
    const deduped = res.status === 200;
    if (deduped) console.warn('[picpub:upload] deduplicated to existing album image', added.hash);
    const partnerViewUrl = await makeViewerLink(album.token, album.ownerToken, partnerUsername);
    return { ok: true, token: album.token, hash: added.hash, viewUrl: album.viewUrl, partnerViewUrl, deduped };
  } catch (e) {
    return { ok: false, error: friendlyFetchError(e) };
  }
});

async function linkToAlbum(album, picpubUrl) {
  return picpubFetch(`https://picpub.art/v/api/albums/${album.token}/link`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Owner-Token': album.ownerToken },
    body: JSON.stringify({ url: picpubUrl }),
  });
}

ipcMain.handle('picpub:link', async (e, partnerUsername, picpubUrl) => {
  if (!fromChatPage(e)) return { ok: false, error: 'not allowed from this page' };
  try {
    if (!/^https?:\/\/picpub\.art\//.test(picpubUrl))
      throw new Error('Not a picpub.art URL');
    let album = await getOrCreateDMAlbum(partnerUsername);
    let res = await linkToAlbum(album, picpubUrl);
    if (res.status === 404 || res.status === 410) {
      // Only forget this album: a concurrent upload may already have replaced it.
      invalidateDMAlbum(partnerUsername, album.token);
      album = await getOrCreateDMAlbum(partnerUsername);
      res = await linkToAlbum(album, picpubUrl);
    }
    if (!res.ok) throw new Error(`Link failed: ${res.status} ${await res.text()}`);
    const data = await res.json();
    if (data.native_url && data.hash) {
      photoMeta[data.hash] = { nativeUrl: data.native_url };
      savePhotoMeta();
    }
    const partnerViewUrl = await makeViewerLink(album.token, album.ownerToken, partnerUsername);
    return { ok: true, token: album.token, hash: data.hash, native_url: data.native_url || null, viewUrl: album.viewUrl, partnerViewUrl };
  } catch (e) {
    return { ok: false, error: friendlyFetchError(e) };
  }
});

async function makeViewerLink(token, ownerToken, username) {
  if (!ownerToken || !username) return null;
  try {
    const res = await picpubFetch(`https://picpub.art/v/api/albums/${token}/viewer-link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Owner-Token': ownerToken },
      body: JSON.stringify({ username }),
    });
    if (!res.ok) {
      console.warn('[picpub:viewerLink] API error:', res.status, await res.text());
      return null;
    }
    const data = await res.json();
    return data.url || null;
  } catch (e) {
    console.warn('[picpub:viewerLink] fetch error:', e.message);
    return null;
  }
}

ipcMain.handle('picpub:viewerLink', async (e, token) => {
  if (!fromChatPage(e)) return null;
  const album = settings.picpubAlbums?.[token];
  const username = myLitUsername || album?.literoticaUser;
  if (!album?.ownerToken || !username) return null;
  return makeViewerLink(token, album.ownerToken, username);
});

// PicPub image hash ("a1b2c3.jpg"): word runs joined by single dots. It becomes a URL
// path segment, and ".." or "." there would turn "Remove image" into a DELETE with our
// owner token on the album itself. The renderer derives it by regex; never trust it.
const HASH_RE  = /^\w+(?:\.\w+)*$/;
const TOKEN_RE = /^[a-f0-9]+$/;      // picpub album token

// The page captures a thumbnail every time a photo renders (history, reconnect
// replays), so most calls find it saved already: then only the modification
// time is bumped, which is what the one-year thumbnail pruning goes by.
ipcMain.handle('thumbs:save', async (e, hash, dataUrl) => {
  try {
    if (!fromChatPage(e) || typeof hash !== 'string' || !HASH_RE.test(hash)) return;
    const bytes = thumbFromDataUrl(dataUrl);   // size and type limits: upload-limits.js
    if (!bytes) return;
    const file = path.join(THUMBS_DIR, hash + '.jpg');
    const now = new Date();
    if (await fs.promises.utimes(file, now, now).then(() => true, () => false)) return;
    await fs.promises.mkdir(THUMBS_DIR, { recursive: true });
    await fs.promises.writeFile(file, bytes);
  } catch (e) { console.warn('[thumbs:save]', e.message); }
});

// A saved thumbnail as a data: URL, or null. Asynchronous: the gallery and DM
// history ask for dozens at once, and synchronous reads stalled the main process.
async function thumbDataUrl(hash) {
  try { return 'data:image/jpeg;base64,' + (await fs.promises.readFile(path.join(THUMBS_DIR, hash + '.jpg'))).toString('base64'); }
  catch { return null; }
}

ipcMain.handle('picpub:contextMenu', (e, token, hash) => {
  if (!fromChatPage(e)) return null;
  // token/hash are interpolated into an executeJavaScript() string below
  if (typeof token !== 'string' || !TOKEN_RE.test(token) || typeof hash !== 'string' || !HASH_RE.test(hash)) return null;
  const album = settings.picpubAlbums?.[token];
  if (!album?.ownerToken) return null;  // not our album — no menu
  const menu = Menu.buildFromTemplate([{
    label: 'Remove image from album',
    click: async () => {
      try {
        const res = await picpubFetch(`https://picpub.art/v/api/albums/${token}/images/${hash}`, {
          method: 'DELETE',
          headers: { 'X-Owner-Token': album.ownerToken },
        });
        if (!res.ok) { console.warn('[picpub] remove image failed:', res.status); return; }
        // Replace the thumbnail in the renderer with a dim placeholder
        win.webContents.executeJavaScript(`
          document.querySelectorAll('img[data-lp-token="${token}"][data-lp-hash="${hash}"]')
            .forEach(function(img) {
              var wrap = img.closest('a') || img;
              var ph = document.createElement('span');
              ph.style.cssText = 'color:#444;font-style:italic;font-size:12px';
              ph.textContent = '\\u{1F4F7} (image removed)';
              wrap.replaceWith(ph);
            });
        `).catch(() => {});
      } catch (e) {
        console.warn('[picpub] remove image error:', e.message);
      }
    },
  }]);
  menu.popup({ window: win });
  return null;
});

// ── Link previews ────────────────────────────────────────────────────────────

const linkPreviewCache = new Map(); // url → { result, ts }
const LINK_CACHE_MAX = 200;

const PREVIEW_MAX_BYTES = 256 * 1024;   // og:/title tags live in <head>; never slurp a whole page

const PREVIEW_MAX_HOPS = 5;
const PREVIEW_IMAGE_MAX_BYTES = 1024 * 1024;
const PREVIEW_IMAGE_CACHE_BYTES = 8 * 1024 * 1024;
const previewImageCache = new Map();   // image url → data: URL ('' for none), oldest first
let previewImageCacheBytes = 0;

// One hop through Chromium's stack, for when a system proxy applies: Node's
// http (preview-fetch.js) would bypass the proxy and reveal the user's address
// to the linked site. The proxy resolves the name itself, so here the
// connection cannot be tied to the address checked locally. Same contract as
// pinnedRequest in preview-fetch.js. No cookies are sent (useSessionCookies is
// off by default).
function proxiedPreviewRequest(url, _addresses, opts) {
  return new Promise((resolve, reject) => {
    const req = net.request({ url, redirect: 'manual' });
    req.setHeader('User-Agent', PREVIEW_USER_AGENT);
    req.setHeader('Accept', opts.accept);
    let settled = false;
    const timer = setTimeout(() => { req.abort(); finish(reject, new Error('timeout')); }, Math.max(0, opts.deadline - Date.now()));
    const finish = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v); } };
    // Not calling followRedirect() cancels the redirect.
    req.on('redirect', (_status, _method, redirectUrl) => {
      req.abort();
      let next = null;
      try { next = new URL(redirectUrl, url).href; } catch {}
      finish(resolve, next ? { redirect: next } : { body: null });
    });
    req.on('response', res => {
      const type = String([].concat(res.headers['content-type'] || '')[0]).toLowerCase();
      if (res.statusCode < 200 || res.statusCode >= 300 || !opts.okType.test(type)) {
        req.abort();
        return finish(resolve, { body: null });
      }
      const chunks = [];
      let total = 0;
      res.on('data', c => {
        chunks.push(c);
        total += c.length;
        if (total > opts.maxBytes) {
          req.abort();
          finish(resolve, opts.truncate ? { body: Buffer.concat(chunks).subarray(0, opts.maxBytes), type } : { body: null });
        }
      });
      res.on('end', () => finish(resolve, { body: Buffer.concat(chunks), type }));
      res.on('error', e => finish(reject, e));
    });
    req.on('error', e => finish(reject, e));
    req.end();
  });
}

// Every hop must pass the URL checks and resolve only to public addresses (see
// preview-guard.js), and without a proxy the request connects to exactly the
// addresses that were checked (see preview-fetch.js).
async function fetchForPreview(url, opts) {
  let proxied = false;
  try { proxied = (await session.defaultSession.resolveProxy(url)).trim() !== 'DIRECT'; } catch {}
  return fetchGuarded(url, { maxHops: PREVIEW_MAX_HOPS, request: proxied ? proxiedPreviewRequest : pinnedRequest, ...opts });
}

// The og:image as a data: URL, fetched here under the same rules as the page,
// so the chat page never requests it itself: an <img> there would go out with
// the chat's cookies to whatever address the linked page named (the chat site's
// own logout URL, a router on the LAN). Only raster types are accepted; the
// image is decoded by the chat page, never by this process.
async function previewImageData(raw, pageUrl) {
  const url = previewImageUrl(raw, pageUrl);
  if (!url) return null;
  if (previewImageCache.has(url)) return previewImageCache.get(url) || null;
  let data = '';
  try {
    const r = await fetchForPreview(url, {
      allowUrl: isPreviewImageUrl, maxBytes: PREVIEW_IMAGE_MAX_BYTES,
      accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif', okType: PREVIEW_IMAGE_TYPE,
    });
    if (r) data = `data:${r.type.split(';')[0].trim()};base64,${r.body.toString('base64')}`;
  } catch {}
  previewImageCache.set(url, data);
  previewImageCacheBytes += data.length;
  while (previewImageCacheBytes > PREVIEW_IMAGE_CACHE_BYTES && previewImageCache.size > 1) {
    const [oldest, v] = previewImageCache.entries().next().value;
    previewImageCache.delete(oldest);
    previewImageCacheBytes -= v.length;
  }
  return data || null;
}

ipcMain.handle('links:preview', async (e, url) => {
  if (!fromChatPage(e)) return null;
  if (typeof url !== 'string' || !isPreviewableUrl(url)) return null;
  // The cache keeps the checked image URL, not the image: the image data has a
  // byte budget of its own (previewImageCache).
  const withImage = async r => r && { title: r.title, description: r.description, siteName: r.siteName,
    image: r.imageUrl ? await previewImageData(r.imageUrl, r.imageUrl) : null };
  const cached = linkPreviewCache.get(url);
  if (cached && Date.now() - cached.ts < 3_600_000) return withImage(cached.result);
  if (linkPreviewCache.size >= LINK_CACHE_MAX) linkPreviewCache.delete(linkPreviewCache.keys().next().value);
  try {
    const page = await fetchForPreview(url, { maxBytes: PREVIEW_MAX_BYTES, accept: 'text/html,application/xhtml+xml', okType: PREVIEW_HTML_TYPE, truncate: true });
    if (!page) { linkPreviewCache.set(url, { result: null, ts: Date.now() }); return null; }
    const { title, description, image, siteName } = parseLinkMeta(page.body.toString('utf8'));
    if (!title && !description) { linkPreviewCache.set(url, { result: null, ts: Date.now() }); return null; }
    // Relative og:image values resolve against where the page actually came from.
    const result = { title, description: description ? description.slice(0, 200) : null,
      imageUrl: image ? previewImageUrl(image, page.url) : null, siteName };
    linkPreviewCache.set(url, { result, ts: Date.now() });
    return withImage(result);
  } catch {
    linkPreviewCache.set(url, { result: null, ts: Date.now() });
    return null;
  }
});

// Whether third-party links and images in a private chat with `peer` may load
// by themselves (Menu → Load Links and Images in Private Chats; see written-to.js).
ipcMain.handle('links:autoload', (e, peer) => {
  if (!fromChatPage(e) || typeof peer !== 'string') return false;
  return autoloadAllowed(settings.prefs?.linkAutoload, writtenTo, peer);
});

// Adds people the user wrote to, saves the set, and lets the page load what it
// held back from them.
function noteWrittenTo(added) {
  if (!added.length) return;
  try { saveWrittenTo(writtenTo); } catch (e) { console.warn('[links] could not save written-to.json:', e.message); }
  if (autoloadMode(settings.prefs?.linkAutoload) !== 'known' || !win || win.isDestroyed()) return;
  win.webContents.executeJavaScript(
    `if (window._litAutoloadAllowed) window._litAutoloadAllowed(${JSON.stringify(added)});`).catch(() => {});
}

function buildLinkAutoloadSubmenu() {
  const current = autoloadMode(settings.prefs?.linkAutoload);
  return [
    { mode: 'always', label: 'Always' },
    { mode: 'known',  label: 'Only from People I Have Written To' },
    { mode: 'never',  label: 'Never Automatically (Click to Load)' },
  ].map(({ mode, label }) => ({
    label,
    type: 'checkbox',
    checked: current === mode,
    click: () => {
      if (!settings.prefs) settings.prefs = {};
      settings.prefs.linkAutoload = mode;
      saveSettings();
      createAppMenu();
      if (mode === 'always' && win && !win.isDestroyed())
        win.webContents.executeJavaScript(`if (window._litAutoloadAllowed) window._litAutoloadAllowed('*');`).catch(() => {});
    },
  }));
}

// ── Photo gallery ─────────────────────────────────────────────────────────────

ipcMain.handle('logs:dmPhotos', async (e, username) => {
  if (!fromChatPage(e)) return [];
  const seen = new Set();
  const photos = [];
  for (const m of messagesWithPeer(username)) {
    try {
      let hash, viewUrl;
      const p = parsePhotoBody(m.body);
      if (p?.kind === 'native') {
        viewUrl = p.url; hash = p.url.slice(p.url.lastIndexOf('/') + 1);
      } else if (p?.kind === 'album') {
        hash = p.hash;
        const album = settings.picpubAlbums?.[p.token];
        const expired = album ? album.expiresAt < Date.now() / 1000 : false;
        // fullUrl keeps a partner album's ?vt= viewer code, without which PicPub's
        // viewer gate turned the gallery click away.
        viewUrl = expired ? null : p.fullUrl;
      } else continue;
      if (!hash || seen.has(hash)) continue;
      seen.add(hash);
      const meta = photoMeta[hash];
      const isVideo = /\.(mp4|webm|mov|mkv|avi)$/i.test(hash);
      let thumbSrc = null;
      if (!isVideo && meta?.nativeUrl) thumbSrc = `https://picpub.art/96x96/${hash}`;
      if (!viewUrl && meta?.nativeUrl) viewUrl = meta.nativeUrl;
      photos.push({ hash, thumbSrc, viewUrl, ts: m.ts, direction: m.direction, isVideo });
    } catch {}
  }
  // Saved thumbnails for the rest, read in parallel.
  await Promise.all(photos.map(async p => {
    if (!p.thumbSrc && !p.isVideo) p.thumbSrc = await thumbDataUrl(p.hash);
  }));
  return photos.reverse();
});

function injectImageSharing() {
  win.webContents.executeJavaScript(`
    (function() {
      if (window._litImageSharingActive) return;
      window._litImageSharingActive = true;

      // ── Inline rendering ────────────────────────────────────────────────────

      var IMG_STYLE = 'max-width:300px;max-height:300px;object-fit:contain;' +
        'border-radius:8px;cursor:pointer;display:block;margin:4px 0 2px';

      function isVideoHash(s) {
        return s && /\\.(?:mp4|webm|mov|mkv|avi)$/i.test(s);
      }

      function captureThumb(img, hash) {
        if (!hash || !window.litChat || !window.litChat.saveThumb) return;
        img.addEventListener('load', function() {
          try {
            var MAX = 96, w = img.naturalWidth, h = img.naturalHeight;
            if (!w || !h) return;
            var scale = Math.min(MAX / w, MAX / h, 1);
            var c = document.createElement('canvas');
            c.width = Math.round(w * scale); c.height = Math.round(h * scale);
            c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
            window.litChat.saveThumb(hash, c.toDataURL('image/jpeg', 0.5));
          } catch(e) {}
        }, { once: true });
      }

      function makeThumb(src, onclick, token, hash) {
        var isVid = isVideoHash(hash) || isVideoHash(src);
        var el;
        if (isVid) {
          el = document.createElement('video');
          el.src = src;
          el.controls = true;
          el.preload = 'metadata';
          el.style.cssText = IMG_STYLE;
          // Callers listen for 'load' to know when the thumb is ready (e.g. to
          // strip the raw message text) — <video> never fires that event, only
          // 'loadedmetadata'/'loadeddata', so without this the text never gets
          // hidden and stays stuck next to the player.
          el.addEventListener('loadedmetadata', function() { el.dispatchEvent(new Event('load')); }, { once: true });
        } else {
          el = document.createElement('img');
          el.style.cssText = IMG_STYLE;
          el.addEventListener('click', onclick);
          el.src = src;
          captureThumb(el, hash);
        }
        if (token && hash) {
          el.dataset.lpToken = token;
          el.dataset.lpHash = hash;
          el.addEventListener('contextmenu', function(e) {
            e.preventDefault();
            window.litChat.photoContextMenu(token, hash);
          });
        }
        return el;
      }

      // Open album viewer with a signed viewer-link so the gate is bypassed.
      // signedFallback: the URL already in the message (may contain ?vt=), used when we
      // don't own the album and can't generate a fresh viewer-link ourselves.
      function openAlbum(token, hash, signedFallback) {
        var fallback = signedFallback || ('https://picpub.art/v/' + token + (hash ? '#' + hash : ''));
        if (!window.litChat || !window.litChat.getViewerLink) { window.open(fallback); return; }
        window.litChat.getViewerLink(token).then(function(signed) {
          window.open(signed ? signed + (hash ? '#' + hash : '') : fallback);
        }).catch(function() { window.open(fallback); });
      }
      // Expose for buildHistory onclick attributes (injected in a separate executeJavaScript)
      window._litOpenAlbum = openAlbum;

      // Remove the photo message text so only the thumbnail shows.
      // If there is surrounding text, remove just the photo portion; otherwise hide the element.
      // URL part is optional because Candy's link detection may have moved it into an <a> element.
      var _photoTextRe = /\\s*\\u{1F4F7}(?:\\s+View photo:)?(?:\\s+https?:\\/\\/\\S*)?\\s*/gu;
      function hidePhotoText(li, thumb) {
        // Hide any <a> elements Candy created for the picpub viewer URL
        li.querySelectorAll('a').forEach(function(a) {
          if (thumb && thumb.contains(a)) return;
          // Only ever hide a text link — never an anchor that wraps rendered media.
          if (a.querySelector('img,video')) return;
          if (/picpub\\.art\\/v\\//.test(a.getAttribute('href') || '')) a.style.display = 'none';
        });
        function walk(node) {
          if (node === thumb || (thumb && thumb.contains(node))) return;
          if (node.nodeType === 3 && node.nodeValue.indexOf('\\u{1F4F7}') !== -1) {
            var cleaned = node.nodeValue.replace(_photoTextRe, ' ').trimEnd();
            if (!cleaned.trim()) {
              var p = node.parentElement;
              if (p && p !== li) p.style.display = 'none';
            } else {
              node.nodeValue = cleaned;
            }
          } else if (node.nodeType === 1) {
            for (var c = node.firstChild; c; c = c.nextSibling) walk(c);
          }
        }
        walk(li);
      }

      function hideImgUrl(li, iurl) {
        li.querySelectorAll('a').forEach(function(a) {
          if (a.querySelector('img,video')) return;
          var href = a.getAttribute('href') || '';
          if (href === iurl || a.textContent.trim() === iurl) a.style.display = 'none';
        });
        (function walk(node) {
          if (node.nodeType === 3 && node.nodeValue.indexOf(iurl) !== -1) {
            var cleaned = node.nodeValue.replace(iurl, '').replace(/\\s{2,}/g, ' ').trimEnd();
            if (!cleaned.trim()) {
              var p = node.parentElement;
              if (p && p !== li) p.style.display = 'none';
            } else {
              node.nodeValue = cleaned;
            }
          } else if (node.nodeType === 1) {
            for (var c = node.firstChild; c; c = c.nextSibling) walk(c);
          }
        })(li);
      }

      // Rooms are public: a link posted there by anyone must not make this app
      // fetch the page (link previews) or hot-link an image from an arbitrary
      // host (which reveals the reader's IP to that host). PicPub formats A/B
      // are left alone — that host is the one the app already talks to.
      function inDMPane(el) {
        var pane = el.closest && el.closest('.room-pane[data-roomjid]');
        if (!pane) return false;
        var jid = pane.dataset.roomjid || '';
        return !(jid.indexOf('/') === -1 && jid.indexOf('@conference.') !== -1);
      }

      // In a private chat a link's preview or a direct image from another host
      // loads by itself only if the main process says so (Menu → Load Links and
      // Images in Private Chats; by default only from people the user has written
      // to). Otherwise a click-to-load placeholder stands in for it: fetching it
      // would tell the sender's chosen server this user's IP address.
      function peerOfPane(el) {
        var pane = el.closest && el.closest('.room-pane[data-roomjid]');
        var jid = (pane && pane.dataset.roomjid) || '';
        var slash = jid.indexOf('/');
        return (slash !== -1 ? jid.slice(slash + 1) : jid.split('@')[0]).trim().toLowerCase();
      }
      function mayAutoload(li) {
        if (!window.litChat || !window.litChat.mayAutoload) return Promise.resolve(false);
        return window.litChat.mayAutoload(peerOfPane(li)).catch(function() { return false; });
      }
      function deferLoad(li, what, url, load) {
        var host = url;
        try { host = new URL(url).hostname; } catch (e) {}
        var ph = document.createElement('span');
        ph.className = 'lit-deferred';
        ph.setAttribute('role', 'button');
        ph.tabIndex = 0;
        ph.dataset.litDeferPeer = peerOfPane(li);
        ph.title = 'Not loaded automatically: loading it tells ' + host + ' your IP address.';
        ph.style.cssText = 'display:block;width:fit-content;margin:4px 0 2px;padding:3px 9px;border-radius:5px;' +
          'background:rgba(124,92,191,0.16);color:#a99be0;font-size:12px;cursor:pointer;user-select:none';
        ph.textContent = (what === 'image' ? '\\u{1F5BC} Load image from ' : '\\u{1F517} Load preview from ') + host;
        ph._litLoad = function() { if (!ph.isConnected) return; ph.remove(); load(); };
        ph.addEventListener('click', function(e) { e.preventDefault(); e.stopPropagation(); ph._litLoad(); });
        ph.addEventListener('keydown', function(e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); ph._litLoad(); } });
        li.appendChild(ph);
      }
      // Called by the main process when the user writes to someone (peers: their
      // lowercased nicks) or switches to always loading ('*'). History blocks
      // (injectDMHistory) put their own _litLoad on their placeholders.
      window._litAutoloadAllowed = function(peers) {
        document.querySelectorAll('.lit-deferred').forEach(function(ph) {
          if ((peers === '*' || peers.indexOf(ph.dataset.litDeferPeer) !== -1) && ph._litLoad) ph._litLoad();
        });
      };

      function renderPhotoMsg(li) {
        if (li._litPhotoRendered) return;
        // Never enhance app-injected content (restored DM history renders its own media).
        if (li.closest('[data-lit-owned]')) return;
        var text = li.textContent || '';
        // Shared parser (media-parse.js) — same one buildHistory uses.
        var photo = window._litParsePhoto ? window._litParsePhoto(text) : null;

        // Format A: linked image — native URL, directly embeddable, no auth needed
        // Message body: "📷 https://picpub.art/hash.ext"
        if (photo && photo.kind === 'native' && photo.whole) {
          li._litPhotoRendered = true;
          var nurl = photo.url;
          var thumb = makeThumb(nurl, function() { window.open(nurl); });
          thumb.addEventListener('load', function() {
            var ul = li.closest('ul');
            var s = ul && (ul.closest('.message-pane-wrapper') || ul.parentElement);
            if (s) s.scrollTop = s.scrollHeight;
            hidePhotoText(li, thumb);
          }, { once: true });
          li.appendChild(thumb);
          return;
        }

        // Format B: uploaded image — proxied via litpic://
        // Message body: "📷 View photo: https://picpub.art/v/TOKEN#HASH"
        var m = photo && photo.kind === 'album' ? [photo.fullUrl, photo.base, photo.token, photo.hash] : null;
        if (!m) {
          // Fallback: Candy may linkify the URL — check anchor hrefs directly
          li.querySelectorAll('a[href*="picpub.art/v/"]').forEach(function(a) {
            if (m) return;
            var href = a.getAttribute('href') || '';
            var hm = /picpub\\.art\\/v\\/([a-f0-9]+)(\\?[^#\\s"'<>]*)?#(\\w+(?:\\.\\w+)*)/.exec(href);
            if (hm) m = [hm[0], 'https://picpub.art/v/' + hm[1] + (hm[2] || ''), hm[1], hm[3]];
          });
        }
        if (m) {
          li._litPhotoRendered = true;
          var signedBase = m[1], token = m[2], hash = m[3];
          var vtM = /[?&]vt=([^&#]+)/.exec(signedBase);
          var litpicSrc = 'litpic://' + token + '/' + hash + (vtM ? '?vt=' + vtM[1] : '');
          var thumb = makeThumb(litpicSrc, function() {
            openAlbum(token, hash, signedBase + '#' + hash);
          }, token, hash);
          thumb.addEventListener('load', function() {
            var ul = li.closest('ul');
            var s = ul && (ul.closest('.message-pane-wrapper') || ul.parentElement);
            if (s) s.scrollTop = s.scrollHeight;
            hidePhotoText(li, thumb);
          }, { once: true });
          li.appendChild(thumb);
          return;
        }

        // Format C: direct image URL from any host (jpg/jpeg/png/gif/webp) — DMs only
        if (!inDMPane(li)) return;
        // A native PicPub link surrounded by other text (nick, timestamp) lands here too.
        if (!photo || (photo.kind !== 'image' && photo.kind !== 'native')) return;
        var iurl = photo.url;
        li._litPhotoRendered = true;
        function showImage() {
          var imgThumb = makeThumb(iurl, function() { window.open(iurl); });
          imgThumb.addEventListener('load', function() {
            var ul = li.closest('ul');
            var s = ul && (ul.closest('.message-pane-wrapper') || ul.parentElement);
            if (s) s.scrollTop = s.scrollHeight;
            hideImgUrl(li, iurl);
          }, { once: true });
          li.appendChild(imgThumb);
        }
        // The app's own image host learns nothing from this that it didn't already.
        if (/^https:\\/\\/picpub\\.art\\//i.test(iurl)) { showImage(); return; }
        mayAutoload(li).then(function(ok) {
          if (!li.isConnected) return;
          if (ok) showImage(); else deferLoad(li, 'image', iurl, showImage);
        });
      }

      // A "message" is a direct <li> child of the observed pane that the app
      // doesn't own. Everything the enhancer touches goes through here, so
      // app-injected blocks (data-lit-owned, e.g. restored DM history) and any
      // <li> nested inside them can never be mistaken for a chat message.
      function messageLiFor(node, ul) {
        var el = node.nodeType === 1 ? node : node.parentElement;
        while (el && el.parentElement !== ul) el = el.parentElement;
        if (!el || el.tagName !== 'LI' || el.hasAttribute('data-lit-owned')) return null;
        return el;
      }

      function observePane(ul) {
        if (ul._litPhotoObs) return;
        ul._litPhotoObs = true;
        ul.querySelectorAll(':scope > li').forEach(function(li) {
          if (messageLiFor(li, ul)) renderPhotoMsg(li);
        });
        new MutationObserver(function(muts) {
          muts.forEach(function(mut) {
            mut.addedNodes.forEach(function(n) {
              // Covers both a new message <li> and content added inside an
              // existing one (e.g. Candy populating asynchronously).
              var li = messageLiFor(n, ul);
              if (li) { renderPhotoMsg(li); renderLinkPreview(li); }
            });
          });
        }).observe(ul, { childList: true, subtree: true });
      }

      document.querySelectorAll('ul.message-pane, ul[class*="message"]').forEach(observePane);

      // ── Link previews ────────────────────────────────────────────────────────

      var _previewSkipRe = /\\.(?:jpg|jpeg|png|gif|webp|svg|mp4|webm|mov|pdf|zip|tar|gz)(\\?|#|$)/i;
      function renderLinkPreview(li) {
        if (li._litPreviewDone || li._litPhotoRendered) return;
        if (li.closest('[data-lit-owned]')) return;
        li._litPreviewDone = true;
        if (!inDMPane(li)) return;
        var text = li.textContent || '';
        var m = /(https?:\\/\\/[^\\s<>"']{12,})/.exec(text);
        if (!m) return;
        var url = m[1].replace(/[.,;:!?)]+$/, ''); // strip trailing punctuation
        if (/picpub\\.art/.test(url) || _previewSkipRe.test(url)) return;
        if (!window.litChat || !window.litChat.getLinkPreview) return;
        mayAutoload(li).then(function(ok) {
          if (!li.isConnected) return;
          if (ok) loadLinkPreview(li, url); else deferLoad(li, 'link', url, function() { loadLinkPreview(li, url); });
        });
      }
      function loadLinkPreview(li, url) {
        window.litChat.getLinkPreview(url).then(function(p) {
          if (!p || !li.isConnected) return;
          var card = document.createElement('div');
          card.style.cssText =
            'border-left:3px solid #7c5cbf;border-radius:0 6px 6px 0;background:rgba(0,0,0,0.28);' +
            'padding:7px 10px;margin:5px 0 2px;max-width:420px;cursor:pointer;' +
            'display:flex;gap:10px;align-items:flex-start;box-sizing:border-box';
          card.addEventListener('click', function() { window.open(url); });
          var txt = document.createElement('div');
          txt.style.cssText = 'flex:1;min-width:0;overflow:hidden';
          if (p.siteName) {
            var site = document.createElement('div');
            site.style.cssText = 'font-size:10px;color:#666;margin-bottom:2px;text-transform:uppercase;letter-spacing:.04em';
            site.textContent = p.siteName;
            txt.appendChild(site);
          }
          if (p.title) {
            var title = document.createElement('div');
            title.style.cssText = 'font-size:13px;font-weight:600;color:#ccc;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
            title.textContent = p.title;
            txt.appendChild(title);
          }
          if (p.description) {
            var desc = document.createElement('div');
            desc.style.cssText = 'font-size:12px;color:#888;margin-top:3px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden';
            desc.textContent = p.description;
            txt.appendChild(desc);
          }
          card.appendChild(txt);
          // The main process fetched and checked the image (links:preview): only
          // the data: URL it hands back is shown, never a URL from the page.
          if (p.image && /^data:image\\/(?:png|jpeg|gif|webp|avif);base64,/.test(p.image)) {
            var thumb = document.createElement('img');
            thumb.src = p.image;
            thumb.style.cssText = 'width:64px;height:64px;object-fit:cover;border-radius:4px;flex-shrink:0';
            thumb.onerror = function() { thumb.remove(); };
            card.appendChild(thumb);
          }
          li.appendChild(card);
        }).catch(function() {});
      }

      // ── Photo gallery ────────────────────────────────────────────────────────

      function showGallery(partner) {
        var existing = document.querySelector('.lit-gallery');
        if (existing) { existing.remove(); return; }
        // Full-viewport backdrop so the gallery floats above everything
        var backdrop = document.createElement('div');
        backdrop.className = 'lit-gallery';
        backdrop.style.cssText =
          'position:fixed;top:0;left:0;right:0;bottom:0;z-index:9999;' +
          'background:rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center';
        backdrop.addEventListener('click', function(e) { if (e.target === backdrop) backdrop.remove(); });
        document.body.appendChild(backdrop);
        // Panel
        var panel = document.createElement('div');
        panel.style.cssText =
          'background:#141420;border-radius:8px;width:640px;max-width:92vw;max-height:80vh;' +
          'display:flex;flex-direction:column;overflow:hidden;box-shadow:0 8px 40px rgba(0,0,0,0.7)';
        backdrop.appendChild(panel);
        // Header
        var hdr = document.createElement('div');
        hdr.style.cssText =
          'display:flex;align-items:center;justify-content:space-between;flex-shrink:0;' +
          'padding:11px 16px;border-bottom:1px solid rgba(255,255,255,0.08)';
        var htitle = document.createElement('span');
        htitle.style.cssText = 'font-size:13px;font-weight:600;color:#ccc';
        htitle.textContent = 'Photos with ' + partner;
        var closeBtn = document.createElement('button');
        closeBtn.textContent = '\\u00D7';
        closeBtn.style.cssText =
          'background:none;border:none;color:#666;font-size:22px;cursor:pointer;line-height:1;padding:0 4px';
        closeBtn.addEventListener('mouseenter', function() { closeBtn.style.color = '#ccc'; });
        closeBtn.addEventListener('mouseleave', function() { closeBtn.style.color = '#666'; });
        closeBtn.addEventListener('click', function() { backdrop.remove(); });
        hdr.appendChild(htitle); hdr.appendChild(closeBtn);
        panel.appendChild(hdr);
        // Body
        var body = document.createElement('div');
        body.style.cssText = 'flex:1;overflow-y:auto;padding:14px';
        body.innerHTML = '<div style="color:#555;font-size:12px;font-style:italic;text-align:center;padding:40px 0">Loading…</div>';
        panel.appendChild(body);
        // Fetch and render
        window.litChat.dmPhotos(partner).then(function(photos) {
          body.innerHTML = '';
          if (!photos || !photos.length) {
            body.innerHTML = '<div style="color:#555;font-size:12px;text-align:center;padding:40px 0">No photos shared yet</div>';
            return;
          }
          var grid = document.createElement('div');
          grid.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fill,minmax(90px,1fr));gap:6px';
          photos.forEach(function(photo) {
            var cell = document.createElement('div');
            cell.style.cssText =
              'aspect-ratio:1/1;border-radius:5px;overflow:hidden;background:#1e1e2e;position:relative;' +
              'cursor:' + (photo.viewUrl ? 'pointer' : 'default');
            if (photo.viewUrl) {
              cell.addEventListener('click', function() { window.open(photo.viewUrl); });
              if (photo.ts) {
                var d = new Date(photo.ts);
                cell.title = isNaN(d) ? '' : d.toLocaleDateString();
              }
            }
            if (photo.thumbSrc) {
              var img = document.createElement('img');
              img.src = photo.thumbSrc;
              img.style.cssText = 'width:100%;height:100%;object-fit:cover' + (photo.viewUrl ? '' : ';opacity:0.3');
              cell.appendChild(img);
            } else {
              var ph = document.createElement('div');
              ph.style.cssText =
                'width:100%;height:100%;display:flex;align-items:center;' +
                'justify-content:center;font-size:26px;opacity:' + (photo.isVideo ? '0.5' : '0.15');
              ph.textContent = photo.isVideo ? '\\u{1F4F9}' : '\\u{1F4F7}';
              cell.appendChild(ph);
            }
            if (!photo.viewUrl) {
              var exp = document.createElement('div');
              exp.style.cssText =
                'position:absolute;bottom:0;left:0;right:0;font-size:9px;text-align:center;' +
                'background:rgba(0,0,0,0.65);color:#555;padding:2px 0;letter-spacing:.03em';
              exp.textContent = 'expired';
              cell.appendChild(exp);
            }
            grid.appendChild(cell);
          });
          body.appendChild(grid);
        }).catch(function() {
          body.innerHTML = '<div style="color:#e05050;font-size:12px;text-align:center;padding:40px 0">Failed to load photos</div>';
        });
      }

      // ── Upload logic (shared by button) ─────────────────────────────────────

      // Send a DM into a specific chat tab without touching which tab is on screen.
      //
      // Candy's Message.submit (the form's submit handler) addresses and renders
      // every send using Candy.View.getCurrent().roomJid — the tab on screen, not
      // the form's own tab (upstream has a "roomJid might be slightly incorrect in
      // this case" FIXME on it). Photo uploads and link fetches are async, so the
      // user can move to another tab before we send. This used to be handled by
      // driving the form and flipping the visible tab to the target and back. But
      // the two calls submit makes underneath take an explicit JID, so we make
      // them ourselves: run the before-send hook, send with
      // Candy.Core.Action.Jabber.Room.Message, and echo the message locally (Candy
      // does not echo private messages back).
      //
      // jid is the tab's own key — the same string as its pane's data-roomjid and
      // the key in Candy.View.Pane.Chat.rooms. That form is UNESCAPED (spaces
      // etc.); Room.Message escapes it for the wire (XEP-0106). Do not hand-build a
      // stanza from a DOM-derived JID: without that escaping every room whose name
      // has a space bounced its DMs.
      function sendDM(jid, text) {
        var rooms = typeof Candy !== 'undefined' && Candy.View && Candy.View.Pane &&
                    Candy.View.Pane.Chat && Candy.View.Pane.Chat.rooms;
        var room = rooms && rooms[jid];
        if (!room || room.type !== 'chat' || !window.jQuery) {
          console.warn('[picpub] sendDM: no chat tab for', jid);
          return false;
        }
        text = String(text == null ? '' : text).substring(0, Candy.View.getOptions().crop.message.body);
        var msg = { roomJid: jid, message: text, xhtmlMessage: undefined };
        if (window.jQuery(Candy).triggerHandler('candy:view.message.before-send', msg) === false) return false;
        text = msg.message;
        if (!Candy.Core.Action.Jabber.Room.Message(jid, text, 'chat', msg.xhtmlMessage)) return false;

        // Message.show counts anything shown in a tab that is not the current,
        // focused one as unread — badge, window-title count, and a sound for private
        // chats. That is right for the partner's messages and wrong for our own, so
        // mute those for this one synchronous call and put them straight back.
        var chat = Candy.View.Pane.Chat;
        var tb = chat.Toolbar;
        var origUnread = chat.increaseUnreadMessages;
        var origSound = tb && tb.playSound;
        chat.increaseUnreadMessages = function() {};
        if (tb) tb.playSound = function() {};
        try {
          Candy.View.Pane.Message.show(jid, Candy.View.Pane.Room.getUser(jid).getNick(), text);
        } finally {
          chat.increaseUnreadMessages = origUnread;
          if (tb) tb.playSound = origSound;
        }
        return true;
      }
      window._litSendDM = sendDM;

      // Show a failed photo/link send where the user will see it, and keep it until
      // they click it. The line used to remove itself after 5 seconds, and worse: the
      // "Uploading…" line was removed BEFORE the error was thrown, so an error reported
      // by the upload itself (picpub rejecting it, a timeout, no network) was written
      // to an element that was already gone. The progress line just vanished and
      // nothing appeared. If the message list or the whole tab cannot be found, fall
      // back to a banner so a failure is never silent.
      function showSendError(pane, msgPane, indLi, text) {
        var host = msgPane || pane;
        var line = document.createElement(host && host.tagName === 'UL' ? 'li' : 'div');
        line.setAttribute('data-lit-owned', 'send-error');
        line.style.cssText = host
          ? 'list-style:none;padding:2px 8px'
          : 'position:fixed;left:50%;bottom:70px;transform:translateX(-50%);z-index:99999;' +
            'padding:6px 12px;border-radius:4px;background:#2b2b2b';
        var msg = document.createElement('span');
        msg.style.cssText = 'color:#e05050;font-size:12px;font-style:italic;cursor:pointer';
        msg.title = 'Click to dismiss';
        msg.textContent = text + ' (click to dismiss)';
        msg.addEventListener('click', function() { line.remove(); });
        line.appendChild(msg);
        if (indLi) indLi.remove();
        (host || document.body).appendChild(line);
        var scroller = msgPane && (msgPane.closest('.message-pane-wrapper') || msgPane.parentElement);
        if (scroller) scroller.scrollTop = scroller.scrollHeight;
      }
      window._litShowSendError = showSendError;

      async function handlePhotoUpload(jid, file) {
        var pane = document.querySelector('.room-pane[data-roomjid=' + JSON.stringify(jid) + ']');
        var msgPane = pane ? pane.querySelector('ul.message-pane, ul[class*="message"]') : null;
        var indLi;

        if (msgPane) {
          indLi = document.createElement('li');
          indLi.style.cssText = 'list-style:none;padding:2px 8px';
          var ind = document.createElement('span');
          ind.style.cssText = 'color:#7c5cbf;font-size:12px;font-style:italic';
          var baseLabel = file.type.startsWith('video/') ? 'Uploading video…' : 'Uploading image…';
          ind.textContent = baseLabel;
          indLi.appendChild(ind);
          msgPane.appendChild(indLi);
          var indScroller = msgPane.closest('.message-pane-wrapper') || msgPane.parentElement;
          if (indScroller) indScroller.scrollTop = indScroller.scrollHeight;
        }

        var uploadId = null;
        try {
          if (typeof window.litChat === 'undefined')
            throw new Error('preload bridge not loaded — try fully restarting the app');
          if (typeof window.litChat.uploadPhoto !== 'function' || typeof window.litChat.uploadChunk !== 'function')
            throw new Error('upload bridge missing (bridge keys: ' + Object.keys(window.litChat).join(', ') + ')');
          if (!file.size) throw new Error('dropped file is empty');
          if (file.size > ${MAX_UPLOAD_BYTES})
            throw new Error('the file is too large (the limit is ${Math.round(MAX_UPLOAD_BYTES / 1048576)} MB)');
          var slash = jid.indexOf('/');
          var partner = slash !== -1 ? jid.slice(slash + 1) : jid.split('@')[0];
          // Read the dropped file's bytes directly — never via file.path. Drags from
          // screenshot tools/browsers land in reused temp files, so the path can hold
          // the PREVIOUS drag's image even though the File object has the right data.
          // Stream them to the main process in ~4MB slices rather than one giant
          // invoke(): serialising a whole video into a single IPC message froze the
          // renderer and multiplied memory use (see picpub:uploadChunk in main.js).
          uploadId = 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2);
          var CHUNK = 4 * 1024 * 1024;
          var sentBytes = 0;
          for (var off = 0; off < file.size; off += CHUNK) {
            var part = new Uint8Array(await file.slice(off, off + CHUNK).arrayBuffer());
            if (!(await window.litChat.uploadChunk(uploadId, part))) throw new Error('upload transfer rejected');
            sentBytes += part.length;
            if (ind && file.size > CHUNK) ind.textContent = baseLabel + ' ' + Math.round(sentBytes * 100 / file.size) + '%';
          }
          if (ind) ind.textContent = baseLabel;
          var result = await window.litChat.uploadPhoto(partner, file.name || 'image', file.type, uploadId);
          uploadId = null;   // main has consumed (or discarded) the chunks
          if (indLi) indLi.remove();
          if (!result.ok) throw new Error(result.error || 'upload failed');

          var viewBase = result.partnerViewUrl || ('https://picpub.art/v/' + result.token);
          var msgBody = '\\u{1F4F7} View photo: ' + viewBase + '#' + result.hash;

          // Send through Candy so it's routed/rendered like a normal DM.
          // Candy renders the sent message locally, which our observer turns into a thumbnail.
          if (!sendDM(jid, msgBody))
            throw new Error('could not send (chat tab not found)');
          if (result.deduped && msgPane) {
            var dupLi = document.createElement('li');
            dupLi.style.cssText = 'list-style:none;padding:2px 8px';
            var dup = document.createElement('span');
            dup.style.cssText = 'color:#7c5cbf;font-size:12px;font-style:italic';
            dup.textContent = 'Note: identical to a photo already in this album — existing image reused.';
            dupLi.appendChild(dup);
            msgPane.appendChild(dupLi);
            setTimeout(function() { dupLi.remove(); }, 8000);
          }
        } catch (err) {
          if (uploadId && window.litChat && window.litChat.uploadAbort) window.litChat.uploadAbort(uploadId).catch(function() {});
          showSendError(pane, msgPane, indLi, 'Upload failed: ' + err.message);
        }
      }

      // ── 📷 / 🔗 buttons in each DM message form ────────────────────────────

      async function handlePicpubLink(jid, url, context) {
        var pane = document.querySelector('.room-pane[data-roomjid=' + JSON.stringify(jid) + ']');
        var msgPane = pane ? pane.querySelector('ul.message-pane, ul[class*="message"]') : null;
        var indLi;
        if (msgPane) {
          indLi = document.createElement('li');
          indLi.style.cssText = 'list-style:none;padding:2px 8px';
          var ind = document.createElement('span');
          ind.style.cssText = 'color:#7c5cbf;font-size:12px;font-style:italic';
          ind.textContent = 'Linking image…';
          indLi.appendChild(ind);
          msgPane.appendChild(indLi);
          var indScroller = msgPane.closest('.message-pane-wrapper') || msgPane.parentElement;
          if (indScroller) indScroller.scrollTop = indScroller.scrollHeight;
        }
        try {
          var slash = jid.indexOf('/');
          var partner = slash !== -1 ? jid.slice(slash + 1) : jid.split('@')[0];
          var result = await window.litChat.linkPhoto(partner, url);
          if (indLi) indLi.remove();
          if (!result.ok) throw new Error(result.error || 'link failed');

          var viewBase = result.partnerViewUrl || ('https://picpub.art/v/' + result.token);
          var photoFmt = '\\u{1F4F7} View photo: ' + viewBase + '#' + result.hash;
          var msgBody = context ? context.replace(url, photoFmt) : photoFmt;

          // Send through Candy so it's routed/rendered like a normal DM.
          if (!sendDM(jid, msgBody))
            throw new Error('could not send (chat tab not found)');
        } catch (err) {
          showSendError(pane, msgPane, indLi, 'Link failed: ' + err.message);
        }
      }

      function addPhotoButton(pane) {
        if (pane._litPhotoBtn) return;
        var jid = pane.dataset.roomjid || '';
        // Skip bare conference-room JIDs; allow DMs (including room/partner JIDs with a '/')
        var slash = jid.indexOf('/');
        if (!jid || (slash === -1 && jid.indexOf('@conference.') !== -1)) return;
        var partner = slash !== -1 ? jid.slice(slash + 1) : jid.split('@')[0];
        var form = pane.querySelector('.message-form');
        var submitBtn = form && form.querySelector('input[type="submit"], button[type="submit"]');
        if (!submitBtn) return;
        pane._litPhotoBtn = true;

        var IBTN = 'background:none;border:none;cursor:pointer;font-size:17px;' +
                   'padding:0 4px;opacity:0.55;line-height:1;vertical-align:middle;flex-shrink:0';
        function iconBtn(emoji, title) {
          var b = document.createElement('button');
          b.type = 'button'; b.title = title; b.textContent = emoji; b.style.cssText = IBTN;
          b.addEventListener('mouseenter', function() { b.style.opacity = '1'; });
          b.addEventListener('mouseleave', function() { b.style.opacity = '0.55'; });
          return b;
        }

        // Hidden file input
        var fileInput = document.createElement('input');
        fileInput.type = 'file'; fileInput.accept = 'image/*,video/*'; fileInput.style.cssText = 'display:none';
        fileInput.addEventListener('change', function() {
          var f = fileInput.files[0]; fileInput.value = '';
          if (f) handlePhotoUpload(jid, f);
        });

        // 📷 — opens file picker
        var photoBtn = iconBtn('\\u{1F4F7}', 'Upload photo');
        photoBtn.addEventListener('click', function() { fileInput.click(); });

        // 🖼 — opens photo gallery for this DM
        var galleryBtn = iconBtn('\\u{1F5BC}\\uFE0F', 'Photo gallery');
        galleryBtn.addEventListener('click', function() { showGallery(partner); });

        form.insertBefore(fileInput, submitBtn);
        form.insertBefore(photoBtn, submitBtn);
        form.insertBefore(galleryBtn, submitBtn);

        // Intercept form submit: if the input contains a picpub.art URL, link it instead of sending
        var textInput = form.querySelector('input[type="text"], textarea');
        if (textInput) {
          form.addEventListener('submit', function(e) {
            var raw = textInput.value;
            var val = raw.trim();
            var urlM = /(https?:\\/\\/picpub\\.art\\/\\S+)/.exec(val);
            if (!urlM) return;
            var picpubUrl = urlM[1];
            // Only intercept URLs that reference a specific image:
            //   direct file:  picpub.art/HASH.ext
            //   album photo:  picpub.art/v/TOKEN#HASH
            // Plain album view URLs (picpub.art/v/TOKEN with no fragment) are
            // sent as normal text so the user can share album links freely.
            var isImageRef = /picpub\\.art\\/[a-z0-9]+\\.[a-z]+$/.test(picpubUrl) ||
                             picpubUrl.includes('#');
            if (!isImageRef) return;
            // Escape hatch: a "!" immediately before the URL sends the raw
            // link through unmodified instead of converting it to an album link.
            if (urlM.index > 0 && val[urlM.index - 1] === '!') {
              textInput.value = raw.replace('!' + picpubUrl, picpubUrl);
              return;
            }
            e.preventDefault();
            e.stopImmediatePropagation();
            textInput.value = '';
            var context = val === picpubUrl ? null : val;
            handlePicpubLink(jid, picpubUrl, context);
          }, true);
        }

        // Drag-and-drop onto the DM pane
        var dragDepth = 0;
        pane.addEventListener('dragenter', function(e) {
          if (!e.dataTransfer.types.includes('Files')) return;
          e.preventDefault();
          if (++dragDepth === 1) pane.style.outline = '2px dashed #7c5cbf';
        });
        pane.addEventListener('dragover', function(e) {
          if (!e.dataTransfer.types.includes('Files')) return;
          e.preventDefault();
        });
        pane.addEventListener('dragleave', function() {
          if (--dragDepth === 0) pane.style.outline = '';
        });
        pane.addEventListener('drop', function(e) {
          e.preventDefault();
          pane.style.outline = ''; dragDepth = 0;
          var file = Array.from(e.dataTransfer.files).find(function(f) {
            return f.type.startsWith('image/') || f.type.startsWith('video/');
          });
          if (file) handlePhotoUpload(jid, file);
        });
      }

      document.querySelectorAll('.room-pane[data-roomjid]').forEach(addPhotoButton);

      // Watch for new panes and message lists
      var chatRooms = document.getElementById('chat-rooms');
      if (chatRooms) {
        new MutationObserver(function(muts) {
          muts.forEach(function(mut) {
            mut.addedNodes.forEach(function(node) {
              if (node.nodeType !== 1) return;
              node.querySelectorAll('ul.message-pane, ul[class*="message"]').forEach(observePane);
              if (node.dataset && node.dataset.roomjid) addPhotoButton(node);
              // Also check descendants (pane may be a wrapper)
              node.querySelectorAll('.room-pane[data-roomjid]').forEach(function(child) {
                child.querySelectorAll('ul.message-pane, ul[class*="message"]').forEach(observePane);
                addPhotoButton(child);
              });
            });
          });
        }).observe(chatRooms, { childList: true, subtree: true });
      }
    })();
  `).catch(() => {});
}

// Housekeeping for state that otherwise only ever grows. Album records are kept
// for a month past expiry so DM history can still mark our own expired photos
// without a network check; thumbnails (96px JPEGs used as placeholders for
// expired photos) are kept for a year. photo-meta.json is left alone: its
// entries are ~60 bytes and stay useful indefinitely (linked images outlive
// their albums on PicPub).
const ALBUM_RETENTION_S = 30 * 24 * 3600;
const THUMB_RETENTION_MS = 365 * 24 * 3600 * 1000;
function pruneStaleState() {
  const now = Date.now() / 1000;
  let changed = false;
  for (const [token, a] of Object.entries(settings.picpubAlbums || {})) {
    if (typeof a?.expiresAt === 'number' && a.expiresAt < now - ALBUM_RETENTION_S) {
      delete settings.picpubAlbums[token];
      changed = true;
    }
  }
  for (const [partner, token] of Object.entries(settings.dmAlbumsByPartner || {})) {
    if (!settings.picpubAlbums?.[token]) {
      delete settings.dmAlbumsByPartner[partner];
      changed = true;
    }
  }
  if (changed) saveSettings();

  const cutoff = Date.now() - THUMB_RETENTION_MS;
  fs.promises.readdir(THUMBS_DIR).then(async names => {
    for (const name of names) {
      if (!name.endsWith('.jpg')) continue;
      const file = path.join(THUMBS_DIR, name);
      try {
        const st = await fs.promises.stat(file);
        if (st.mtimeMs < cutoff) await fs.promises.unlink(file);
      } catch { /* ignore */ }
    }
  }).catch(() => { /* no thumbs dir yet */ });
}

// ── End PicPub photo sharing ─────────────────────────────────────────────────

function attachBOSHLogger() {
  const dbg = win.webContents.debugger;

  // (Re)attach the CDP debugger and enable network tracking. Returns false if
  // attach fails (e.g. DevTools currently holds the single per-webContents CDP
  // slot); we retry from the 'devtools-closed' handler below.
  function attach() {
    try {
      dbg.attach('1.3');
    } catch (e) {
      return false;
    }
    // With the Network domain enabled Chromium keeps a copy of *every* renderer
    // response body (that is what getResponseBody reads from) — inline images
    // and video range chunks included, with defaults around 100MB total. We only
    // ever read the KB-sized BOSH bodies, so keep those buffers small.
    dbg.sendCommand('Network.enable', { maxTotalBufferSize: 32_000_000, maxResourceBufferSize: 8_000_000 });
    return true;
  }

  // requestIds of the chat's own BOSH requests, judged as each request is sent
  // (see bosh-filter.js). Nothing else the page loads is read. This used to go
  // by the response's MIME type alone, which is whatever the answering server
  // says, so a file from someone else's server (an image linked in a DM, say)
  // was parsed as chat traffic.
  const boshRequests = new Set();
  // Track requestIds so we can fetch POST bodies for outgoing messages
  const pendingRequests = new Map();
  // Response requestIds awaiting their body. We fetch the body on
  // loadingFinished, not responseReceived: getResponseBody races the buffer and
  // fails intermittently if called before the response is fully loaded, and a
  // silent failure there was dropping whole batches of received messages.
  const pendingBodies = new Set();
  // Wall-clock time each response actually arrived (captured synchronously in
  // responseReceived), keyed by requestId. getResponseBody's retry loop below
  // can delay the eventual log write by up to ~300ms, and larger response
  // bodies (batched history, messages carrying links/images) are the ones
  // most likely to still be buffering and need a retry — so stamping messages
  // with the time the write happened to finish, instead of when the response
  // actually arrived, skews exactly the messages this bug report is about
  // later than their true position in the conversation.
  const responseArrival = new Map();

  // Fetch a completed response body and log any messages in it. getResponseBody
  // can still transiently fail (buffer not ready / evicted), so retry briefly
  // before giving up rather than silently losing the batch.
  //
  // `arrivalTs` is passed in rather than looked up from responseArrival inside:
  // an earlier version looked it up per attempt and deleted it in a `finally`,
  // but `return logReceivedBody(...)` runs that finally as soon as the retry
  // *starts*, so every retried batch lost its arrival time and fell back to
  // "now" — exactly the large/slow bodies the arrival stamp exists for.
  //
  // Only the body fetch is retried. Everything after it runs once, each step on
  // its own: a throw in (say) a notification used to restart the whole function,
  // logging and notifying the same batch up to four times.
  async function logReceivedBody(requestId, arrivalTs, attempt = 0) {
    let body;
    try {
      const result = await dbg.sendCommand('Network.getResponseBody', { requestId });
      body = result.base64Encoded
        ? Buffer.from(result.body, 'base64').toString('utf8')
        : result.body;
    } catch (e) {
      if (attempt < 3) {
        await new Promise(r => setTimeout(r, 100));
        return logReceivedBody(requestId, arrivalTs, attempt + 1);
      }
      console.error('[logger] dropped response body after retries:', e.message);
      return;
    }
    const step = (name, fn) => {
      try { return fn(); } catch (e) { console.error(`[logger] ${name} failed:`, e.message); }
    };
    const received = step('extractMessages', () => extractMessages(body, 'received', arrivalTs)) || [];
    step('writeMessages', () => writeMessages(withoutLoggedReplays(received)));
    // Presence first: a room's own-join presence must be seen before the history
    // replay that follows it in the same batch (see handlePresence).
    step('handlePresence', () => handlePresence(extractPresence(body)));
    step('notifyRoomMessages', () => notifyRoomMessages(received));
    await notifyDMs(received).catch(e => console.error('[logger] notifyDMs failed:', e.message));
  }

  dbg.on('message', async (_e, method, params) => {
    if (method === 'Network.requestWillBeSent') {
      const { requestId, request, wallTime, type } = params;
      // This fires again, under the same requestId, each time a request is
      // redirected, with the URL it is now going to: one that leaves Literotica
      // stops being tracked here.
      if (!isBoshRequest({ url: request.url, method: request.method, type })) {
        boshRequests.delete(requestId);
        pendingRequests.delete(requestId);
        return;
      }
      boshRequests.add(requestId);
      if (request.postData) {
        // Stamp sent messages with the moment the request left, not when its
        // BOSH response eventually came back: the server holds the request that
        // carries an outgoing stanza until it has inbound data for us (or `wait`
        // expires — up to 60s), so a response-time stamp can land our own
        // message *after* the partner's reply once everything is sorted by ts.
        const ts = typeof wallTime === 'number'
          ? new Date(wallTime * 1000).toISOString()
          : new Date().toISOString();
        pendingRequests.set(requestId, { postData: request.postData, ts });
      }
    }

    if (method === 'Network.loadingFailed') {
      boshRequests.delete(params.requestId);
      pendingRequests.delete(params.requestId);
      pendingBodies.delete(params.requestId);
      responseArrival.delete(params.requestId);
    }

    if (method === 'Network.responseReceived') {
      const { requestId, response } = params;
      // Only a request recognised as BOSH when it was sent is read at all, and
      // then only if the answer also came from Literotica.
      if (!boshRequests.delete(requestId)) return;
      const ct = response.mimeType || '';
      if (!isLiteroticaUrl(response.url) || (!ct.includes('xml') && !ct.includes('html'))) {
        pendingRequests.delete(requestId);
        return;
      }

      // Log sent messages from the request body (postData is already in hand — no race)
      const sent = pendingRequests.get(requestId);
      if (sent) {
        const sentMsgs = extractMessages(sent.postData, 'sent', sent.ts);
        writeMessages(sentMsgs);
        noteWrittenTo(recordSent(writtenTo, sentMsgs, m => autoReplies.take(m.to, m.body)));
        // Detect our own Literotica username from the local-part of our JID
        if (!myLitUsername) {
          for (const m of sentMsgs) {
            if (m.from) {
              const at = m.from.indexOf('@');
              if (at !== -1) {
                myLitUsername = m.from.slice(0, at);
                if (!settings.prefs) settings.prefs = {};
                settings.prefs.litUsername = myLitUsername;
                saveSettings();
                break;
              }
            }
          }
        }
        // Reset room idle timer for our own sent messages so the server's
        // reflection of them (received stanza) doesn't trigger a notification
        for (const m of sentMsgs) {
          if (m.type === 'groupchat' && m.to)
            roomLastMessage.set(unescapeJid(m.to), Date.now());
        }
        pendingRequests.delete(requestId);
      }

      // Defer the received-body fetch until the response is fully loaded, but
      // remember the moment the response actually arrived so the eventual log
      // entry reflects true arrival order rather than whenever the async
      // fetch/retry loop happens to finish.
      pendingBodies.add(requestId);
      responseArrival.set(requestId, new Date().toISOString());
    }

    if (method === 'Network.loadingFinished') {
      if (!pendingBodies.delete(params.requestId)) return;
      const arrivalTs = responseArrival.get(params.requestId);
      responseArrival.delete(params.requestId);
      await logReceivedBody(params.requestId, arrivalTs);
    }
  });

  // Opening the built-in DevTools steals the single CDP slot and detaches us,
  // which silently stopped all logging for the rest of the session. Clear
  // in-flight state, warn, and reattach once DevTools closes so we resume.
  dbg.on('detach', (_e, reason) => {
    boshRequests.clear();
    pendingRequests.clear();
    pendingBodies.clear();
    responseArrival.clear();
    console.warn('[logger] debugger detached (' + reason + ') — message logging paused until reattached');
  });

  win.webContents.on('devtools-closed', () => {
    if (!dbg.isAttached()) {
      console.log('[logger] DevTools closed — reattaching message logger');
      attach();
    }
  });

  attach();
}

Promise.all([app.whenReady(), instanceClaim]).then(([, isPrimary]) => {
  if (!isPrimary) { app.exit(0); return; }
  ensurePortableShortcut();
  // Proxy litpic://TOKEN/HASH → PicPub API with owner-token auth
  // Must be registered on the partition session, not the default session.
  session.fromPartition(PARTITION).protocol.handle('litpic', async (request) => {
    const qmark = request.url.indexOf('?');
    const base  = qmark === -1 ? request.url : request.url.slice(0, qmark);
    const query = qmark === -1 ? '' : request.url.slice(qmark + 1);
    const after = base.slice('litpic://'.length);
    const slash = after.indexOf('/');
    if (slash === -1) return new Response('Bad URL', { status: 400 });
    const token = after.slice(0, slash);
    const hash  = after.slice(slash + 1);
    const vtCode = new URLSearchParams(query).get('vt');
    const album = settings.picpubAlbums?.[token];
    const fetchHeaders = {};
    if (album?.ownerToken) {
      fetchHeaders['X-Owner-Token'] = album.ownerToken;
    } else if (vtCode) {
      fetchHeaders['X-Viewer-Token'] = vtCode;
    } else if (myLitUsername) {
      fetchHeaders['X-Viewer'] = myLitUsername;
    }
    const rangeHeader = request.headers.get('Range');
    if (rangeHeader) fetchHeaders['Range'] = rangeHeader;
    // Bound only the wait for headers: once upstream starts streaming we must not
    // abort mid-body, or long videos would cut out partway through playback.
    if (!TOKEN_RE.test(token) || !HASH_RE.test(hash)) return new Response('Bad URL', { status: 400 });
    const ac = new AbortController();
    const headerTimer = setTimeout(() => ac.abort(), 20_000);
    try {
      // net.fetch (Chromium's stack) rather than Node's: it is what Electron
      // documents for protocol handlers, honours the system proxy, and returns
      // headers consistent with the decoded body (Node's fetch can hand back a
      // decoded body still labelled content-encoding: gzip, which Chromium then
      // tries to decode a second time).
      return await net.fetch(`https://picpub.art/v/api/albums/${token}/images/${hash}`, {
        headers: fetchHeaders,
        signal: ac.signal,
      });
    } catch (e) {
      return new Response(e.message, { status: e.name === 'AbortError' ? 504 : 502 });
    } finally {
      clearTimeout(headerTimer);
    }
  });

  createAppMenu();
  createWindow();
  attachBOSHLogger();
  setupTray();
  setupAutoUpdater();
  pruneStaleState();

  // A damaged settings.json or profiles.json was replaced by defaults at startup.
  if (damagedFiles.length) {
    require('electron').dialog.showMessageBox({
      type: 'warning',
      message: 'Some Lit Chat settings could not be read',
      detail: 'These files were damaged, so Lit Chat started with defaults. A copy of each was kept:\n\n' +
        damagedFiles.map(d => `${d.file}\n→ ${d.backup}`).join('\n\n'),
    });
  }

  if (settings.prefs?.lowMemoryModeAutoDetected) {
    delete settings.prefs.lowMemoryModeAutoDetected;
    saveSettings();
    if (Notification.isSupported()) {
      new Notification({
        title: 'Low Memory Mode enabled',
        body: 'This machine has 4GB of RAM or less, so Lit Chat turned on Low Memory Mode automatically. Change this anytime from the ☰ menu.',
      }).show();
    }
  }

  const sess = session.fromPartition(PARTITION);

  // Web permissions come from an allowlist (permissions.js): the chat's session
  // also holds link windows and the story <webview>, which show any site someone
  // links in chat, and the default session holds the app's own windows. The site's
  // notifications are refused (it fires a popup for every room message; our own
  // DM/presence notifications go through sendNotification() and are unaffected),
  // and so are camera, microphone, screen capture and launching external apps.
  // Requests, permission checks and device access all get the same answer.
  // Camera and microphone requests are logged (at most once a minute per page) so a
  // bug report shows which page asked: on macOS a grant would make the system ask
  // the user for microphone access.
  const mediaRefusalsLogged = new Map(); // requestingUrl → last logged time
  for (const s of [sess, session.defaultSession]) {
    s.setPermissionRequestHandler((webContents, permission, callback, details) => {
      if (permission === 'media') {
        const url = String(details.requestingUrl || '').slice(0, 300);
        const now = Date.now();
        if (!(now - (mediaRefusalsLogged.get(url) || 0) < 60_000)) {
          if (mediaRefusalsLogged.size > 200) mediaRefusalsLogged.clear();
          mediaRefusalsLogged.set(url, now);
          appendErrorLog({ what: 'media permission refused', url, mediaTypes: details.mediaTypes });
        }
      }
      callback(isPermissionAllowed(permission, details.requestingUrl));
    });
    s.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) =>
      isPermissionAllowed(permission, details?.requestingUrl || requestingOrigin));
    s.setDevicePermissionHandler(() => false);   // no HID, serial or USB devices
  }

  // Silence the site's broken favicon requests
  sess.webRequest.onBeforeRequest(
    { urls: ['*://*/favicon.png', '*://*/favicon.ico'] },
    (details, callback) => {
      if (details.url.includes('favicon')) callback({ cancel: true });
      else callback({});
    }
  );
}).catch(e => {
  // Startup threw. Without this the process stayed alive with no window, still
  // holding this profile's instance socket, so every later launch just handed
  // over to it and quit without a word.
  console.error('[startup] failed:', e);
  try { require('electron').dialog.showErrorBox('Lit Chat could not start', String((e && e.stack) || e)); } catch {}
  releaseInstance();
  app.exit(1);
});

app.on('window-all-closed', () => app.quit());
