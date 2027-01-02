import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, {mock} from 'node:test';

import JSON5 from 'json5';
import {api as condaVersioning} from 'renovate/dist/modules/versioning/conda/index.js';
import {api as looseVersioning} from 'renovate/dist/modules/versioning/loose/index.js';
import {get as getVersioning} from 'renovate/dist/modules/versioning/index.js';
import {defaultConfig as ansibleDefaults, extractPackageFile as extractAnsiblePackageFile} from 'renovate/dist/modules/manager/ansible/index.js';
import {defaultConfig as ansibleGalaxyDefaults, extractPackageFile as extractAnsibleGalaxyPackageFile} from 'renovate/dist/modules/manager/ansible-galaxy/index.js';
import {extractPackageFile as extractCdnUrlPackageFile} from 'renovate/dist/modules/manager/cdnurl/index.js';
import {extractPackageFile as extractGitHubActionsPackageFile} from 'renovate/dist/modules/manager/github-actions/index.js';
import {CdnjsDatasource} from 'renovate/dist/modules/datasource/cdnjs/index.js';
import {CustomDatasource} from 'renovate/dist/modules/datasource/custom/index.js';
import {massageCustomDatasourceConfig} from 'renovate/dist/modules/datasource/custom/utils.js';
import {GitRefsDatasource} from 'renovate/dist/modules/datasource/git-refs/index.js';
import {GitTagsDatasource} from 'renovate/dist/modules/datasource/git-tags/index.js';
import {GithubReleaseAttachmentsDatasource} from 'renovate/dist/modules/datasource/github-release-attachments/index.js';
import {GithubReleasesDatasource} from 'renovate/dist/modules/datasource/github-releases/index.js';
import {extractPackageFile as extractRegexPackageFile} from 'renovate/dist/modules/manager/custom/regex/index.js';
import {extractPackageJson} from 'renovate/dist/modules/manager/npm/extract/common/package-file.js';
import {getExpression} from 'renovate/dist/util/jsonata.js';
import {compile} from 'renovate/dist/util/template/index.js';
import {applyPackageRules} from 'renovate/dist/util/package-rules/index.js';
import {matchRegexOrGlobList} from 'renovate/dist/util/string-match.js';
import {filterVersions} from 'renovate/dist/workers/repository/process/lookup/filter.js';
import {GlobalConfig} from 'renovate/dist/config/global.js';
import {getConfig} from 'renovate/dist/config/defaults.js';
import {mergeChildConfig} from 'renovate/dist/config/utils.js';
import {resolveConfigPresets} from 'renovate/dist/config/presets/index.js';
import {init as initPresetCache} from 'renovate/dist/util/cache/memory/index.js';
import {GithubHttp} from 'renovate/dist/util/http/github.js';
import {lookupUpdates} from 'renovate/dist/workers/repository/process/lookup/index.js';
import {PackageFiles} from 'renovate/dist/workers/repository/package-files.js';
import {normalizeDepNames} from 'renovate/dist/workers/repository/extract/manager-files.js';
import {doAutoReplace} from 'renovate/dist/workers/repository/update/branch/auto-replace.js';
import {branchifyUpgrades} from 'renovate/dist/workers/repository/updates/branchify.js';

const rootConfig = JSON.parse(fs.readFileSync('renovate-config.json', 'utf8'));
const {config: renovateConfig} = await resolveLocalPresets(rootConfig);

async function resolveLocalPresets(inputConfig) {
  // Exercise Renovate's real source loaders and filename resolution using local files.
  initPresetCache();
  GlobalConfig.set({platform: 'github', endpoint: 'https://api.github.com/'});
  const presetFiles = new Set([
    'renovate-config.json',
    ...fs.readdirSync('renovate').filter(name => name.endsWith('.json5'))
      .map(name => `renovate/${name}`),
  ]);
  const request = mock.method(GithubHttp.prototype, 'getJsonUnchecked', async (url, options = {}) => {
    const resolvedUrl = new URL(url, options.baseUrl ?? 'https://api.github.com/').href;
    const match = /^https:\/\/api\.github\.com\/repos\/LizardByte\/\.github\/contents\/(.+)$/.exec(resolvedUrl);
    assert.ok(match && presetFiles.has(match[1]), `Unexpected preset request: ${resolvedUrl}`);
    return {body: {content: fs.readFileSync(match[1]).toString('base64')}};
  });

  try {
    return await resolveConfigPresets(inputConfig);
  } finally {
    request.mock.restore();
  }
}
const githubRefManager = renovateConfig.customManagers.find(
  manager => manager.description?.includes('Update annotated GitHub values and their jsDelivr commits'),
);
const sourceNpmCdnManager = renovateConfig.customManagers.find(
  manager => manager.datasourceTemplate === 'npm'
    && manager.managerFilePatterns.some(pattern => pattern.includes('docs/source/conf')),
);
const condaEnvironmentManager = renovateConfig.customManagers.find(
  manager => manager.datasourceTemplate === 'conda'
    && manager.managerFilePatterns.some(pattern => pattern.includes('environment')),
);
const readTheDocsManagers = renovateConfig.customManagers.filter(
  manager => matchesManagerFilePattern('.readthedocs.yaml', manager.managerFilePatterns),
);

function matchesManagerFilePattern(fileName, patterns) {
  return matchRegexOrGlobList(fileName, patterns);
}

function extractNpmDependencies(manager, fileName, content) {
  assert.ok(manager, 'Expected to find the npm CDN custom manager');
  assert.ok(
    matchesManagerFilePattern(fileName, manager.managerFilePatterns),
    `Expected the npm CDN manager to scan ${fileName}`,
  );

  return extractRegexPackageFile(content, fileName, manager)?.deps ?? [];
}

function extractGitHubRefDependencies(fileName, content) {
  assert.ok(githubRefManager, 'Expected to find the annotated GitHub ref custom manager');
  assert.ok(
    matchesManagerFilePattern(fileName, githubRefManager.managerFilePatterns),
    `Expected the annotated GitHub ref manager to scan ${fileName}`,
  );

  const dependencies = extractRegexPackageFile(content, fileName, githubRefManager)?.deps ?? [];
  return dependencies.map(dependency => ({
    currentDigest: dependency.currentDigest,
    currentValue: dependency.currentValue,
    datasource: dependency.datasource,
    depName: dependency.depName,
    versioning: dependency.versioning,
  }));
}

function extractCondaDependencies(fileName, content) {
  assert.ok(condaEnvironmentManager, 'Expected to find the Conda environment custom manager');
  assert.ok(
    matchesManagerFilePattern(fileName, condaEnvironmentManager.managerFilePatterns),
    `Expected the Conda environment manager to scan ${fileName}`,
  );

  return extractRegexPackageFile(content, fileName, condaEnvironmentManager)?.deps ?? [];
}

function extractReadTheDocsDependencies(fileName, content) {
  assert.equal(readTheDocsManagers.length, 1, 'Expected one manager for all Read the Docs pins');
  const [manager] = readTheDocsManagers;
  assert.ok(
    matchesManagerFilePattern(fileName, manager.managerFilePatterns),
    `Expected the Read the Docs manager to scan ${fileName}`,
  );
  return extractRegexPackageFile(content, fileName, manager)?.deps ?? [];
}

function summarizeDependency(dependency) {
  return {
    currentValue: dependency.currentValue,
    datasource: dependency.datasource,
    depName: dependency.depName,
    packageName: dependency.packageName,
    versioning: dependency.versioning,
  };
}

function expectedDependency(currentValue, datasource, depName, packageName, versioning) {
  return summarizeDependency({currentValue, datasource, depName, packageName, versioning});
}

async function transformReadTheDocsSchema(datasourceName, packageName, schema) {
  const config = massageCustomDatasourceConfig(datasourceName, {
    customDatasources: renovateConfig.customDatasources,
    currentValue: '1.0',
    packageName,
  });
  assert.ok(config, `Expected to resolve the ${datasourceName} custom datasource`);

  let transformed = schema;
  for (const transformTemplate of config.transformTemplates) {
    const expression = getExpression(transformTemplate);
    assert.ok(!(expression instanceof Error), expression.message);
    transformed = await expression.evaluate(transformed);
  }

  return transformed;
}

test('groups highlight.js npm and GitHub dependencies', async () => {
  const githubDependency = extractPackageJson({
    devDependencies: {
      'highlightjs-fixtures': 'github:highlightjs/highlight.js#1.2.3',
    },
  }, 'package.json').deps[0];
  assert.deepEqual(
    {
      currentValue: githubDependency.currentValue,
      datasource: githubDependency.datasource,
      packageName: githubDependency.packageName,
    },
    {
      currentValue: '1.2.3',
      datasource: 'github-tags',
      packageName: 'highlightjs/highlight.js',
    },
  );

  for (const packageName of ['@highlightjs/cdn-assets', githubDependency.packageName]) {
    const resolved = await applyPackageRules({
      depName: packageName,
      packageName,
      packageRules: renovateConfig.packageRules,
    });
    assert.equal(resolved.groupName, 'highlight.js', packageName);
  }
});

function extractWorkflowVersions(content, fileName = '.github/workflows/ci-build.yml') {
  return renovateConfig.customManagers
    .filter(manager => manager.customType === 'regex'
      && matchesManagerFilePattern(fileName, manager.managerFilePatterns))
    .flatMap(manager => extractRegexPackageFile(content, fileName, manager)?.deps ?? []);
}

