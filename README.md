# YouTube → GIF Server

Minimal Node.js service that converts YouTube video segments into GIFs.
- Fast: downloads only the requested section with configurable quality (UI defaults to 480p @ 24 fps).
- Robust: powered by yt-dlp via youtube-dl-exec and FFmpeg.
- Two ways to use:
  - Single Convert (enter YouTube link, start, end).
  - CSV Batch (upload CSV with multiple rows).

## Demo UI
- Open http://localhost:3000/
- Two cards:
  - Single Convert: live progress with phases (downloading, encoding) via Server‑Sent Events (SSE).
  - CSV Upload: shows aggregate progress via polling and downloads updated CSV.

## Requirements
- Node.js 18+
- FFmpeg on PATH
  - macOS: `brew install ffmpeg`
  - Ubuntu/Debian: `sudo apt-get update && sudo apt-get install -y ffmpeg`
  - Windows (Chocolatey): `choco install ffmpeg`
- Python 3.7+ as `python3` (youtube-dl-exec will auto-install the latest yt-dlp)
  - Ubuntu/Debian: `sudo apt-get install -y python3`
  - Windows: install Python from python.org or via `choco install python`

## Install
1) Clone/download this repo.
2) Install deps:
   - `npm install`
3) Create folders (first run only):
   - `mkdir -p gifs uploads public`

## Run
- `npm start`
- Server: http://localhost:3000 (override with PORT)

## Quick Start (API)

Single Convert (async with jobId + SSE)
- Request:
  POST /convert-to-gif
  {
    "ytLink": "https://www.youtube.com/watch?v=xxxx",
    "startTime": 10,
    "endTime": 15,
    "gifFps": 24,
    "gifQuality": "480p"
  }
- Optional JSON fields: `gifFps` (7–120) and `gifQuality` (144p–1440p) override the server/UI defaults.
- Response:
  { "jobId": "..." }
- Subscribe to progress:
  GET /events/:jobId
  Messages look like:
  {
    "status": "running|done|error",
    "phase": "downloading|encoding|done|error",
    "percent": 0..100,
    "gifUrl": "/gifs/<uuid>.gif" // when done
  }

Single Convert (synchronous)
- Request:
  POST /convert-to-gif?sync=1
  {
    "ytLink": "https://www.youtube.com/watch?v=xxxx",
    "startTime": 10,
    "endTime": 15,
    "gifFps": 24,
    "gifQuality": "480p"
  }
- Response:
  { "success": true, "gifUrl": "/gifs/<uuid>.gif" }

CSV Batch
- Request:
  POST /process-csv
  Content-Type: multipart/form-data
  Field name: csv
- CSV columns:
  serial(optional),ytLink,startTime,endTime — when `serial` is provided, the GIF will be saved as `<serial>.gif`
- Optional form fields (applied to every row): `gifFps`, `gifQuality`
- Response:
  File download named updated_{yourfilename}.csv with gifUrl column appended
- The updated CSV also includes a `gifName` column indicating the saved filename on the server.
- Progress (poll):
  GET /csv-progress
  {
    "active": true|false,
    "total": N,
    "completed": M,
    "running": K,
    "last": { "row": i, "phase": "...", "percent": 0..100 }
  }

cURL examples
- Single (sync):
  curl -X POST "http://localhost:3000/convert-to-gif?sync=1" \
    -H "Content-Type: application/json" \
    -d '{"ytLink":"https://www.youtube.com/watch?v=xxxx","startTime":10,"endTime":15,"gifFps":24,"gifQuality":"480p"}'
- CSV:
  curl -X POST http://localhost:3000/process-csv \
    -F "csv=@/path/to/your.csv" -F "gifFps=24" -F "gifQuality=480p" --output updated.csv

## How it works
- yt-dlp fetches only the requested [start, end] segment (downloadSections), respecting the requested quality cap (144p–1440p) and fps.
- FFmpeg encodes that segment into a GIF using your selected fps/quality (defaults 24 fps, 480p ≈ 854px wide).
- Single Convert uses SSE for progress; CSV uses polling for a simple aggregate view.

## Configuration
### UI
- The web UI includes a **Settings** card where you can choose the GIF frame rate (7–120 fps) and quality (144p–1440p). The selection is stored in your browser's localStorage and reused for both Single Convert and CSV jobs.

### Environment variables:
- PORT: server port (default 3000)
- GIF_FPS: fallback GIF frames per second when the client does not provide one (default 24)
- GIF_DEFAULT_QUALITY: fallback quality label when the client does not provide one (default 480p)
- GIF_WIDTH: optional fallback GIF width in pixels; if omitted the width is derived from the selected quality
- GIF_CONCURRENCY: number of parallel CSV conversions (default 2)
- MAX_VIDEO_HEIGHT: upper bound for yt-dlp downloads (default 4320; lowered to requested quality when provided)
- MAX_VIDEO_FPS: upper bound for yt-dlp downloads (default 120)
- YT_COOKIE: optional cookie header (e.g., CONSENT=YES+1) if needed for consent/age gate

Example:
- GIF_FPS=12 GIF_DEFAULT_QUALITY=720p GIF_CONCURRENCY=3 npm start

## File outputs
- GIFs: ./gifs/<uuid>.gif
- Uploads: ./uploads/
- CSV Download name: updated_{originalfilename}.csv

## Troubleshooting
- “Failed to create GIF”
  - Ensure FFmpeg is on PATH and `python3` is installed (youtube-dl-exec needs it).
  - Try a simpler range (e.g., 5 seconds) to confirm basics.
- 403/manifest/HLS errors
  - This project downloads just the section and converts locally to avoid stream issues.
  - If your network enforces filters, retry later or try a different network.
- 429 Too Many Requests
  - Reduce concurrency: GIF_CONCURRENCY=1 npm start
  - Wait a while and retry; YouTube may rate-limit.
- Progress not visible
  - Ensure browser allows EventSource (SSE) connections (Single Convert).
  - For CSV, watch the status line; it updates every second.

## Development
- server.js: Express app with two endpoints, SSE for single job progress, CSV progress polling.
- public/index.html: Tailwind UI with two cards (Single Convert + CSV Upload).
- No database; stateless except for in-memory job/progress tracking.

## License
MIT
