import {forEachSequential} from './async-iteration.mjs';
import {CleanupStopped, createCleanupRuntime} from './cleanup-runtime.mjs';
import {discoverRepositories, readOrganizations} from './organization-repositories.mjs';

const CLOUDSMITH_API = 'https://api.cloudsmith.io/v1';
const DEFAULT_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Return the package version used by native packages for a GitHub release tag.
 *
 * @param {string} tag Release tag.
 * @returns {string} Native package version prefix.
 */
export function releaseVersion(tag) {
  return String(tag ?? '').trim().replace(/^v(?=\d)/i, '');
}

/**
 * Determine whether a native package version belongs to a GitHub release.
 *
 * DEB and RPM package versions append their packaging release after a hyphen.
 * Exact matches cover formats which do not add a packaging release.
 *
 * @param {string} packageVersion Cloudsmith package version.
 * @param {Iterable<string>} releaseTags Published GitHub release tags.
 * @returns {boolean} Whether the package belongs to a published release.
 */
export function packageMatchesRelease(packageVersion, releaseTags) {
  const candidate = String(packageVersion ?? '').trim();
  if (!candidate) {
    return false;
  }

  for (const tag of releaseTags) {
    const version = releaseVersion(tag);
    if (version && (candidate === version || candidate.startsWith(`${version}-`))) {
      return true;
    }
  }
  return false;
}

/**
 * Check all Cloudsmith tag groups for a tag.
 *
 * @param {object} packageData Cloudsmith package.
 * @param {string} tag Package tag.
 * @returns {boolean} Whether the tag exists.
 */
export function hasCloudsmithTag(packageData, tag) {
  return Object.values(packageData.tags ?? {}).some(
    (values) => Array.isArray(values) && values.includes(tag),
  );
}

/**
 * Return published stable and prerelease tags, excluding drafts.
 *
 * @param {Array<object>} releases GitHub releases.
 * @returns {Set<string>} Published release tags.
 */
export function publishedReleaseTags(releases) {
  return new Set(
    releases
      .filter((release) => !release.draft && release.tag_name)
      .map((release) => release.tag_name),
  );
}

function isRecent(timestamp, now, graceMs) {
  const time = Date.parse(timestamp ?? '');
  return Number.isFinite(time) && now - time < graceMs;
}

function packageRetentionReason(packageData, repository, releaseTagsByRepository, now, graceMs) {
  if (!packageData.identifier_perm && !packageData.slug_perm) {
    return 'missing Cloudsmith identifier';
  }
  if (packageData.is_deleteable === false) {
    return 'not deleteable';
  }
  if (hasCloudsmithTag(packageData, 'latest')) {
    return 'latest package for target';
  }
  if (isRecent(packageData.uploaded_at, now, graceMs)) {
    return 'within publish grace period';
  }

  const tags = releaseTagsByRepository.get(repository);
  if (!tags) {
    throw new Error(`Missing GitHub release inventory for ${repository}`);
  }
  return packageMatchesRelease(packageData.version_orig ?? packageData.version, tags)
    ? 'published GitHub release' : undefined;
}

/**
 * Build a fail-closed Cloudsmith cleanup plan.
 *
 * Package names map case-insensitively to a single GitHub repository. Packages
 * with unknown or ambiguous names and packages Cloudsmith cannot delete are kept.
 *
 * @param {object} options Planning options.
 * @param {Array<object>} options.packages Cloudsmith packages.
 * @param {Map<string, Array<object>>} options.repositoriesByName Repositories grouped by lower-case name.
 * @param {Map<string, Set<string>>} options.releaseTagsByRepository Tags keyed by full repository name.
 * @param {number} [options.now] Current time in milliseconds.
 * @param {number} [options.graceMs] New-package grace period.
 * @returns {{keep: Array<object>, remove: Array<object>}} Cleanup plan.
 */
export function planCloudsmithCleanup({
  packages,
  repositoriesByName,
  releaseTagsByRepository,
  now = Date.now(),
  graceMs = DEFAULT_GRACE_MS,
}) {
  const plan = {keep: [], remove: []};

  for (const packageData of packages) {
    const packageName = String(packageData.name ?? '');
    const matches = repositoriesByName.get(packageName.toLowerCase()) ?? [];
    const repository = matches.length === 1 ? matches[0].full_name : undefined;
    let reason;

    if (matches.length === 0) {
      reason = 'unknown GitHub repository';
    } else if (!repository) {
      reason = 'ambiguous GitHub repository';
    } else {
      reason = packageRetentionReason(packageData, repository, releaseTagsByRepository, now, graceMs);
    }

    const item = {package: packageData, repository, reason};
    if (reason) {
      plan.keep.push(item);
    } else {
      plan.remove.push(item);
    }
  }

  return plan;
}

async function responseError(response) {
  const body = await response.text();
  return new Error(`${response.status} ${response.statusText}: ${body.slice(0, 500)}`);
}

async function listCloudsmithPackages({owner, repository, token}, request) {
  const packages = [];
  const pageSize = 100;

  for (let page = 1; ; page += 1) {
    const url = new URL(`${CLOUDSMITH_API}/packages/${owner}/${repository}/`);
    url.searchParams.set('page', page);
    url.searchParams.set('page_size', pageSize);
    const response = await request(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        'User-Agent': 'LizardByte-artifact-cleanup',
      },
    });
    if (!response.ok) {
      throw await responseError(response);
    }

    const pagePackages = await response.json();
    packages.push(...pagePackages);
    const lastPage = Number(response.headers.get('x-pagination-pagetotal'));
    if ((Number.isFinite(lastPage) && page >= lastPage) || pagePackages.length < pageSize) {
      break;
    }
  }

  return packages;
}