function assertWorkflowVersions(dependencies) {
  const versions = dependencies.map(summarizeDependency).sort((a, b) => a.depName.localeCompare(b.depName));
  assert.deepEqual(versions, [
    expectedDependency('15.1', 'custom.freebsd-vm', 'freebsd', 'freebsd', 'loose'),
    expectedDependency('24', 'github-releases', 'node', 'actions/node-versions', 'node'),
    expectedDependency('3.14', 'github-releases', 'python', 'actions/python-versions', 'npm'),
    expectedDependency('4.1', 'ruby-version', 'ruby', 'ruby', 'semver-partial'),
  ]);
}

test('keeps setup action inputs and annotated workflow versions on one branch per runtime', async t => {
  const originalGlobalConfig = GlobalConfig.get();
  GlobalConfig.set({...originalGlobalConfig, localDir: process.cwd()});
  t.after(() => GlobalConfig.set(originalGlobalConfig));
  const config = {...mergeChildConfig(getConfig(), renovateConfig), errors: [], warnings: []};
  const setupFile = '.github/workflows/ci-linux.yml';
  const matrixFile = '.github/workflows/ci-freebsd.yml';
  for (const [name, currentValue, update] of [
    ['python', '3.14', {updateType: 'minor', newValue: '3.15', newMajor: 3}],
    ['node', '24', {updateType: 'major', newValue: '26', newMajor: 26}],
  ]) {
    const {deps} = await extractGitHubActionsPackageFile([
      'jobs:',
      '  build:',
      '    steps:',
      `      - uses: actions/setup-${name}@v6`,
      '        with:',
      `          ${name}-version: '${currentValue}'`,
    ].join('\n'), setupFile);
    const input = deps.find(dep => dep.depType === 'uses-with');
    assert.equal(input.depName, name);
    const [matrix] = extractWorkflowVersions([
      'strategy:',
      '  matrix:',
      '    include:',
      '      - arch: x86_64',
      `        # renovate: ${name}-version`,
      `        ${name.toUpperCase()}_VERSION: '${currentValue}'`,
    ].join('\n'), matrixFile);
    const {branches} = await branchifyUpgrades(config, {
      'github-actions': [{packageFile: setupFile, deps: [{...input, updates: [{...update}]}]}],
      regex: [{packageFile: matrixFile, deps: [{...matrix, updates: [{...update}]}]}],
    });
    assert.equal(branches.length, 1, name);
    assert.deepEqual(branches[0].upgrades.map(dep => dep.packageFile).sort(), [matrixFile, setupFile]);
  }
});

test('updates annotated workflow versions without changing their precision', () => {
  const content = [
    'env:',
    '  # renovate: python-version',
    "  PYTHON_VERSION: '3.14'",
    '  # renovate: node-version',
    '  NODE_VERSION: "24"  # Keep this comment.',
    '  # renovate: ruby-version',
    "  RUBY_VERSION: '4.1'",
    '  # renovate: freebsd-version',
    "  FREEBSD_VERSION: '15.1'",
  ].join('\r\n');
  const dependencies = extractWorkflowVersions(content);
  assertWorkflowVersions(dependencies);
  assert.deepEqual(extractWorkflowVersions(content, 'action.yml'), []);
  const releases = {freebsd: '15.2', node: '26.1.0-123', python: '3.15.0-456', ruby: '4.2.1'};
  let updated = content;
  for (const dependency of dependencies) {
    const {currentValue, depName, extractVersion, versioning} = dependency;
    let newVersion = releases[depName];
    if (dependency.datasource === 'github-releases') {
      const release = new RegExp(extractVersion);
      assert.equal(release.test('3.15.0-rc.1'), false);
      newVersion = release.exec(newVersion).groups.version;
    }
    const newValue = getVersioning(versioning).getNewValue({currentValue, newVersion, rangeStrategy: 'replace'});
    updated = applyExtractedUpdate(updated, dependency, newValue);
  }
  assert.equal(
    updated,
    content.replace('15.1', '15.2').replace('24', '26').replace('3.14', '3.15').replace('4.1', '4.2'),
  );
  assert.equal(extractWorkflowVersions(updated, '.github/workflows/build.yaml').length, 4);
});

test('updates annotated matrix include fields and preserves other rows and references', () => {
  const content = [
    'strategy:',
    '  matrix:',
    '    include:',
    '      - FREEBSD_VERSION: "14.5"',
    '        PYTHON_VERSION: "3.12"',
    '      # renovate: freebsd-version',
    "      - FREEBSD_VERSION: '15.1'",
    '        arch: x86_64',
    '        # renovate: python-version',
    "        PYTHON_VERSION: '3.14'",
    '        # renovate: node-version',
    '        NODE_VERSION: "24"',
    '        # renovate: ruby-version',
    '        RUBY_VERSION: "4.1"',
    'steps:',
    '  - uses: vmactions/freebsd-vm@v1',
    '    with:',
    '      release: ${{ matrix.FREEBSD_VERSION }}',
  ].join('\n');
  const dependencies = extractWorkflowVersions(content);
  assertWorkflowVersions(dependencies);
  const freebsd = dependencies.find(dependency => dependency.depName === 'freebsd');
  assert.equal(applyExtractedUpdate(content, freebsd, '15.2'), content.replace('15.1', '15.2'));
});

test('updates only the annotated item in a matrix version list', () => {
  for (const [name, pinned, current, next] of [
    ['python', '3.11', '3.14', '3.15'],
    ['node', '22', '24', '26'],
    ['ruby', '3.4', '4.1', '4.2'],
    ['freebsd', '14.5', '15.1', '15.2'],
    ['freedesktop-sdk', '24.08', '25.08', '26.08'],
  ]) {
    const content = [
      'strategy:',
      '  matrix:',
      `    ${name.toUpperCase().replace('-', '_')}_VERSION:`,
      `      - '${pinned}'`,
      `      # renovate: ${name}-version`,
      `      - "${current}"  # Latest supported version`,
      '    os:',
      '      - ubuntu-latest',
    ].join('\r\n');
    const dependencies = extractWorkflowVersions(content);
    assert.equal(dependencies.length, 1, name);
    const [dependency] = dependencies;
    assert.equal(dependency.depName, name);
    assert.equal(dependency.currentValue, current);
    const updated = applyExtractedUpdate(content, dependency, next);
    assert.equal(updated, content.replace(current, next));
    assert.equal(extractWorkflowVersions(updated)[0].currentValue, next);
  }
});

test('ignores unannotated, mismatched and dynamic workflow versions', () => {
  const content = [
    'env:',
    '  PYTHON_VERSION: "3.11"',
    '  NODE_VERSION: "24"',
    '  # renovate: node-version',
    '  RUBY_VERSION: "4.1"',
    '  # renovate: freebsd-version',
    '  FREEBSD_VERSION: "15.2-zfs"',
    'jobs:',
    '  build:',
    '    strategy:',
    '      matrix:',
    '        include:',
    '          # renovate: freebsd-version',
    '          - arch: "15.1"',
    '            FREEBSD_VERSION: "15.1"',
    '            # renovate: node-version',
    '            PYTHON_VERSION: "3.14"',
    '    env:',
    '      # renovate: python-version',
    '      PYTHON_VERSION: ${{ inputs.python_version }}',
    '    steps:',
    '      - uses: actions/setup-python@v7',
    '        with:',
    '          python-version: "3.12"',
  ].join('\n');
  assert.deepEqual(extractWorkflowVersions(content), []);
});

test('tracks stable Freedesktop SDK branches in workflows and extension-specific branches in manifests', async t => {
  const workflow = [
    'env:',
    '  # renovate: freedesktop-sdk-version',
    '  FREEDESKTOP_SDK_VERSION: "25.08"',
    '  NODE_VERSION: "24"',
  ].join('\n');
  const manifest = [
    'runtime: org.kde.Platform',
    'runtime-version: "6.11"',
    'add-build-extensions:',
    '  org.freedesktop.Sdk.Extension.node20:',
    '    # renovate: freedesktop-sdk-version',
    '    version: "25.08"',
    '    directory: lib/sdk/node20',
    '  org.freedesktop.Sdk.Extension.rust-stable:',
    '    version: "25.08"',
  ].join('\r\n');
  t.mock.method(GitTagsDatasource.prototype, 'getReleases', async ({packageName}) => {
    assert.equal(packageName, 'https://gitlab.com/freedesktop-sdk/freedesktop-sdk.git');
    return {releases: [
      {version: 'freedesktop-sdk-25.08.0'},
      {version: 'freedesktop-sdk-26.08.0'},
      {version: 'freedesktop-sdk-26.08.1'},
      {version: 'freedesktop-sdk-27.08rc.1'},
    ]};
  });
  t.mock.method(GitRefsDatasource.prototype, 'getReleases', async ({packageName}) => {
    assert.equal(packageName, 'https://github.com/flathub/org.freedesktop.Sdk.Extension.node20.git');
    return {releases: [
      {version: 'branch/24.08'},
      {version: 'branch/25.08'},
      {version: 'beta'},
      {version: 'update-branch/26.08-test'},
    ]};
  });
  const config = {...mergeChildConfig(getConfig(), renovateConfig), errors: [], warnings: []};
  for (const [packageFile, content, current, expected] of [
    ['.github/workflows/ci-flatpak.yml', workflow, '25.08', ['26.08']],
    ['packaging/linux/flatpak/example.yml', manifest, '25.08', []],
    ['packaging/linux/flatpak/example.yaml', manifest.replace('25.08', '24.08'), '24.08', ['25.08']],
  ]) {
    const manager = config.customManagers.find(item => matchesManagerFilePattern(packageFile, item.managerFilePatterns)
      && item.matchStrings?.some(pattern => pattern.includes('freedesktop-sdk-version')));
    assert.ok(manager, packageFile);
    const scan = extractRegexPackageFile(content, packageFile, manager);
    assert.equal(scan.deps.length, 1);
    const [dependency] = scan.deps;
    assert.equal(dependency.currentValue, current);
    const result = await lookupUpdates({...config, ...scan, ...dependency, manager: 'regex', packageFile});
    const {val, err} = result.unwrap();
    assert.ifError(err);
    assert.equal(val.skipReason, undefined);
    assert.deepEqual(val.updates.map(update => update.newValue), expected);
    for (const {newValue} of val.updates) {
      assert.equal(applyExtractedUpdate(content, dependency, newValue), content.replace(current, newValue));
    }
    assert.equal(extractRegexPackageFile(content.replace('# renovate:', '# example:'), packageFile, manager), null);
  }
});

