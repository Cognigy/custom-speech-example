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
 * https://fish.audio/discovery or a cloned voice.
 *
 * Auth: the API key on the Cognigy credential is the customer's own Fish
 * Audio API key. VG sends it as `Authorization: Bearer <key>` and we forward
 * it to Fish, so this server holds no Fish credentials (see app.js).
 */
const routes = require('express').Router();
const {Readable} = require('node:stream');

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
  const model = process.env.FISH_MODEL || 's3-pro';

  const controller = new AbortController();
  let timer;
  /* stop generating (and billing) if VG hangs up before we finish */
  res.on('close', () => !res.writableFinished && controller.abort());

  try {
    const apiKey = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
    if (!apiKey) {
      return res.status(401).json({error: 'missing fish audio api key: set it as the api key on the custom speech credential'});
    }
    if (!text || !voice) {
      return res.status(400).json({error: 'missing required parameters: text, voice'});
    }
    if (String(type).toLowerCase() === 'ssml') {
      return res.status(400).json({error: 'fish audio does not support ssml input'});
    }

    timer = setTimeout(() => controller.abort(), Number(process.env.FISH_TIMEOUT_MS) || 30000);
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
        reference_id: voice,
        /* Fish takes BCP-47 as-is; it only steers text normalization */
        language: language || null,
        format: 'pcm',
        sample_rate: sampleRate
      }),
      signal: controller.signal
    });
    /* the timeout guards time-to-first-byte; a long utterance may stream for longer */
    clearTimeout(timer);

    if (!response.ok) {
      const detail = (await response.text()).slice(0, 512);
      logger.error({statusCode: response.status, detail}, 'synthAudio: Error synthesizing speech using fish');
      return res.status(response.status).json({error: detail});
    }

    if (streaming) {
      /* no Content-Length: Express sends it chunked, so VG starts playback on chunk one */
      res.set('Content-Type', 'audio/wav');
      res.write(wavHeader(sampleRate, 0xFFFFFFFF));
      const pcm = Readable.fromWeb(response.body);
      pcm.on('error', (err) => {
        logger.error({err: err.message}, 'synthAudio: Error while streaming fish response');
        res.destroy(err);
      });
      pcm.on('end', () => {
        const diff = process.hrtime(startAt);
        logger.info({model, voice}, `finished streaming speech from fish in ${(diff[0] * 1e3 + diff[1] * 1e-6).toFixed(0)} ms`);
      });
      return pcm.pipe(res);
    }

    const pcm = Buffer.from(await response.arrayBuffer());
    const diff = process.hrtime(startAt);
    logger.info({model, voice}, `successfully synthesized speech using fish in ${(diff[0] * 1e3 + diff[1] * 1e-6).toFixed(0)} ms`);
    res.set('Content-Type', 'audio/wav');
    res.send(Buffer.concat([wavHeader(sampleRate, pcm.length), pcm]));
  } catch (err) {
    clearTimeout(timer);
    const timedOut = err.name === 'AbortError' && !res.destroyed;
    logger.error({err: err.message}, 'synthAudio: Error synthesizing speech using fish');
    if (!res.headersSent) {
      res.status(timedOut ? 504 : 500).json({error: timedOut ? 'fish request timed out' : err.message});
    }
  }
});

module.exports = routes;
