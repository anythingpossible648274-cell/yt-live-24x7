const express = require('express');
const multer = require('multer');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static('public'));

const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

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

function startFFmpeg(stream) {
  const rtmpDestination = `${stream.rtmpUrl.replace(/\/$/, '')}/${stream.streamKey}`;

  // Lightweight stream copy mode for low-RAM free servers
  const args = [
    '-re',
    '-stream_loop', '-1',
    '-i', stream.videoPath,
    '-c', 'copy',
    '-f', 'flv',
    rtmpDestination
  ];

  const proc = spawn('ffmpeg', args);
  activeProcesses[stream.id] = proc;

  proc.on('close', () => {
    delete activeProcesses[stream.id];
    const current = streams.find(s => s.id === stream.id);
    if (current && current.status === 'live') {
      current.status = 'ended';
      current.endedAt = new Date().toISOString();
      saveStreams();
    }
  });
}

app.post('/api/go-live', upload.single('video'), (req, res) => {
  const { title, rtmpUrl, streamKey } = req.body;
  if (!req.file || !rtmpUrl || !streamKey) {
    return res.status(400).json({ error: 'Video, RTMP URL, and Stream Key are required.' });
  }

  const stream = {
    id: Date.now().toString(),
    title: title || req.file.originalname,
    rtmpUrl: rtmpUrl.trim(),
    streamKey: streamKey.trim(),
    videoPath: req.file.path,
    videoName: req.file.originalname,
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

  if (activeProcesses[stream.id]) {
    activeProcesses[stream.id].kill('SIGINT');
    delete activeProcesses[stream.id];
  }
  stream.status = 'paused';
  saveStreams();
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

  if (activeProcesses[stream.id]) {
    activeProcesses[stream.id].kill('SIGKILL');
    delete activeProcesses[stream.id];
  }
  stream.status = 'ended';
  stream.endedAt = new Date().toISOString();
  saveStreams();
  res.json({ success: true, stream });
});

app.post('/api/streams/:id/key', (req, res) => {
  const { newStreamKey } = req.body;
  const stream = streams.find(s => s.id === req.params.id);
  if (!stream) return res.status(404).json({ error: 'Stream not found' });
  if (!newStreamKey) return res.status(400).json({ error: 'New stream key required' });

  const wasLive = stream.status === 'live';
  if (activeProcesses[stream.id]) {
    activeProcesses[stream.id].kill('SIGINT');
    delete activeProcesses[stream.id];
  }

  stream.streamKey = newStreamKey.trim();
  saveStreams();

  if (wasLive) {
    startFFmpeg(stream);
  }
  res.json({ success: true, stream });
});

app.listen(PORT, '0.0.0.0', () => console.log(`24/7 Live Server running on port ${PORT}`));