test('uses numeric releases published by the FreeBSD VM action', async t => {
  const datasource = new CustomDatasource();
  const request = t.mock.method(datasource.http, 'getPlain', async () => ({
    body: '"14.5", "15.1", "15.1-zfs", "15.2", "16.0-RC1"\n',
  }));
  const result = await datasource.getReleases({
    ...renovateConfig,
    datasource: 'custom.freebsd-vm',
    packageName: 'freebsd',
  });
  assert.equal(
    request.mock.calls[0].arguments[0],
    'https://raw.githubusercontent.com/vmactions/freebsd-vm/v1/conf/test.releases',
  );
  assert.deepEqual(result.releases.map(release => release.version), ['14.5', '15.1', '15.2']);
});

test('extracts the actionlint release and jsDelivr commit', () => {
  const fileName = '.github/workflows/__call-common-lint.yml';
  const content = fs.readFileSync(fileName, 'utf8');
  assert.deepEqual(
    extractGitHubRefDependencies(fileName, content),
    [{
      currentDigest: '914e7df21a07ef503a81201c76d2b11c789d3fca',
      currentValue: 'v1.7.12',
      datasource: 'github-tags',
      depName: 'rhysd/actionlint',
      versioning: 'semver',
    }],
  );
});

test('extracts a GitHub branch and jsDelivr commit from a composite action', () => {
  const fileName = 'actions/setup_python/action.yml';
  const content = `
        # renovate: datasource=github-digest depName=pyenv/pyenv-installer versioning=exact
        pyenv_installer_branch="master"
        pyenv_installer_ref="63a9e6a216796aeba2535a3bac8e79ba5d95166d"
  `;
  assert.deepEqual(
    extractGitHubRefDependencies(fileName, content),
    [{
      currentDigest: '63a9e6a216796aeba2535a3bac8e79ba5d95166d',
      currentValue: 'master',
      datasource: 'github-digest',
      depName: 'pyenv/pyenv-installer',
      versioning: 'exact',
    }],
  );
});

function extractCpmDependencies(fileName, content) {
  const managers = renovateConfig.customManagers.filter(
    manager => Array.isArray(manager.managerFilePatterns)
      && manager.managerFilePatterns.some(pattern => pattern.includes('package-lock.cmake')),
  );
  assert.equal(managers.length, 1, 'Expected a single CPM manager for all pins');
  const [manager] = managers;
  assert.ok(matchesManagerFilePattern(fileName, manager.managerFilePatterns));
  return extractRegexPackageFile(content, fileName, manager)?.deps ?? [];
}

test('extracts annotated versions and commits from a CPM package lock', () => {
  const fileName = 'cmake/package-lock.cmake';

  const commit = '63a9e6a216796aeba2535a3bac8e79ba5d95166d';
  const checksum = 'a'.repeat(64);
  const content = [
    '# renovate: datasource=git-refs depName=example/port packageName=https://github.com/example/port.git',
    '# ref=main',
    `set(EXAMPLE_PORT_COMMIT "${commit}")`,
    'CPMDeclarePackage(port',
    '  GIT_REPOSITORY https://github.com/example/alternative.git',
    ')',
    '',
    '# renovate: datasource=github-tags depName=example/library versioning=semver',
    'set(EXAMPLE_LIBRARY_VERSION 1.2.3)',
    'file(GLOB EXAMPLE_LIBRARY_PATCHES "${PATCH_DIRECTORY}/library/*.patch")',
    'CPMDeclarePackage(library',
    '  NAME library',
    '  GIT_REPOSITORY "https://github.com/example-mirror/library-1.2.3.git"',
    '  GIT_TAG ${EXAMPLE_LIBRARY_VERSION}',
    ')',
    '',
    '# renovate: datasource=github-tags depName=example/override',
    '# packageName=example/explicit',
    'set(EXAMPLE_OVERRIDE_TAG v2.0.0)',
    'CPMDeclarePackage(override',
    '  GIT_REPOSITORY https://github.com/example-mirror/override',
    ')',
    '',
    '# renovate: datasource=github-releases depName=example/download versioning=semver',
    'set(EXAMPLE_DOWNLOAD_TAG 2.3.4)',
    `set(EXAMPLE_DOWNLOAD_SHA256 "${checksum}")`,
    'CPMDeclarePackage(download',
    '  URL https://example.com/archive.tar.gz',
    ')',
    'CPMDeclarePackage(other',
    '  GIT_REPOSITORY https://github.com/example/unrelated.git',
    ')',
  ].join('\r\n');
  const dependencies = extractCpmDependencies(fileName, content);
  assert.equal(dependencies.length, 4);

  const port = dependencies.find(dependency => dependency.depName === 'example/port');
  assert.ok(port);
  assert.equal(port.datasource, 'git-refs');
  assert.equal(port.packageName, 'https://github.com/example/port.git');
  assert.equal(port.currentValue, 'main');
  assert.equal(port.currentDigest, commit);
  assert.doesNotMatch(port.replaceString, /CPMDeclarePackage|GIT_REPOSITORY/);
  const library = dependencies.find(dependency => dependency.depName === 'example/library');
  assert.ok(library);
  assert.equal(library.packageName, 'example-mirror/library-1.2.3');
  assert.equal(library.currentValue, '1.2.3');
  assert.doesNotMatch(library.replaceString, /CPMDeclarePackage|GIT_REPOSITORY/);
  const override = dependencies.find(dependency => dependency.depName === 'example/override');
  assert.ok(override);
  assert.equal(override.packageName, 'example/explicit');
  const download = dependencies.find(dependency => dependency.depName === 'example/download');
  assert.ok(download);
  assert.equal(download.datasource, 'github-releases');
  assert.equal(download.packageName, 'example/download');
  assert.equal(download.currentValue, '2.3.4');
  assert.equal(download.currentDigest, checksum);
});

test('reads a CPM git-ref repository URL from its package declaration', () => {
  const fileName = 'package-lock.cmake';
  const commit = '63a9e6a216796aeba2535a3bac8e79ba5d95166d';
  const content = [
    '# renovate: datasource=git-refs depName=example/port',
    '# ref=main',
    `set(EXAMPLE_PORT_COMMIT ${commit})`,
    'set(EXAMPLE_PORT_PATCH port.patch)',
    'compute_patch_cache_key(${EXAMPLE_PORT_COMMIT} ${EXAMPLE_PORT_PATCH})',
    'CPMDeclarePackage(port',
    '  NAME port',
    '  GIT_REPOSITORY "https://github.com/example/port.git"',
    '  GIT_TAG ${EXAMPLE_PORT_COMMIT}',
    ')',
    '# renovate: datasource=git-refs depName=example/archive',
    '# ref=main',
    `set(EXAMPLE_ARCHIVE_COMMIT ${commit})`,
    'CPMDeclarePackage(archive',
    '  URL https://example.com/archive.tar.gz',
    ')',
    'CPMDeclarePackage(other',
    '  GIT_REPOSITORY https://github.com/example/unrelated.git',
    ')',
  ].join('\r\n');
  const dependencies = extractCpmDependencies(fileName, content);
  assert.deepEqual(dependencies.map(dependency => ({
    currentDigest: dependency.currentDigest,
    currentValue: dependency.currentValue,
    datasource: dependency.datasource,
    depName: dependency.depName,
    packageName: dependency.packageName,
  })), [{
    currentDigest: commit,
    currentValue: 'main',
    datasource: 'git-refs',
    depName: 'example/port',
    packageName: 'https://github.com/example/port.git',
  }]);
});

