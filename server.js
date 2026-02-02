const express = require('express');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3001;
const TEMP_DIR = path.join(__dirname, 'temp');
const OUTPUT_DIR = path.join(__dirname, 'output');

// Audiveris executable path - check common install locations
const AUDIVERIS_PATHS = [
  'audiveris',
  'C:\\Program Files\\Audiveris\\bin\\Audiveris.exe',
  'C:\\Program Files\\Audiveris\\Audiveris.exe',
];

function findAudiveris() {
  // Check if audiveris is on PATH first
  const { execFileSync } = require('child_process');
  for (const p of AUDIVERIS_PATHS) {
    try {
      execFileSync(p, ['-help'], { timeout: 10000, stdio: 'pipe' });
      return p;
    } catch {
      // try next
    }
  }
  return null;
}

// Ensure directories exist
fs.mkdirSync(TEMP_DIR, { recursive: true });
fs.mkdirSync(OUTPUT_DIR, { recursive: true });

function downloadFile(url, destPath) {
  return new Promise((resolve, reject) => {
    const proto = url.startsWith('https') ? https : http;
    const request = (urlStr) => {
      proto.get(urlStr, { headers: { 'User-Agent': 'OMR-Service/1.0' } }, (res) => {
        // Follow redirects
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const redirectUrl = res.headers.location.startsWith('http')
            ? res.headers.location
            : new URL(res.headers.location, urlStr).href;
          request(redirectUrl);
          return;
        }
        if (res.statusCode !== 200) {
          reject(new Error(`Download failed with status ${res.statusCode}`));
          return;
        }
        const file = fs.createWriteStream(destPath);
        res.pipe(file);
        file.on('finish', () => {
          file.close();
          resolve();
        });
        file.on('error', (err) => {
          fs.unlink(destPath, () => {});
          reject(err);
        });
      }).on('error', reject);
    };
    request(url);
  });
}

function runAudiveris(inputPath, outputDir) {
  return new Promise((resolve, reject) => {
    const audiverisPath = findAudiveris();
    if (!audiverisPath) {
      reject(new Error('Audiveris not found. Install it via: winget install Audiveris'));
      return;
    }

    const args = ['-batch', '-export', '-output', outputDir, '--', inputPath];

    console.log(`Running: ${audiverisPath} ${args.join(' ')}`);

    const child = execFile(audiverisPath, args, {
      timeout: 300000, // 5 minute timeout
      maxBuffer: 10 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (stdout) console.log('Audiveris stdout:', stdout);
      if (stderr) console.log('Audiveris stderr:', stderr);
      if (error) {
        reject(new Error(`Audiveris failed: ${error.message}\n${stderr || ''}`));
        return;
      }
      resolve();
    });

    child.on('error', reject);
  });
}

function findOutputFiles(dir, baseName) {
  // Audiveris outputs .mxl files. The output structure may include
  // a subdirectory named after the input file.
  const results = [];

  function walk(d) {
    const entries = fs.readdirSync(d, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(d, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.name.endsWith('.mxl') || entry.name.endsWith('.musicxml') || entry.name.endsWith('.xml')) {
        results.push(fullPath);
      }
    }
  }

  walk(dir);
  return results;
}

// Health check
app.get('/health', (req, res) => {
  const audiveris = findAudiveris();
  res.json({
    status: 'ok',
    audiveris: audiveris ? 'found' : 'not found',
    audiverisPath: audiveris,
  });
});

// Convert PDF to MusicXML (supports url or filePath)
app.post('/convert', async (req, res) => {
  const { url, filePath } = req.body;
  if (!url && !filePath) {
    return res.status(400).json({ error: 'Missing "url" or "filePath" in request body' });
  }

  const timestamp = Date.now();
  const safeName = `score_${timestamp}`;
  const jobOutputDir = path.join(OUTPUT_DIR, safeName);
  let inputFile;
  let shouldCleanup = false;

  fs.mkdirSync(jobOutputDir, { recursive: true });

  try {
    if (filePath) {
      // Local file mode
      const resolved = path.resolve(filePath);
      if (!fs.existsSync(resolved)) {
        return res.status(400).json({ error: `File not found: ${resolved}` });
      }
      inputFile = resolved;
      console.log(`Using local file: ${inputFile}`);
    } else {
      // URL download mode
      const ext = path.extname(new URL(url).pathname) || '.pdf';
      inputFile = path.join(TEMP_DIR, `${safeName}${ext}`);
      shouldCleanup = true;
      console.log(`Downloading: ${url}`);
      await downloadFile(url, inputFile);
      console.log(`Downloaded to: ${inputFile}`);
    }

    console.log('Running Audiveris...');
    await runAudiveris(inputFile, jobOutputDir);
    console.log('Audiveris complete');

    // Find output files
    const outputFiles = findOutputFiles(jobOutputDir, safeName);

    if (outputFiles.length === 0) {
      return res.status(500).json({ error: 'Audiveris produced no MusicXML output' });
    }

    // Return the first .mxl file as a download
    const outputFile = outputFiles[0];
    const fileName = path.basename(outputFile);
    console.log(`Returning: ${outputFile}`);

    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Content-Type', 'application/vnd.recordare.musicxml+xml');
    res.sendFile(outputFile);
  } catch (err) {
    console.error('Convert error:', err.message);
    res.status(500).json({ error: err.message });
  } finally {
    if (shouldCleanup && inputFile) {
      try { fs.unlinkSync(inputFile); } catch {}
    }
  }
});

// Also support GET for convenience
app.get('/convert', async (req, res) => {
  const url = req.query.url;
  if (!url) {
    return res.status(400).json({ error: 'Missing "url" query parameter' });
  }
  // Delegate to POST handler logic
  req.body = { url };
  app.handle(req, res);
});

app.listen(PORT, () => {
  const audiveris = findAudiveris();
  console.log(`OMR Service running on http://localhost:${PORT}`);
  console.log(`Audiveris: ${audiveris || 'NOT FOUND - install via: winget install Audiveris'}`);
  console.log('');
  console.log('Usage:');
  console.log(`  POST http://localhost:${PORT}/convert`);
  console.log('  Body: { "url": "https://example.com/sheet-music.pdf" }');
  console.log('');
  console.log(`  GET http://localhost:${PORT}/health`);
});
