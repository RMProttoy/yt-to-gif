const express = require('express');
const path = require('path');
const ffmpeg = require('fluent-ffmpeg');
const multer = require('multer');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const youtubedl = require('youtube-dl-exec'); // back to youtube-dl-exec
const csv = require('csv-parser');


const YT_HEADERS = {
	'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
	'accept-language': 'en-US,en;q=0.9',
	'referer': 'https://www.youtube.com',
	'cookie': process.env.YT_COOKIE || 'CONSENT=YES+1'
};

const app = express();
const port = process.env.PORT || 3000;

// Middleware
app.use(express.json());
app.use('/gifs', express.static(path.join(__dirname, 'gifs')));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
app.use(express.static('public'));

const upload = multer({ dest: 'uploads/' });

fs.mkdirSync(path.join(__dirname, 'gifs'), { recursive: true });
fs.mkdirSync(path.join(__dirname, 'uploads'), { recursive: true });

const FPS_LIMITS = { min: 7, max: 60 };
const QUALITY_PRESETS = {
	'144p': { width: 256, height: 144 },
	'240p': { width: 426, height: 240 },
	'360p': { width: 640, height: 360 },
	'480p': { width: 854, height: 480 },
	'720p': { width: 1280, height: 720 },
	'1080p': { width: 1920, height: 1080 },
	'1440p': { width: 2560, height: 1440 }
};

const DEFAULT_QUALITY = (() => {
	const envValue = (process.env.GIF_DEFAULT_QUALITY || process.env.GIF_QUALITY || '').toLowerCase();
	if (envValue) {
		const match = Object.keys(QUALITY_PRESETS).find((key) => key.toLowerCase() === envValue);
		if (match) return match;
		const numeric = envValue.replace(/\s/g, '');
		const withSuffix = numeric.endsWith('p') ? numeric : `${numeric}p`;
		const fallbackMatch = Object.keys(QUALITY_PRESETS).find((key) => key.toLowerCase() === withSuffix);
		if (fallbackMatch) return fallbackMatch;
	}
	return '480p';
})();

const DEFAULT_PRESET = QUALITY_PRESETS[DEFAULT_QUALITY] || QUALITY_PRESETS['480p'];

const DEFAULT_GIF_FPS = (() => {
	const val = Number(process.env.GIF_FPS ?? 24);
	if (!Number.isFinite(val)) return 24;
	const clamped = Math.min(FPS_LIMITS.max, Math.max(FPS_LIMITS.min, Math.round(val)));
	return clamped;
})();

const DEFAULT_GIF_WIDTH = (() => {
	const envWidth = Number(process.env.GIF_WIDTH);
	if (Number.isFinite(envWidth) && envWidth > 0) return Math.round(envWidth);
	return DEFAULT_PRESET.width;
})();

const DEFAULT_GIF_HEIGHT = DEFAULT_PRESET.height;

const DEFAULT_MAX_VIDEO_HEIGHT = (() => {
	const envHeight = Number(process.env.MAX_VIDEO_HEIGHT);
	if (Number.isFinite(envHeight) && envHeight > 0) return Math.round(envHeight);
	return 4320;
})();

const DEFAULT_MAX_VIDEO_FPS = (() => {
	const envFps = Number(process.env.MAX_VIDEO_FPS);
	if (Number.isFinite(envFps) && envFps > 0) return Math.round(envFps);
	return 120;
})();

const DEFAULT_GIF_SETTINGS = {
	fps: DEFAULT_GIF_FPS,
	width: DEFAULT_GIF_WIDTH,
	height: DEFAULT_GIF_HEIGHT,
	quality: DEFAULT_QUALITY
};

const MAX_FILENAME_BASE_LENGTH = 128;

function sanitizeFilenameComponent(value) {
	if (value === undefined || value === null) return '';
	const normalized = String(value).trim().replace(/\s+/g, '-');
	const cleaned = normalized.replace(/[^a-z0-9_-]/gi, '');
	return cleaned.slice(0, MAX_FILENAME_BASE_LENGTH);
}