test('extracts annotated Flatpak Git pins and ignores sources without metadata', () => {
  const fileName = 'packaging/linux/flatpak/modules/xvfb/xvfb.json';
  const manager = renovateConfig.customManagers.find(
    item => matchesManagerFilePattern(fileName, item.managerFilePatterns),
  );
  const digest = 'a'.repeat(40);
  const content = JSON.stringify({
    sources: [
      {
        type: 'git',
        'x-renovate': {
          datasource: 'github-tags',
          depName: 'miniupnp/miniupnp',
          versioning: 'regex:^miniupnpc_(?<major>\\d+)_(?<minor>\\d+)_(?<patch>\\d+)$',
        },
        url: 'https://github.com/miniupnp/miniupnp.git',
        tag: 'miniupnpc_2_3_4',
        commit: digest,
      },
      {type: 'git', url: 'https://github.com/avahi/avahi', tag: 'v0.8', commit: digest},
    ],
    modules: [{sources: [
      {
        type: 'git',
        'x-renovate': {
          datasource: 'git-refs',
          depName: 'example/port',
          packageName: 'https://github.com/example/port.git',
          versioning: 'exact',
        },
        url: 'https://github.com/example/port.git',
        branch: 'main',
        commit: digest,
      },
      {type: 'file', path: 'xvfb-run'},
    ]}],
  }, null, 2);

  const deps = extractRegexPackageFile(content, fileName, manager).deps;
  const miniupnp = deps.find(dep => dep.depName === 'miniupnp/miniupnp');
  assert.equal(miniupnp.datasource, 'github-tags');
  assert.equal(miniupnp.packageName, 'miniupnp/miniupnp');
  assert.equal(miniupnp.currentDigest, digest);
  const versioning = getVersioning(miniupnp.versioning);
  assert.ok(versioning.isCompatible('miniupnpc_2_3_5', miniupnp.currentValue));
  assert.ok(!versioning.isCompatible('miniupnpd_2_3_5', miniupnp.currentValue));
  assert.ok(!versioning.isVersion('miniupnpc_2_3_5_test'));

  const port = deps.find(dep => dep.depName === 'example/port');
  assert.deepEqual(summarizeDependency(port), expectedDependency(
    'main', 'git-refs', 'example/port', 'https://github.com/example/port.git', 'exact',
  ));
  assert.equal(deps.length, 2);
});

test('lists mixed Flatpak pins under one dashboard entry', async t => {
  const packageFile = 'packaging/linux/flatpak/modules/example/dependencies.json';
  const digest = 'a'.repeat(40);
  const newDigest = 'b'.repeat(40);
  const mirrored = {
    type: 'git',
    'x-renovate': {
      datasource: 'git-refs',
      depName: 'upstream/library',
      packageName: 'https://github.com/mirror/library.git',
      versioning: 'exact',
      ref: 'main',
    },
    url: 'https://github.com/mirror/library',
    commit: digest,
  };
  const direct = {
    type: 'git',
    'x-renovate': {datasource: 'git-refs', depName: 'example/helper', ref: 'stable'},
    url: 'https://github.com/example/helper.git',
    commit: digest,
  };
  const tagged = {
    type: 'git',
    'x-renovate': {datasource: 'github-tags', depName: 'example/tagged'},
    url: 'https://github.com/example/tagged.git',
    tag: 'v1.2.3',
    commit: digest,
  };
  const branch = {
    type: 'git',
    'x-renovate': {
      datasource: 'git-refs',
      depName: 'example/branch',
      packageName: 'https://github.com/example/branch.git',
      versioning: 'exact',
    },
    url: 'https://github.com/example/branch.git',
    branch: 'main',
    commit: digest,
  };
  const archive = {
    type: 'archive',
    'x-renovate': {datasource: 'github-release-attachments', depName: 'example/archive'},
    url: 'https://github.com/example/archive/releases/download/v1.2.3/archive.tar.gz',
    sha256: 'c'.repeat(64),
  };
  const unrelated = {type: 'git', url: 'https://github.com/example/untracked.git', commit: digest};
  const missingRef = {
    ...unrelated,
    'x-renovate': {datasource: 'git-refs', depName: 'example/untracked'},
  };
  const sources = [tagged, mirrored, archive, direct, branch, unrelated, missingRef];
  const content = JSON.stringify(sources, null, 2);
  const config = mergeChildConfig(getConfig(), renovateConfig);
  const managers = config.customManagers
    .filter(manager => matchesManagerFilePattern(packageFile, manager.managerFilePatterns));
  assert.equal(managers.length, 1, 'Expected one Flatpak manager for all pin types');
  const [manager] = managers;
  const scan = extractRegexPackageFile(content, packageFile, manager);
  assert.deepEqual(scan.deps.map(summarizeDependency), [
    expectedDependency('v1.2.3', 'github-tags', 'example/tagged', 'example/tagged', ''),
    expectedDependency('main', 'git-refs', 'upstream/library', mirrored['x-renovate'].packageName, 'exact'),
    expectedDependency('v1.2.3', 'github-release-attachments', 'example/archive', 'example/archive', ''),
    expectedDependency('stable', 'git-refs', 'example/helper', direct.url, 'exact'),
    expectedDependency('main', 'git-refs', 'example/branch', branch.url, 'exact'),
  ]);
  assert.deepEqual(scan.deps.map(dep => dep.currentDigest), [digest, digest, archive.sha256, digest, digest]);
  const dashboard = PackageFiles.getDashboardMarkdownInternal(
    new Map([['master', {regex: [{...scan, packageFile}]}]]),
  );
  assert.deepEqual(dashboard.split('\n').filter(line => line.startsWith(`<details><summary>${packageFile}`)), [
    `<details><summary>${packageFile} (5)</summary>`,
  ]);

  const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'renovate-flatpak-commit-'));
  const originalGlobalConfig = GlobalConfig.get();
  GlobalConfig.set({...originalGlobalConfig, localDir});
  t.after(() => {
    GlobalConfig.set(originalGlobalConfig);
    fs.rmSync(localDir, {recursive: true});
  });
  const updated = await doAutoReplace({
    ...config,
    ...scan,
    ...scan.deps[1],
    manager: 'regex',
    packageFile,
    depIndex: 1,
    newValue: 'main',
    newDigest,
    updateType: 'digest',
  }, content, false);
  assert.deepEqual(
    JSON.parse(updated),
    [tagged, {...mirrored, commit: newDigest}, archive, direct, branch, unrelated, missingRef],
  );
});

test('updates both FFmpeg assets and the matching CPM release in one branch', async t => {
  const packageFile = 'packaging/linux/flatpak/modules/ffmpeg.json';
  const lockFile = 'package-lock.cmake';
  const oldVersion = 'v2026.1004.34232';
  const newVersion = 'v2026.1017.131201';
  const depName = 'LizardByte/build-deps';
  const names = ['Linux-x86_64-ffmpeg.tar.gz', 'Linux-aarch64-ffmpeg.tar.gz'];
  const oldDigests = ['a'.repeat(64), 'b'.repeat(64)];
  const newDigests = ['c'.repeat(64), 'd'.repeat(64)];
  t.mock.method(GithubReleasesDatasource.prototype, 'getReleases', async ({packageName}) => {
    assert.equal(packageName, depName);
    return {
      sourceUrl: `https://github.com/${depName}`,
      releases: [{version: oldVersion}, {version: newVersion}],
    };
  });
  t.mock.method(GithubReleaseAttachmentsDatasource.prototype, 'getDigest', async (dependency, version) => {
    assert.equal(dependency.packageName, depName);
    return version === oldVersion ? dependency.currentDigest : newDigests[oldDigests.indexOf(dependency.currentDigest)];
  });

  const manifest = {sources: names.map((name, i) => ({
    type: 'file',
    'x-renovate': {datasource: 'github-release-attachments', depName, versioning: 'semver'},
    url: `https://github.com/${depName}/releases/download/${oldVersion}/${name}`,
    sha256: oldDigests[i],
    'dest-filename': 'ffmpeg.tar.gz',
  }))};
  const content = JSON.stringify(manifest, null, 2);
  const lockContent = [
    `# renovate: datasource=github-release-attachments depName=${depName} versioning=semver`,
    `set(FFMPEG_TAG ${oldVersion})`,
    `set(FFMPEG_SHA256 ${oldDigests[0]})`,
  ].join('\n');
  const config = {...mergeChildConfig(getConfig(), renovateConfig), errors: [], warnings: []};
  const packageFiles = [];
  for (const [file, fileContent] of [[packageFile, content], [lockFile, lockContent]]) {
    const extracted = config.customManagers
      .filter(item => matchesManagerFilePattern(file, item.managerFilePatterns))
      .map(item => extractRegexPackageFile(fileContent, file, item))
      .find(Boolean);
    assert.ok(extracted, `Expected to extract dependencies from ${file}`);
    for (const dependency of extracted.deps) {
      const result = await lookupUpdates({...config, ...extracted, ...dependency, manager: 'regex', packageFile: file});
      const {val, err} = result.unwrap();
      assert.ifError(err);
      Object.assign(dependency, val);
      const expectedDigest = newDigests[oldDigests.indexOf(dependency.currentDigest)];
      assert.deepEqual(dependency.updates.map(({newValue, newDigest}) => [newValue, newDigest]), [
        [newVersion, expectedDigest],
      ]);
    }
    packageFiles.push({...extracted, packageFile: file});
  }

  const {branches} = await branchifyUpgrades(config, {regex: packageFiles});
  assert.equal(branches.length, 1);
  const [{upgrades}] = branches;
  assert.equal(upgrades.length, 3);
  const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'renovate-flatpak-'));
  const originalGlobalConfig = GlobalConfig.get();
  GlobalConfig.set({...originalGlobalConfig, localDir});
  t.after(() => {
    GlobalConfig.set(originalGlobalConfig);
    fs.rmSync(localDir, {recursive: true});
  });

  let newContent = content;
  for (const upgrade of upgrades.filter(item => item.packageFile === packageFile)) {
    newContent = await doAutoReplace(upgrade, newContent, false, newContent === content);
  }
  assert.deepEqual(JSON.parse(newContent).sources, manifest.sources.map((source, i) => ({
    ...source,
    url: source.url.replace(oldVersion, newVersion),
    sha256: newDigests[i],
  })));
  const newLock = await doAutoReplace(upgrades.find(item => item.packageFile === lockFile), lockContent, false);
  assert.equal(newLock, lockContent.replace(oldVersion, newVersion).replace(oldDigests[0], newDigests[0]));
});

