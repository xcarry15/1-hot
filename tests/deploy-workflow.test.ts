import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const PROJECT_ROOT = path.resolve(__dirname, '..');
const WORKFLOW = readFileSync(path.join(PROJECT_ROOT, '.github/workflows/deploy.yml'), 'utf8');
const EXPECTED_STEPS = [
  'Validate deployment secrets',
  'Guard manual workflow_dispatch',
  'Resolve deployment parameters',
  'Verify manual target is current master',
  'Checkout verified revision',
  'Setup Node.js for manual CI gates',
  'Install dependencies for manual CI gates',
  'Quality gates for manual dispatch',
  'Migration smoke for manual dispatch',
  'Production build for manual dispatch',
  'Verify target is current master or docs-only descendant',
  'Configure SSH',
  'Create release archive',
  'Upload and activate release',
  'Verify deployed revision',
];

function stepBlock(name: string): string {
  const lines = WORKFLOW.split('\n');
  const start = lines.findIndex((line) => line === `      - name: ${name}`);
  if (start < 0) return '';
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^      - name: /.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

function runScript(name: string): string {
  const lines = stepBlock(name).split('\n');
  const runIndex = lines.findIndex((line) => line === '        run: |');
  expect(runIndex, `missing run block in ${name}`).toBeGreaterThanOrEqual(0);
  const body: string[] = [];
  for (let i = runIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) {
      body.push('');
      continue;
    }
    if (!line.startsWith('          ')) break;
    body.push(line.slice(10));
  }
  return body.join('\n');
}