function deriveGifBasename(rawValue, fallbackValue, usedNames = new Set()) {
	const fallback = sanitizeFilenameComponent(fallbackValue) || 'gif';
	const baseRaw = rawValue !== undefined ? rawValue : fallback;
	const candidateBase = sanitizeFilenameComponent(baseRaw) || fallback;
	let candidate = candidateBase;
	let suffix = 2;
	while (usedNames.has(candidate)) {
		candidate = `${candidateBase}-${suffix++}`;
	}
	usedNames.add(candidate);
	return candidate;
}

function lookupColumn(row, targetName) {
	if (!row || typeof row !== 'object') return null;
	const target = String(targetName || '').toLowerCase();
	for (const key of Object.keys(row)) {
		if (key.toLowerCase() === target) return { key, value: row[key] };
	}
	return null;
}

const jobs = new Map(); // {status, percent, phase, gifUrl, error, updatedAt }
const sseClients = new Map(); 
const csvProgress = { active: false, total: 0, completed: 0, running: 0, last: null };

function normalizeQualityLabel(label) {
	if (label === undefined || label === null) return null;
	const raw = String(label).trim().toLowerCase();
	if (!raw) return null;
	const candidates = [raw, raw.endsWith('p') ? raw : `${raw}p`];
	for (const candidate of candidates) {
		const match = Object.keys(QUALITY_PRESETS).find((key) => key.toLowerCase() === candidate);
		if (match) return match;
	}
	return null;
}

function sanitizeFps(value, fallback = DEFAULT_GIF_FPS) {
	const num = Number(value);
	if (!Number.isFinite(num)) return fallback;
	const rounded = Math.round(num);
	return Math.min(FPS_LIMITS.max, Math.max(FPS_LIMITS.min, rounded));
}

function sanitizeWidth(value, fallback = DEFAULT_GIF_WIDTH) {
	const num = Number(value);
	if (!Number.isFinite(num) || num <= 0) return fallback;
	return Math.round(num);
}

function resolveGifSettings(source = {}) {
	const fps = sanitizeFps(source.gifFps ?? source.fps ?? DEFAULT_GIF_FPS);
	let quality = normalizeQualityLabel(source.gifQuality ?? source.quality);
	let width;
	let height;
	if (quality && QUALITY_PRESETS[quality]) {
		({ width, height } = QUALITY_PRESETS[quality]);
	} else {
		width = sanitizeWidth(source.gifWidth ?? source.width ?? DEFAULT_GIF_WIDTH);
		height = Math.max(1, Math.round((width / 16) * 9));
		const match = Object.entries(QUALITY_PRESETS).find(([, preset]) => preset.width === width);
		if (match) quality = match[0];
	}
	if (!Number.isFinite(width) || width <= 0) width = DEFAULT_GIF_WIDTH;
	if (!Number.isFinite(height) || height <= 0) height = DEFAULT_GIF_HEIGHT;
	return { fps, width, height, quality: quality || null };
}

function buildPrimaryFormat(maxHeight, maxFps) {
	const heightFilter = Number.isFinite(maxHeight) && maxHeight > 0 ? `[height<=${Math.round(maxHeight)}]` : '';
	const fpsFilter = Number.isFinite(maxFps) && maxFps > 0 ? `[fps<=${Math.round(maxFps)}]` : '';
	const combos = [
		`bv*${heightFilter}${fpsFilter}[ext=mp4][proto*=http]`,
		`bv*${heightFilter}${fpsFilter}[ext=mp4]`,
		`bv*${heightFilter}${fpsFilter}`,
		`bv*${heightFilter}`,
		'bestvideo[ext=mp4][proto*=http]',
		'bestvideo[ext=mp4]',
		'bestvideo'
	];
	return Array.from(new Set(combos.filter(Boolean))).join('/');
}

