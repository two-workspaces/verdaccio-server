// Checks the variables, writes the accounts and Verdaccio's config from them, then runs Verdaccio
// in this same process. When a variable is wrong, the domain shows what to fix instead.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';

const env = process.env;
const APP = env.VERDACCIO_HOME || '/usr/local/lib/node_modules/verdaccio';
const STORAGE = env.STORAGE_DIR || '/verdaccio/storage';
const CONFIG = env.CONFIG_FILE || '/verdaccio/conf/config.yaml';
const PLUGINS = path.join(import.meta.dirname, 'plugins');
const DATA = path.join(STORAGE, 'data');
const HTPASSWD = path.join(STORAGE, 'htpasswd');
const MANAGED = path.join(STORAGE, '.railway-users.json');
const DB = path.join(DATA, '.verdaccio-db.json');
const DB_BACKUP = path.join(STORAGE, '.verdaccio-db.backup.json');
const MIN_PASSWORD = 12;

const app = createRequire(path.join(APP, 'package.json'));
const fromConfig = createRequire(app.resolve('@verdaccio/config'));
const yaml = fromConfig('js-yaml');
const bcrypt = createRequire(app.resolve('verdaccio-htpasswd'))('bcryptjs');

const log = (message) => console.log(`railway: ${message}`);
const problems = [];
const value = (name) => (env[name] ?? '').trim();

function flag(name) {
  const v = value(name).toLowerCase();
  if (['', 'false', 'no', 'off', '0'].includes(v)) return false;
  if (['true', 'yes', 'on', '1'].includes(v)) return true;
  problems.push(`${name} has to be true or false.`);
  return false;
}
const list = (name) => value(name).split(/[\s,]+/).filter(Boolean);

function writeAtomic(file, text) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// ---- Accounts ------------------------------------------------------------------------------

function account(name, password, where) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name))
    problems.push(`${where}: a user name may only have letters, digits, dots, dashes and underscores.`);
  else if (password.length < MIN_PASSWORD)
    problems.push(`${where}: the password needs at least ${MIN_PASSWORD} characters.`);
  else if (Buffer.byteLength(password) > 72)
    problems.push(`${where}: the password can have 72 characters at most.`);
  else return [name, password];
}

function accounts() {
  const all = new Map();
  const admin = account(value('ADMIN_USER'), value('ADMIN_PASSWORD'), 'ADMIN_USER and ADMIN_PASSWORD');
  if (admin) all.set(...admin);
  list('EXTRA_USERS').forEach((entry, i) => {
    const colon = entry.indexOf(':');
    const where = `EXTRA_USERS, entry ${i + 1}`; // never the entry itself: it holds a password
    if (colon < 1) return problems.push(`${where}: write each account as name:password, separated by commas.`);
    const extra = account(entry.slice(0, colon), entry.slice(colon + 1), where);
    if (!extra) return;
    if (all.has(extra[0])) return problems.push(`${where}: this user name is already in use.`);
    all.set(...extra);
  });
  return all;
}

const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean) : []);

// The variables decide about the accounts they name: created, given the password that is set now,
// and removed once they're gone from the variables. People who registered themselves are left alone.
async function writeAccounts(wanted) {
  let managed = [];
  try {
    managed = JSON.parse(fs.readFileSync(MANAGED, 'utf8'));
  } catch {}
  const before = lines(HTPASSWD);
  const hashes = new Map(before.map((line) => [line.split(':', 1)[0], line]));
  for (const name of managed) if (!wanted.has(name)) hashes.delete(name);
  for (const [name, password] of wanted) {
    const hash = hashes.get(name)?.split(':')[1];
    if (hash && (await bcrypt.compare(password, hash))) continue;
    hashes.set(name, `${name}:${await bcrypt.hash(password, 10)}:railway ${new Date().toJSON()}`);
    log(`account ${name}: password set from the variables`);
  }
  // The names go first: an account that is written but not listed here could never be removed.
  writeAtomic(MANAGED, JSON.stringify([...new Set([...managed, ...wanted.keys()])]));
  const after = [...hashes.values()];
  if (after.join('\n') !== before.join('\n')) writeAtomic(HTPASSWD, after.join('\n') + '\n');
  writeAtomic(MANAGED, JSON.stringify([...wanted.keys()]));
  return hashes;
}

// ---- Config --------------------------------------------------------------------------------

function size(name, fallback) {
  const v = value(name).toLowerCase();
  if (!v) return fallback;
  const m = /^(\d+)\s*(mb?)?$/.exec(v);
  if (m && +m[1] >= 1 && +m[1] <= 1000) return +m[1];
  problems.push(`${name} is a number of megabytes from 1 to 1000, for example 100mb.`);
  return fallback;
}