test('extracts and updates pinned conda-forge dependencies from environment files', () => {
  const fileName = 'environment.yml';
  const content = `
---
name: RTD
channels:
  - conda-forge
  - defaults
dependencies:
  - doxygen=1.2.3
  - graphviz = 4.5.6  # Keep an inline comment.
  - python==3.14.2
  - uv==0.12.13
  - nodejs
  - pip:
      - example==7.8.9
`;
  const dependencies = extractCondaDependencies(fileName, content);

  assert.deepEqual(
    dependencies.map(summarizeDependency),
    [
      expectedDependency('==1.2.3', 'conda', 'doxygen', 'conda-forge/doxygen', 'conda'),
      expectedDependency('==4.5.6', 'conda', 'graphviz', 'conda-forge/graphviz', 'conda'),
      expectedDependency('==3.14.2', 'conda', 'python', 'conda-forge/python', 'conda'),
      expectedDependency('==0.12.13', 'conda', 'uv', 'conda-forge/uv', 'conda'),
    ],
  );

  const dependency = dependencies[0];
  const currentVersion = dependency.currentValue.replace(/^==/, '');
  const newVersion = nextTestVersion(currentVersion);
  const newValue = condaVersioning.getNewValue({
    currentValue: dependency.currentValue,
    currentVersion,
    isReplacement: false,
    newVersion,
    rangeStrategy: 'replace',
  });
  const updatedReplaceString = compile(
    condaEnvironmentManager.autoReplaceStringTemplate,
    {...dependency, newValue, newVersion},
    false,
  );
  const updatedContent = content.replace(dependency.replaceString, updatedReplaceString);
  const updatedDependencies = extractCondaDependencies(fileName, updatedContent);

  assert.equal(updatedDependencies[0].currentValue, newValue);
  assert.match(updatedContent, new RegExp(`  - doxygen==${newVersion.replaceAll('.', '\\.')}`));
  assert.match(updatedContent, /  - graphviz = 4\.5\.6  # Keep an inline comment\./);
});

test('excludes release candidates from Conda updates', async () => {
  const [dependency] = extractCondaDependencies(
    'environment.yml',
    '\ndependencies:\n  - doxygen==1.2.3\n',
  );
  const resolved = await applyPackageRules({
    ...dependency,
    packageRules: renovateConfig.packageRules,
  });

  assert.equal(resolved.allowedVersions, '!/rc/i');
  assert.deepEqual(
    filterVersions(
      resolved,
      '1.2.3',
      undefined,
      [{version: '1.3.0'}, {version: '1.4.0rc2'}, {version: '1.4.0RC3'}],
      condaVersioning,
    ).map(release => release.version),
    ['1.3.0'],
  );
});

test('allows only stable Python releases in Conda environments', async () => {
  const releases = [
    '3.13.16',
    '3.14.2',
    '3.15.0a1',
    '3.15.0b1',
    '3.15.0rc2',
    '3.15.0RC3',
    '3.15.0.dev1',
    '3.15.0',
    '3.16.0a1',
    '3.16.0b1',
    '3.16.0rc1',
    '3.16.0.dev1',
  ].map(version => ({version}));

  for (const [currentVersion, expectedVersions] of [
    ['3.13.15', ['3.13.16', '3.14.2', '3.15.0']],
    ['3.15.0rc1', ['3.15.0']],
  ]) {
    const [dependency] = extractCondaDependencies(
      'environment.yml',
      `\ndependencies:\n  - python==${currentVersion}\n`,
    );
    const resolved = await applyPackageRules({
      ...dependency,
      ignoreUnstable: true,
      packageRules: renovateConfig.packageRules,
    });

    assert.deepEqual(
      filterVersions(resolved, currentVersion, undefined, releases, condaVersioning)
        .map(release => release.version),
      expectedVersions,
      currentVersion,
    );
  }
});

test('extracts annotated stable Android SDK package pins from Gradle properties', () => {
  const fileName = 'packaging/android/gradle.properties';
  const manager = renovateConfig.customManagers.find(
    config => config.datasourceTemplate === 'custom.android-sdk-packages',
  );
  assert.ok(manager);
  assert.ok(matchesManagerFilePattern(fileName, manager.managerFilePatterns));
  assert.ok(matchesManagerFilePattern('gradle.properties', manager.managerFilePatterns));
  const content = [
    'compileSdk=35',
    '# renovate: android-sdk=build-tools',
    'sdk.buildTools=36.0.0',
    '# renovate: android-sdk=ndk',
    'sdk.ndk=28.2.13676358',
    '# renovate: android-sdk=cmake',
    'sdk.cmake=3.22.1',
    '# renovate: android-sdk=ndk',
    'preview.ndk=30.0.15532030-rc1',
  ].join('\r\n');

  const dependencies = extractRegexPackageFile(content, fileName, manager)?.deps ?? [];
  assert.deepEqual(
    dependencies.map(summarizeDependency),
    [
      expectedDependency('36.0.0', manager.datasourceTemplate, 'build-tools', 'build-tools', 'semver'),
      expectedDependency('28.2.13676358', manager.datasourceTemplate, 'ndk', 'ndk', 'semver'),
      expectedDependency('3.22.1', manager.datasourceTemplate, 'cmake', 'cmake', 'semver'),
    ],
  );
});

test('reads only stable releases of the requested Android SDK package', async () => {
  const config = massageCustomDatasourceConfig('android-sdk-packages', {
    customDatasources: renovateConfig.customDatasources,
    currentValue: '28.2.13676358',
    packageName: 'ndk',
  });
  assert.ok(config);
  assert.equal(config.format, 'plain');
  const packages = [
    ['ndk;28.2.13676358', 'channel-0'],
    ['ndk;29.0.14206865', 'channel-0'],
    ['ndk;30.0.15532030', 'channel-1'],
    ['ndk;30.0.15532030-rc1', 'channel-0'],
    ['cmake;4.1.2', 'channel-0'],
  ];
  const releases = packages.flatMap(([sdkPath, channel]) => [
    `<remotePackage path="${sdkPath}">`,
    `<channelRef ref="${channel}"/>`,
    '</remotePackage>',
  ]).map(version => ({version}));
  const expression = getExpression(config.transformTemplates[0]);
  assert.ok(!(expression instanceof Error), expression.message);

  const result = await expression.evaluate({releases});
  assert.deepEqual(result.releases.map(release => release.version), ['28.2.13676358', '29.0.14206865']);
});


test('extracts Read the Docs runtime and build image pins with one manager', () => {
  const fileName = '.readthedocs.yaml';
  const content = `
version: 2
build:
  os: ubuntu-24.04
  tools:
    python: "3.14"
    nodejs: '24'
    rust: 1.91
    golang: "1.25"  # Keep an inline comment.
    ruby: "3.4"
`;
  const dependencies = extractReadTheDocsDependencies(fileName, content);

  assert.deepEqual(
    dependencies.map(summarizeDependency),
    [
      expectedDependency('3.14', 'custom.readthedocs-tools', 'python', 'python', 'semver-coerced'),
      expectedDependency('24', 'custom.readthedocs-tools', 'node', 'nodejs', 'semver-coerced'),
      expectedDependency('1.91', 'custom.readthedocs-tools', 'rust', 'rust', 'semver-coerced'),
      expectedDependency('1.25', 'custom.readthedocs-tools', 'go', 'golang', 'semver-coerced'),
      expectedDependency('3.4', 'custom.readthedocs-tools', 'ruby-version', 'ruby', 'semver-coerced'),
      expectedDependency('24.04', 'custom.readthedocs-os', 'readthedocs/ubuntu', 'os', 'loose'),
    ],
  );

  for (const dependency of dependencies.filter(item => item.datasource === 'custom.readthedocs-tools')) {
    const newValue = nextTestVersion(dependency.currentValue);
    const updatedContent = applyExtractedUpdate(content, dependency, newValue);
    const updatedDependencies = extractReadTheDocsDependencies(fileName, updatedContent);
    assert.ok(
      updatedDependencies.some(updated => (
        updated.depName === dependency.depName && updated.currentValue === newValue
      )),
      dependency.depName,
    );
  }
});

test('ignores moving Read the Docs runtime aliases', () => {
  const dependencies = extractReadTheDocsDependencies(
    '.readthedocs.yaml',
    `
build:
  tools:
    python: 3
    nodejs: latest
    rust: latest
    golang: latest
    ruby: latest
`,
  );

  assert.deepEqual(dependencies, []);
});

test('uses only numeric Read the Docs tool versions from its schema', async () => {
  const schema = {
    properties: {
      build: {
        properties: {
          tools: {
            properties: {
              nodejs: {
                enum: ['20', '22', '22.1', 'latest'],
              },
              python: {
                enum: ['3', '3.13', '3.14', 'latest'],
              },
              ruby: {
                enum: ['1.2', '1.3', 'latest'],
              },
            },
          },
        },
      },
    },
  };

  for (const [packageName, expectedVersions] of [
    ['nodejs', ['20', '22']],
    ['python', ['3.13', '3.14']],
    ['ruby', ['1.2', '1.3']],
  ]) {
    const transformed = await transformReadTheDocsSchema('readthedocs-tools', packageName, schema);
    assert.deepEqual(transformed.releases.map(release => release.version), expectedVersions);
    assert.equal(transformed.sourceUrl, 'https://github.com/readthedocs/readthedocs.org');
  }
});

test('extracts and updates pinned Read the Docs Ubuntu build images', async () => {
  const fileName = '.readthedocs.yaml';
  const content = `
version: 2
build:
  os: ubuntu-24.04  # Keep an inline comment.
  tools:
    python: "3.14"
`;
  const dependency = extractReadTheDocsDependencies(fileName, content)
    .find(item => item.depName === 'readthedocs/ubuntu');

  assert.deepEqual(
    summarizeDependency(dependency),
    expectedDependency(
      '24.04',
      'custom.readthedocs-os',
      'readthedocs/ubuntu',
      'os',
      'loose',
    ),
  );

  const transformed = await transformReadTheDocsSchema('readthedocs-os', 'os', {
    properties: {
      build: {
        properties: {
          os: {
            enum: ['ubuntu-22.04', 'ubuntu-24.04', 'ubuntu-26.04', 'ubuntu-lts-latest'],
          },
        },
      },
    },
  });
  const [update] = filterVersions(
    dependency,
    dependency.currentValue,
    undefined,
    transformed.releases,
    looseVersioning,
  );

  assert.equal(update.version, '26.04');
  const updatedContent = applyExtractedUpdate(content, dependency, update.version);
  assert.match(updatedContent, /os: ubuntu-26\.04  # Keep an inline comment\./);
  const updatedDependency = extractReadTheDocsDependencies(fileName, updatedContent)
    .find(item => item.depName === dependency.depName);
  assert.equal(updatedDependency.currentValue, '26.04');
});

test('ignores moving Read the Docs Ubuntu build image aliases', () => {
  const dependencies = extractReadTheDocsDependencies(
    '.readthedocs.yaml',
    `
build:
  os: ubuntu-lts-latest
`,
  );

  assert.deepEqual(dependencies, []);
});

test('uses only pinned Read the Docs Ubuntu images from its schema', async () => {
  const transformed = await transformReadTheDocsSchema('readthedocs-os', 'os', {
    properties: {
      build: {
        properties: {
          os: {
            enum: ['ubuntu-20.04', 'ubuntu-22.04', 'ubuntu-lts-latest'],
          },
        },
      },
    },
  });

  assert.deepEqual(transformed.releases.map(release => release.version), ['20.04', '22.04']);
  assert.equal(transformed.sourceUrl, 'https://github.com/readthedocs/readthedocs.org');
});

function nextTestVersion(currentValue) {
  const match = /^(.*?)(\d+)$/.exec(currentValue);
  assert.ok(match, `Expected a version ending in a number: ${currentValue}`);

  return `${match[1]}${BigInt(match[2]) + 1n}`;
}

function applyExtractedUpdate(content, dependency, newValue) {
  assert.ok(dependency.replaceString, 'Expected Renovate to provide a replaceString');
  const updatedReplaceString = dependency.replaceString.replace(dependency.currentValue, newValue);
  assert.notEqual(updatedReplaceString, dependency.replaceString);

  return content.replaceAll(dependency.replaceString, updatedReplaceString);
}

test('extracts and updates versioned npm CDN URLs from supported file types', () => {
  const cases = [
    {
      fileName: 'docs/source/conf.py',
      content: `
html_css_files = [
    'https://cdn.jsdelivr.net/npm/@lizardbyte/shared-web@1.2.3/dist/styles.css',
]
`,
      expected: [['@lizardbyte/shared-web', '1.2.3']],
    },
    {
      fileName: 'assets/js/projects.js',
      content: `
const sharedWeb = 'https://cdn.jsdelivr.net/npm/@lizardbyte/shared-web@v2.3.4';
const icon = 'https://cdn.jsdelivr.net/npm/simple-icons@v15/icons/readthedocs.svg';
`,
      expected: [
        ['@lizardbyte/shared-web', 'v2.3.4'],
        ['simple-icons', 'v15'],
      ],
    },
    {
      fileName: 'apps/moonlight/client.json',
      content: '{"src":"https://cdn.jsdelivr.net/npm/simple-icons@13/icons/example.svg"}',
      expected: [['simple-icons', '13']],
    },
    {
      fileName: '_includes/commentbox.html',
      content: '<script src="https://unpkg.com/commentbox.io@2.1.0/dist/commentBox.min.js"></script>',
      expected: [['commentbox.io', '2.1.0']],
    },
    {
      fileName: 'jsdoc.config.js',
      content: `
module.exports = {
  templates: {
    dockle: {
      extraJavascript: ['https://cdn.jsdelivr.net/npm/@lizardbyte/shared-web@1.2.3/dist/crowdin.js'],
      extraStylesheets: ['https://cdn.jsdelivr.net/npm/@lizardbyte/shared-web@1.2.3/dist/crowdin-dockle-css.css'],
    },
  },
};`,
      expected: [
        ['@lizardbyte/shared-web', '1.2.3'],
        ['@lizardbyte/shared-web', '1.2.3'],
      ],
    },
  ];

  for (const {fileName, content, expected} of cases) {
    const dependencies = extractNpmDependencies(sourceNpmCdnManager, fileName, content);
    const actual = dependencies.map(dependency => [
      dependency.depName,
      dependency.currentValue,
    ]);

    assert.deepEqual(actual, expected, fileName);

    let updatedContent = content;
    for (const dependency of dependencies) {
      updatedContent = applyExtractedUpdate(
        updatedContent,
        dependency,
        nextTestVersion(dependency.currentValue),
      );
    }
    const updated = extractNpmDependencies(sourceNpmCdnManager, fileName, updatedContent);
    assert.deepEqual(
      updated.map(dependency => [dependency.depName, dependency.currentValue]),
      expected.map(([depName, currentValue]) => [depName, nextTestVersion(currentValue)]),
      fileName,
    );
  }
});

test('extracts and can update every shared-web pin in this repository Dockle config', () => {
  const fileName = 'dockle.toml';
  const content = fs.readFileSync(fileName, 'utf8');
  const dependencies = extractNpmDependencies(
    sourceNpmCdnManager,
    fileName,
    content,
  ).filter(dependency => dependency.depName === '@lizardbyte/shared-web');

  const sourcePins = [...content.matchAll(
    /https:\/\/(?:cdn\.jsdelivr\.net\/npm|unpkg\.com)\/@lizardbyte\/shared-web@(?<version>v?\d[^/"'\s?#]*)/g,
  )];
  assert.ok(sourcePins.length > 0, 'Expected at least one shared-web pin');
  assert.equal(dependencies.length, sourcePins.length, 'Expected Renovate to extract every shared-web pin');
  assert.deepEqual(
    dependencies.map(dependency => dependency.currentValue),
    sourcePins.map(pin => pin.groups.version),
  );

  const currentVersions = new Set(dependencies.map(dependency => dependency.currentValue));
  assert.equal(currentVersions.size, 1, 'Expected every shared-web URL to use the same version');
  const currentValue = dependencies[0].currentValue;
  const newValue = nextTestVersion(currentValue);
  const updatedContent = applyExtractedUpdate(content, dependencies[0], newValue);
  const updatedDependencies = extractNpmDependencies(
    sourceNpmCdnManager,
    fileName,
    updatedContent,
  );

  assert.equal(updatedDependencies.length, dependencies.length);
  assert.ok(updatedDependencies.every(dependency => dependency.currentValue === newValue));
});

test('ignores moving tags and interpolated npm CDN versions', () => {
  const dependencies = extractNpmDependencies(
    sourceNpmCdnManager,
    'assets/js/example.js',
    `
const latest = 'https://cdn.jsdelivr.net/npm/@lizardbyte/shared-web@latest/dist/example.js';
const dynamic = \`https://cdn.jsdelivr.net/npm/@lizardbyte/gamepad-helper@\${gamepadHelperVersion}/example.js\`;
`,
  );

  assert.deepEqual(dependencies, []);
});

test('keeps commented Sphinx examples outside the selected Python path', () => {
  assert.equal(
    matchesManagerFilePattern('examples/sphinx/source/conf.py', sourceNpmCdnManager.managerFilePatterns),
    false,
  );
});

test('updates the cdnjs version and integrity together in Jekyll front matter', async t => {
  const config = mergeChildConfig(getConfig(), renovateConfig);
  const oldDigest = 'sha512-' + Buffer.alloc(64, 1).toString('base64');
  const newDigest = 'sha512-' + Buffer.alloc(64, 2).toString('base64');
  t.mock.method(CdnjsDatasource.prototype, 'getReleases', async () => ({
    releases: [{version: '4.3.1'}, {version: '4.4.0'}],
  }));
  t.mock.method(CdnjsDatasource.prototype, 'getDigest', async ({packageName}, version) => {
    assert.equal(packageName, 'plotly.js/plotly.min.js');
    return version === '4.4.0' ? newDigest : oldDigest;
  });

  const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'renovate-jekyll-'));
  const originalGlobalConfig = GlobalConfig.get();
  GlobalConfig.set({...originalGlobalConfig, localDir});
  t.after(() => {
    GlobalConfig.set(originalGlobalConfig);
    fs.rmSync(localDir, {recursive: true});
  });

  for (const [packageFile, quote, newline] of [
    ['gh-pages-template/index.html', '"', '\n'],
    ['roadmap.html', "'", '\r\n'],
    ['_config.yml', '', '\n'],
  ]) {
    const content = [
      '---',
      'scripts:',
      '  - src: "https://cdnjs.cloudflare.com/ajax/libs/plotly.js/4.3.1/plotly.min.js"',
      `    integrity: ${quote}${oldDigest}${quote}`,
      '  - src: "https://cdnjs.cloudflare.com/ajax/libs/jquery/4.1.0/jquery.min.js"',
      '---',
    ].join(newline);
    const manager = config.customManagers.find(item => matchesManagerFilePattern(packageFile, item.managerFilePatterns));
    const scan = extractRegexPackageFile(content, packageFile, manager);
    const [dependency, neighbor] = scan.deps;
    assert.equal(dependency.currentDigest, oldDigest, packageFile);
    assert.equal(neighbor.currentDigest, undefined);
    const options = {...config, ...scan, ...dependency, manager: 'regex', packageFile, depIndex: 0};
    const result = await lookupUpdates(options);
    const {val, err} = result.unwrap();
    assert.ifError(err);
    assert.equal(val.updates.length, 1);
    const updated = await doAutoReplace({...options, ...val.updates[0]}, content, false);
    assert.equal(updated, content.replace('4.3.1', '4.4.0').replace(oldDigest, newDigest));
  }
});

test('lists URLs and annotated pins in Jekyll data files under one dashboard entry', () => {
  const content = `
- href: "https://cdnjs.cloudflare.com/ajax/libs/normalize/3.0.1/normalize.min.css"
  sri: "sha384-example"
- icon_img: "https://cdn.jsdelivr.net/npm/bootstrap-icons@1.13.1/icons/windows.svg"
- name: SDK
  # renovate: datasource=github-tags depName=example/sdk
  # packageName=example/sdk-mirror
  # versioning=semver
  version: "v1.2.3"
`;

  for (const fileName of ['_data/versions.yaml', 'gh-pages-template/_data/nested/features.yml']) {
    const managers = renovateConfig.customManagers.filter(
      manager => matchesManagerFilePattern(fileName, manager.managerFilePatterns),
    );
    assert.equal(managers.length, 1, fileName);
    const extracted = extractRegexPackageFile(content, fileName, managers[0]);
    assert.deepEqual(extracted.deps.map(summarizeDependency), [
      expectedDependency('3.0.1', 'cdnjs', 'normalize', 'normalize/normalize.min.css', 'semver'),
      expectedDependency('1.13.1', 'npm', 'bootstrap-icons', 'bootstrap-icons', 'npm'),
      expectedDependency('v1.2.3', 'github-tags', 'example/sdk', 'example/sdk-mirror', 'semver'),
    ]);
    assert.equal(extracted.deps[0].currentDigest, 'sha384-example');
    const dashboard = PackageFiles.getDashboardMarkdownInternal(new Map([
      ['master', {regex: [{...extracted, packageFile: fileName}]}],
    ]));
    assert.equal(dashboard.split(`<summary>${fileName} (3)</summary>`).length, 2);
  }

  for (const fileName of ['_config.yml', 'gh-pages-template/_data/example.md', 'docs/example.md']) {
    const managers = renovateConfig.customManagers.filter(
      manager => matchesManagerFilePattern(fileName, manager.managerFilePatterns),
    );
    assert.equal(managers.length, 1, fileName);
    const extracted = extractRegexPackageFile(content, fileName, managers[0]);
    assert.deepEqual(extracted.deps.map(dep => dep.depName), ['normalize', 'bootstrap-icons'], fileName);
  }
});

test('extracts cdnjs imports from asset stylesheets', () => {
  const fileName = 'docs/assets/css/style.css';
  assert.ok(matchesManagerFilePattern(fileName, renovateConfig.cdnurl.managerFilePatterns));

  const dependencies = extractCdnUrlPackageFile(
    "@import '//cdnjs.cloudflare.com/ajax/libs/normalize/3.0.1/normalize.min.css';",
    fileName,
  ).deps;

  assert.deepEqual(
    dependencies.map(dependency => [dependency.depName, dependency.currentValue]),
    [['normalize', '3.0.1']],
  );
});


test('extracts Jellyfin runtime targets without updating Themerr SDK and EF baselines', () => {
  const manager = renovateConfig.customManagers.find(
    value => value.description?.includes('Update Themerr Jellyfin runtime validation targets'),
  );
  const fileName = 'src/jellyfin/compatibility.props';
  assert.ok(matchesManagerFilePattern(fileName, manager.managerFilePatterns));
  assert.equal(matchesManagerFilePattern('connectors/jellyfin/Themerr.Connector.csproj', manager.managerFilePatterns), false);
  const content = `
<Project>
  <JellyfinMinimumVersion>12.1.0</JellyfinMinimumVersion>
  <ConnectorEfCoreVersion>10.0.11</ConnectorEfCoreVersion>
  <JellyfinLatestVersion>10.11.11</JellyfinLatestVersion>
  <JellyfinLatestVersion>12.2</JellyfinLatestVersion>
</Project>
`;
  const dependencies = extractRegexPackageFile(content, fileName, manager).deps;
  assert.deepEqual(dependencies.map(value => value.currentValue), [
    '10.11.11',
    '12.2',
  ]);
  assert.ok(dependencies.every(value => value.datasource === 'docker' && value.depName === 'jellyfin/jellyfin'
    && value.packageName === 'jellyfin/jellyfin'));
  const updated = applyExtractedUpdate(content, dependencies[1], '12.3');
  assert.match(updated, /<JellyfinLatestVersion>12\.3<\/JellyfinLatestVersion>/);
  assert.match(updated, /<JellyfinMinimumVersion>12\.1\.0<\/JellyfinMinimumVersion>/);
  assert.match(updated, /<ConnectorEfCoreVersion>10\.0\.11<\/ConnectorEfCoreVersion>/);
});

test('limits Themerr Jellyfin runtime updates to stable hotfixes in their series', async () => {
  const manager = renovateConfig.customManagers.find(
    value => value.description?.includes('Update Themerr Jellyfin runtime validation targets'),
  );
  for (const [currentValue, releases, expected] of [
    [
      '10.11.11',
      [
        '10.11.12',
        '10.12.0',
        '12.2',
        '10.11.12-rc1',
      ],
      ['10.11.12'],
    ],
    [
      '12.2',
      [
        '12.3',
        '13.0',
        '12.3-rc1',
      ],
      ['12.3'],
    ],
  ]) {
    const [dependency] = extractRegexPackageFile(
      `<JellyfinLatestVersion>${currentValue}</JellyfinLatestVersion>`,
      'src/jellyfin/compatibility.props',
      manager,
    ).deps;
    const resolved = await applyPackageRules({
      ...dependency,
      repository: 'LizardByte/Themerr',
      packageFile: 'src/jellyfin/compatibility.props',
      packageRules: renovateConfig.packageRules,
    });
    assert.deepEqual(
      filterVersions(
        resolved,
        currentValue,
        undefined,
        releases.map(version => ({version})),
        getVersioning(resolved.versioning),
      ).map(value => value.version),
      expected,
    );
  }
});

test('pins Jellyfin SDK and EF only in Themerr connector projects', async () => {
  for (const depName of [
    'Jellyfin.Controller',
    'Microsoft.EntityFrameworkCore.Sqlite',
  ]) {
    for (const [repository, packageFile, disabled] of [
      [
        'LizardByte/Themerr',
        'connectors/jellyfin/Themerr.Connector.csproj',
        true,
      ],
      [
        'LizardByte/Themerr',
        'connectors/jellyfin.tests/Connector.Tests.csproj',
        true,
      ],
      [
        'LizardByte/Themerr-jellyfin',
        'connectors/jellyfin/Themerr.Connector.csproj',
        false,
      ],
      [
        'LizardByte/Themerr',
        'another-project/Example.csproj',
        false,
      ],
    ]) {
      const resolved = await applyPackageRules({
        depName,
        packageName: depName,
        repository,
        packageFile,
        packageRules: renovateConfig.packageRules,
      });
      assert.equal(resolved.enabled === false, disabled, `${repository}/${packageFile}: ${depName}`);
    }
  }
});


test('enables Ansible Docker image updates from task files', () => {
  assert.equal(renovateConfig.ansible?.enabled, true);
  const packageFile = 'roles/containers/tasks/main.yml';
  assert.ok(matchesManagerFilePattern(packageFile, ansibleDefaults.managerFilePatterns));
  const content = `
- name: Run nginx
  community.docker.docker_container:
    name: nginx
    image: nginx:1.27.0
`;
  const {deps} = extractAnsiblePackageFile(content, packageFile, renovateConfig.ansible);
  assert.deepEqual(
    deps.map(({depName, currentValue, datasource}) => ({depName, currentValue, datasource})),
    [{depName: 'nginx', currentValue: '1.27.0', datasource: 'docker'}],
  );
});

test('enables Ansible Galaxy collection updates from requirements.yml', () => {
  assert.equal(renovateConfig['ansible-galaxy']?.enabled, true);
  const packageFile = 'requirements.yml';
  assert.ok(matchesManagerFilePattern(packageFile, ansibleGalaxyDefaults.managerFilePatterns));
  const content = `
---
collections:
  - name: ansible.posix
    version: "1.6.2"
  - name: ansible.windows
    version: "2.8.0"
`;
  const {deps} = extractAnsibleGalaxyPackageFile(content, packageFile);
  assert.deepEqual(
    deps.map(({depName, currentValue, datasource}) => ({depName, currentValue, datasource})),
    [
      {depName: 'ansible.posix', currentValue: '1.6.2', datasource: 'galaxy-collection'},
      {depName: 'ansible.windows', currentValue: '2.8.0', datasource: 'galaxy-collection'},
    ],
  );
});

test('resolves existing consumer entry points through all split presets', async () => {
  const repositoryConfig = JSON.parse(fs.readFileSync('renovate.json', 'utf8'));
  for (const inputConfig of [
    rootConfig,
    repositoryConfig,
    {extends: ['github>LizardByte/.github:renovate-config']},
  ]) {
    const {config} = await resolveLocalPresets(inputConfig);
    assert.deepEqual(config.packageRules, renovateConfig.packageRules);
    assert.deepEqual(config.customManagers, renovateConfig.customManagers);
    assert.deepEqual(config.customDatasources, renovateConfig.customDatasources);
    assert.equal(config.ansible?.enabled, true);
    assert.equal(config['ansible-galaxy']?.enabled, true);
    assert.equal(config.dependencyDashboard?.enabled, true);
    assert.deepEqual(config.dependencyDashboard?.labels, ['dependencies']);
    assert.equal(config.timezone, 'America/New_York');
    assert.equal(config.forkProcessing, inputConfig.forkProcessing);
  }
});

test('preserves grouping and schedule overrides after resolving the split presets', async () => {
  for (const [dependency, expected] of [
    [
      {packageName: 'example-tool'},
      {groupName: undefined, separateMultipleMajor: true},
    ],
    [
      {packageName: 'example-tool', groupName: 'Existing group', separateMultipleMajor: false},
      {groupName: 'Existing group', separateMultipleMajor: false},
    ],
    [
      {packageName: 'tao', manager: 'cargo'},
      {groupName: 'tauri-apps', separateMajorMinor: false, separateMultipleMajor: false},
    ],
    [
      {packageName: 'tray-icon', manager: 'cargo'},
      {groupName: 'tauri-apps', separateMajorMinor: false, separateMultipleMajor: false},
    ],
    [
      {packageName: 'tray-icon', manager: 'npm'},
      {groupName: undefined, separateMultipleMajor: true},
    ],
    [
      {packageName: 'actions/checkout', manager: 'github-actions'},
      {groupName: 'Official GitHub Actions', separateMultipleMajor: false},
    ],
    [
      {packageName: 'docker/build-push-action', manager: 'github-actions'},
      {groupName: 'Docker Actions', separateMultipleMajor: false},
    ],
    [
      {packageName: 'example-tool', depType: 'devDependencies', updateType: 'minor'},
      {groupName: 'devDependencies (non-major)', separateMultipleMajor: true, schedule: ['* 1-7 * * 1']},
    ],
    [
      {packageName: '@highlightjs/cdn-assets', depType: 'devDependencies', updateType: 'minor'},
      {groupName: 'highlight.js', separateMultipleMajor: true, schedule: ['* 1-7 * * 1']},
    ],
    [
      {packageName: 'renovate', repository: 'LizardByte/.github', depType: 'devDependencies', updateType: 'minor'},
      {groupName: 'Renovate', separateMultipleMajor: false, schedule: ['* 1-7 * * 1']},
    ],
    [
      {packageName: 'renovate', repository: 'LizardByte/dockle'},
      {groupName: undefined, separateMultipleMajor: true},
    ],
    [
      {packageName: 'pytest', categories: ['python']},
      {groupName: 'pytest', separateMultipleMajor: false},
    ],
    [
      {packageName: 'jprm', categories: ['python']},
      {groupName: 'jprm', separateMultipleMajor: false},
    ],
  ]) {
    const resolved = await applyPackageRules({
      ...dependency,
      packageRules: renovateConfig.packageRules,
    });
    for (const [key, value] of Object.entries(expected)) {
      assert.deepEqual(resolved[key], value, `${dependency.packageName}: ${key}`);
    }
  }
});

test('applies monthly maintenance and update windows through the shared preset', async () => {
  const monthly = ['* 1-7 1-7 * 1'];
  assert.equal(renovateConfig.lockFileMaintenance.enabled, true);
  assert.deepEqual(renovateConfig.lockFileMaintenance.schedule, monthly);

  const config = {...mergeChildConfig(getConfig(), renovateConfig), repository: 'LizardByte/example'};
  for (const [packageName, manager, datasource] of [
    ['lucide', 'npm', 'npm'],
    ['lucide-react', 'npm', 'npm'],
    ['@lucide/vue', 'npm', 'npm'],
    ['lucide/lucide.min.js', 'regex', 'cdnjs'],
    ['lucide-icons/lucide', 'regex', 'github-tags'],
    ['fastapi', 'pep621', 'pypi'],
    ['fastapi', 'pip_requirements', 'pypi'],
    ['starlette', 'pep621', 'pypi'],
    ['astral-sh/setup-uv', 'github-actions', 'github-tags'],
  ]) {
    const resolved = await applyPackageRules({...config, packageName, manager, datasource});
    assert.deepEqual(resolved.schedule, monthly, packageName);
    assert.equal(resolved.updateNotScheduled, true, packageName);
    assert.equal(resolved.rebaseWhen, 'never', packageName);
  }

  const unrelatedPackage = await applyPackageRules({
    ...config,
    packageName: 'fastapi',
    manager: 'npm',
    datasource: 'npm',
  });
  assert.deepEqual(unrelatedPackage.schedule, config.schedule);
});

test('groups Vue I18n packages on one monthly branch in a consumer repository', async () => {
  const config = {
    ...mergeChildConfig(getConfig(), renovateConfig),
    errors: [],
    repository: 'LizardByte/example',
    warnings: [],
  };
  const packageNames = ['@intlify/message-compiler', 'vue-i18n'];
  const packageFile = 'package.json';
  const extracted = extractPackageJson({
    dependencies: Object.fromEntries(packageNames.map(name => [name, '11.7.2'])),
  }, packageFile);
  for (const dependency of extracted.deps) {
    normalizeDepNames(dependency);
    dependency.updates = [{updateType: 'patch', newValue: '11.7.3', newMajor: 11}];
  }
  const {branches} = await branchifyUpgrades(config, {npm: [{...extracted, packageFile}]});
  assert.equal(branches.length, 2);
  const maintenance = branches.find(branch => branch.isLockFileMaintenance);
  assert.deepEqual(maintenance?.schedule, ['* 1-7 1-7 * 1']);
  assert.equal(maintenance.updateNotScheduled, true);
  assert.equal(maintenance.rebaseWhen, 'never');
  const branch = branches.find(branch => !branch.isLockFileMaintenance);
  assert.equal(branch.groupName, 'Vue I18n');
  assert.deepEqual(branch.schedule, ['* 1-7 1-7 * 1']);
  assert.equal(branch.updateNotScheduled, true);
  assert.equal(branch.rebaseWhen, 'never');
  assert.deepEqual(branch.upgrades.map(upgrade => upgrade.packageName).sort(), packageNames);
});

test('groups FastAPI and SQLAlchemy with their companion packages in Python projects', async () => {
  const config = {
    ...mergeChildConfig(getConfig(), renovateConfig),
    errors: [],
    repository: 'LizardByte/example',
    warnings: [],
  };
  const deps = [
    ['fastapi', '0.169.1', '0.170.9', 'minor', 0],
    ['starlette', '1.11.1', '1.11.2', 'patch', 1],
    ['sqlalchemy', '2.1.9', '2.1.10', 'patch', 2],
    ['alembic', '1.20.0', '1.20.1', 'patch', 1],
  ].map(([name, currentVersion, newVersion, updateType, newMajor]) => ({
    depName: name,
    packageName: name,
    datasource: 'pypi',
    currentValue: `==${currentVersion}`,
    updates: [{updateType, newValue: `==${newVersion}`, newVersion, newMajor}],
  }));
  const {branches} = await branchifyUpgrades(config, {pep621: [{packageFile: 'pyproject.toml', deps}]});
  const updateBranches = branches.filter(branch => !branch.isLockFileMaintenance);
  assert.equal(updateBranches.length, 2);
  const packagesByGroup = Object.fromEntries(updateBranches.map(branch => [
    branch.groupName,
    branch.upgrades.map(upgrade => upgrade.packageName).sort(),
  ]));
  assert.deepEqual(packagesByGroup, {
    'FastAPI and Starlette': ['fastapi', 'starlette'],
    'SQLAlchemy and Alembic': ['alembic', 'sqlalchemy'],
  });
  assert.deepEqual(updateBranches.find(branch => branch.groupName === 'SQLAlchemy and Alembic').schedule, config.schedule);
});
