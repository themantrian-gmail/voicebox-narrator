// A tiny stand-in for the Voicebox backend, for tests and UI work without a GPU.
import http from 'node:http';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const LINE_SEEDS = [
  ['line-1', 0, 3.2, 'Today we are building the wooden frame.'],
  ['line-2', 3.5, 6.4, 'First, measure every piece twice.'],
  ['line-3', 6.7, 9.9, 'Then fix it firmly with screws.'],
];

const QWEN_LANGUAGES = ['zh', 'en', 'ja', 'ko', 'de', 'fr', 'ru', 'pt', 'es', 'it'];
const CHATTERBOX_LANGUAGES = [
  ...QWEN_LANGUAGES,
  'he', 'ar', 'da', 'el', 'fi', 'hi', 'ms', 'nl', 'no', 'pl', 'sv', 'sw', 'tr',
];

// Shapes follow Voicebox's /models/status, /engines and /dub/capabilities replies.
const DEFAULT_MODELS = [
  {
    model_name: 'whisper-base',
    display_name: 'Whisper Base',
    engine: 'whisper',
    downloaded: true,
    downloading: false,
    size_mb: 150,
    loaded: false,
    available: true,
    unavailable_reason: null,
  },
  {
    model_name: 'whisper-turbo',
    display_name: 'Whisper Turbo',
    engine: 'whisper',
    downloaded: false,
    downloading: false,
    size_mb: 1600,
    loaded: false,
    available: true,
    unavailable_reason: null,
  },
  {
    model_name: 'chatterbox-tts',
    display_name: 'Chatterbox TTS (Multilingual)',
    engine: 'chatterbox',
    downloaded: true,
    downloading: false,
    size_mb: 3200,
    loaded: false,
    available: true,
    unavailable_reason: null,
  },
  {
    model_name: 'qwen-tts-1.7B',
    display_name: 'Qwen TTS 1.7B',
    engine: 'qwen',
    downloaded: false,
    downloading: false,
    size_mb: 3500,
    loaded: false,
    available: true,
    unavailable_reason: null,
  },
  {
    model_name: 'qwen-tts-0.6B',
    display_name: 'Qwen TTS 0.6B',
    engine: 'qwen',
    downloaded: false,
    downloading: false,
    size_mb: 1200,
    loaded: false,
    available: true,
    unavailable_reason: null,
  },
];

const ENGINES = [
  {
    engine: 'chatterbox',
    display_name: 'Chatterbox',
    models: [
      {
        model_name: 'chatterbox-tts',
        display_name: 'Chatterbox TTS (Multilingual)',
        model_size: null,
        languages: CHATTERBOX_LANGUAGES,
      },
    ],
    instruct: false,
    voice_types: ['cloned'],
    unavailable_reason: null,
  },
  {
    engine: 'qwen',
    display_name: 'Qwen3-TTS',
    models: [
      {
        model_name: 'qwen-tts-1.7B',
        display_name: 'Qwen TTS 1.7B',
        model_size: '1.7B',
        languages: QWEN_LANGUAGES,
      },
      {
        model_name: 'qwen-tts-0.6B',
        display_name: 'Qwen TTS 0.6B',
        model_size: '0.6B',
        languages: QWEN_LANGUAGES,
      },
    ],
    instruct: false,
    voice_types: ['cloned'],
    unavailable_reason: null,
  },
];

