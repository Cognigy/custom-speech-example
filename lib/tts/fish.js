/*
 * Fish Audio TTS (https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech).
 *
 * Serves both custom-TTS modes from one handler. Fish is asked for raw
 * linear16 PCM, which we wrap in a 44-byte WAV header:
 *   - streaming (VG sends `encoding`/`sample_rate`): header with an unknown
 *     length, then the PCM is piped through as Fish produces it.
 *   - non-streaming: the PCM is buffered and sent as a complete WAV file.
 *
 * `voice` is a Fish voice model ID (the `reference_id`), e.g. from
 * https://fish.audio/discovery or a cloned voice. Prefix it with a model to
 * pick one per voice ("drama-3:<voice id>"); otherwise FISH_MODEL applies.
 *
 * Auth: the API key on the Cognigy credential is the customer's own Fish
 * Audio API key. VG sends it as `Authorization: Bearer <key>` and we forward
 * it to Fish, so this server holds no Fish credentials (see app.js).
 */
const routes = require('express').Router();
const {Readable} = require('node:stream');
const {once} = require('node:events');

const FISH_URL = process.env.FISH_URL || 'https://api.fish.audio/v1/tts';

const wavHeader = (sampleRate, dataLength) => {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(dataLength === 0xFFFFFFFF ? dataLength : 36 + dataLength, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); /* PCM */
  h.writeUInt16LE(1, 22); /* mono */
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(dataLength, 40);
  return h;
};

routes.post('/', async(req, res) => {
  const {logger} = req.app.locals;
  /* only the fields we understand; anything else VG forwards is ignored */
  const {text, voice, language, type, encoding, sample_rate} = req.body;
  const streaming = encoding !== undefined || sample_rate !== undefined;
  const sampleRate = Number(sample_rate) || 8000;

  const controller = new AbortController();
  let timer, timedOut = false, hungUp = false;
  /* stop generating (and billing) if VG hangs up before we finish */
  res.on('close', () => {
    if (!res.writableFinished) {
      hungUp = true;
      controller.abort();
    }
  });

  try {
    const apiKey = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
    if (!apiKey) {
      return res.status(401).json({error: 'missing fish audio api key: set it as the api key on the custom speech credential'});
    }
    if ([text, voice].some((v) => !v || typeof v !== 'string')) {
      return res.status(400).json({error: 'text and voice are required and must be strings'});
    }
    if (String(type).toLowerCase() === 'ssml') {
      return res.status(400).json({error: 'fish audio does not support ssml input'});
    }

    /* the voice may select the model ("s3-pro-free:<voice id>"); a bare voice id uses FISH_MODEL */
    const idx = voice.indexOf(':');
    const model = idx > 0 ? voice.slice(0, idx) : (process.env.FISH_MODEL || 's3-pro');
    const referenceId = idx > 0 ? voice.slice(idx + 1) : voice;

    /* covers time to first audio byte; once audio flows, a long utterance may take longer */
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Number(process.env.FISH_TIMEOUT_MS) || 30000);
    const startAt = process.hrtime();
    const response = await fetch(FISH_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'model': model
      },
      body: JSON.stringify({
        text,
        reference_id: referenceId,
        /* Fish takes BCP-47 as-is; it only steers text normalization */
        language: language || null,
        /* raw PCM: Fish's own WAV header carries placeholder sizes, so we write our own */
        format: 'pcm',
        sample_rate: sampleRate
      }),
      signal: controller.signal
    });

    if (!response.ok) {
      clearTimeout(timer);
      let detail = (await response.text()).slice(0, 512);
      try {
        detail = JSON.parse(detail).message || detail;
      } catch (e) { /* not JSON, keep the raw text */ }
      logger.error({statusCode: response.status, detail, model}, 'synthAudio: Error synthesizing speech using fish');
      return res.status(response.status).json({error: detail});
    }

    /* fetch resolves on response headers: wait for the first audio bytes before we commit to a 200 */
    const pcm = Readable.fromWeb(response.body);
    await once(pcm, 'readable');
    clearTimeout(timer);
    const elapsed = () => {
      const diff = process.hrtime(startAt);
      return (diff[0] * 1e3 + diff[1] * 1e-6).toFixed(0);
    };

    if (streaming) {
      /* no Content-Length: Express sends it chunked, so VG starts playback on chunk one */
      res.set('Content-Type', 'audio/wav');
      res.write(wavHeader(sampleRate, 0xFFFFFFFF));
      pcm.on('error', (err) => {
        /* headers are sent: all we can do is log and drop the connection */
        if (hungUp) logger.info('synthAudio: client hung up mid-stream, cancelled fish request');
        else logger.error({err: err.message}, 'synthAudio: Error while streaming fish response');
        res.destroy();
      });
      pcm.on('end', () => logger.info({model, voice: referenceId}, `finished streaming speech from fish in ${elapsed()} ms`));
      return pcm.pipe(res);
    }

    const chunks = [];
    for await (const chunk of pcm) chunks.push(chunk);
    const audio = Buffer.concat(chunks);
    logger.info({model, voice: referenceId}, `successfully synthesized speech using fish in ${elapsed()} ms`);
    res.set('Content-Type', 'audio/wav');
    res.send(Buffer.concat([wavHeader(sampleRate, audio.length), audio]));
  } catch (err) {
    clearTimeout(timer);
    if (hungUp) return logger.info('synthAudio: client hung up, cancelled fish request');
    logger.error({err: err.message}, 'synthAudio: Error synthesizing speech using fish');
    if (!res.headersSent) {
      res.status(timedOut ? 504 : 500).json({error: timedOut ? 'fish request timed out' : err.message});
    }
  }
});

module.exports = routes;