function buildFallbackFormat(maxHeight, maxFps) {
	const heightFilter = Number.isFinite(maxHeight) && maxHeight > 0 ? `[height<=${Math.round(maxHeight)}]` : '';
	const fpsFilter = Number.isFinite(maxFps) && maxFps > 0 ? `[fps<=${Math.round(maxFps)}]` : '';
	const combos = [
		`b${heightFilter}${fpsFilter}[ext=mp4]`,
		`best${heightFilter}${fpsFilter}[ext=mp4]`,
		`best${heightFilter}${fpsFilter}`,
		'best'
	];
	return Array.from(new Set(combos.filter(Boolean))).join('/');
}

app.get('/events/:jobId', (req, res) => {
	res.setHeader('Content-Type', 'text/event-stream');
	res.setHeader('Cache-Control', 'no-cache');
	res.setHeader('Connection', 'keep-alive');
	res.flushHeaders?.();

	const { jobId } = req.params;
	if (!sseClients.has(jobId)) sseClients.set(jobId, new Set());
	sseClients.get(jobId).add(res);

	const ping = setInterval(() => {
		try { res.write(': keepalive\n\n'); } catch {}
	}, 15000);

	const snap = jobs.get(jobId) || { status: 'unknown', percent: 0, phase: 'waiting' };
	res.write(`data: ${JSON.stringify(snap)}\n\n`);

	req.on('close', () => {
		clearInterval(ping);
		const set = sseClients.get(jobId);
		if (set) {
			set.delete(res);
			if (set.size === 0) sseClients.delete(jobId);
		}
	});
});

function emitSse(jobId, payload) {
	const set = sseClients.get(jobId);
	if (!set || set.size === 0) return;
	const data = `data: ${JSON.stringify(payload)}\n\n`;
	for (const res of set) res.write(data);
}

