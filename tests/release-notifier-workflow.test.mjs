import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const workflow = fs.readFileSync('.github/workflows/__call-release-notifier.yml', 'utf8').replaceAll('\r\n', '\n');
const createBlogStart = workflow.indexOf('      - name: Create blog post');
const createBlogEnd = workflow.indexOf('      - name: Create/Update Pull Request', createBlogStart);
const createBlogStep = workflow.slice(createBlogStart, createBlogEnd);
const runScript = createBlogStep.slice(createBlogStep.indexOf('        run: |'));

test('create blog post does not interpolate release data into its shell script', () => {
  assert.notEqual(createBlogStart, -1);
  assert.notEqual(createBlogEnd, -1);

  assert.match(createBlogStep, /RELEASE_BODY: \$\{\{ github\.event\.release\.body \}\}/);
  assert.match(createBlogStep, /REPOSITORY: \$\{\{ github\.repository \}\}/);
  assert.match(createBlogStep, /REPOSITORY_NAME: \$\{\{ github\.event\.repository\.name \}\}/);
  assert.match(createBlogStep, /TAG_NAME: \$\{\{ github\.event\.release\.tag_name \}\}/);
  assert.doesNotMatch(runScript, /\$\{\{\s*github\./);
  assert.match(runScript, /printf '%s\\n' "\$\{RELEASE_BODY\}" >> "\$\{file_name\}"/);
});

test('release posts use Jackal repository, badge and thumbnail fields', () => {
  assert.match(runScript, /echo "github_repository: \$\{REPOSITORY\}"/);
  assert.match(runScript, /echo "github_badges:"\s+echo "  - follow"\s+echo "  - forks"\s+echo "  - stars"/);
  assert.match(runScript, /echo "tags:"\s+echo "  - release"\s+echo "  - \$\{repo_lower\}"/);
  assert.match(runScript, /echo "thumbnail: \$\{thumbnail_url\}"/);
  assert.match(runScript, /echo "share_image: \$\{thumbnail_url\}"/);
  assert.doesNotMatch(runScript, /echo "(?:gh-repo|gh-badge|thumbnail-img):/);
});

test('the pytest environment and banner renderer use the interpreter selected by setup-python', () => {
  const ci = fs.readFileSync('.github/workflows/__ci-tests.yml', 'utf8');
  for (const [source, command] of [[ci, 'Install Python dependencies'], [workflow, 'Create blog post']]) {
    const steps = source.split('      - name: ');
    const setup = steps.find(step => step.startsWith('Set up Python'));
    assert.match(setup, /id: setup-python/);
    assert.match(setup, /uses: actions\/setup-python@/);
    const step = steps.find(step => step.startsWith(command));
    assert.ok(step.includes('UV_PYTHON: ${{ steps.setup-python.outputs.python-path }}'));
    assert.doesNotMatch(step, /--python[ =]/);
  }
});

test('the release banner and blog post are prepared together using the shared renderer', () => {
  const steps = workflow.split('      - name: ');
  const gated = ['Checkout blog', 'Checkout shared banner renderer', 'Set up Python', 'Set up uv', 'Create blog post'];
  for (const name of gated) {
    const step = steps.find(source => source.startsWith(name));
    assert.match(step, /steps\.check-profile\.outputs\.enabled == 'true' &&/);
    assert.match(step, /steps\.check-release\.outputs\.isLatestRelease == 'true'/);
  }
  const shared = steps.find(source => source.startsWith('Checkout shared banner renderer'));
  assert.match(shared, /repository: LizardByte\/\.github/);
  assert.match(shared, /ref: .*workflow_sha/);
  assert.match(shared, /path: shared/);
  assert.match(shared, /\/branding\/banner-generator\//);
  assert.match(shared, /\/branding\/logos\/logo\.svg/);
  assert.match(shared, /\/pyproject\.toml/);
  assert.match(shared, /\/uv\.lock/);
  assert.match(steps.find(source => source.startsWith('Checkout blog')), /path: blog/);
  assert.match(createBlogStep, /working-directory: blog/);
  assert.match(steps.find(source => source.startsWith('Create/Update Pull Request')), /path: blog/);
  assert.ok(runScript.includes('thumbnail_url="/assets/img/banners/releases/${repo_lower}/v${semver}.png"'));
  assert.ok(runScript.includes('"${RELEASE_BODY}" | uv run --project ../shared --locked --only-group banners'));
  assert.ok(runScript.includes('../shared/branding/banner-generator/render.py "${REPOSITORY}"'));
  assert.ok(runScript.includes('--version "${tag_name}" --release-notes - --output ".${thumbnail_url}"'));
  assert.doesNotMatch(runScript, /openGraphImages/);
});
