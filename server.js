const express = require('express');
const multer = require('multer');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

// Built-in defaults for YouTube @YouMustKnow-d7u
const DEFAULT_YT_API_KEY = 'AIzaSyBlAmR8yvv-lsFm1erXfFgfWRtui2z8xgs';
const DEFAULT_YT_HANDLE = 'youmustknow-d7u';

app.use(express.json());
app.use(express.static('Public'));

const uploadDir = path.join(__dirname, 'uploads');
const overlayDir = path.join(__dirname, 'overlays');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
if (!fs.existsSync(overlayDir)) fs.mkdirSync(overlayDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname.replace(/\s+/g, '_'))
});
const upload = multer({ storage });

const HISTORY_FILE = path.join(__dirname, 'streams.json');
let streams = [];
if (fs.existsSync(HISTORY_FILE)) {
  try { streams = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')); } catch {}
}

const activeProcesses = {};
const activePollers = {};

function saveStreams() {
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(streams, null, 2));
}

streams.forEach(s => {
  if (s.status === 'live' || s.status === 'paused') {
    s.status = 'ended';
    s.endedAt = new Date().toISOString();
  }
});
saveStreams();

function sanitizeOverlayText(text) {
  return String(text || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[:'%\\]/g, '')
    .trim();
}

function startOverlayPoller(stream) {
  if (stream.platform !== 'youtube') return;
  const apiKey = stream.ytApiKey || DEFAULT_YT_API_KEY;
  if (!apiKey) return;

  const subsFile = path.join(overlayDir, `${stream.id}-subs.txt`);
  const chatFile = path.join(overlayDir, `${stream.id}-chat.txt`);
  fs.writeFileSync(subsFile, 'SUBSCRIBERS: Loading...');
  fs.writeFileSync(chatFile, 'Chat: Waiting for messages...');

  let liveChatId = null;

  async function poll() {
    try {
      const chUrl = stream.ytChannelId
        ? `https://www.googleapis.com/youtube/v3/channels?part=statistics&id=${encodeURIComponent(stream.ytChannelId)}&key=${encodeURIComponent(apiKey)}`
        : `https://www.googleapis.com/youtube/v3/channels?part=statistics&forHandle=${encodeURIComponent(DEFAULT_YT_HANDLE)}&key=${encodeURIComponent(apiKey)}`;

      const chRes = await fetch(chUrl);
      const chData = await chRes.json();
      const subCount = chData?.items?.[0]?.statistics?.subscriberCount;
      if (subCount !== undefined) {
        fs.writeFileSync(subsFile, `SUBSCRIBERS: ${Number(subCount).toLocaleString()}`);
      }

      if (stream.ytLiveVideoId && !liveChatId) {
        const vidRes = await fetch(
          `https://www.googleapis.com/youtube/v3/videos?part=liveStreamingDetails&id=${encodeURIComponent(stream.ytLiveVideoId)}&key=${encodeURIComponent(apiKey)}`
        );
        const vidData = await vidRes.json();
        liveChatId = vidData?.items?.[0]?.liveStreamingDetails?.activeLiveChatId || null;
      }

      if (liveChatId) {
        const chatRes = await fetch(
          `https://www.googleapis.com/youtube/v3/liveChat/messages?liveChatId=${encodeURIComponent(liveChatId)}&part=snippet,authorDetails&maxResults=10&key=${encodeURIComponent(apiKey)}`
        );
        const chatData = await chatRes.json();
        const items = chatData?.items || [];
        if (items.length > 0) {
          const latest = items[items.length - 1];
          const author = sanitizeOverlayText(latest?.authorDetails?.displayName || 'Viewer');
          const msg = sanitizeOverlayText(latest?.snippet?.displayMessage || '');
          fs.writeFileSync(chatFile, `${author}: ${msg}`.slice(0, 50));
        }
      }
    } catch (err) {
      console.error(`[Overlay ${stream.id}] API poll error:`, err.message);
    }
  }

  poll();
  activePollers[stream.id] = setInterval(poll, 15000);
}

function stopOverlayPoller(streamId) {
  if (activePollers[streamId]) {
    clearInterval(activePollers[streamId]);
    delete activePollers[streamId];
  }
}

function startFFmpeg(stream) {
  const cleanUrl = stream.rtmpUrl.trim().replace(/\/$/, '');
  const rtmpDestination = `${cleanUrl}/${stream.streamKey.trim()}`;

  const args = [
    '-re',
    '-fflags', '+genpts',
    '-stream_loop', '-1',
    '-i', stream.videoPath
  ];

  if (stream.platform === 'youtube' && stream.enableOverlay) {
    const subsFile = path.join(overlayDir, `${stream.id}-subs.txt`);
    const chatFile = path.join(overlayDir, `${stream.id}-chat.txt`);
    const fontPath = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';

    startOverlayPoller(stream);

    const drawFilters = [
      `drawtext=fontfile=${fontPath}:textfile=${subsFile}:reload=1:fontcolor=white:fontsize=26:box=1:boxcolor=black@0.7:boxborderw=8:x=(w-text_w)/2:y=120`
    ];
    if (stream.ytLiveVideoId) {
      drawFilters.push(
        `drawtext=fontfile=${fontPath}:textfile=${chatFile}:reload=1:fontcolor=yellow:fontsize=20:box=1:boxcolor=black@0.7:boxborderw=8:x=20:y=h-th-180`
      );
    }

    args.push(
      '-vf', `scale=480:854,${drawFilters.join(',')}`,
      '-r', '24',
      '-threads', '1',
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-tune', 'zerolatency',
      '-b:v', '800k',
      '-maxrate', '800k',
      '-bufsize', '1600k',
      '-pix_fmt', 'yuv420p',
      '-g', '48',
      '-c:a', 'aac',
      '-b:a', '96k',
      '-ar', '44100',
      '-f', 'flv',
      rtmpDestination
    );
  } else {
    // Ultra-lightweight copy mode for Rooter (and YouTube when overlay is off)
    args.push('-c', 'copy', '-f', 'flv', rtmpDestination);
  }

  console.log(`[${stream.platform.toUpperCase()} ${stream.id}] Starting FFmpeg...`);
  const proc = spawn('ffmpeg', args);
  activeProcesses[stream.id] = proc;

  proc.stderr.on('data', (data) => {
    const line = data.toString().trim();
    if (line.includes('Error') || line.includes('error') || line.includes('Failed') || line.includes('Connection') || line.includes('Broken')) {
      console.error(`[FFmpeg ${stream.id}] ${line}`);
    }
  });

  proc.on('close', (code) => {
    console.log(`[Stream ${stream.id}] FFmpeg exited with code ${code}`);
    delete activeProcesses[stream.id];
    stopOverlayPoller(stream.id);

    const current = streams.find(s => s.id === stream.id);
    if (current && current.status === 'live') {
      console.log(`[Stream ${stream.id}] Auto-restarting in 3 seconds...`);
      setTimeout(() => {
        if (current.status === 'live' && fs.existsSync(current.videoPath)) {
          startFFmpeg(current);
        }
      }, 3000);
    }
  });
}

app.post('/api/go-live', upload.single('video'), (req, res) => {
  const {
    platform,
    title,
    rtmpUrl,
    streamKey,
    enableOverlay,
    ytApiKey,
    ytChannelId,
    ytLiveVideoId
  } = req.body;

  if (!req.file || !rtmpUrl || !streamKey) {
    return res.status(400).json({ error: 'Video, RTMP URL, and Stream Key are required.' });
  }

  const chosenPlatform = platform === 'rooter' ? 'rooter' : 'youtube';

  const stream = {
    id: Date.now().toString(),
    platform: chosenPlatform,
    title: title || req.file.originalname,
    rtmpUrl: rtmpUrl.trim(),
    streamKey: streamKey.trim(),
    videoPath: req.file.path,
    videoName: req.file.originalname,
    enableOverlay: chosenPlatform === 'youtube' && (enableOverlay === 'true' || enableOverlay === 'on'),
    ytApiKey: (ytApiKey || DEFAULT_YT_API_KEY).trim(),
    ytChannelId: (ytChannelId || '').trim(),
    ytLiveVideoId: (ytLiveVideoId || '').trim(),
    status: 'live',
    startedAt: new Date().toISOString(),
    endedAt: null
  };

  streams.unshift(stream);
  saveStreams();
  startFFmpeg(stream);

  res.json({ success: true, stream });
});

app.get('/api/streams', (req, res) => {
  res.json(streams);
});

app.post('/api/streams/:id/pause', (req, res) => {
  const stream = streams.find(s => s.id === req.params.id);
  if (!stream) return res.status(404).json({ error: 'Stream not found' });

  stream.status = 'paused';
  saveStreams();
  if (activeProcesses[stream.id]) {
    activeProcesses[stream.id].kill('SIGINT');
    delete activeProcesses[stream.id];
  }
  stopOverlayPoller(stream.id);
  res.json({ success: true, stream });
});

app.post('/api/streams/:id/resume', (req, res) => {
  const stream = streams.find(s => s.id === req.params.id);
  if (!stream) return res.status(404).json({ error: 'Stream not found' });
  if (!fs.existsSync(stream.videoPath)) {
    return res.status(400).json({ error: 'Video file missing on server.' });
  }

  stream.status = 'live';
  saveStreams();
  startFFmpeg(stream);
  res.json({ success: true, stream });
});

app.post('/api/streams/:id/end', (req, res) => {
  const stream = streams.find(s => s.id === req.params.id);
  if (!stream) return res.status(404).json({ error: 'Stream not found' });

  stream.status = 'ended';
  stream.endedAt = new Date().toISOString();
  saveStreams();
  if (activeProcesses[stream.id]) {
    activeProcesses[stream.id].kill('SIGKILL');
    delete activeProcesses[stream.id];
  }
  stopOverlayPoller(stream.id);
  res.json({ success: true, stream });
});

app.post('/api/streams/:id/key', (req, res) => {
  const { newStreamKey } = req.body;
  const stream = streams.find(s => s.id === req.params.id);
  if (!stream) return res.status(404).json({ error: 'Stream not found' });
  if (!newStreamKey) return res.status(400).json({ error: 'New stream key required' });

  const wasLive = stream.status === 'live';
  stream.status = 'paused';
  if (activeProcesses[stream.id]) {
    activeProcesses[stream.id].kill('SIGINT');
    delete activeProcesses[stream.id];
  }
  stopOverlayPoller(stream.id);

  stream.streamKey = newStreamKey.trim();
  if (wasLive) {
    stream.status = 'live';
    saveStreams();
    startFFmpeg(stream);
  } else {
    saveStreams();
  }
  res.json({ success: true, stream });
});

app.listen(PORT, '0.0.0.0', () => console.log(`24/7 Live Server running on port ${PORT}`));