function toCsv(rows) {
	const preferred = ['serial', 'ytLink', 'startTime', 'endTime', 'gifUrl', 'gifName'];
	const headerSet = new Set();
	for (const r of rows) Object.keys(r).forEach((k) => headerSet.add(k));
	const others = Array.from(headerSet).filter((k) => !preferred.includes(k)).sort();
	const headers = preferred.filter((k) => headerSet.has(k)).concat(others);

	const esc = (v) => {
		if (v === null || v === undefined) return '';
		const s = String(v);
		return /[",\n\r]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
	};

	const lines = [headers.join(',')];
	for (const r of rows) lines.push(headers.map((h) => esc(r[h])).join(','));
	return lines.join('\n');
}

async function mapLimit(list, limit, worker) {
	let i = 0;
	const runners = Array(Math.min(limit, list.length)).fill(0).map(async () => {
		for (;;) {
			let idx;
			if (i >= list.length) break;
			idx = i++;
			// eslint-disable-next-line no-await-in-loop
			await worker(list[idx], idx);
		}
	});
	await Promise.all(runners);
}


function tmToSec(tm) {
	if (!tm) return 0;
	const m = tm.split(':').map(Number);
	if (m.length !== 3 || m.some((x) => Number.isNaN(x))) return 0;
	return m[0] * 3600 + m[1] * 60 + m[2];
}

async function downloadSegmentWithYtDlp(ytLink, startTime, endTime, outFile, onProgress, ctxLabel = '', options = {}) {
	const s = parseFloat(startTime);
	const e = parseFloat(endTime);
	if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) throw new Error('Invalid time range: endTime must be greater than startTime');

	const section = `*${s}-${e}`;
	fs.mkdirSync(path.dirname(outFile), { recursive: true });

	const targetHeight = Number.isFinite(options.maxHeight) && options.maxHeight > 0 ? options.maxHeight : DEFAULT_MAX_VIDEO_HEIGHT;
	const targetFps = Number.isFinite(options.maxFps) && options.maxFps > 0 ? options.maxFps : DEFAULT_MAX_VIDEO_FPS;
	const maxHeight = Math.round(Math.max(1, Math.min(DEFAULT_MAX_VIDEO_HEIGHT, targetHeight)));
	const maxFps = Math.round(Math.max(1, Math.min(DEFAULT_MAX_VIDEO_FPS, targetFps)));

	const primaryFlags = {
		format: buildPrimaryFormat(maxHeight, maxFps),
		downloadSections: section,
		output: outFile,
		noWarnings: true,
		noCallHome: true,
		noCheckCertificates: true,
		addHeader: ['referer:https://www.youtube.com', 'user-agent:Mozilla/5.0'],
		forceIpv4: true,
		geoBypass: true,
		newline: true,
		noPart: true,
		forceOverwrites: true,
		concurrentFragments: 10,
		downloader: 'native'
	};

	const fallbackFlags = {
		format: buildFallbackFormat(maxHeight, maxFps),
		downloadSections: section,
		output: outFile,
		noWarnings: true,
		noCallHome: true,
		noCheckCertificates: true,
		addHeader: ['referer:https://www.youtube.com', 'user-agent:Mozilla/5.0'],
		forceIpv4: true,
		geoBypass: true,
		newline: true,
		noPart: true,
		forceOverwrites: true,
		concurrentFragments: 10
	};

	async function attempt(flags, label) {
		const startedAt = Date.now();
		console.log(`[${ctxLabel}] yt-dlp start (${label}) | range=${s}-${e}s | flags=${JSON.stringify(flags)}`);

		let lastPct = -1;
		let lastTick = Date.now();
		let hitNinetyNineAt = 0;
		const stallTimeoutMs = Number(process.env.YTDLP_STALL_TIMEOUT_MS || 60000);
		const nearEndGuardMs = Number(process.env.YTDLP_99_GUARD_MS || 20000);

		const proc = youtubedl.exec(ytLink, flags);

		const parseLine = (line) => {
			const m = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/i);
			if (m) {
				const pct = Math.max(0, Math.min(99, parseFloat(m[1])));
				if (pct > lastPct) {
					lastPct = pct;
					lastTick = Date.now();
					if (pct >= 99 && hitNinetyNineAt === 0) hitNinetyNineAt = Date.now();
				}
				onProgress && onProgress({ phase: 'downloading', percent: pct });
				if ((onProgress?.lastLoggedPct ?? -10) <= pct - 5 || pct === 99) {
					console.log(`[${ctxLabel}] yt-dlp progress (${label}) ${pct}%`);
					onProgress && (onProgress.lastLoggedPct = pct);
				}
			}
		};
		proc.stderr.on('data', (chunk) =>
			chunk.toString('utf8').split('\n').forEach((l) => l && parseLine(l))
		);
		proc.stdout.on('data', (chunk) =>
			chunk.toString('utf8').split('\n').forEach((l) => l && parseLine(l))
		);

		const watchdog = setInterval(() => {
			const now = Date.now();
			if (now - lastTick > stallTimeoutMs) {
				console.warn(`[${ctxLabel}] yt-dlp stall detected (${label}), killing process`);
				try { proc.kill('SIGKILL'); } catch {}
			}
			if (hitNinetyNineAt && now - hitNinetyNineAt > nearEndGuardMs) {
				console.warn(`[${ctxLabel}] yt-dlp 99% guard elapsed (${label}), killing process to finalize`);
				try { proc.kill('SIGKILL'); } catch {}
			}
		}, 2000);

		let procError;
		try {
			await proc;
		} catch (err) {
			procError = err;
		} finally {
			clearInterval(watchdog);
		}

		const size = fs.existsSync(outFile) ? fs.statSync(outFile).size : 0;
		const ms = Date.now() - startedAt;
		if (size > 0) {
			onProgress && onProgress({ phase: 'downloading', percent: 100 });
			console.log(`[${ctxLabel}] yt-dlp done (${label}) | size=${(size / 1048576).toFixed(2)}MB | elapsed=${(ms / 1000).toFixed(1)}s`);
			return outFile;
		}
		throw procError || new Error('Segment download failed');
	}

	try {
		return await attempt(primaryFlags, 'primary');
	} catch (err1) {
		console.warn(`[${ctxLabel}] primary download failed, trying fallback. Reason: ${err1?.message || err1}`);
		return await attempt(fallbackFlags, 'fallback');
	}
}

