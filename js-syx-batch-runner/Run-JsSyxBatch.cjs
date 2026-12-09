#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

function parseArgs(argv) {
  const result = {
    manifest: 'js-syx-batch-runner/targets-smoke.csv',
    target: null,
    outputDir: 'results',
    workDir: '.work',
    repeat: 1,
    keepWork: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--keep-work') {
      result.keepWork = true;
      continue;
    }
    if (arg === '--help') {
      console.log('Usage: node Run-JsSyxBatch.cjs [--manifest FILE] [--target ID] [--repeat N] [--output-dir DIR] [--work-dir DIR] [--keep-work]');
      process.exit(0);
    }
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    if (arg === '--manifest') result.manifest = value;
    else if (arg === '--target') result.target = value;
    else if (arg === '--output-dir') result.outputDir = value;
    else if (arg === '--work-dir') result.workDir = value;
    else if (arg === '--repeat') result.repeat = Number(value);
    else throw new Error(`Unknown argument: ${arg}`);
    i += 1;
  }
  if (!Number.isInteger(result.repeat) || result.repeat < 1 || result.repeat > 100) {
    throw new Error('--repeat must be an integer from 1 to 100');
  }
  return result;
}

function parseCsv(source) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"' && source[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field.replace(/\r$/, ''));
      if (row.some((item) => item.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (quoted) throw new Error('CSV has an unterminated quoted field');
  if (field.length > 0 || row.length > 0) {
    row.push(field.replace(/\r$/, ''));
    if (row.some((item) => item.trim() !== '')) rows.push(row);
  }
  if (rows.length < 2) throw new Error('CSV must contain a header and at least one target row');
  const headers = rows[0].map((value) => value.trim());
  return rows.slice(1).map((values, index) => {
    const record = {};
    headers.forEach((header, column) => { record[header] = (values[column] ?? '').trim(); });
    record.__line = index + 2;
    return record;
  });
}

function csvEscape(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function safeName(value) {
  return String(value).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '') || 'target';
}

function gitOutput(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || `git exited ${result.status}`).trim());
  return result.stdout.trim();
}

