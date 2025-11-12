#!/usr/bin/env node
/*
  Cross-platform environment checker for yt-gif-server
  Verifies:
  - Node.js >= 18
  - Python 3.7+ available as python3 (or py -3 / python fallback)
  - FFmpeg available in PATH
  - youtube-dl-exec's yt-dlp binary downloaded and runnable
  - Write access to ./gifs and ./uploads

  Usage: node check-requirements.js
  Exit code: 0 on success, 1 otherwise
*/

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const results = [];
const log = (ok, label, extra = '') => {
  const mark = ok ? 'PASS' : 'FAIL';
  const line = `${ok ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`;
  results.push({ ok, label, extra, line });
  console.log(line);
};

function run(cmd, args, opts = {}) {
  try {
    const res = spawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    return { ok: res.status === 0, status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
  } catch (e) {
    return { ok: false, error: e };
  }
}

// 1) Node version
(() => {
  const v = process.versions.node || process.version || 'unknown';
  const major = Number(v.split('.')[0].replace('v', '')) || 0;
  log(major >= 18, `Node.js >= 18`, `detected ${v}`);
})();

// 2) Python 3 availability (python3 preferred)
let pyInfo = null;
(() => {
  const candidates = process.platform === 'win32'
    ? [ ['python3', ['--version']], ['py', ['-3', '--version']], ['python', ['--version']] ]
    : [ ['python3', ['--version']], ['python', ['--version']] ];
  for (const [cmd, args] of candidates) {
    const r = run(cmd, args);
    if (r.ok) { pyInfo = { cmd, version: (r.stdout || r.stderr).trim() }; break; }
  }
  const ok = !!pyInfo && /Python\s+(3\.(?:7|8|9|10|11|12|13)\.[0-9]+|3\.[7-9]|3\d)/.test(pyInfo.version);
  log(ok, 'Python 3.7+ available (as python3)', pyInfo ? `${pyInfo.cmd}: ${pyInfo.version}` : 'not found');
})();

// 3) FFmpeg availability
(() => {
  const r = run('ffmpeg', ['-version']);
  const version = r.ok ? (r.stdout.split('\n')[0] || '').trim() : '';
  log(r.ok, 'FFmpeg in PATH', version || r.stderr.trim());
})();

// 4) youtube-dl-exec binary
let ytPath = null;
(() => {
  try {
    const pkgPath = require.resolve('youtube-dl-exec/package.json');
    const binDir = path.join(path.dirname(pkgPath), 'bin');
    const binName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
    const candidate = path.join(binDir, binName);
    if (fs.existsSync(candidate)) {
      ytPath = candidate;
      const r = run(candidate, ['--version']);
      log(r.ok, 'yt-dlp binary (from youtube-dl-exec) is present and runnable', r.ok ? r.stdout.trim() : r.stderr.trim());
      return;
    }
    // Fallback: try from PATH
    const r2 = run(process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp', ['--version']);
    if (r2.ok) {
      log(true, 'yt-dlp found in PATH', r2.stdout.trim());
    } else {
      log(false, 'yt-dlp binary not found', 'Reinstall dependencies: npm ci (ensure postinstall ran)');
    }
  } catch (e) {
    log(false, 'yt-dlp binary check failed', e.message || String(e));
  }
})();

// 5) Write access to ./gifs and ./uploads
(() => {
  const dirs = ['gifs', 'uploads'];
  for (const d of dirs) {
    try {
      fs.mkdirSync(path.join(__dirname, d), { recursive: true });
      const testFile = path.join(__dirname, d, '.perm_test');
      fs.writeFileSync(testFile, 'x');
      fs.unlinkSync(testFile);
      log(true, `Write access to ./${d}`);
    } catch (e) {
      log(false, `Write access to ./${d}`, e.message);
    }
  }
})();

// Summary
const okAll = results.every(r => r.ok);
console.log('\nSummary:');
for (const r of results) console.log(`- ${r.line}`);
console.log(`\nOverall: ${okAll ? 'READY' : 'NOT READY'}\n`);
process.exit(okAll ? 0 : 1);
