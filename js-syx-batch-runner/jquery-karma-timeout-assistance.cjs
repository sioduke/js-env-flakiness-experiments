'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/**
 * Applies a narrowly-scoped test-runner assistance setting to the historical
 * jQuery target only. The test sources and assertions are not modified.
 *
 * This is invoked by Run-JsSyxBatch.cjs after install/build and immediately
 * before the test command. The checkout is a disposable batch working copy.
 */
module.exports = function applyTargetExecutionAssistance(target, projectDir, resultDir) {
  const repositoryUrl = String(target.repository_url || '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase();

  const isExactJQueryTarget =
    target.target_id === 'jquery-pre-91fb181-attributes' &&
    repositoryUrl === 'https://github.com/jquery/jquery';

  if (!isExactJQueryTarget) return null;

  const configPath = path.join(projectDir, 'Gruntfile.js');
  if (!fs.existsSync(configPath)) {
    throw new Error(`jQuery execution assistance: Gruntfile.js not found: ${configPath}`);
  }

  const original = fs.readFileSync(configPath, 'utf8');
  const beforeHash = crypto.createHash('sha256').update(original).digest('hex');
  const propertyLines = original.split(/\r?\n/)
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => /^\s*browserNoActivityTimeout\s*:/.test(line));

  if (propertyLines.length > 1) {
    throw new Error('jQuery execution assistance: multiple browserNoActivityTimeout settings found; refusing to modify Gruntfile.js.');
  }

  let updated = original;
  let inserted = false;

  if (propertyLines.length === 1) {
    const match = propertyLines[0].line.match(/^\s*browserNoActivityTimeout\s*:\s*([^,]+),?\s*$/);
    const currentValue = match ? match[1].replace(/\s+/g, '') : '';
    if (currentValue !== '70*1000' && currentValue !== '70000') {
      throw new Error(`jQuery execution assistance: browserNoActivityTimeout already has unexpected value '${match ? match[1] : propertyLines[0].line.trim()}'; refusing to overwrite it.`);
    }
  } else {
    const newline = original.includes('\r\n') ? '\r\n' : '\n';
    const hasTrailingNewline = /\r?\n$/.test(original);
    const lines = original.split(/\r?\n/);
    const karmaStart = lines.findIndex((line) => /^\s*karma\s*:\s*\{\s*$/.test(line));
    const watchStart = karmaStart >= 0
      ? lines.findIndex((line, index) => index > karmaStart && /^\s*watch\s*:\s*\{\s*$/.test(line))
      : -1;

    const anchors = [];
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i - 1].trim() === 'concurrency: 3,' &&
          lines[i].trim() === 'captureTimeout: 20 * 1000,') {
        anchors.push(i);
      }
    }

    if (karmaStart < 0 || anchors.length !== 1 || anchors[0] <= karmaStart ||
        (watchStart >= 0 && anchors[0] >= watchStart)) {
      throw new Error('jQuery execution assistance: expected the historical Karma options anchor (concurrency: 3 followed by captureTimeout: 20 * 1000) exactly once inside karma configuration; refusing a blind edit.');
    }

    const indent = (lines[anchors[0]].match(/^\s*/) || [''])[0];
    lines.splice(anchors[0], 0, `${indent}browserNoActivityTimeout: 70 * 1000,`);
    updated = lines.join(newline) + (hasTrailingNewline ? newline : '');
    fs.writeFileSync(configPath, updated, 'utf8');
    inserted = true;
  }

  const afterHash = crypto.createHash('sha256').update(updated).digest('hex');
  const record = {
    schema_version: 1,
    assistance_id: 'jquery-karma-browser-no-activity-timeout',
    applied: true,
    inserted_by_runner: inserted,
    target_id: target.target_id,
    repository_url: target.repository_url,
    commit_sha: target.commit_sha || '',
    file: 'Gruntfile.js',
    setting: 'karma.options.browserNoActivityTimeout',
    setting_expression: '70 * 1000',
    setting_milliseconds: 70000,
    test_sources_or_assertions_modified: false,
    config_sha256_before: beforeHash,
    config_sha256_after: afterHash,
    note: 'Karma may disconnect an inactive browser after the configured timeout. This target-specific increase is execution assistance only; it does not change jQuery tests or assertions.'
  };

  fs.mkdirSync(resultDir, { recursive: true });
  fs.writeFileSync(
    path.join(resultDir, 'execution-assistance.json'),
    `${JSON.stringify(record, null, 2)}\n`,
    'utf8'
  );

  console.log('[execution assistance] jQuery Karma browserNoActivityTimeout = 70000 ms');
  console.log(`[execution assistance] Gruntfile.js SHA-256: ${beforeHash} -> ${afterHash}`);
  console.log(`[execution assistance] Record: ${path.join(resultDir, 'execution-assistance.json')}`);
  return record;
};