function createGifFromFile(inputFile, outputGif, durSec, onProgress, ctxLabel = '', gifSettings = DEFAULT_GIF_SETTINGS) {
	const fps = sanitizeFps(gifSettings?.fps, DEFAULT_GIF_FPS);
	const width = sanitizeWidth(gifSettings?.width, DEFAULT_GIF_WIDTH);
	return new Promise((resolve, reject) => {
		const startedAt = Date.now();
		const cmd = ffmpeg(inputFile)
			.output(outputGif)
			.outputOptions('-vf', `fps=${fps},scale=${width}:-1:flags=lanczos`)
			.on('start', (commandLine) => {
				console.log(`[${ctxLabel}] ffmpeg start | dur=${durSec.toFixed(3)}s | fps=${fps} | width=${width} | cmd=${commandLine}`);
			})
			.on('codecData', (cd) => {
				console.log(`[${ctxLabel}] ffmpeg codec | video=${cd.video} | audio=${cd.audio} | duration=${cd.duration || 'N/A'}`);
			})
			.on('progress', (info) => {
				if (!onProgress || !durSec) return;
				const cur = tmToSec(info.timemark);
				const pct = Math.max(0, Math.min(100, (cur / durSec) * 100));
				const r = { phase: 'encoding', percent: pct };
				onProgress(r);
				if (pct === 0 || pct === 100 || pct % 10 < 1) {
					console.log(`[${ctxLabel}] ffmpeg progress ${Math.round(pct)}% | timemark=${info.timemark}`);
				}
			})
			.on('end', () => {
				onProgress && onProgress({ phase: 'encoding', percent: 100 });
				const ms = Date.now() - startedAt;
				const sizeKB = fs.existsSync(outputGif) ? (fs.statSync(outputGif).size / 1024).toFixed(1) : '0';
				console.log(`[${ctxLabel}] ffmpeg done | gifSize=${sizeKB}KB | elapsed=${(ms / 1000).toFixed(1)}s`);
				resolve();
			})
			.on('error', (err) => {
				console.error(`[${ctxLabel}] ffmpeg error:`, err?.message || err);
				reject(err);
			});
		cmd.run();
	});
}

async function createGifFromSegment(ytLink, outputGif, startTime, endTime, onProgress, ctxLabel = '', gifOptions = DEFAULT_GIF_SETTINGS) {
	const gifSettings = resolveGifSettings(gifOptions);
	const downloadHeight = Math.round(Math.max(1, Math.min(DEFAULT_MAX_VIDEO_HEIGHT, gifSettings.height || DEFAULT_GIF_HEIGHT)));
	const downloadFps = Math.round(Math.max(1, Math.min(DEFAULT_MAX_VIDEO_FPS, Math.max(gifSettings.fps || DEFAULT_GIF_FPS, 30))));
	const durSec = parseFloat(endTime) - parseFloat(startTime);
	const tmpPath = path.join(__dirname, 'uploads', `${uuidv4()}.mp4`);
	try {
		onProgress && onProgress({ phase: 'downloading', percent: 0 });
		await downloadSegmentWithYtDlp(ytLink, startTime, endTime, tmpPath, onProgress, ctxLabel, { maxHeight: downloadHeight, maxFps: downloadFps });
		onProgress && onProgress({ phase: 'encoding', percent: 0 });
		await createGifFromFile(tmpPath, outputGif, durSec, onProgress, ctxLabel, gifSettings);
	} finally {
		if (fs.existsSync(tmpPath)) fs.unlink(tmpPath, () => {});
	}
	return gifSettings;
}