function runCommand(command, cwd, logPath, label) {
  return new Promise((resolve) => {
    const started = performance.now();
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const log = fs.createWriteStream(logPath, { flags: 'w' });
    console.log(`\n========== ${label} ==========`);
    console.log(`cwd: ${cwd}`);
    console.log(`cmd: ${command}`);
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      env: { ...process.env, CI: process.env.CI || '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let spawnError = null;
    const forward = (stream, prefix) => stream.on('data', (chunk) => {
      log.write(chunk);
      const text = chunk.toString();
      for (const line of text.split(/(?<=\n)/)) {
        if (line.length) process[prefix].write(line);
      }
    });
    forward(child.stdout, 'stdout');
    forward(child.stderr, 'stderr');
    child.on('error', (error) => { spawnError = error; });
    child.on('close', (code, signal) => {
      log.end();
      const seconds = (performance.now() - started) / 1000;
      const exitCode = code === null ? 1 : code;
      console.log(`\n[${label}] exit=${exitCode} elapsed=${seconds.toFixed(3)}s${signal ? ` signal=${signal}` : ''}`);
      resolve({ seconds, exitCode, signal: signal || '', error: spawnError ? spawnError.message : '' });
    });
  });
}

function roundSeconds(value) {
  return value === null || value === undefined ? null : Number(value.toFixed(3));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const manifestPath = path.resolve(args.manifest);
  if (!fs.existsSync(manifestPath)) throw new Error(`Manifest not found: ${manifestPath}`);
  const targets = parseCsv(fs.readFileSync(manifestPath, 'utf8'));
  const required = ['target_id', 'repository_url', 'project_directory', 'install_command', 'build_command', 'test_command'];
  const headers = fs.readFileSync(manifestPath, 'utf8').split(/\r?\n/, 1)[0].split(',').map((h) => h.trim());
  for (const column of required) {
    if (!headers.includes(column)) throw new Error(`Manifest is missing required column: ${column}`);
  }
  const selected = args.target ? targets.filter((row) => row.target_id === args.target) : targets;
  if (selected.length === 0) throw new Error(`No target found for --target ${args.target}`);
  if (selected.length > 1 && !args.target) {
    console.log(`Running ${selected.length} manifest targets sequentially.`);
  }

  const outputRoot = path.resolve(args.outputDir);
  fs.mkdirSync(outputRoot, { recursive: true });
  const allResults = [];
  let overallFailure = false;

  for (const target of selected) {
    const targetId = target.target_id;
    if (!targetId) throw new Error(`CSV line ${target.__line}: target_id is empty`);
    const localMode = ['local', '.'].includes((target.repository_url || '').toLowerCase());
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const runName = `${safeName(targetId)}-${stamp}`;
    const resultDir = path.join(outputRoot, runName);
    fs.mkdirSync(resultDir, { recursive: true });

    const workRoot = path.resolve(args.workDir);
    fs.mkdirSync(workRoot, { recursive: true });
    const tempDir = fs.mkdtempSync(path.join(workRoot, `${safeName(targetId)}-`));
    const cloneDir = path.join(tempDir, 'repo');
    let projectDir = null;
    let failurePhase = '';
    let failureMessage = '';
    let failureExitCode = null;
    const timings = { clone_seconds: 0, checkout_seconds: 0, install_seconds: 0, build_seconds: 0, test_seconds_total: 0 };
    const repeatCount = args.repeat;
    const testCountPerRun = Number(target.test_count || '1');
    if (!Number.isInteger(testCountPerRun) || testCountPerRun < 1) {
      throw new Error(`CSV line ${target.__line}: test_count must be a positive integer`);
    }

    const startedAt = new Date().toISOString();
    const totalStarted = performance.now();
    let checkedOutSha = '';
    let hostPath = '';
    let status = 'SUCCESS';

    try {
      if (localMode) {
        hostPath = process.cwd();
        checkedOutSha = gitOutput(['rev-parse', 'HEAD'], hostPath);
        if (target.commit_sha && target.commit_sha !== 'HEAD' && target.commit_sha !== checkedOutSha) {
          throw new Error(`Local checkout SHA mismatch: expected ${target.commit_sha}, actual ${checkedOutSha}`);
        }
      } else {
        if (!target.commit_sha || !/^[0-9a-f]{7,40}$/i.test(target.commit_sha)) {
          throw new Error(`CSV line ${target.__line}: commit_sha must be a 7-40 character Git SHA`);
        }
        const clone = await runCommand(`git clone --no-checkout --quiet ${JSON.stringify(target.repository_url)} ${JSON.stringify(cloneDir)}`, process.cwd(), path.join(resultDir, 'clone.log'), 'clone');
        timings.clone_seconds = clone.seconds;
        if (clone.exitCode !== 0) throw Object.assign(new Error(clone.error || 'git clone failed'), { phase: 'clone', exitCode: clone.exitCode });
        const checkout = await runCommand(`git checkout --detach ${target.commit_sha}`, cloneDir, path.join(resultDir, 'checkout.log'), 'checkout');
        timings.checkout_seconds = checkout.seconds;
        if (checkout.exitCode !== 0) throw Object.assign(new Error(checkout.error || 'git checkout failed'), { phase: 'checkout', exitCode: checkout.exitCode });
        checkedOutSha = gitOutput(['rev-parse', 'HEAD'], cloneDir);
        if (!checkedOutSha.startsWith(target.commit_sha.toLowerCase())) {
          throw new Error(`Checked out SHA mismatch: requested ${target.commit_sha}, got ${checkedOutSha}`);
        }
        hostPath = cloneDir;
      }

      const relativeProject = target.project_directory || '.';
      projectDir = path.resolve(hostPath, relativeProject);
      const relativeFromRepo = path.relative(hostPath, projectDir);
      if (relativeFromRepo.startsWith('..') || path.isAbsolute(relativeFromRepo)) {
        throw new Error(`project_directory must stay inside the repository: ${relativeProject}`);
      }
      if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) {
        throw new Error(`project_directory does not exist: ${projectDir}`);
      }

      const phases = [
        ['install_command', 'install', 'install_seconds'],
        ['build_command', 'build', 'build_seconds'],
      ];
      for (const [column, label, timingKey] of phases) {
        const command = target[column];
        if (!command) continue;
        const result = await runCommand(command, projectDir, path.join(resultDir, `${label}.log`), label);
        timings[timingKey] = result.seconds;
        if (result.exitCode !== 0) throw Object.assign(new Error(result.error || `${label} command failed`), { phase: label, exitCode: result.exitCode });
      }

      if (!target.test_command) throw new Error('test_command is empty');
      for (let index = 1; index <= repeatCount; index += 1) {
        const logName = `test-${String(index).padStart(3, '0')}.log`;
        const result = await runCommand(target.test_command, projectDir, path.join(resultDir, logName), `test ${index}/${repeatCount}`);
        timings.test_seconds_total += result.seconds;
        if (result.exitCode !== 0) throw Object.assign(new Error(result.error || `test command failed on repetition ${index}`), { phase: 'test', exitCode: result.exitCode });
      }
    } catch (error) {
      status = 'ERROR';
      failurePhase = error.phase || 'setup';
      failureMessage = error.message || String(error);
      failureExitCode = Number.isInteger(error.exitCode) ? error.exitCode : 1;
      overallFailure = true;
      console.error(`\n[${targetId}] FAILED during ${failurePhase}: ${failureMessage}`);
    }

    const totalSeconds = (performance.now() - totalStarted) / 1000;
    const totalExecutedTests = status === 'SUCCESS' ? repeatCount * testCountPerRun : 0;
    const secondsPerTest = totalExecutedTests > 0 ? timings.test_seconds_total / totalExecutedTests : null;
    const summary = {
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      target_id: targetId,
      project_type: target.project_type || '',
      test_runner: target.test_runner || '',
      repository_url: target.repository_url,
      requested_commit_sha: target.commit_sha || 'local HEAD',
      checked_out_commit_sha: checkedOutSha,
      project_directory: target.project_directory || '.',
      host_os: os.type(),
      host_os_release: os.release(),
      host_arch: os.arch(),
      node_version: process.version,
      node_platform: process.platform,
      node_arch: process.arch,
      cpu_model: os.cpus()[0]?.model || '',
      cpu_count: os.cpus().length,
      github_actions: process.env.GITHUB_ACTIONS === 'true',
      runner_name: process.env.RUNNER_NAME || '',
      timings_seconds: {
        ...Object.fromEntries(Object.entries(timings).map(([key, value]) => [key, roundSeconds(value)])),
        total_script_seconds: roundSeconds(totalSeconds),
        average_seconds_per_test: roundSeconds(secondsPerTest),
      },
      test_repeat_count: repeatCount,
      test_count_per_run: testCountPerRun,
      total_test_executions: totalExecutedTests,
      status,
      failure_phase: failurePhase,
      failure_exit_code: failureExitCode,
      failure_message: failureMessage,
      work_directory_preserved: args.keepWork && !localMode,
      work_directory: args.keepWork && !localMode ? tempDir : '',
    };

    fs.writeFileSync(path.join(resultDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    const flat = {
      started_at: summary.started_at,
      target_id: summary.target_id,
      project_type: summary.project_type,
      test_runner: summary.test_runner,
      repository_url: summary.repository_url,
      checked_out_commit_sha: summary.checked_out_commit_sha,
      host_os: summary.host_os,
      host_os_release: summary.host_os_release,
      host_arch: summary.host_arch,
      node_version: summary.node_version,
      node_platform: summary.node_platform,
      node_arch: summary.node_arch,
      github_actions: summary.github_actions,
      clone_seconds: summary.timings_seconds.clone_seconds,
      checkout_seconds: summary.timings_seconds.checkout_seconds,
      install_seconds: summary.timings_seconds.install_seconds,
      build_seconds: summary.timings_seconds.build_seconds,
      test_seconds_total: summary.timings_seconds.test_seconds_total,
      average_seconds_per_test: summary.timings_seconds.average_seconds_per_test,
      test_repeat_count: summary.test_repeat_count,
      test_count_per_run: summary.test_count_per_run,
      total_test_executions: summary.total_test_executions,
      total_script_seconds: summary.timings_seconds.total_script_seconds,
      status: summary.status,
      failure_phase: summary.failure_phase,
      failure_exit_code: summary.failure_exit_code,
    };
    const resultCsv = `${Object.keys(flat).join(',')}\n${Object.values(flat).map(csvEscape).join(',')}\n`;
    fs.writeFileSync(path.join(resultDir, 'summary.csv'), resultCsv, 'utf8');
    allResults.push({ resultDir, summary });

    console.log(`\n[${targetId}] status=${status}`);
    console.log(`Test elapsed (total): ${summary.timings_seconds.test_seconds_total}s`);
    console.log(`Average per test: ${summary.timings_seconds.average_seconds_per_test ?? 'N/A'}s`);
    console.log(`Report: ${path.join(resultDir, 'summary.json')}`);

    if (!args.keepWork && !localMode) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  const indexPath = path.join(outputRoot, `batch-summary-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(indexPath, `${JSON.stringify(allResults.map((item) => item.summary), null, 2)}\n`, 'utf8');
  console.log(`\nBatch summary: ${indexPath}`);
  if (overallFailure) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 2;
});