function runShell(script: string, env: Record<string, string> = {}): { status: number | null; output: string; stderr: string } {
  const tmp = mkdtempSync(path.join(tmpdir(), 'hot-deploy-workflow-'));
  const scriptPath = path.join(tmp, 'step.sh');
  const outputPath = path.join(tmp, 'github-output');
  writeFileSync(scriptPath, script);
  writeFileSync(outputPath, '');
  try {
    const result = spawnSync('bash', [scriptPath], {
      encoding: 'utf8',
      env: { NODE_ENV: 'test', PATH: process.env.PATH || '', GITHUB_OUTPUT: outputPath, ...env },
    });
    return {
      status: result.status,
      output: readFileSync(outputPath, 'utf8'),
      stderr: result.stderr || '',
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe('production deploy workflow guard', () => {
  it('keeps job serialization, environment, checkout and automatic call path', () => {
    expect(WORKFLOW).toMatch(/^on:\n  workflow_call:/m);
    expect(WORKFLOW).not.toMatch(/^concurrency:/m);
    expect(WORKFLOW).toContain('    concurrency:\n      group: production\n      cancel-in-progress: false');
    expect(WORKFLOW).toContain('    environment:\n      name: production');
    expect(stepBlock('Checkout verified revision')).toContain('fetch-depth: 0');
    expect(stepBlock('Checkout verified revision')).toContain('persist-credentials: false');
    expect(stepBlock('Checkout verified revision')).toContain('ref: ${{ github.sha }}');
    expect(stepBlock('Verify target is current master or docs-only descendant')).toContain('ALLOWED_DOCS');
    expect(stepBlock('Quality gates for manual dispatch')).toContain('npm test -- --maxWorkers=1');
    expect(stepBlock('Quality gates for manual dispatch')).not.toMatch(/^\s+npm test\s*$/m);
  });

  it('keeps exact step order and manual-only gating', () => {
    const names = [...WORKFLOW.matchAll(/^      - name: (.+)$/gm)].map((m) => m[1]);
    expect(names).toEqual(EXPECTED_STEPS);
    const manualOnly = [
      'Guard manual workflow_dispatch',
      'Verify manual target is current master',
      'Setup Node.js for manual CI gates',
      'Install dependencies for manual CI gates',
      'Quality gates for manual dispatch',
      'Migration smoke for manual dispatch',
      'Production build for manual dispatch',
    ];
    for (const name of manualOnly) {
      expect(stepBlock(name), name).toContain("    if: github.event_name == 'workflow_dispatch'");
    }
    for (const name of EXPECTED_STEPS.filter((item) => !manualOnly.includes(item))) {
      expect(stepBlock(name), name).not.toContain('    if:');
    }
  });

  it('scopes credentials and manual inputs to the steps that need them', () => {
    expect(WORKFLOW).not.toMatch(/^    env:/m);
    const allowedSecrets = new Set(['Validate deployment secrets', 'Configure SSH', 'Upload and activate release']);
    const allowedInputs = new Set(['Guard manual workflow_dispatch']);
    for (const name of EXPECTED_STEPS) {
      const block = stepBlock(name);
      if (!allowedSecrets.has(name)) {
        expect(block, name).not.toMatch(/DEPLOY_(?:HOST|USER|SSH_KEY|KNOWN_HOSTS|PORT)|secrets\.|vars\.DEPLOY_/);
      }
      if (!allowedInputs.has(name)) {
        expect(block, name).not.toContain('inputs.');
      }
      if (['Setup Node.js for manual CI gates', 'Install dependencies for manual CI gates', 'Quality gates for manual dispatch', 'Migration smoke for manual dispatch', 'Production build for manual dispatch', 'Create release archive', 'Verify deployed revision'].includes(name)) {
        expect(block, name).not.toMatch(/secrets\.|vars\.DEPLOY_|DEPLOY_SSH_KEY|DEPLOY_KNOWN_HOSTS|inputs\./);
      }
    }
    expect(stepBlock('Validate deployment secrets')).toContain('DEPLOY_SSH_KEY: ${{ secrets.DEPLOY_SSH_KEY }}');
    expect(stepBlock('Configure SSH')).toContain('DEPLOY_SSH_KEY: ${{ secrets.DEPLOY_SSH_KEY }}');
    expect(stepBlock('Configure SSH')).toContain('DEPLOY_KNOWN_HOSTS: ${{ vars.DEPLOY_KNOWN_HOSTS || secrets.DEPLOY_KNOWN_HOSTS }}');
    expect(stepBlock('Upload and activate release')).not.toContain('DEPLOY_SSH_KEY');
    expect(stepBlock('Upload and activate release')).not.toContain('DEPLOY_KNOWN_HOSTS');
    expect(stepBlock('Upload and activate release')).not.toContain('inputs.');
    expect((WORKFLOW.match(/secrets\.DEPLOY_SSH_KEY/g) || []).length).toBe(2);
    expect((WORKFLOW.match(/DEPLOY_KNOWN_HOSTS: \$\{\{/g) || []).length).toBe(2);
  });

  it('validates manual confirmations and reset inputs into constants only', () => {
    const guard = runScript('Guard manual workflow_dispatch');
    const valid = { GITHUB_REF: 'refs/heads/master', CI_GATE_CONFIRM: 'CI-PASSED', RESET_PRODUCTION_INPUT: 'no', RESET_PRODUCTION_CONFIRM: '' };
    const noReset = runShell(guard, valid);
    expect(noReset.status).toBe(0);
    expect(noReset.output).toContain('reset_mode=no\nreset_confirm=\n');
    const yesReset = runShell(guard, { ...valid, RESET_PRODUCTION_INPUT: 'yes', RESET_PRODUCTION_CONFIRM: 'RESET-PRODUCTION-DATA' });
    expect(yesReset.status).toBe(0);
    expect(yesReset.output).toContain('reset_mode=yes\nreset_confirm=RESET-PRODUCTION-DATA\n');
    for (const env of [
      { ...valid, GITHUB_REF: 'refs/heads/main' },
      { ...valid, CI_GATE_CONFIRM: '' },
      { ...valid, CI_GATE_CONFIRM: 'wrong' },
      { ...valid, RESET_PRODUCTION_INPUT: '' },
      { ...valid, RESET_PRODUCTION_INPUT: 'no; touch should-not-exist' },
      { ...valid, RESET_PRODUCTION_INPUT: 'yes', RESET_PRODUCTION_CONFIRM: '' },
      { ...valid, RESET_PRODUCTION_INPUT: 'yes', RESET_PRODUCTION_CONFIRM: 'wrong' },
      { ...valid, RESET_PRODUCTION_CONFIRM: 'unexpected' },
    ]) {
      const result = runShell(guard, env);
      expect(result.status, JSON.stringify(env)).not.toBe(0);
      expect(result.output).toBe('');
    }
    const resolve = runScript('Resolve deployment parameters');
    const auto = runShell(resolve, { EVENT_NAME: 'push' });
    expect(auto.status).toBe(0);
    expect(auto.output).toBe('reset_mode=no\nreset_confirm=\n');
    const manualYes = runShell(resolve, { EVENT_NAME: 'workflow_dispatch', GUARDED_RESET_MODE: 'yes', GUARDED_RESET_CONFIRM: 'RESET-PRODUCTION-DATA' });
    expect(manualYes.status).toBe(0);
    expect(manualYes.output).toBe('reset_mode=yes\nreset_confirm=RESET-PRODUCTION-DATA\n');
    const manualNo = runShell(resolve, { EVENT_NAME: 'workflow_dispatch', GUARDED_RESET_MODE: 'no', GUARDED_RESET_CONFIRM: '' });
    expect(manualNo.status).toBe(0);
    expect(manualNo.output).toBe('reset_mode=no\nreset_confirm=\n');
    const invalidResolveCases: Array<Record<string, string>> = [
      { EVENT_NAME: 'workflow_dispatch', GUARDED_RESET_MODE: '', GUARDED_RESET_CONFIRM: '' },
      { EVENT_NAME: 'workflow_dispatch', GUARDED_RESET_MODE: 'no', GUARDED_RESET_CONFIRM: 'RESET-PRODUCTION-DATA' },
      { EVENT_NAME: 'workflow_dispatch', GUARDED_RESET_MODE: 'yes', GUARDED_RESET_CONFIRM: '' },
      { EVENT_NAME: 'push', GUARDED_RESET_MODE: 'yes', GUARDED_RESET_CONFIRM: 'RESET-PRODUCTION-DATA' },
      { EVENT_NAME: 'pull_request' },
    ];
    for (const env of invalidResolveCases) {
      expect(runShell(resolve, env).status, JSON.stringify(env)).not.toBe(0);
    }
    const upload = stepBlock('Upload and activate release');
    expect(upload).toContain('RESET_MODE: ${{ steps.params.outputs.reset_mode }}');
    expect(upload).toContain('RESET_CONFIRM: ${{ steps.params.outputs.reset_confirm }}');
    expect(upload).toContain("yes:RESET-PRODUCTION-DATA)\n              reset_env=\"RESET_PRODUCTION='yes' RESET_PRODUCTION_CONFIRM='RESET-PRODUCTION-DATA'\"");
    expect(upload).toContain("no:)\n              reset_env=\"RESET_PRODUCTION='no' RESET_PRODUCTION_CONFIRM=''\"");
    expect(upload).toContain("remote \"APP_DIR='$APP_DIR' APP_NAME='$APP_NAME' RELEASE_ARCHIVE='$stage/release.tgz' $reset_env bash -s\"");
    expect(upload).not.toContain("RESET_PRODUCTION_CONFIRM='$RESET_CONFIRM'");
    expect(upload).not.toContain('${{ inputs.');
  });
});