function payloadFromMultipart(buffer) {
  const text = buffer.toString('latin1');
  const match = text.match(/name="payload"\r?\n\r?\n(\{[\s\S]*?\})\r?\n--/);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

export function startMockVoicebox({
  port = 0,
  videoPath = process.env.MOCK_VIDEO_PATH,
  models = DEFAULT_MODELS,
  ffmpeg = true,
  filesystemHealthy = true,
} = {}) {
  const state = {
    models: models.map((model) => ({ ...model })),
    ffmpeg: ffmpeg !== false,
    filesystemHealthy: filesystemHealthy !== false,
    diskFreeMb: 64000,
    healthStatus: 'healthy',
    profiles: [
      {
        id: 'voice-1',
        name: 'My voice',
        description: 'Cloned for tests',
        language: 'en',
        voice_type: 'cloned',
        sample_count: 2,
        generation_count: 0,
      },
    ],
    profileSeq: 1,
    projectSeq: 0,
    jobSeq: 0,
    projects: new Map(),
    jobs: new Map(),
    lastProjectPayload: null,
  };

  const videoBytes = videoPath && fs.existsSync(videoPath)
    ? fs.readFileSync(videoPath)
    : Buffer.from('fake-mp4-bytes-for-tests-'.repeat(200));

  function send(res, status, body, headers = {}) {
    const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': buffer.length,
      ...headers,
    });
    res.end(buffer);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  function jobPayload(job) {
    return {
      id: job.id,
      project_id: job.projectId,
      kind: job.kind,
      language: job.language || null,
      status: job.status,
      stage: job.stage || null,
      stage_label: job.stage_label || null,
      progress: job.progress || 0,
      message: job.message || null,
      error: job.error || null,
      error_code: job.error_code || null,
      steps: job.steps,
      done_steps: job.done_steps || [],
      params: {},
      result: job.result || null,
      created_at: job.created_at,
      started_at: job.started_at || null,
      finished_at: job.finished_at || null,
    };
  }

  function newJob(kind, projectId, steps, language = 'en') {
    const id = `job-${++state.jobSeq}`;
    const job = {
      id,
      kind,
      projectId,
      language,
      steps,
      status: 'queued',
      polls: 0,
      created_at: new Date().toISOString(),
    };
    state.jobs.set(id, job);
    return job;
  }

  function pollJob(job) {
    job.polls += 1;
    if (job.status === 'done' || job.status === 'failed') return job;
    job.started_at = job.started_at || new Date().toISOString();
    const totalPolls = job.kind === 'analyze' ? 3 : 2;
    if (job.polls < totalPolls) {
      job.status = 'running';
      if (job.kind === 'analyze') {
        job.stage = job.polls === 1 ? 'prepare' : 'transcribe';
        job.stage_label = job.polls === 1 ? 'Preparing' : 'Transcribing';
        job.progress = job.polls === 1 ? 0.25 : 0.7;
        job.message = job.polls === 1 ? 'Preparing your video' : 'Transcribing 1 of 1';
      } else if (job.kind === 'generate') {
        job.stage = 'generate';
        job.stage_label = 'Generating';
        job.progress = 0.55;
        job.message = 'Generating 2 of 3';
      } else {
        job.stage = 'export';
        job.stage_label = 'Exporting';
        job.progress = 0.6;
        job.message = 'Writing the file';
      }
      return job;
    }
    job.status = 'done';
    job.progress = 1;
    job.stage = null;
    job.message = null;
    job.finished_at = new Date().toISOString();
    job.done_steps = job.steps;
    if (job.kind === 'export') job.result = { export_id: 'export-1', path: '/data/exports/clip.en.mp4' };
    return job;
  }

  function linesPayload(project, language) {
    return [...project.lines.values()]
      .filter((line) => !line.deleted)
      .sort((a, b) => a.start - b.start)
      .map((line, index) => ({
        id: line.id,
        position: index,
        start: line.start,
        end: line.end,
        source_text: line.source,
        flags: [],
        locked: false,
        speaker_id: 'speaker-1',
        translation: line.translations[language]
          ? {
              language,
              text: line.translations[language],
              take_state: 'stale',
              origin: 'manual',
              status: 'ready',
            }
          : null,
        issues: [],
      }));
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const { pathname } = url;
      const method = req.method || 'GET';

      if (method === 'GET' && pathname === '/health') {
        send(res, 200, {
          status: state.healthStatus,
          model_loaded: false,
          model_downloaded: true,
          gpu_available: true,
          gpu_type: 'CUDA (Test GPU)',
          backend_type: 'pytorch',
          backend_variant: 'cuda',
        });
        return;
      }

      if (method === 'GET' && pathname === '/models/status') {
        send(res, 200, { models: state.models });
        return;
      }

      if (method === 'GET' && pathname === '/engines') {
        send(res, 200, { engines: ENGINES });
        return;
      }

      if (method === 'GET' && pathname === '/dub/capabilities') {
        const whisper = state.models
          .filter((model) => model.engine === 'whisper' && model.downloaded)
          .map((model) => model.model_name.replace(/^whisper-/, ''));
        send(res, 200, {
          ffmpeg: state.ffmpeg,
          speech_recognition: { ready: whisper.length > 0, downloaded: whisper, default: whisper[0] || null },
          speaker_detection: { ready: false, available: false },
          llm: {},
          separation: { name: 'uvr-mdx-net-voc-ft', installed: true, installing: false },
          models: [],
          stages: ['prepare', 'separate', 'transcribe', 'lines', 'clone', 'generate', 'fit', 'autofit', 'mix', 'export'],
        });
        return;
      }

      if (method === 'GET' && pathname === '/health/filesystem') {
        send(res, 200, {
          healthy: state.filesystemHealthy,
          disk_free_mb: state.diskFreeMb,
          disk_total_mb: 120000,
          directories: [],
        });
        return;
      }

      if (method === 'GET' && pathname === '/profiles') {
        send(res, 200, state.profiles);
        return;
      }

      if (method === 'POST' && pathname === '/profiles') {
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        const profile = {
          id: `voice-${++state.profileSeq}`,
          name: String(body.name || 'Voice'),
          description: body.description || null,
          language: body.language || 'en',
          voice_type: body.voice_type || 'cloned',
          sample_count: 0,
          generation_count: 0,
        };
        state.profiles.push(profile);
        send(res, 200, profile);
        return;
      }

      if (method === 'POST' && pathname === '/transcribe') {
        await readBody(req);
        send(res, 200, {
          text: 'This is my voice. I am showing how the work is done.',
          duration: 4.4,
          language: 'en',
        });
        return;
      }

      let match = pathname.match(/^\/profiles\/([^/]+)\/samples$/);
      if (method === 'POST' && match) {
        const profile = state.profiles.find((item) => item.id === decodeURIComponent(match[1]));
        await readBody(req);
        if (!profile) {
          send(res, 404, { detail: 'Profile not found' });
          return;
        }
        profile.sample_count += 1;
        send(res, 200, {
          id: `sample-${profile.sample_count}`,
          profile_id: profile.id,
          audio_path: 'profiles/sample.wav',
          reference_text: 'Reference text',
        });
        return;
      }

      match = pathname.match(/^\/profiles\/([^/]+)$/);
      if (method === 'DELETE' && match) {
        const id = decodeURIComponent(match[1]);
        state.profiles = state.profiles.filter((item) => item.id !== id);
        send(res, 200, { message: 'Profile deleted successfully' });
        return;
      }

      if (method === 'POST' && pathname === '/dub/projects') {
        const body = await readBody(req);
        const payload = payloadFromMultipart(body);
        state.lastProjectPayload = payload;
        if (!payload) {
          send(res, 400, { detail: { message: 'Send video multipart data.', code: 'bad_request' } });
          return;
        }
        if (!payload.consent) {
          send(res, 400, { detail: { message: 'Confirm you have the right to use the voices.', code: 'consent_required' } });
          return;
        }
        const id = `project-${++state.projectSeq}`;
        const project = {
          id,
          name: payload.name || 'video',
          payload,
          lines: new Map(),
          generated: false,
        };
        for (const [lineId, start, end, source] of LINE_SEEDS) {
          project.lines.set(lineId, { id: lineId, start, end, source, translations: {}, deleted: false });
        }
        state.projects.set(id, project);
        const job = newJob('analyze', id, ['prepare', 'separate', 'transcribe', 'lines'], payload.source_language || 'en');
        send(res, 200, {
          project: {
            id,
            name: project.name,
            status: 'preparing',
            source_language: payload.source_language || 'en',
            target_languages: payload.target_languages || ['en'],
            media: { has_video: true, duration: 10 },
          },
          job: jobPayload(job),
        });
        return;
      }

      match = pathname.match(/^\/dub\/projects\/([^/]+)\/lines$/);
      if (match) {
        const project = state.projects.get(decodeURIComponent(match[1]));
        if (!project) {
          send(res, 404, { detail: 'Dub project not found' });
          return;
        }
        if (method === 'GET') {
          const language = url.searchParams.get('lang') || 'en';
          send(res, 200, { language, lines: linesPayload(project, language) });
          return;
        }
        if (method === 'PATCH') {
          const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
          const language = body.language || 'en';
          for (const edit of body.edits || []) {
            const line = project.lines.get(edit.id);
            if (!line) continue;
            if (edit.delete) {
              line.deleted = true;
              continue;
            }
            if (edit.source_text != null) line.source = edit.source_text;
            if (edit.translation != null) line.translations[language] = edit.translation;
          }
          send(res, 200, { lines: linesPayload(project, language), deleted: [], stale: 0 });
          return;
        }
      }

      match = pathname.match(/^\/dub\/projects\/([^/]+)\/(generate|export)$/);
      if (method === 'POST' && match) {
        const project = state.projects.get(decodeURIComponent(match[1]));
        const action = match[2];
        if (!project) {
          send(res, 404, { detail: 'Dub project not found' });
          return;
        }
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        if (action === 'generate') {
          const language = body.language || 'en';
          const voiced = [...project.lines.values()].filter((line) => !line.deleted && line.translations[language]);
          if (!voiced.length) {
            send(res, 400, { detail: { message: 'There are no lines to narrate yet.', code: 'no_lines' } });
            return;
          }
          project.generated = true;
          const job = newJob('generate', project.id, ['clone', 'generate', 'fit', 'mix'], language);
          send(res, 200, jobPayload(job));
          return;
        }
        if (!project.generated) {
          send(res, 400, { detail: { message: 'Generate the narration before exporting.', code: 'missing_takes' } });
          return;
        }
        const job = newJob('export', project.id, ['fit', 'export'], body.language || 'en');
        send(res, 200, { export: null, job: jobPayload(job) });
        return;
      }

      match = pathname.match(/^\/dub\/jobs\/([^/]+)$/);
      if (method === 'GET' && match) {
        const job = state.jobs.get(decodeURIComponent(match[1]));
        if (!job) {
          send(res, 404, { detail: 'Job not found' });
          return;
        }
        send(res, 200, jobPayload(pollJob(job)));
        return;
      }

      match = pathname.match(/^\/dub\/jobs\/([^/]+)\/cancel$/);
      if (method === 'POST' && match) {
        const job = state.jobs.get(decodeURIComponent(match[1]));
        if (!job) {
          send(res, 404, { detail: 'Job not found' });
          return;
        }
        job.status = 'cancelled';
        job.error = 'Cancelled';
        send(res, 200, jobPayload(job));
        return;
      }

      match = pathname.match(/^\/dub\/projects\/([^/]+)$/);
      if (method === 'DELETE' && match) {
        const id = decodeURIComponent(match[1]);
        state.projects.delete(id);
        send(res, 200, { deleted: id });
        return;
      }

      if (method === 'GET' && pathname === '/dub/exports/export-1') {
        send(res, 200, {
          id: 'export-1',
          project_id: 'project-1',
          format: 'mp4',
          languages: ['en'],
          path: '/data/exports/clip.en.mp4',
          size: videoBytes.length,
          created_at: new Date().toISOString(),
          url: '/dub/exports/export-1/file',
        });
        return;
      }

      if (method === 'GET' && pathname === '/dub/exports/export-1/file') {
        const range = req.headers.range;
        const headers = {
          'content-type': 'video/mp4',
          'content-disposition': 'attachment; filename="clip.en.mp4"',
          'accept-ranges': 'bytes',
          'x-content-type-options': 'nosniff',
        };
        if (range) {
          const bytes = /bytes=(\d*)-(\d*)/.exec(range);
          const start = bytes && bytes[1] ? Number(bytes[1]) : 0;
          const end = bytes && bytes[2] ? Math.min(Number(bytes[2]), videoBytes.length - 1) : videoBytes.length - 1;
          if (start >= videoBytes.length || start > end) {
            res.writeHead(416, { 'content-range': `bytes */${videoBytes.length}` });
            res.end();
            return;
          }
          const slice = videoBytes.subarray(start, end + 1);
          res.writeHead(206, {
            ...headers,
            'content-range': `bytes ${start}-${end}/${videoBytes.length}`,
            'content-length': slice.length,
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, { ...headers, 'content-length': videoBytes.length });
        res.end(videoBytes);
        return;
      }

      send(res, 404, { detail: 'Not found' });
    } catch (err) {
      send(res, 500, { detail: String(err?.message || err) });
    }
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        server,
        port: address.port,
        url: `http://127.0.0.1:${address.port}`,
        state,
      });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.MOCK_PORT || process.env.PORT || 19999);
  const mock = await startMockVoicebox({ port });
  console.log(`Mock Voicebox is running at ${mock.url}`);
}
