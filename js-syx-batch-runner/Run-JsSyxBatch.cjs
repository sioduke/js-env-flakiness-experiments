#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const applyTargetExecutionAssistance = require('./jquery-karma-timeout-assistance.cjs');

const RUNNER_REVISION = 'v10.6-meteor-windows-setup-cache-and-repeat-results';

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

function nodeOptionsPathArgument(value) {
  // Node.js 8's NODE_OPTIONS parser does not remove shell-style quotes. Pass
  // the path as a bare argument, as required by the bundled Meteor runtime.
  // Use forward slashes so Windows drive paths remain valid without escaping.
  return String(value).replace(/\\/g, '/');
}

function meteorTlsEnvOverrides(preloadPath, phase) {
  const preloadArgument = nodeOptionsPathArgument(preloadPath);
  if (/\\s/.test(preloadArgument)) {
    throw Object.assign(
      new Error('Meteor TLS preload path contains whitespace; Node.js 8 NODE_OPTIONS cannot parse quoted paths. Use a work directory without spaces.'),
      { phase, exitCode: 1 },
    );
  }
  const requireOption = '--require ' + preloadArgument;
  return {
    NODE_OPTIONS: [process.env.NODE_OPTIONS, requireOption].filter(Boolean).join(' '),
  };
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

function runCommand(command, cwd, logPath, label, envOverrides = {}) {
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
      env: { ...process.env, CI: process.env.CI || '1', ...envOverrides },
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
      // Wait until the log stream is fully flushed before resolving. The caller
      // may inspect the test log to classify known historical harness failures.
      log.end(() => {
        const seconds = (performance.now() - started) / 1000;
        const exitCode = code === null ? 1 : code;
        console.log(`\n[${label}] exit=${exitCode} elapsed=${seconds.toFixed(3)}s${signal ? ` signal=${signal}` : ''}`);
        resolve({
          seconds,
          exitCode,
          signal: signal || '',
          error: spawnError ? spawnError.message : '',
          logPath,
        });
      });
    });
  });
}

function roundSeconds(value) {
  return value === null || value === undefined ? null : Number(value.toFixed(3));
}

/**
 * Identify only known failures emitted by the historical Node.js test helper.
 * These are not test assertion failures: older test/common helpers are
 * incompatible with globals exposed by the selected modern Node.js runtime.
 *
 * Do not classify by wording alone. Require a stack reference to either
 * test/common.js (older Node.js test trees) or test/common/index.js (newer
 * layout), so unrelated tests that print similar text are not misclassified.
 */