// Convert to GIF 
app.post('/convert-to-gif', async (req, res) => {
	const { ytLink, startTime, endTime, sync } = req.body || {};
	const s = parseFloat(startTime), e = parseFloat(endTime);
	if (!ytLink || !Number.isFinite(s) || !Number.isFinite(e) || e <= s) {
		return res.status(400).json({ success: false, error: 'Invalid input: endTime must be greater than startTime' });
	}

	const gifSettings = resolveGifSettings(req.body || {});
	const settingsSummary = `${gifSettings.quality || `${gifSettings.width}px`} @ ${gifSettings.fps}fps`;

	if (sync === true || req.query.sync === '1') {
		try {
			const gifName = `${Date.now()}.gif`;
			const gifPath = path.join(__dirname, 'gifs', gifName);
			console.log(`[sync] job start | link=${ytLink} | range=${s}-${e}s | settings=${settingsSummary}`);
			await createGifFromSegment(ytLink, gifPath, s, e, (evt) => {
				console.log(`[sync] ${evt.phase} ${Math.round(evt.percent || 0)}%`);
			}, `sync:${gifName.slice(0, 8)}`, gifSettings);
			console.log(`[sync] job done | url=/gifs/${gifName}`);
			return res.json({ success: true, gifUrl: `/gifs/${gifName}` });
		} catch (error) {
			console.error('[sync] job failed:', error?.message || error);
			return res.status(500).json({ success: false, error: 'Failed to create GIF' });
		}
	}

	const jobId = uuidv4();
	const gifName = `${Date.now()}.gif`;
	const gifPath = path.join(__dirname, 'gifs', gifName);

	jobs.set(jobId, { status: 'queued', percent: 0, phase: 'queued', updatedAt: Date.now() });
	res.json({ jobId });

	(async () => {
		try {
			const ctx = `job:${jobId.slice(0, 8)}`;
			console.log(`[${ctx}] job start | link=${ytLink} | range=${s}-${e}s | settings=${settingsSummary}`);
			jobs.set(jobId, { status: 'running', percent: 0, phase: 'downloading', updatedAt: Date.now() });
			emitSse(jobId, jobs.get(jobId));

			let lastPhase = null;
			let lastLoggedPct = -10;
			await createGifFromSegment(ytLink, gifPath, s, e, (evt) => {
				const state = jobs.get(jobId) || {};
				const percent = Math.max(state.percent || 0, Math.round(evt.percent || 0));
				const snapshot = { ...state, status: 'running', phase: evt.phase, percent, updatedAt: Date.now() };
				jobs.set(jobId, snapshot);
				emitSse(jobId, snapshot);
				if (lastPhase !== evt.phase || percent - lastLoggedPct >= 10) {
					console.log(`[${ctx}] ${evt.phase} ${percent}%`);
					lastPhase = evt.phase;
					lastLoggedPct = percent;
				}
			}, ctx, gifSettings);

			const final = { status: 'done', percent: 100, phase: 'done', gifUrl: `/gifs/${gifName}`, updatedAt: Date.now() };
			console.log(`[job:${jobId.slice(0, 8)}] job done | url=${final.gifUrl}`);
			jobs.set(jobId, final);
			emitSse(jobId, final);
		} catch (err) {
			const fail = { status: 'error', percent: 0, phase: 'error', error: err?.message || String(err), updatedAt: Date.now() };
			console.error(`[job:${jobId.slice(0, 8)}] job failed:`, fail.error);
			jobs.set(jobId, fail);
			emitSse(jobId, fail);
		}
	})().catch(() => {});
});

// Optional: job snapshot (if not using SSE)
app.get('/job/:jobId', (req, res) => {
	const data = jobs.get(req.params.jobId);
	if (!data) return res.status(404).json({ error: 'Not found' });
	res.json(data);
});

// CSV processing with progress
app.get('/csv-progress', (req, res) => {
	res.json(csvProgress);
});