async function deleteCloudsmithPackage({owner, repository, token, identifier}, request) {
  const response = await request(
    `${CLOUDSMITH_API}/packages/${owner}/${repository}/${encodeURIComponent(identifier)}/`,
    {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${token}`,
        'User-Agent': 'LizardByte-artifact-cleanup',
      },
    },
  );
  if (!response.ok && response.status !== 404) {
    throw await responseError(response);
  }
}

async function loadReleaseTags(github, repositories) {
  const tagsByRepository = new Map();
  await forEachSequential(repositories, async (repository) => {
    const releases = await github.paginate(github.rest.repos.listReleases, {
      owner: repository.owner.login,
      repo: repository.name,
      per_page: 100,
    });
    tagsByRepository.set(repository.full_name, publishedReleaseTags(releases));
  });
  return tagsByRepository;
}

function packageLabel(packageData) {
  const architecture = (packageData.architectures ?? []).map(({name}) => name).join(',');
  const target = [
    packageData.format,
    packageData.distro?.slug,
    packageData.distro_version?.slug,
    architecture,
  ].filter(Boolean).join('/');
  return `${packageData.name} ${packageData.version} (${target})`;
}

async function writeCloudsmithSummary({core, owner, repository, dryRun, counts, progress, status, inventoryComplete}) {
  await core.summary
    .addHeading(`Cloudsmith ${owner}/${repository} cleanup`, 2)
    .addTable([
      [{data: 'Mode', header: true}, {data: dryRun ? 'Dry run' : 'Delete'}],
      [{data: 'Status', header: true}, {data: status}],
      [{data: 'Inventory scan', header: true}, {data: inventoryComplete ? 'Complete' : 'Partial'}],
      [{data: 'Packages scanned', header: true}, {data: String(counts.scanned)}],
      [{data: 'Packages retained', header: true}, {data: String(counts.retained)}],
      [{data: 'Packages selected', header: true}, {data: String(counts.selected)}],
      [{data: 'Delete operations processed', header: true}, {data: String(progress.operations)}],
      [{data: 'Packages deleted', header: true}, {data: String(progress.deleted)}],
      [{data: 'Known packages deferred', header: true}, {data: String(counts.selected - progress.operations)}],
      [{data: 'Unknown package names', header: true}, {data: String(progress.unknownNames)}],
    ])
    .write();
}

/**
 * Clean a Cloudsmith repository against the registered organizations' published releases.
 *
 * @param {object} options Runtime dependencies and settings.
 * @param {Array<string>} [options.organizations] GitHub organizations to inventory.
 * @returns {Promise<object>} Cleanup counts.
 */
export async function cleanupCloudsmith({
  github,
  core,
  token,
  dryRun,
  organizations,
  owner = 'lizardbyte',
  repository = 'beta',
  runtime = createCleanupRuntime(),
}) {
  const counts = {scanned: 0, retained: 0, selected: 0};
  const progress = {operations: 0, deleted: 0, unknownNames: 0};
  let inventoryComplete = false;
  let status = 'Completed';
  try {
    await runtime.run(async () => {
      const api = runtime.github(github);
      const githubOrganizations = organizations ?? readOrganizations();
      const [packages, repositories] = await Promise.all([
        listCloudsmithPackages({owner, repository, token}, runtime.fetch),
        discoverRepositories(api, githubOrganizations, {includeArchived: true, includePrivate: true}),
      ]);
      counts.scanned = packages.length;
      const repositoriesByName = Map.groupBy(repositories, ({name}) => name.toLowerCase());
      const packageNames = [...new Set(packages.map(({name}) => String(name ?? '').toLowerCase()))];
      progress.unknownNames = packageNames.filter((name) => !repositoriesByName.has(name)).length;
      const matchedRepositories = packageNames.map((name) => repositoriesByName.get(name))
        .filter((matches) => matches?.length === 1)
        .map(([repository]) => repository);
      const releaseTagsByRepository = await loadReleaseTags(api, matchedRepositories);
      runtime.check();
      const plan = planCloudsmithCleanup({packages, repositoriesByName, releaseTagsByRepository});
      counts.retained = plan.keep.length;
      counts.selected = plan.remove.length;
      inventoryComplete = true;
      for (const {package: packageData, repository, reason} of plan.keep) {
        if (!repository) {
          core.warning(`Keeping ${packageLabel(packageData)}: ${reason}.`);
        }
      }
      await forEachSequential(plan.remove, async ({package: packageData}) => {
        runtime.check();
        const identifier = packageData.identifier_perm ?? packageData.slug_perm;
        if (dryRun) {
          core.info(`[dry-run] Delete ${packageLabel(packageData)} (${identifier}).`);
        } else {
          core.info(`Deleting ${packageLabel(packageData)} (${identifier}).`);
          await deleteCloudsmithPackage({owner, repository, token, identifier}, runtime.fetch);
        }
        progress.operations += 1;
        progress.deleted += dryRun ? 0 : 1;
      });
    });
  } catch (error) {
    if (error instanceof CleanupStopped) {
      status = error.message;
      core.warning(`Stopping Cloudsmith cleanup: ${status}`);
    } else {
      status = `Failed: ${error.message}`;
      throw error;
    }
  } finally {
    runtime.dispose();
    await writeCloudsmithSummary({core, owner, repository, dryRun, counts, progress, status, inventoryComplete});
  }
  return counts;
}