function classifyHistoricalHarnessFailure(logPath) {
  let output;
  try {
    output = fs.readFileSync(logPath, 'utf8');
  } catch {
    return null;
  }

  const referencesHistoricalCommon = /test[\\/]common(?:[\\/]index)?\.js(?::\d+(?::\d+)?)?/i.test(output);
  if (!referencesHistoricalCommon) return null;

  // Node.js test revisions use different messages for the same global-list
  // check: "Unexpected global(s) found:" or "Unknown globals: [...]".
  const unexpectedGlobals = output.match(/Unexpected global\(s\) found:[^\r\n]*/i);
  const unknownGlobals = output.match(/Unknown globals?(?: found)?:\s*\[[\s\S]{0,1000}?\]/i)
    || output.match(/Unknown globals?(?: found)?:[^\r\n]*/i);
  const globalCheckEvidence = unexpectedGlobals?.[0] || unknownGlobals?.[0] || '';
  if (globalCheckEvidence) {
    const evidence = globalCheckEvidence.replace(/\s+/g, ' ').trim();
    return {
      status: 'HARNESS_INCOMPATIBLE',
      category: 'LEGACY_GLOBAL_LEAK_CHECK',
      message: 'The historical Node.js test/common global-list check rejected globals exposed by the selected runtime. The original helper was left unchanged.',
      evidence,
    };
  }

  if (/No such module:\s*timer_wrap/i.test(output)) {
    const evidence = output.match(/No such module:\s*timer_wrap/i)?.[0] || '';
    return {
      status: 'HARNESS_INCOMPATIBLE',
      category: 'LEGACY_TEST_HELPER_API_REMOVED',
      message: 'The historical Node.js test/common helper requires the removed timer_wrap internal binding. No compatibility shim was applied.',
      evidence,
    };
  }

  return null;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  console.log(`Runner revision: ${RUNNER_REVISION}`);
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
  let overallIncomplete = false;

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
    const isMeteorToolSelfTest = target.project_type === 'meteor-tool-self-test';
    const meteorTlsPreloadPath = isMeteorToolSelfTest
      ? path.join(tempDir, 'meteor-tls-ecdh-preload.js')
      : '';
    const setupAssistance = isMeteorToolSelfTest ? {
      type: 'METEOR_TLS_ECDH_CURVE_OVERRIDE',
      scope: 'install_and_test_phases',
      applies_to_node_major: 8,
      ecdh_curve: 'prime256v1:secp384r1',
      preload_file: path.basename(meteorTlsPreloadPath),
      meteor_optimistic_caching: {
        install: process.platform === 'win32' ? 'disabled' : 'default',
        test: 'default',
      },
    } : null;
    let projectDir = null;
    let failurePhase = '';
    let failureCategory = '';
    let failureEvidence = '';
    let failureLog = '';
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
    const testAttempts = [];

    try {
      if (meteorTlsPreloadPath) {
        const preloadSource = [
          "'use strict';",
          "",
          "var tls = require('tls');",
          "var nodeMajor = Number(process.versions.node.split('.')[0]);",
          "if (nodeMajor === 8) {",
          "  tls.DEFAULT_ECDH_CURVE = 'prime256v1:secp384r1';",
          "  console.error('[js-syx Meteor TLS assistance] node=' + process.version +",
          "    ' DEFAULT_ECDH_CURVE=' + tls.DEFAULT_ECDH_CURVE);",
          "}",
          "",
        ].join('\n');
        fs.writeFileSync(meteorTlsPreloadPath, preloadSource, 'utf8');
      }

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

        const cloneStrategy = (target.clone_strategy || 'full').trim().toLowerCase();
        const isShallowCommit = cloneStrategy === 'shallow-commit';
        if (!['full', 'shallow-commit'].includes(cloneStrategy)) {
          throw new Error(`CSV line ${target.__line}: unsupported clone_strategy '${target.clone_strategy}'. Use 'full' or 'shallow-commit'.`);
        }

        if (isShallowCommit) {
          // Initialize an empty repository and fetch only the requested commit.
          // The previous v8 runner read clone_strategy from the CSV but did not
          // act on it, so it downloaded the full Node.js repository history.
          // This keeps the historical source SHA fixed while avoiding that cost.
          const cloneSteps = [
            {
              command: `git init --quiet ${JSON.stringify(cloneDir)}`,
              cwd: process.cwd(),
              log: 'clone-init.log',
              label: 'git init',
            },
            {
              command: 'git config core.longpaths true',
              cwd: cloneDir,
              log: 'clone-config.log',
              label: 'enable git long paths',
            },
            {
              command: `git remote add origin ${JSON.stringify(target.repository_url)}`,
              cwd: cloneDir,
              log: 'clone-remote.log',
              label: 'add origin',
            },
            {
              command: `git fetch --depth=1 --no-tags --quiet origin ${target.commit_sha}`,
              cwd: cloneDir,
              log: 'clone.log',
              label: 'fetch requested commit (depth=1)',
            },
          ];
          for (const step of cloneSteps) {
            const result = await runCommand(
              step.command,
              step.cwd,
              path.join(resultDir, step.log),
              step.label,
            );
            timings.clone_seconds += result.seconds;
            if (result.exitCode !== 0) {
              throw Object.assign(
                new Error(result.error || `${step.label} failed`),
                { phase: 'clone', exitCode: result.exitCode },
              );
            }
          }
        } else {
          // Git for Windows disables long-path support by default. Set it only
          // in this cloned repository; never change the user's global config.
          const longPathOption = process.platform === 'win32' ? '-c core.longpaths=true ' : '';
          const clone = await runCommand(
            `git ${longPathOption}clone --no-checkout --quiet ${JSON.stringify(target.repository_url)} ${JSON.stringify(cloneDir)}`,
            process.cwd(),
            path.join(resultDir, 'clone.log'),
            'clone',
          );
          timings.clone_seconds = clone.seconds;
          if (clone.exitCode !== 0) {
            throw Object.assign(new Error(clone.error || 'git clone failed'), { phase: 'clone', exitCode: clone.exitCode });
          }
          if (process.platform === 'win32') {
            const config = await runCommand('git config core.longpaths true', cloneDir, path.join(resultDir, 'clone-config.log'), 'enable git long paths');
            timings.clone_seconds += config.seconds;
            if (config.exitCode !== 0) {
              throw Object.assign(new Error(config.error || 'could not enable Git long paths'), { phase: 'clone', exitCode: config.exitCode });
            }
          }
        }

        const checkout = await runCommand(
          `git checkout --detach ${isShallowCommit ? 'FETCH_HEAD' : target.commit_sha}`,
          cloneDir,
          path.join(resultDir, 'checkout.log'),
          'checkout',
        );
        timings.checkout_seconds = checkout.seconds;
        if (checkout.exitCode !== 0) {
          throw Object.assign(new Error(checkout.error || 'git checkout failed'), { phase: 'checkout', exitCode: checkout.exitCode });
        }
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
        // React's historical phantomjs installer assumes one of TMPDIR, TEMP,
        // or npm_config_tmp is set before it constructs a temp path. WSL shells
        // can have all three unset; supply /tmp for this install phase only.
        // Do not leak this override into build/test commands, where environment
        // variables are part of the experiment's observed runtime.
        const phaseEnv = {};
        if (label === 'install' && target.project_type === 'react-browser-test' && process.platform !== 'win32') {
          phaseEnv.TMPDIR = process.env.TMPDIR || os.tmpdir();
        }
        // Meteor's historical Dev Bundle uses Node.js 8.16.2. Its default
        // prime256v1 ECDH curve fails against the current warehouse endpoint;
        // the verified prime256v1:secp384r1 list succeeds. The same legacy
        // runtime also downloads package archives while self-test initializes
        // its fixture project, so apply the preload to install and test phases.
        // The preload changes the default only inside Node.js 8; the selected
        // host Node.js used by the manifest wrapper is left unchanged.
        if (
          label === 'install' &&
          isMeteorToolSelfTest &&
          process.platform === 'win32'
        ) {
          phaseEnv.METEOR_DISABLE_OPTIMISTIC_CACHING = '1';
          console.log('[install] Disabling Meteor optimistic caching for Windows setup only.');
        }
        if (label === 'install' && meteorTlsPreloadPath) {
          Object.assign(phaseEnv, meteorTlsEnvOverrides(meteorTlsPreloadPath, label));
          console.log('[install] Applying Meteor Dev Bundle TLS ECDH curve assistance during dependency setup.');
        }
        // npm exec must not run from the Yarn repository itself: its package.json
        // also identifies the project as yarn@1.1.0, which can make npx/npm exec
        // resolve the local project instead of exposing the cached CLI on PATH.
        // Isolate only this historical Yarn bootstrap on Windows. Yarn's --cwd
        // option keeps the actual install rooted in the checked-out repository.
        const repositoryUrl = (target.repository_url || '')
          .replace(/\.git$/i, '')
          .replace(/\/+$/, '');
        const normalizedInstallCommand = command.trim().replace(/\s+/g, ' ');
        const isWindowsYarnBootstrap = label === 'install'
          && process.platform === 'win32'
          && /github\.com[:/]yarnpkg\/yarn$/i.test(repositoryUrl)
          && /^npx --yes yarn@1\.1\.0 install --frozen-lockfile$/i.test(normalizedInstallCommand);

        let commandToRun = command;
        let commandCwd = projectDir;
        let isolatedNpmDir = null;
        if (isWindowsYarnBootstrap) {
          isolatedNpmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'js-syx-yarn-npm-exec-'));
          commandCwd = isolatedNpmDir;
          commandToRun = `npm exec --yes --package=yarn@1.1.0 -- yarn --cwd "${projectDir}" install --frozen-lockfile`;
          console.log('[install] Running Yarn 1.1.0 through an isolated npm exec directory.');
        }

        let result;
        try {
          result = await runCommand(
            commandToRun,
            commandCwd,
            path.join(resultDir, `${label}.log`),
            label,
            phaseEnv,
          );
        } finally {
          if (isolatedNpmDir) {
            try {
              fs.rmSync(isolatedNpmDir, { recursive: true, force: true });
            } catch (cleanupError) {
              console.warn(`[install] Could not remove temporary npm exec directory ${isolatedNpmDir}: ${cleanupError.message}`);
            }
          }
        }
        timings[timingKey] = result.seconds;
        if (result.exitCode !== 0) throw Object.assign(new Error(result.error || `${label} command failed`), { phase: label, exitCode: result.exitCode });
      }

      applyTargetExecutionAssistance(target, projectDir, resultDir);
      if (!target.test_command) throw new Error('test_command is empty');
      for (let index = 1; index <= repeatCount; index += 1) {
        const logName = `test-${String(index).padStart(3, '0')}.log`;
        const testEnv = meteorTlsPreloadPath
          ? meteorTlsEnvOverrides(meteorTlsPreloadPath, 'test')
          : {};
        if (isMeteorToolSelfTest) {
          // The setup-only Windows workaround must not alter the test phase.
          // An empty value ensures an inherited "1" does not disable caching.
          testEnv.METEOR_DISABLE_OPTIMISTIC_CACHING = '';
        }
        if (meteorTlsPreloadPath) {
          console.log(`[test ${index}/${repeatCount}] Applying Meteor Dev Bundle TLS ECDH curve assistance during self-test.`);
        }
        const result = await runCommand(
          target.test_command,
          projectDir,
          path.join(resultDir, logName),
          `test ${index}/${repeatCount}`,
          testEnv,
        );
        timings.test_seconds_total += result.seconds;

        const historicalHarnessFailure = result.exitCode !== 0
          ? classifyHistoricalHarnessFailure(result.logPath)
          : null;
        const attemptStatus = result.exitCode === 0
          ? 'PASS'
          : (historicalHarnessFailure
            ? historicalHarnessFailure.status
            : 'TEST_FAIL');
        const attempt = {
          repetition: index,
          status: attemptStatus,
          exit_code: result.exitCode,
          signal: result.signal || '',
          elapsed_seconds: roundSeconds(result.seconds),
          log_file: logName,
          failure_category: historicalHarnessFailure?.category
            || (result.exitCode !== 0 ? 'UNCLASSIFIED_TEST_COMMAND_EXIT' : ''),
          failure_evidence: historicalHarnessFailure?.evidence || '',
          failure_message: historicalHarnessFailure?.message
            || (result.exitCode !== 0
              ? (result.error || `test command failed on repetition ${index}`)
              : ''),
        };
        testAttempts.push(attempt);

        console.log(
          `[test ${index}/${repeatCount}] result=${attempt.status} exit=${attempt.exit_code}`
        );
      }

      const firstTestFailure = testAttempts.find(attempt => attempt.status === 'TEST_FAIL');
      const firstHarnessIncompatibility = testAttempts.find(
        attempt => attempt.status === 'HARNESS_INCOMPATIBLE'
      );
      if (firstHarnessIncompatibility) {
        overallIncomplete = true;
      }
      const primaryTestFailure = firstTestFailure || firstHarnessIncompatibility;
      if (primaryTestFailure) {
        throw Object.assign(
          new Error(primaryTestFailure.failure_message || 'One or more test repetitions did not pass.'),
          {
            phase: 'test',
            exitCode: primaryTestFailure.exit_code,
            status: primaryTestFailure.status,
            failureCategory: primaryTestFailure.failure_category,
            failureEvidence: primaryTestFailure.failure_evidence,
            failureLog: primaryTestFailure.log_file,
          },
        );
      }
    } catch (error) {
      failurePhase = error.phase || 'setup';
      status = error.status || (failurePhase === 'test' ? 'TEST_FAIL' : 'HARNESS_ERROR');
      failureCategory = error.failureCategory || `${String(failurePhase).toUpperCase()}_ERROR`;
      failureEvidence = error.failureEvidence || '';
      failureLog = error.failureLog || '';
      failureMessage = error.message || String(error);
      failureExitCode = Number.isInteger(error.exitCode) ? error.exitCode : 1;
      if (status === 'HARNESS_INCOMPATIBLE') {
        overallIncomplete = true;
      } else {
        overallFailure = true;
      }
      console.error(`\n[${targetId}] ${status} during ${failurePhase}: ${failureMessage}`);
      if (failureEvidence) console.error(`[${targetId}] evidence: ${failureEvidence}`);
    }

    const totalSeconds = (performance.now() - totalStarted) / 1000;
    const testRepeatPassed = testAttempts.filter(attempt => attempt.status === 'PASS').length;
    const testRepeatFailed = testAttempts.filter(attempt => attempt.status === 'TEST_FAIL').length;
    const testRepeatIncompatible = testAttempts.filter(
      attempt => attempt.status === 'HARNESS_INCOMPATIBLE'
    ).length;
    const testRepeatNotPassed = testAttempts.length - testRepeatPassed;
    const totalExecutedTests = testAttempts.length * testCountPerRun;
    const secondsPerTest = totalExecutedTests > 0 ? timings.test_seconds_total / totalExecutedTests : null;
    const summary = {
      runner_revision: RUNNER_REVISION,
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      target_id: targetId,
      project_type: target.project_type || '',
      test_runner: target.test_runner || '',
      repository_url: target.repository_url,
      requested_commit_sha: target.commit_sha || 'local HEAD',
      clone_strategy: target.clone_strategy || (localMode ? 'local' : 'full'),
      shallow_repository: !localMode && fs.existsSync(path.join(cloneDir, '.git', 'shallow')),
      checked_out_commit_sha: checkedOutSha,
      project_directory: target.project_directory || '.',
      setup_assistance: setupAssistance,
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
      test_attempts: testAttempts,
      test_repeat_passed: testRepeatPassed,
      test_repeat_failed: testRepeatFailed,
      test_repeat_incompatible: testRepeatIncompatible,
      test_repeat_not_passed: testRepeatNotPassed,
      total_test_executions: totalExecutedTests,
      status,
      failure_phase: failurePhase,
      failure_category: failureCategory,
      failure_evidence: failureEvidence,
      failure_log: failureLog,
      failure_exit_code: failureExitCode,
      failure_message: failureMessage,
      work_directory_preserved: args.keepWork && !localMode,
      work_directory: args.keepWork && !localMode ? tempDir : '',
    };

    fs.writeFileSync(path.join(resultDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    const flat = {
      runner_revision: summary.runner_revision,
      started_at: summary.started_at,
      target_id: summary.target_id,
      project_type: summary.project_type,
      test_runner: summary.test_runner,
      repository_url: summary.repository_url,
      checked_out_commit_sha: summary.checked_out_commit_sha,
      clone_strategy: summary.clone_strategy,
      setup_assistance_type: summary.setup_assistance?.type || '',
      setup_assistance_scope: summary.setup_assistance?.scope || '',
      setup_assistance_ecdh_curve: summary.setup_assistance?.ecdh_curve || '',
      setup_assistance_meteor_optimistic_caching_install: summary.setup_assistance?.meteor_optimistic_caching?.install || '',
      setup_assistance_meteor_optimistic_caching_test: summary.setup_assistance?.meteor_optimistic_caching?.test || '',
      shallow_repository: summary.shallow_repository,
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
      test_repeat_passed: summary.test_repeat_passed,
      test_repeat_failed: summary.test_repeat_failed,
      test_repeat_incompatible: summary.test_repeat_incompatible,
      test_repeat_not_passed: summary.test_repeat_not_passed,
      total_test_executions: summary.total_test_executions,
      total_script_seconds: summary.timings_seconds.total_script_seconds,
      status: summary.status,
      failure_phase: summary.failure_phase,
      failure_category: summary.failure_category,
      failure_log: summary.failure_log,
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

  const stampedName = new Date().toISOString().replace(/[:.]/g, '-');
  const indexPath = path.join(outputRoot, `batch-summary-${stampedName}.json`);
  const targetSummaries = allResults.map((item) => item.summary);
  fs.writeFileSync(indexPath, `${JSON.stringify(targetSummaries, null, 2)}\n`, 'utf8');

  const overallStatus = overallFailure ? 'FAILED' : (overallIncomplete ? 'INCOMPLETE' : 'SUCCESS');
  const statusCounts = {};
  for (const summary of targetSummaries) {
    statusCounts[summary.status] = (statusCounts[summary.status] || 0) + 1;
  }
  const batchStatus = {
    runner_revision: RUNNER_REVISION,
    finished_at: new Date().toISOString(),
    overall_status: overallStatus,
    target_count: targetSummaries.length,
    status_counts: statusCounts,
    batch_summary_file: path.basename(indexPath),
  };
  const batchStatusPath = path.join(outputRoot, `batch-status-${stampedName}.json`);
  fs.writeFileSync(batchStatusPath, `${JSON.stringify(batchStatus, null, 2)}\n`, 'utf8');

  console.log(`\nBatch summary: ${indexPath}`);
  console.log(`Batch status : ${overallStatus}`);
  console.log(`Status report: ${batchStatusPath}`);
  // Exit codes: 0=SUCCESS, 1=FAILED, 3=INCOMPLETE (only known harness incompatibilities).
  if (overallFailure) process.exitCode = 1;
  else if (overallIncomplete) process.exitCode = 3;
}

main().catch((error) => {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 2;
});
