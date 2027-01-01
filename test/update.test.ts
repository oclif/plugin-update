import {Config, type Interfaces, ux} from '@oclif/core'
import {expect} from 'chai'
import {got} from 'got'
import nock from 'nock'
import {existsSync} from 'node:fs'
import {mkdir, rm, stat, symlink, utimes, writeFile} from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'
import sinon from 'sinon'
import stripAnsi from 'strip-ansi'

import {Extractor} from '../src/tar.js'
import {Updater} from '../src/update.js'
import {isMatchingVersionDir} from '../src/util.js'

type OutputCollectors = {
  stderr: string[]
  stdout: string[]
}
async function loadConfig(options: {root: string}): Promise<Config> {
  return Config.load(options.root)
}

const setupClientRoot = async (ctx: {config: Interfaces.Config}, createVersion?: string): Promise<string> => {
  const clientRoot = ctx.config.scopedEnvVar('OCLIF_CLIENT_HOME') || path.join(ctx.config.dataDir, 'client')
  // Ensure installed version structure is present
  await mkdir(clientRoot, {recursive: true})
  if (createVersion) {
    await mkdir(path.join(clientRoot, 'bin'), {recursive: true})
    if (!existsSync(path.join(clientRoot, '2.0.0'))) {
      await symlink(path.join(clientRoot, '2.0.0'), path.join(clientRoot, 'current'))
    }

    await writeFile(path.join(clientRoot, 'bin', ctx.config.bin), '../2.0.0/bin', 'utf8')
  }

  return clientRoot
}

function initUpdater(config: Config): Updater {
  const updater = new Updater(config)
  expect(updater).to.be.ok
  return updater
}

const setOldMtime = async (filePath: string): Promise<void> => {
  const oldDate = new Date()
  oldDate.setDate(oldDate.getDate() - 43)
  await utimes(filePath, oldDate, oldDate)
}

const setupTidyClientRoot = async (config: Interfaces.Config): Promise<string> => {
  const root = config.scopedEnvVar('OCLIF_CLIENT_HOME') || path.join(config.dataDir, 'client')
  await mkdir(root, {recursive: true})

  // Create current version directory (matches config.version = '2.0.0')
  const versionDir = path.join(root, '2.0.0')
  await mkdir(path.join(versionDir, 'bin'), {recursive: true})
  await writeFile(path.join(versionDir, 'bin', config.bin), 'binary', 'utf8')

  // Create bin/ directory with launcher script
  await mkdir(path.join(root, 'bin'), {recursive: true})
  await writeFile(path.join(root, 'bin', config.bin), '../2.0.0/bin', 'utf8')

  // Create current symlink
  if (!existsSync(path.join(root, 'current'))) {
    await symlink(path.join(root, '2.0.0'), path.join(root, 'current'))
  }

  return root
}

// Mirrors a real install where the active directory is named "<version>-<sha>"
// (e.g. "2.0.0-a2559bd") while config.version remains plain semver ("2.0.0").
const setupShaSuffixedTidyClientRoot = async (config: Interfaces.Config, activeDirName: string): Promise<string> => {
  const root = config.scopedEnvVar('OCLIF_CLIENT_HOME') || path.join(config.dataDir, 'client')
  await mkdir(root, {recursive: true})

  // Active version directory, named "<version>-<sha>"
  const versionDir = path.join(root, activeDirName)
  await mkdir(path.join(versionDir, 'bin'), {recursive: true})
  await writeFile(path.join(versionDir, 'bin', config.bin), 'binary', 'utf8')

  // bin/ directory with launcher script pointing at the sha-suffixed dir
  await mkdir(path.join(root, 'bin'), {recursive: true})
  await writeFile(path.join(root, 'bin', config.bin), `../${activeDirName}/bin`, 'utf8')

  // current symlink -> sha-suffixed dir
  if (!existsSync(path.join(root, 'current'))) {
    await symlink(path.join(root, activeDirName), path.join(root, 'current'))
  }

  return root
}

