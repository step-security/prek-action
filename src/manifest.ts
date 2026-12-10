import * as fs from 'node:fs/promises'
import * as core from '@actions/core'
import * as tc from '@actions/tool-cache'
import * as semver from 'semver'
import { knownChecksumsByAsset } from './known-checksums'
import type { ManifestAsset, NormalizedVersion, Version, VersionManifest } from './types'

const prekReleasesBaseUrl = 'https://github.com/j178/prek/releases/download'
// Prefer the StepSecurity-maintained manifest; fall back to the upstream manifest if it is unavailable.
const versionManifestUrls = [
  'https://raw.githubusercontent.com/step-security/prek-action/main/version-manifest.json',
  'https://raw.githubusercontent.com/j178/prek-action/main/version-manifest.json',
]
// Cache the in-flight manifest download so version resolution and asset lookup share one request per process.
let versionManifestPromise: Promise<VersionManifest> | undefined

// Resolve a bare version, fetching the manifest only for `latest` and semver ranges.
export async function resolveVersion(versionInput: string): Promise<Version> {
  const normalizedInput = versionInput.trim() || 'latest'
  core.info(`Resolving prek version from input "${versionInput}"`)

  switch (normalizedInput) {
    case 'latest': {
      const manifest = await getVersionManifest()
      const latestRelease = manifest.find(release => !release.prerelease)
      if (!latestRelease) {
        throw new Error('The prek version manifest does not contain a stable release')
      }
      core.info(`Resolved "${normalizedInput}" to latest stable release ${latestRelease.version}`)
      return latestRelease.version
    }
    case 'latest-known': {
      const versions = Array.from(knownChecksumsByAsset.keys(), key => key.split(':')[0])
      const [version] = versions
        .filter(version => semver.prerelease(version) === null)
        .sort(semver.rcompare)
      if (!version) {
        throw new Error('No stable prek version is available in the bundled checksums')
      }
      core.info(`Resolved "latest-known" to bundled version ${version}`)
      return toVersion(version)
    }
  }

  const exactVersion = semver.valid(toVersion(normalizedInput))
  if (exactVersion) {
    const version = exactVersion as Version
    core.info(`Resolved exact version "${normalizedInput}" to ${version}`)
    return version
  }

  const range = semver.validRange(normalizedInput)
  if (!range) {
    throw new Error(`Invalid prek-version input: ${versionInput}`)
  }

  const manifest = await getVersionManifest()
  const rangeRelease = manifest.find(
    candidate => !candidate.prerelease && semver.satisfies(candidate.version, range),
  )
  if (!rangeRelease) {
    throw new Error(`No prek release satisfies version range: ${versionInput}`)
  }

  core.info(`Resolved version range "${normalizedInput}" to ${rangeRelease.version}`)
  return rangeRelease.version
}

// Internal code uses bare semver strings; GitHub-facing tags still need a leading v.
export function normalizeVersion(version: string | Version | NormalizedVersion): NormalizedVersion {
  return `v${version.replace(/^v/, '')}` as NormalizedVersion
}

export function toVersion(version: string): Version {
  return version.replace(/^v/, '') as Version
}

// Return the manifest asset metadata for a version, if that version exists in the manifest.
// If the version exists but the expected asset is missing, treat that as a manifest error.
export function getManifestAssetForVersion(
  version: Version,
  archiveName: string,
  manifest: VersionManifest,
): ManifestAsset | undefined {
  core.info(`Looking up asset ${archiveName} for ${version}`)
  const release = manifest.find(candidate => candidate.version === version)
  if (!release) {
    return undefined
  }

  const asset = release.assets.find(candidate => candidate.name === archiveName)
  if (!asset) {
    throw new Error(
      `prek asset ${archiveName} was not found for ${release.version} in the version manifest`,
    )
  }
  return asset
}

// Return the asset to download for a version. Prefer manifest metadata when available;
// if an exact version is newer than the manifest, fall back to the release URL pattern.
export async function getAssetForVersion(
  version: Version,
  archiveName: string,
): Promise<ManifestAsset> {
  let manifest: VersionManifest | undefined
  try {
    manifest = await getVersionManifest()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    core.warning(
      `Failed to download version manifest: ${message}. Falling back to the release asset URL pattern for ${version}`,
    )
    return buildReleaseAssetUrl(version, archiveName)
  }

  const asset = getManifestAssetForVersion(version, archiveName, manifest)
  if (asset) {
    if (isTrustedDownloadUrl(asset.downloadUrl)) {
      return asset
    }

    core.warning(
      `Ignoring untrusted download URL ${asset.downloadUrl} from the version manifest; using the release asset URL pattern for ${version}`,
    )
    return buildReleaseAssetUrl(version, archiveName)
  }

  core.info(
    `Version ${version} is not in the version manifest; falling back to the release asset URL pattern`,
  )
  return buildReleaseAssetUrl(version, archiveName)
}

async function downloadVersionManifest(): Promise<VersionManifest> {
  let lastError: unknown
  for (const url of versionManifestUrls) {
    try {
      core.info(`Downloading version manifest from ${url}`)
      const downloadedPath = await tc.downloadTool(url)
      const rawManifest = await fs.readFile(downloadedPath, 'utf8')
      return JSON.parse(rawManifest) as VersionManifest
    } catch (error) {
      lastError = error
      const message = error instanceof Error ? error.message : String(error)
      core.info(`Failed to load version manifest from ${url}: ${message}`)
    }
  }
  throw lastError
}

async function getVersionManifest(): Promise<VersionManifest> {
  versionManifestPromise ??= downloadVersionManifest()

  try {
    return await versionManifestPromise
  } catch (error) {
    versionManifestPromise = undefined
    throw error
  }
}

// Only accept download URLs that point at prek's GitHub release assets, so a tampered manifest
// cannot redirect the install to an arbitrary host.
function isTrustedDownloadUrl(downloadUrl: string): boolean {
  let url: URL
  try {
    url = new URL(downloadUrl)
  } catch {
    return false
  }

  // URL parsing normalizes `..` segments, so compare the parsed origin and path, not the raw string.
  const trusted = new URL(`${prekReleasesBaseUrl}/`)
  return (
    url.origin === trusted.origin &&
    url.pathname.startsWith(trusted.pathname) &&
    !url.username &&
    !url.password
  )
}

function buildReleaseAssetUrl(version: Version, archiveName: string): ManifestAsset {
  return {
    downloadUrl: `${prekReleasesBaseUrl}/${normalizeVersion(version)}/${archiveName}`,
    name: archiveName,
  }
}
