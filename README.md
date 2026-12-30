# Deploy and Host Verdaccio on Railway

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/verdaccio-server?referralCode=sLjDXb&utm_medium=integration&utm_source=button&utm_campaign=verdaccio-server)

[Verdaccio](https://github.com/verdaccio/verdaccio) is an open-source npm registry you run yourself: publish private packages to it with the npm, pnpm or Yarn you already use, and it fetches everything else from npmjs and keeps a copy. This template runs the official image of the current stable line, 7.x, with one volume, and creates your account on the first boot.

## About Hosting Verdaccio

- **Closed to strangers.** Out of the box, Verdaccio lets anyone who finds the address read every package, create an account and publish. Here an account is needed to read as well as to publish, nobody can register, and the first account gets a generated password. Each of these is a variable.
- **Tokens survive a redeploy.** Packages, accounts and the secret behind every npm token are on the volume, and the secret has a second copy there.
- **The npmjs cache can't fill the volume.** At 85% full, the packages from npmjs that were unused the longest are removed. Your own packages are never touched.
- **Sized for small plans.** Large npmjs packages are handled one or a few at a time, depending on the memory of the service, so big installs take longer instead of running out of memory. 1 GB is comfortable; see Memory below for 0.5 GB.
- **A clear page instead of a crash loop.** If a variable is wrong, the domain says what to fix.

## Common Use Cases

- Private packages shared between your own projects, without a paid npm plan
- One registry for developers and CI that has your packages and the public ones
- Installs that keep working when npmjs is down, for the packages you already use
- Trying out a release before it goes to npmjs

## Dependencies for Verdaccio Hosting

- One volume, included. There is no database.
- npm, pnpm or Yarn on the machines that use it

### Deployment Dependencies

- [Verdaccio on GitHub](https://github.com/verdaccio/verdaccio)
- [Verdaccio's documentation](https://verdaccio.org/docs/what-is-verdaccio)
- [Template source on GitHub](https://github.com/two-workspaces/verdaccio-server)

### Implementation Details

**Sign in.** Use `ADMIN_USER` (`admin`) and `ADMIN_PASSWORD` from the service's **Variables** tab, on the web page or with npm:

```bash
npm login --registry https://your-domain
```

**Publish and install.** Give your packages a scope and point only that scope at Verdaccio, in the project's `.npmrc`:

```ini
@acme:registry=https://your-domain/
```

Then `npm publish` and `npm install @acme/your-package` go to Verdaccio, and everything else goes to npmjs as before. To send all installs through it, write `registry=https://your-domain/` instead. Links to packages follow the domain a request came in on, so a custom domain works as soon as you add it. Projects locked to an old domain need a new lockfile.

**Set `PRIVATE_SCOPES`** to your scopes, for example `@acme`. Without it, Verdaccio also looks for `@acme` packages on npmjs, and somebody else's package of the same name there could end up in your install.

**CI.** Make an account for it with `EXTRA_USERS`, for example `ci:A-LONG-PASSWORD`, run `npm login` with it once, and give CI the `//your-domain/:_authToken=…` line that npm wrote to your `~/.npmrc`. It has to be that token: Verdaccio refuses a name and password in `_auth`. Tokens don't expire. They stop working when the password changes or the account is removed.

**Upgrading from 7.2.0 or older.** Tokens made before the upgrade keep working, but somebody who got hold of one could [work out the account's password from it](https://github.com/verdaccio/verdaccio/security/advisories/GHSA-xr92-2vqw-7fgj). If a token may have been seen by others, in a CI log or a shared `.npmrc` for example, change that account's password in the service's variables. That stops its old tokens; then run `npm login` again and give CI the new one. Versions before 7.2.1 don't accept the new tokens.

**People.** `EXTRA_USERS` holds more accounts as `name:password`, separated by commas. Every account can publish and unpublish; `PUBLISHERS=admin,ci` limits that to the ones you name and leaves the others read-only. With `ALLOW_REGISTRATION=true`, anyone can create an account with `npm adduser`, so set `PUBLISHERS` first.

**Reading without an account.** `ANONYMOUS_READ=true` opens all packages, your private ones included. It also turns the server into an npm mirror for anyone who finds it, and you pay for that traffic.

**Storage.** Verdaccio keeps what it fetches from npmjs: installing Create React App, Next.js, Angular CLI and Storybook together left 0.6 to 1 GB. From 85% full, the cache is cleaned down to 70%, and until there is room again npmjs packages are passed on without being kept. A cleaned package is simply fetched again. If your own packages fill the volume, publishing fails, and so do installs of large npmjs packages, until you make the volume larger or unpublish old versions. What is stored stays intact, and the logs say that the volume is full. Private packages are only here: turn on [volume backups](https://docs.railway.com/volumes/backups).

**Large packages.** npm sends a package as one request that is a third larger than the tarball. The limit is a tenth of the service's memory, between 20 and 100 MB; `MAX_BODY_SIZE=200mb` changes it. Count on about four times that much memory.

**Everything else** in [Verdaccio's config file](https://verdaccio.org/docs/configuration), such as other registries behind it, goes into `EXTRA_CONFIG` as YAML. `LOG_LEVEL=http` logs every request.

**Memory.** Measured on Railway: about 0.2 GB in normal use. Three cold installs at once (2,000 packages from npmjs) took two minutes with 1 GB, and three to four minutes with 0.5 GB. At 0.5 GB, Verdaccio ran out of memory in one of three such tests; it was back within seconds and npm carried on, but an install can fail that way. Give it 1 GB if several people or CI jobs install through it.

## Why Deploy Verdaccio on Railway?

Railway gives Verdaccio an HTTPS address that npm accepts as is, a volume for your packages, and a private address, `http://verdaccio.railway.internal:4873`, for services in the same project. There is no price per user or per package: you pay for the memory, storage and traffic of one small service.

This is an independent community template, not affiliated with the Verdaccio project. Verdaccio is MIT licensed, and so is this wrapper. The Verdaccio logo is by Breno Rodrigues and the Verdaccio project, under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