describe('update plugin', () => {
  let config: Config
  let updater: Updater
  let collector: OutputCollectors
  let clientRoot: string

  beforeEach(async () => {
    config = await loadConfig({root: path.join(process.cwd(), 'examples', 's3-update-example-cli')})
    config.binPath = config.binPath || config.bin
    collector = {stderr: [], stdout: []}
    sinon.stub(ux, 'stdout').callsFake((lines) => {
      const arr = Array.isArray(lines) ? lines : [lines ?? '']
      collector.stdout.push(...arr)
    })
    sinon.stub(ux, 'warn').callsFake((line) => collector.stderr.push(line ? `${line}` : ''))
    sinon.stub(ux.action, 'start').callsFake((line) => collector.stdout.push(line || ''))
    sinon.stub(ux.action, 'stop').callsFake((line) => collector.stdout.push(line || ''))
    // @ts-expect-error because private method
    sinon.stub(Updater.prototype, 'refreshConfig').resolves()
  })

  afterEach(async () => {
    nock.cleanAll()
    if (existsSync(clientRoot)) {
      await rm(clientRoot, {force: true, recursive: true})
    }

    sinon.restore()
  })

  it('should not update - already on same version', async () => {
    clientRoot = await setupClientRoot({config}, '2.0.0')
    const platformRegex = new RegExp(String.raw`tarballs\/example-cli\/${config.platform}-${config.arch}`)
    const manifestRegex = new RegExp(
      String.raw`channels\/stable\/example-cli-${config.platform}-${config.arch}-buildmanifest`,
    )
    nock(/oclif-staging.s3.amazonaws.com/)
      .get(platformRegex)
      .reply(200, {version: '2.0.0'})
      .get(manifestRegex)
      .reply(200, {version: '2.0.0'})

    updater = initUpdater(config)
    await updater.runUpdate({autoUpdate: false})
    const stdout = collector.stdout.join(' ')
    expect(stdout).to.include('already on version 2.0.0')
  })

  it('should update to channel', async () => {
    clientRoot = await setupClientRoot({config})
    const platformRegex = new RegExp(String.raw`tarballs\/example-cli\/${config.platform}-${config.arch}`)
    const manifestRegex = new RegExp(
      String.raw`channels\/stable\/example-cli-${config.platform}-${config.arch}-buildmanifest`,
    )
    const tarballRegex = new RegExp(
      String.raw`tarballs\/example-cli\/example-cli-v2.0.1\/example-cli-v2.0.1-${config.platform}-${config.arch}gz`,
    )
    const newVersionPath = path.join(clientRoot, '2.0.1')
    await mkdir(path.join(`${newVersionPath}.partial.11111`, 'bin'), {recursive: true})
    await writeFile(path.join(`${newVersionPath}.partial.11111`, 'bin', 'example-cli'), '../2.0.1/bin', 'utf8')

    sinon.stub(Extractor, 'extract').resolves()

    const gzContents = zlib.gzipSync(' ')

    nock(/oclif-staging.s3.amazonaws.com/)
      .get(platformRegex)
      .reply(200, {version: '2.0.1'})
      .get(manifestRegex)
      .reply(200, {version: '2.0.1'})
      .get(tarballRegex)
      .reply(200, gzContents, {
        'Content-Encoding': 'gzip',
        'content-length': String(gzContents.length),
        'X-Transfer-Length': String(gzContents.length),
      })

    updater = initUpdater(config)
    await updater.runUpdate({autoUpdate: false})
    const stdout = stripAnsi(collector.stdout.join(' '))
    expect(stdout).to.matches(/Updating CLI from 2.0.0 to 2.0.1/)
  })

  it('should update to version', async () => {
    const hash = 'f289627'
    clientRoot = await setupClientRoot({config})
    const platformRegex = new RegExp(String.raw`tarballs\/example-cli\/${config.platform}-${config.arch}`)
    const manifestRegex = new RegExp(
      String.raw`channels\/stable\/example-cli-${config.platform}-${config.arch}-buildmanifest`,
    )
    const versionManifestRegex = new RegExp(
      `example-cli-v2.0.1-${hash}-${config.platform}-${config.arch}-buildmanifest`,
    )
    const tarballRegex = new RegExp(
      String.raw`tarballs\/example-cli\/example-cli-v2.0.1\/example-cli-v2.0.1-${config.platform}-${config.arch}gz`,
    )
    const indexRegex = new RegExp(`example-cli-${config.platform}-${config.arch}-tar-gz.json`)

    sinon.stub(Extractor, 'extract').resolves()

    const gzContents = zlib.gzipSync(' ')

    nock(/oclif-staging.s3.amazonaws.com/)
      .get(platformRegex)
      .reply(200, {version: '2.0.1'})
      .get(manifestRegex)
      .reply(200, {version: '2.0.1'})
      .get(versionManifestRegex)
      .reply(200, {version: '2.0.1'})
      .get(tarballRegex)
      .reply(200, gzContents, {
        'Content-Encoding': 'gzip',
        'content-length': String(gzContents.length),
        'X-Transfer-Length': String(gzContents.length),
      })
      .get(indexRegex)
      .reply(200, {
        '2.0.1': `versions/example-cli/2.0.1/${hash}/example-cli-v2.0.1-${config.platform}-${config.arch}.gz`,
      })

    updater = initUpdater(config)
    await updater.runUpdate({autoUpdate: false, version: '2.0.1'})
    const stdout = stripAnsi(collector.stdout.join(' '))
    expect(stdout).to.matches(/Updating CLI from 2.0.0 to 2.0.1/)
  })

  it('will get the correct channel and use default registry', async () => {
    const request = sinon.spy(got, 'get')
    const hash = 'f289627'
    config.pjson.name = '@oclif/plugin-update'
    clientRoot = await setupClientRoot({config})
    const platformRegex = new RegExp(String.raw`tarballs\/example-cli\/${config.platform}-${config.arch}`)
    const manifestRegex = new RegExp(
      String.raw`channels\/stable\/example-cli-${config.platform}-${config.arch}-buildmanifest`,
    )
    const versionManifestRegex = new RegExp(
      `example-cli-v2.0.1-${hash}-${config.platform}-${config.arch}-buildmanifest`,
    )
    const tarballRegex = new RegExp(
      String.raw`tarballs\/example-cli\/example-cli-v2.0.1\/example-cli-v2.0.1-${config.platform}-${config.arch}gz`,
    )
    const indexRegex = new RegExp(`example-cli-${config.platform}-${config.arch}-tar-gz.json`)

    sinon.stub(Extractor, 'extract').resolves()

    const gzContents = zlib.gzipSync(' ')

    nock(/oclif-staging.s3.amazonaws.com/)
      .get(platformRegex)
      .reply(200, {version: '2.0.1'})
      .get(manifestRegex)
      .reply(200, {version: '2.0.1'})
      .get(versionManifestRegex)
      .reply(200, {version: '2.0.1'})
      .get(tarballRegex)
      .reply(200, gzContents, {
        'Content-Encoding': 'gzip',
        'content-length': String(gzContents.length),
        'X-Transfer-Length': String(gzContents.length),
      })
      .get(indexRegex)
      .reply(200, {
        '2.0.1': `versions/example-cli/2.0.1/${hash}/example-cli-v2.0.1-${config.platform}-${config.arch}.gz`,
      })

    updater = initUpdater(config)
    await updater.runUpdate({autoUpdate: false, version: '2.0.1'})
    expect(request.callCount).to.equal(3)
    expect(request.firstCall.args[0]).to.include('https://registry.npmjs.org/@oclif/plugin-update')
  })

  it('will get the correct channel and use a custom registry', async () => {
    const request = sinon.spy(got, 'get')
    const hash = 'f289627'
    config.pjson.name = '@oclif/plugin-update'
    config.npmRegistry = 'https://myCustomRegistry.com'
    clientRoot = await setupClientRoot({config})
    const platformRegex = new RegExp(String.raw`tarballs\/example-cli\/${config.platform}-${config.arch}`)
    const manifestRegex = new RegExp(
      String.raw`channels\/stable\/example-cli-${config.platform}-${config.arch}-buildmanifest`,
    )
    const versionManifestRegex = new RegExp(
      `example-cli-v2.0.1-${hash}-${config.platform}-${config.arch}-buildmanifest`,
    )
    const tarballRegex = new RegExp(
      String.raw`tarballs\/example-cli\/example-cli-v2.0.1\/example-cli-v2.0.1-${config.platform}-${config.arch}gz`,
    )
    const indexRegex = new RegExp(`example-cli-${config.platform}-${config.arch}-tar-gz.json`)

    sinon.stub(Extractor, 'extract').resolves()

    const gzContents = zlib.gzipSync(' ')

    nock(/oclif-staging.s3.amazonaws.com/)
      .get(platformRegex)
      .reply(200, {version: '2.0.1'})
      .get(manifestRegex)
      .reply(200, {version: '2.0.1'})
      .get(versionManifestRegex)
      .reply(200, {version: '2.0.1'})
      .get(tarballRegex)
      .reply(200, gzContents, {
        'Content-Encoding': 'gzip',
        'content-length': String(gzContents.length),
        'X-Transfer-Length': String(gzContents.length),
      })
      .get(indexRegex)
      .reply(200, {
        '2.0.1': `versions/example-cli/2.0.1/${hash}/example-cli-v2.0.1-${config.platform}-${config.arch}.gz`,
      })

    updater = initUpdater(config)
    await updater.runUpdate({autoUpdate: false, version: '2.0.1'})
    expect(request.callCount).to.equal(3)
    expect(request.firstCall.args[0]).to.include('https://myCustomRegistry.com/@oclif/plugin-update')
  })

  it('should not update - not updatable', async () => {
    clientRoot = await setupClientRoot({config})
    // unset binPath
    config.binPath = undefined
    nock(/oclif-staging.s3.amazonaws.com/)
      .get(/tarballs\/example-cli\/.+?/)
      .reply(200, {version: '2.0.0'})
      .get(/channels\/stable\/example-cli-.+?-buildmanifest/)
      .reply(200, {version: '2.0.0'})

    updater = initUpdater(config)
    await updater.runUpdate({autoUpdate: false})
    const stdout = collector.stdout.join(' ')
    expect(stdout).to.include('not updatable')
  })

  it('should update from local file', async () => {
    clientRoot = await setupClientRoot({config})
    const platformRegex = new RegExp(String.raw`tarballs\/example-cli\/${config.platform}-${config.arch}`)
    const manifestRegex = new RegExp(
      String.raw`channels\/stable\/example-cli-${config.platform}-${config.arch}-buildmanifest`,
    )
    const tarballRegex = new RegExp(
      String.raw`tarballs\/example-cli\/example-cli-v2.0.0\/example-cli-v2.0.1-${config.platform}-${config.arch}gz`,
    )
    const newVersionPath = path.join(clientRoot, '2.0.1')
    await mkdir(path.join(newVersionPath, 'bin'), {recursive: true})
    await mkdir(path.join(`${newVersionPath}.partial.11111`, 'bin'), {recursive: true})
    await writeFile(path.join(`${newVersionPath}.partial.11111`, 'bin', 'example-cli'), '../2.0.1/bin', 'utf8')
    await writeFile(path.join(newVersionPath, 'bin', 'example-cli'), '../2.0.1/bin', 'utf8')
    sinon.stub(Extractor, 'extract').resolves()

    const gzContents = zlib.gzipSync(' ')

    nock(/oclif-staging.s3.amazonaws.com/)
      .get(platformRegex)
      .reply(200, {version: '2.0.1'})
      .get(manifestRegex)
      .reply(200, {version: '2.0.1'})
      .get(tarballRegex)
      .reply(200, gzContents, {
        'Content-Encoding': 'gzip',
        'content-length': String(gzContents.length),
        'X-Transfer-Length': String(gzContents.length),
      })

    updater = initUpdater(config)
    await updater.runUpdate({autoUpdate: false, version: '2.0.1'})
    const stdout = stripAnsi(collector.stdout.join(' '))
    expect(stdout).to.matches(/Updating to a specific version will not update the channel/)
  })

  describe('tidy', () => {
    it('should preserve bin, current, and active version directories during tidy', async () => {
      clientRoot = await setupTidyClientRoot(config)

      // Create old version directory that should be cleaned up
      const oldVersionDir = path.join(clientRoot, '1.0.0-abc1234')
      await mkdir(path.join(oldVersionDir, 'bin'), {recursive: true})
      await writeFile(path.join(oldVersionDir, 'bin', 'example-cli'), 'old version', 'utf8')

      // Backdate the old version directory to be older than 42 days
      await setOldMtime(oldVersionDir)

      // Also backdate bin/ and current to verify they are preserved even when old
      await setOldMtime(path.join(clientRoot, 'bin'))
      await setOldMtime(path.join(clientRoot, 'current'))

      // Backdate the active version directory too - it should still be preserved
      await setOldMtime(path.join(clientRoot, '2.0.0'))

      // Trigger tidy via runUpdate (already on same version, but tidy still runs)
      const manifestRegex = new RegExp(
        String.raw`channels\/stable\/example-cli-${config.platform}-${config.arch}-buildmanifest`,
      )
      nock(/oclif-staging.s3.amazonaws.com/)
        .get(manifestRegex)
        .reply(200, {version: '2.0.0'})

      updater = initUpdater(config)
      await updater.runUpdate({autoUpdate: false})

      // Verify bin/ and current survived even though they are old
      expect(existsSync(path.join(clientRoot, 'bin'))).to.be.true
      expect(existsSync(path.join(clientRoot, 'current'))).to.be.true

      // Verify active version directory survived even though it is old
      expect(existsSync(path.join(clientRoot, '2.0.0'))).to.be.true

      // Verify old version was cleaned up
      expect(existsSync(oldVersionDir)).to.be.false
    })

    it('should not delete entries newer than 42 days', async () => {
      clientRoot = await setupTidyClientRoot(config)

      // Create a recent version directory (should survive)
      const recentVersionDir = path.join(clientRoot, '1.9.0-def5678')
      await mkdir(path.join(recentVersionDir, 'bin'), {recursive: true})
      await writeFile(path.join(recentVersionDir, 'bin', 'example-cli'), 'recent version', 'utf8')

      const manifestRegex = new RegExp(
        String.raw`channels\/stable\/example-cli-${config.platform}-${config.arch}-buildmanifest`,
      )
      nock(/oclif-staging.s3.amazonaws.com/)
        .get(manifestRegex)
        .reply(200, {version: '2.0.0'})

      updater = initUpdater(config)
      await updater.runUpdate({autoUpdate: false})

      // Recent version should survive
      expect(existsSync(recentVersionDir)).to.be.true
    })

    // Regression test for #1361: installs are named "<version>-<sha>" but
    // config.version is plain semver, so the exact-match guard never matched the
    // active dir. Once it aged past 42 days, tidy() deleted the running CLI,
    // leaving `current` dangling. The active dir must be preserved by name even
    // when it is sha-suffixed and old.
    it('should preserve a sha-suffixed active version directory even when old', async () => {
      const activeDirName = '2.0.0-a2559bd'
      clientRoot = await setupShaSuffixedTidyClientRoot(config, activeDirName)

      // Create an old, non-active version that should be cleaned up
      const oldVersionDir = path.join(clientRoot, '1.0.0-abc1234')
      await mkdir(path.join(oldVersionDir, 'bin'), {recursive: true})
      await writeFile(path.join(oldVersionDir, 'bin', 'example-cli'), 'old version', 'utf8')
      await setOldMtime(oldVersionDir)

      // Backdate bin/, current, and the active dir past the 42-day threshold to
      // exercise the exact scenario from the report: staying on latest 42+ days.
      await setOldMtime(path.join(clientRoot, 'bin'))
      await setOldMtime(path.join(clientRoot, 'current'))
      await setOldMtime(path.join(clientRoot, activeDirName))

      // Manifest carries a sha so `updated` becomes "2.0.0-a2559bd", matching
      // the current install and short-circuiting before any download, while
      // touch() and tidy() still run.
      const manifestRegex = new RegExp(
        String.raw`channels\/stable\/example-cli-${config.platform}-${config.arch}-buildmanifest`,
      )
      nock(/oclif-staging.s3.amazonaws.com/)
        .get(manifestRegex)
        .reply(200, {sha: 'a2559bd', version: '2.0.0'})

      updater = initUpdater(config)
      await updater.runUpdate({autoUpdate: false})

      // Active sha-suffixed dir must survive, along with bin/ and current.
      expect(existsSync(path.join(clientRoot, activeDirName))).to.be.true
      expect(existsSync(path.join(clientRoot, 'bin'))).to.be.true
      expect(existsSync(path.join(clientRoot, 'current'))).to.be.true

      // The `current` symlink must still resolve to the active dir (not dangling).
      expect(existsSync(path.join(clientRoot, 'current', 'bin', config.bin))).to.be.true

      // Genuinely old, non-active version is still cleaned up.
      expect(existsSync(oldVersionDir)).to.be.false
    })

    // touch() must refresh the sha-suffixed active dir's mtime so it is never
    // considered "old" in the first place. Previously it joined the bare
    // config.version ("2.0.0"), which does not exist on disk, making it a no-op.
    it('touch() refreshes the sha-suffixed active version directory mtime', async () => {
      const activeDirName = '2.0.0-a2559bd'
      clientRoot = await setupShaSuffixedTidyClientRoot(config, activeDirName)

      const activeDir = path.join(clientRoot, activeDirName)

      // Backdate the active dir well past the threshold.
      await setOldMtime(activeDir)
      const beforeMtime = (await stat(activeDir)).mtime.getTime()

      const manifestRegex = new RegExp(
        String.raw`channels\/stable\/example-cli-${config.platform}-${config.arch}-buildmanifest`,
      )
      nock(/oclif-staging.s3.amazonaws.com/)
        .get(manifestRegex)
        .reply(200, {sha: 'a2559bd', version: '2.0.0'})

      updater = initUpdater(config)
      await updater.runUpdate({autoUpdate: false})

      // mtime should have been bumped to ~now, proving touch() found the dir.
      const afterMtime = (await stat(activeDir)).mtime.getTime()
      expect(afterMtime).to.be.greaterThan(beforeMtime)
      expect(Date.now() - afterMtime).to.be.lessThan(60_000)
    })
  })

  it('should update from 1.2.10-gitsha to 1.2.1 instead of treating 1.2.10 as already on version', async () => {
    const hash = 'f289627'
    config.version = '1.2.10'
    clientRoot = await setupShaSuffixedTidyClientRoot(config, '1.2.10-a2559bd')

    const platformRegex = new RegExp(`tarballs/example-cli/${config.platform}-${config.arch}`, 'v')
    const manifestRegex = new RegExp(`channels/stable/example-cli-${config.platform}-${config.arch}-buildmanifest`, 'v')
    const versionManifestRegex = new RegExp(
      String.raw`example-cli-v1\.2\.1-${hash}-${config.platform}-${config.arch}-buildmanifest`,
      'v',
    )
    const tarballRegex = new RegExp(
      `tarballs/example-cli/example-cli-v1.2.1/example-cli-v1.2.1-${config.platform}-${config.arch}gz`,
      'v',
    )
    const indexRegex = new RegExp(String.raw`example-cli-${config.platform}-${config.arch}-tar-gz\.json`, 'v')

    sinon.stub(Extractor, 'extract').resolves()

    const gzContents = zlib.gzipSync(' ')

    nock('https://oclif-staging.s3.amazonaws.com')
      .get(platformRegex)
      .reply(200, {version: '1.2.1'})
      .get(manifestRegex)
      .reply(200, {version: '1.2.1'})
      .get(versionManifestRegex)
      .reply(200, {version: '1.2.1'})
      .get(tarballRegex)
      .reply(200, gzContents, {
        'Content-Encoding': 'gzip',
        'content-length': String(gzContents.length),
        'X-Transfer-Length': String(gzContents.length),
      })
      .get(indexRegex)
      .reply(200, {
        '1.2.1': `versions/example-cli/1.2.1/${hash}/example-cli-v1.2.1-${config.platform}-${config.arch}.gz`,
      })

    updater = initUpdater(config)
    await updater.runUpdate({autoUpdate: false, version: '1.2.1'})
    const stdout = stripAnsi(collector.stdout.join(' '))
    const stderr = stripAnsi(collector.stderr.join(' '))
    expect(stderr).to.not.include('already on version')
    expect(stdout).to.include('Updating CLI from 1.2.10-a2559bd to 1.2.1')
  })

  it('isMatchingVersionDir matches exact and sha-suffixed versions without prefix collisions', () => {
    expect(isMatchingVersionDir('1.2.1', '1.2.1')).to.be.true
    expect(isMatchingVersionDir('1.2.1-a2559bd', '1.2.1')).to.be.true
    expect(isMatchingVersionDir('1.2.10', '1.2.1')).to.be.false
    expect(isMatchingVersionDir('1.2.10-a2559bd', '1.2.1')).to.be.false
    expect(isMatchingVersionDir('1.2.1-beta.1', '1.2.1')).to.be.false
    expect(isMatchingVersionDir('1.2.1-beta.1-a2559bd', '1.2.1')).to.be.false
    expect(isMatchingVersionDir('1.2.1-beta.1-a2559bd', '1.2.1-beta.1')).to.be.true
    expect(isMatchingVersionDir('1.2.1-beta.10-a2559bd', '1.2.1-beta.1')).to.be.false
  })
})