const HELP = `## Sign in to see the packages

This registry only shows its packages to people with an account. Use **Login** above, or sign in with npm:

\`npm login --registry {{registryUrl}}\`

Signed in and still nothing here? Then nothing has been published yet. In your package's folder, run:

\`npm publish --registry {{registryUrl}}\`
`;

function buildConfig() {
  const read = flag('ANONYMOUS_READ') ? '$all' : '$authenticated';
  const publishers = list('PUBLISHERS').join(' ') || '$authenticated';
  const rules = { access: read, publish: publishers, unpublish: publishers };
  const packages = {};
  for (const scope of list('PRIVATE_SCOPES')) {
    const name = scope.replace(/\/\*?$/, '').replace(/^(?!@)/, '@').toLowerCase();
    if (/^@[a-z0-9][a-z0-9._-]*$/.test(name)) packages[`${name}/*`] = { ...rules };
    else problems.push('PRIVATE_SCOPES holds npm scopes separated by commas, for example @acme,@acme-tools.');
  }
  packages['@*/*'] = { ...rules, proxy: 'npmjs' };
  packages['**'] = { ...rules, proxy: 'npmjs' };

  const levels = ['fatal', 'error', 'warn', 'info', 'http', 'debug', 'trace'];
  const level = value('LOG_LEVEL').toLowerCase() || 'warn';
  if (!levels.includes(level)) problems.push(`LOG_LEVEL is one of ${levels.join(', ')}.`);

  const url = value('VERDACCIO_PUBLIC_URL');
  if (url && !/^https?:\/\/[^\s/]+(\/\S*)?$/.test(url))
    problems.push('VERDACCIO_PUBLIC_URL is a full address, for example https://npm.example.com. Leave it empty to use whatever domain a request came in on.');

  // A publish is one JSON body with the tarball in it, and it is in memory several times over
  // while Verdaccio handles it, so the largest one follows from the memory of the service.
  const body = size('MAX_BODY_SIZE', Math.max(20, Math.min(100, Math.floor(+env.MEMORY_MB / 10) || 100)));

  const base = {
    storage: DATA,
    plugins: PLUGINS,
    web: {
      title: 'Verdaccio',
      // A visitor who isn't signed in sees an empty list, and upstream's text for that says
      // nothing is published yet and to run npm adduser.
      ...(read === '$all' ? {} : { help: HELP }),
    },
    auth: {
      htpasswd: {
        file: HTPASSWD,
        max_users: flag('ALLOW_REGISTRATION') ? 1000 : -1,
        // Every npm request carries the password inside its token. Without this, each one costs a
        // bcrypt check. The cache key includes the stored hash, so a new password counts at once.
        verify_cache_ms: 300000,
      },
    },
    uplinks: { npmjs: { url: 'https://registry.npmjs.org/' } },
    packages,
    server: {
      keepAliveTimeout: 60,
      trustProxy: 2, // Railway sends "visitor, edge server"; the sign-in limit below is per visitor
      passwordValidationRegex: `.{${MIN_PASSWORD}}`, // for people who register themselves
    },
    userRateLimit: { windowMs: 15 * 60 * 1000, max: 100 }, // sign-ins and searches per address
    max_body_size: `${body}mb`,
    // "railway" comes first: it guards the audit endpoint, which passes requests on to npmjs.
    middlewares: { railway: { enabled: true }, audit: { enabled: true } },
    log: { type: 'stdout', format: 'pretty', colors: false, level },
  };
  return merge(base, extraConfig());
}

function extraConfig() {
  const text = value('EXTRA_CONFIG');
  if (!text) return {};
  try {
    const extra = yaml.load(text);
    if (extra && typeof extra === 'object' && !Array.isArray(extra)) return extra;
    problems.push('EXTRA_CONFIG has to be YAML in the form of Verdaccio’s config.yaml, starting with a section such as uplinks:.');
  } catch (e) {
    problems.push(`EXTRA_CONFIG is not valid YAML${e.mark ? ` (line ${e.mark.line + 1})` : ''}.`);
  }
  return {};
}

