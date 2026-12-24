'use strict';
// A Verdaccio middleware plugin with what a public address and a small volume need:
//   1. a large request is only read after its sender has signed in, and only as many at once as fit
//   2. search and audit, which send requests on to npmjs, follow the read rule: one anonymous
//      search asks npmjs for page after page until npmjs refuses this server's address
//   3. package documents are built a few at a time, because an install asks for hundreds at once
//      and a big one takes 300 MB while it is read and merged
//   4. the cache of npmjs packages never fills the volume that holds the private packages
//   5. a copy of the package index, which also holds the secret behind every token
const fs = require('node:fs/promises');
const path = require('node:path');

const MB = 1024 * 1024;
const SMALL = MB; // sign-ins, dist-tags and the like
const EVERY = 15_000;
const STOP_AT = 0.85; // of the volume: no more tarballs are kept, and old ones go
const CLEAN_TO = 0.7;
const SETTLED = 60_000; // a package touched more recently than this may be in use

module.exports = function railway(_options, { config, logger }) {
  const storageDir = config.storage;
  const maxBody = (parseInt(config.max_body_size, 10) || 10) * MB;

  function register_middlewares(app, auth, storage) {
    readBodiesAfterSignIn(app, auth.apiJWTmiddleware());
    if (!config.packages['**']?.access?.includes('$all')) {
      const signedIn = (req, res, next) => (req.remote_user?.name ? next() : res.status(401).json({ error: 'sign in first' }));
      app.use(['/-/npm/v1/security', '/-/v1/search'], signedIn);
      app.use('/-/verdaccio/data/search', auth.webUIJWTmiddleware(), signedIn);
    }
    app.use(roomToPublish);
    app.use(oneByOne);
    // With registration closed, a mistyped password ends here too; "registration disabled" alone
    // sends people looking in the wrong place. npm needs the 409 to go on with a normal sign-in.
    const addUser = auth.add_user.bind(auth);
    auth.add_user = (name, password, done) =>
      addUser(name, password, (err, user) => {
        if (err?.message === 'user registration disabled') err.message = 'wrong user name or password (this registry is closed to new accounts)';
        done(err, user);
      });
    let busy = false;
    const look = async () => {
      if (busy) return;
      busy = true;
      try {
        await copyIndex();
        await watchVolume(storage);
      } catch (e) {
        logger.warn({ message: e.message }, 'railway: volume check failed: @{message}');
      }
      busy = false;
    };
    look();
    setInterval(look, EVERY).unref();
  }

  // ---- 1. Large requests

  // Verdaccio parses bodies before it looks at who sent them, so a stranger could fill the
  // memory. This wraps its parser: a large request has its token checked and waits for its turn.
  const waiting = [];
  let reading = 0;

  function readBodiesAfterSignIn(app, checkToken) {
    const layer = app.router.stack.find((l) => l.name === 'jsonParser');
    if (typeof layer?.handle !== 'function') throw new Error('Verdaccio registers its body parser differently now; update the railway plugin');
    const parse = layer.handle;

    layer.handle = function jsonParser(req, res, next) {
      const length = Number(req.headers['content-length'] || 0);
      const encoded = 'content-encoding' in req.headers;
      const unknown = 'transfer-encoding' in req.headers;
      if (!encoded && !unknown && length <= SMALL) return parse(req, res, next);
      checkToken(req, res, () => {
        if (!req.remote_user?.name) {
          res.set('connection', 'close');
          return res.status(401).json({ error: 'sign in first' });
        }
        req.pause();
        let state = 'waiting';
        const cost = Math.min(maxBody, unknown ? maxBody : encoded ? length * 10 : length);
        const turn = {
          cost,
          start() {
            state = 'reading';
            reading += cost;
            parse(req, res, next);
            req.resume();
          },
        };
        waiting.push(turn);
        res.once('close', () => {
          if (state === 'reading') reading -= cost;
          else waiting.splice(waiting.indexOf(turn), 1);
          admit();
        });
        admit();
      });
    };
  }

  function admit() {
    while (waiting.length && (reading === 0 || reading + waiting[0].cost <= maxBody)) waiting.shift().start();
  }

  // ---- 3. Package documents

  const memory = Number(process.env.MEMORY_MB) || 1024;
  // Measured: 300 MB while the document of "next" (30 MB of JSON) is fetched, merged and answered.
  const seats = Math.max(1, Math.min(16, Math.floor(memory / 300)));
  const line = [];
  let seated = 0;

  function oneByOne(req, res, next) {
    if (req.method !== 'GET' || req.path === '/' || req.path.includes('/-/') || req.path === '/favicon.ico') return next();
    const enter = () => {
      seated++;
      res.once('close', () => {
        // What the last document left behind has to go before a small service reads the next one.
        if (memory < 1500 && process.memoryUsage.rss() > (memory * MB) / 2.5) global.gc?.();
        seated--;
        line.shift()?.();
      });
      next();
    };
    if (seated < seats) return enter();
    line.push(enter);
    res.once('close', () => {
      const at = line.indexOf(enter);
      if (at >= 0) line.splice(at, 1);
    });
  }

  // ---- 4. The volume

  const indexFile = path.join(storageDir, '.verdaccio-db.json');
  let keeping = true;

  async function usage() {
    const s = await fs.statfs(storageDir);
    return { used: 1 - s.bavail / s.blocks, total: s.blocks * s.bsize };
  }

  // Verdaccio records a new version before it stores the tarball, so a publish that runs out of
  // space leaves a version nobody can install or publish again. Better to refuse it.
  async function roomToPublish(req, res, next) {
    if (req.method !== 'PUT' || !req.body?._attachments) return next();
    const s = await fs.statfs(storageDir).catch(() => null);
    const needed = Number(req.headers['content-length'] || 0) + 5 * MB;
    if (!s || s.bavail * s.bsize > needed) return next();
    res.status(507).json({ error: 'the volume of this registry is full: make it larger or unpublish old versions, then publish again' });
  }

  async function watchVolume(storage) {
    const { used, total } = await usage();
    if (used < STOP_AT && (keeping || used > CLEAN_TO + 0.05)) return;
    if (used >= STOP_AT) keep(storage, false);
    const { freed, inUse } = used > CLEAN_TO ? await clean((used - CLEAN_TO) * total) : { freed: 0 };
    const now = (await usage()).used;
    if (freed) logger.warn({ mb: Math.round(freed / MB), now: percent(now) }, 'railway: the volume was filling up; removed @{mb} MB of cached npmjs packages, now @{now} full');
    if (now < STOP_AT) keep(storage, true);
    else if (!freed && !inUse) warnFull(now);
  }

  const percent = (n) => `${Math.round(n * 100)}%`;
  let warned = 0;
  function warnFull(now) {
    if (Date.now() - warned < 3_600_000) return;
    warned = Date.now();
    logger.error({ now: percent(now) }, 'railway: the volume is @{now} full and nothing is left to clean up. npmjs packages are passed on without keeping them. Make the volume larger or unpublish old versions');
  }

  // Without this, a full volume fails every install: Verdaccio stores a tarball while passing it on.
  const uplinkCache = new Map();
  function keep(storage, on) {
    if (on === keeping) return;
    keeping = on;
    for (const [name, uplink] of Object.entries(storage.uplinks ?? {})) {
      if (!uplinkCache.has(name)) uplinkCache.set(name, uplink.config.cache);
      uplink.config.cache = on ? uplinkCache.get(name) : false;
    }
  }

  // Removes whole cached packages, longest unused first. Verdaccio rewrites a cached package.json
  // whenever it checks npmjs again, so its age says when the package was last asked for. Two
  // independent signs each protect a package with anything of yours in it: Verdaccio's index of
  // private packages, and the uploads recorded in the package's own file.
  async function clean(bytes) {
    const index = JSON.parse(await fs.readFile(indexFile, 'utf8'));
    if (!Array.isArray(index.list)) throw new Error('unreadable package index');
    const mine = new Set(index.list);
    const cached = [];
    let inUse = false;
    for (const name of await packageNames()) {
      await dropLeftovers(path.join(storageDir, name));
      if (mine.has(name)) continue;
      const found = await measure(path.join(storageDir, name));
      if (found && !found.asked) continue;
      if (!found || Date.now() - found.latest <= SETTLED) inUse = true;
      else cached.push({ name, ...found });
    }
    cached.sort((a, b) => a.asked - b.asked);
    let freed = 0;
    for (const { name, size } of cached) {
      if (freed >= bytes) break;
      const dir = path.join(storageDir, name);
      let manifest;
      try {
        manifest = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'));
      } catch {
        continue;
      }
      if (!manifest._attachments || Object.keys(manifest._attachments).length || !Object.keys(manifest._uplinks ?? {}).length) continue;
      await fs.rm(dir, { recursive: true, force: true });
      freed += size;
    }
    return { freed, inUse };
  }

  // Verdaccio writes to a temporary file first and leaves it behind when the volume is full.
  async function dropLeftovers(dir) {
    for (const file of await fs.readdir(dir)) {
      if (!/\.tmp-?\d+$/.test(file)) continue;
      const full = path.join(dir, file);
      const s = await fs.stat(full).catch(() => null);
      if (s && Date.now() - s.mtimeMs > 10 * SETTLED) await fs.rm(full, { force: true });
    }
  }

  async function packageNames() {
    const names = [];
    for (const entry of await fs.readdir(storageDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (!entry.name.startsWith('@')) names.push(entry.name);
      else for (const inner of await fs.readdir(path.join(storageDir, entry.name), { withFileTypes: true })) if (inner.isDirectory()) names.push(`${entry.name}/${inner.name}`);
    }
    return names;
  }

  async function measure(dir) {
    try {
      let size = 0;
      let latest = 0;
      let asked = 0;
      for (const file of await fs.readdir(dir)) {
        const s = await fs.stat(path.join(dir, file));
        size += s.blocks * 512;
        latest = Math.max(latest, s.mtimeMs);
        if (file === 'package.json') asked = s.mtimeMs;
      }
      return { size, latest, asked };
    } catch {
      return null; // changed while we looked: in use
    }
  }

  // ---- 5. The index

  const copyFile = path.join(path.dirname(storageDir), '.verdaccio-db.backup.json');
  let copied = 0;
  async function copyIndex() {
    const { mtimeMs } = await fs.stat(indexFile);
    if (mtimeMs === copied) return;
    const text = await fs.readFile(indexFile, 'utf8');
    const index = JSON.parse(text);
    if (!Array.isArray(index.list) || index.secret?.length !== 32) return;
    await fs.writeFile(`${copyFile}.tmp`, text, { mode: 0o600 });
    await fs.rename(`${copyFile}.tmp`, copyFile);
    copied = mtimeMs;
  }

  return { register_middlewares };
};