// Endpoint to process CSV file
app.post('/process-csv', upload.single('csv'), async (req, res) => {
	const filePath = req.file.path;

	try {
		const rows = [];
		const readStream = fs.createReadStream(filePath);
		await new Promise((resolve, reject) => {
			readStream
				.pipe(csv())
				.on('data', (row) => rows.push(row))
				.on('end', resolve)
				.on('error', reject);
		});

		console.log('Starting GIF generation (limited concurrency)...');
		csvProgress.active = true;
		csvProgress.total = rows.length;
		csvProgress.completed = 0;
		csvProgress.running = 0;
		csvProgress.last = null;
		const gifSettings = resolveGifSettings(req.body || {});
		const csvSettingsSummary = `${gifSettings.quality || `${gifSettings.width}px`} @ ${gifSettings.fps}fps`;
		console.log(`[csv] settings=${csvSettingsSummary}`);

		let completed = 0;
		const total = rows.length;
		const limit = Number(process.env.GIF_CONCURRENCY || 2);
		const usedGifBasenames = new Set();

		await mapLimit(rows, limit, async (row, idx) => {
			const ytLink = row.ytLink;
			const s = parseFloat(row.startTime);
			const e = parseFloat(row.endTime);
			const ctx = `csv:${idx + 1}`;
			const serialInfo = lookupColumn(row, 'serial');
			const fallbackSerial = String(idx + 1);
			const normalizedSerial = sanitizeFilenameComponent(serialInfo?.value) || fallbackSerial;
			if (serialInfo) {
				row[serialInfo.key] = normalizedSerial;
			} else {
				row.serial = normalizedSerial;
			}
			const gifBase = deriveGifBasename(serialInfo?.value ?? normalizedSerial, normalizedSerial, usedGifBasenames);
			const gifName = `${gifBase}.gif`;
			const gifPath = path.join(__dirname, 'gifs', gifName);
			try {
				if (fs.existsSync(gifPath)) fs.unlinkSync(gifPath);
			} catch (unlinkErr) {
				console.warn(`[${ctx}] warn: could not remove existing GIF ${gifName}:`, unlinkErr?.message || unlinkErr);
			}
			row.gifName = gifName;

			if (!ytLink || !Number.isFinite(s) || !Number.isFinite(e) || e <= s) {
				row.gifUrl = 'Invalid input: endTime must be greater than startTime';
				completed++;
				csvProgress.completed = completed;
				csvProgress.last = { row: idx + 1, phase: 'skipped', percent: 100 };
				console.log(`[${ctx}] skipped (invalid input)`);
				return;
			}

			csvProgress.running++;
			console.log(`[${ctx}] start | serial=${row.serial} | gif=${gifName} | link=${ytLink} | range=${s}-${e}s`);

			try {
				let lastPhase = null;
				let lastPct = -20;
				await createGifFromSegment(ytLink, gifPath, s, e, (evt) => {
					const p = Math.round(evt.percent || 0);
					csvProgress.last = { row: idx + 1, phase: evt.phase, percent: p };
					if (lastPhase !== evt.phase || p - lastPct >= 20) {
						console.log(`[${ctx}] ${evt.phase} ${p}%`);
						lastPhase = evt.phase;
						lastPct = p;
					}
				}, ctx, gifSettings);
				row.gifUrl = `${req.protocol}://${req.get('host')}/gifs/${gifName}`;
				console.log(`[${ctx}] done | serial=${row.serial} | gif=${gifName} | url=${row.gifUrl}`);
			} catch (err) {
				const msg = err && (err.stderr || err.message || String(err));
				console.error(`[${ctx}] failed (serial=${row.serial}, gif=${gifName}):`, msg);
				row.gifUrl = 'Error creating GIF';
			} finally {
				completed++;
				csvProgress.completed = completed;
				csvProgress.running--;
				console.log(`[${ctx}] finished (${completed}/${total})`);
			}
		});

		const updatedCsv = toCsv(rows);
		const outputFilePath = path.join(__dirname, 'uploads', `${uuidv4()}_updated.csv`);
		fs.writeFileSync(outputFilePath, updatedCsv);

		console.log('All rows processed. Preparing CSV for download...');

		const original = path.basename(req.file?.originalname || 'input.csv');
		const base = path.parse(original).name;
		const downloadName = `updated_${base}.csv`;

		res.download(outputFilePath, downloadName, () => {
			fs.unlinkSync(filePath);
			fs.unlinkSync(outputFilePath);
		});
	} catch (err) {
		console.error('Error processing CSV:', err);
		res.status(500).json({ success: false, error: 'Failed to process CSV' });
	}
});

// start

if (require.main === module) {
	app.listen(port, () => {
		console.log(`Server is running on http://localhost:${port}`);
	});
} else {
	module.exports = app;
}