// Package rules from EXTRA_CONFIG come first, because Verdaccio goes by the first that matches.
function merge(base, extra) {
  for (const key of ['storage', 'plugins', 'listen', 'configPath', 'config_path', 'secret'])
    if (key in extra) problems.push(`EXTRA_CONFIG can't change "${key}" here.`);
  const map = (v) => v && typeof v === 'object' && !Array.isArray(v);
  const deep = (a, b) => {
    const out = { ...a };
    for (const [key, v] of Object.entries(b)) out[key] = map(v) && map(a[key]) ? deep(a[key], v) : v;
    return out;
  };
  const { packages, ...rest } = extra;
  const out = deep(base, rest);
  if (map(packages)) {
    const ours = Object.entries(base.packages).filter(([name]) => !(name in packages));
    out.packages = { ...packages, ...Object.fromEntries(ours) };
  }
  return out;
}

// ---- The token secret ----------------------------------------------------------------------

// Verdaccio writes its index (the private packages and the secret behind every token) in place,
// so a full volume or a kill at the wrong moment can leave it empty. The plugin keeps a copy.
function checkIndex() {
  const valid = (file) => {
    try {
      const db = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(db.list) && db.secret?.length === 32;
    } catch {
      return false;
    }
  };
  if (valid(DB)) return;
  if (valid(DB_BACKUP)) {
    const db = JSON.parse(fs.readFileSync(DB_BACKUP, 'utf8'));
    // One name without its files would break the package list on the web page.
    db.list = db.list.filter((name) => fs.existsSync(path.join(DATA, name, 'package.json')));
    writeAtomic(DB, JSON.stringify(db));
    log('the package index was missing or damaged; restored it from its copy');
  } else if (fs.existsSync(DB) && fs.statSync(DB).size > 0) {
    let db = {};
    try {
      db = JSON.parse(fs.readFileSync(DB, 'utf8'));
    } catch {}
    if (db.secret !== '') // an empty secret is a first boot that was cut short: Verdaccio makes a new one
      problems.push('Verdaccio’s package index on the volume (data/.verdaccio-db.json) is damaged. Restore the volume from a Railway backup.');
  } else if (fs.existsSync(DB)) fs.rmSync(DB);
}

// ---- Notice page ---------------------------------------------------------------------------

const port = /^\d+$/.test(value('PORT')) ? value('PORT') : '4873';

function notice(items) {
  for (const p of items) log(`not starting: ${p}`);
  const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
  const page = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Verdaccio needs a change</title><style>body{font:16px/1.6 system-ui,sans-serif;max-width:40rem;margin:12vh auto;padding:0 1.5rem;color:#24292f}
h1{font-size:1.5rem}li{margin:.6rem 0}@media(prefers-color-scheme:dark){body{background:#16181d;color:#e6e6e6}}</style>
<h1>Verdaccio isn’t running yet</h1><p>Change this in the service’s <b>Variables</b> tab on Railway, then deploy:</p>
<ul>${items.map((p) => `<li>${esc(p)}</li>`).join('')}</ul><p>Your packages are untouched.</p></html>`;
  const server = http.createServer((req, res) => {
    const ping = req.url.split('?')[0] === '/-/ping';
    res.writeHead(ping ? 200 : 503, { 'content-type': ping ? 'application/json' : 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(ping ? '{}' : page);
  });
  server.listen(+port, '::');
  process.once('SIGTERM', () => process.exit(0));
}

// ---- Start ---------------------------------------------------------------------------------

const wanted = accounts();
const config = buildConfig();
checkIndex();
if (!problems.length) {
  try {
    const { Config } = app('@verdaccio/config');
    new Config({ ...structuredClone(config), configPath: CONFIG });
  } catch (e) {
    problems.push(`Verdaccio doesn’t accept EXTRA_CONFIG: ${e.message}`);
  }
}
if (problems.length) notice(problems);
else {
  const known = await writeAccounts(wanted);
  for (const name of list('PUBLISHERS'))
    if (!name.startsWith('$') && !known.has(name)) log(`PUBLISHERS names ${name}, but there is no such account yet`);
  fs.writeFileSync(CONFIG, JSON.stringify(config, null, 2), { mode: 0o600 }); // JSON is YAML too
  log(`publishes up to ${config.max_body_size}; reading needs an account: ${config.packages['**'].access !== '$all'}; registration open: ${config.auth.htpasswd?.max_users !== -1}`);
  // Nothing below should see these: Verdaccio reads the config and the htpasswd file.
  for (const name of ['ADMIN_PASSWORD', 'EXTRA_USERS', 'EXTRA_CONFIG']) delete env[name];
  if (!value('VERDACCIO_PUBLIC_URL')) delete env.VERDACCIO_PUBLIC_URL;
  process.argv = [process.argv[0], 'verdaccio', '--config', CONFIG, '--listen', `http://[::]:${port}`];
  app('./bin/verdaccio');
}
