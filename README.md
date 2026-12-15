# Custom Speech Example

This repository serves as an illustrative guide for integrating support for a
custom speech vendor into [Cognigy Voice Gateway](https://www.cognigy.com/platform/cognigy-voice-gateway)
using the speech API. It showcases the incorporation of the following examples:

**TTS**:

- [google](https://cloud.google.com/text-to-speech/docs) — non-streaming
- [elevenlabs](https://beta.elevenlabs.io/) — non-streaming
- [rime](https://docs.rime.ai/api-reference/coda/http) — non-streaming
- [fish audio](https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech) — streaming and non-streaming
- [deepgram](https://developers.deepgram.com/docs/text-to-speech) — **streaming** (reference implementation of the streaming TTS contract)

**STT**:

- [google](https://cloud.google.com/speech-to-text)
- [gladia](https://docs.gladia.io/reference/live-audio)
- [assemblyAI](https://www.assemblyai.com/docs/walkthroughs#realtime-streaming-transcription)
- [Vosk](https://alphacephei.com/vosk/server).

## TTS: non-streaming vs. streaming

Custom TTS vendors support two modes over the **same HTTP endpoint**:

| | Non-streaming (default) | Streaming |
|---|---|---|
| How VG plays it | Buffers the full response, writes it to a file, then plays the file | Plays audio as chunks arrive |
| Perceived latency | Full synthesis time + transfer | Time-to-first-byte (~200–500 ms typical) |
| Response format | Any audio format VG can decode (MP3, WAV, OGG, …) | **Streamed WAV** — 44-byte RIFF header + linear16 PCM at 8000 Hz mono |
| Request body | Same JSON body | Same JSON body |
| How to deliver | `res.send(buffer)` with `Content-Length` | Pipe/flush the response body (chunked transfer encoding) |
| Enabled by | Always available | The **"Enable text-to-speech streaming"** checkbox on the custom speech credential |

The request your endpoint receives is **identical** in both modes. The only
difference is how you deliver the response: buffer it (non-streaming) or stream
it (streaming). If your endpoint already returns `audio/wav` at linear16/8 kHz,
enabling streaming is just a matter of streaming the body instead of buffering.

In both modes the JSON body (and the URL's query string) may carry additional
fields beyond the baseline ones. Your endpoint should ignore fields it doesn't
know. See [DEVELOPER_GUIDE.md → Additional request fields and query
parameters](DEVELOPER_GUIDE.md#additional-request-fields-and-query-parameters).

> **The full streaming contract** — request/response shape, WAV format
> requirements, error semantics, and the enablement flow — is documented in
> [DEVELOPER_GUIDE.md → Streaming TTS](DEVELOPER_GUIDE.md#streaming-tts).
> The `deepgram` module in this repo ([`lib/tts/deepgram.js`](lib/tts/deepgram.js))
> is a working reference implementation.

## Configuration

You can configure the application to connect to all of the providers or just
some depending on the environment variables supplied.

- To use google, supply `GCP_JSON_KEY_FILE` pointing to your google json key
- To use elevenlabs, supply `ELEVEN_API_KEY` which has your api key
- To use rime, supply `RIME_API_KEY` which has your api key. Optionally supply
  `RIME_MODEL_ID` (`coda`, `arcana`, or `mistv2`; defaults to `coda`); you can
  also pick the model per voice by naming the voice `<modelId>:<speaker>`
  (e.g. `arcana:luna`). `RIME_TIMEOUT_MS` caps the upstream request time
  (default 30000)
- To use fish audio, no server-side key is needed: put your own Fish Audio API
  key in the custom speech credential's api key field, and it is forwarded to
  Fish Audio (`/synthesize/fish` does not check `API_KEY`). Set the voice to a
  Fish Audio voice model ID. Optionally supply `FISH_MODEL` (`s3-pro`,
  `s3-pro-free`, `drama-3`, `s2.1-pro`, ...; defaults to `s3-pro`); you can also
  pick the model per voice by naming the voice `<model>:<voice id>`
  (e.g. `drama-3:<voice id>`). Model names are passed to Fish Audio unchecked.
  `FISH_TIMEOUT_MS` caps the wait for the first audio byte (default 30000). It
  serves both modes: check "Enable text-to-speech streaming" to stream, or leave
  it unchecked to receive a complete WAV file
- To use deepgram (streaming TTS), supply `DEEPGRAM_API_KEY`
- To use assemblyAI, supply `ASSEMBLY_AI_API_TOKEN` which has your assemblyAI api key
- To use gladia, supply `GLADIA_API_KEY`
- To use Vosk, supply `VOSK_URL` which has the ip:port of the Vosk server grpc endpoint

## Running

```bash
$ npm ci

$ API_KEY=<apikey> \
GCP_JSON_KEY_FILE=<google-json-key-path> \
ASSEMBLY_AI_API_TOKEN=<assemblyai-api-key> \
VOSK_URL=xxxx:yyyy \
GLADIA_API_KEY=xxxxxxxx \
ELEVEN_API_KEY=xxxxxxx \
DEEPGRAM_API_KEY=xxxxxxx \
HTTP_PORT=3000 node app.js
```

Then, in the Cognigy Voice Gateway portal create a custom speech vendor,
providing the wss (for STT) and http(s) (for TTS) URLs to your server,
and your api key (`apikey`).

- **STT** connects over WebSocket at `/transcribe/<provider-name>`.
- **TTS** connects over HTTP POST at `/synthesize/<provider-name>` — for both
  streaming and non-streaming vendors.

To use a **streaming** TTS vendor (e.g. `deepgram`), also check
**"Enable text-to-speech streaming"** on the custom speech credential. Leave it
unchecked to use the non-streaming path.

After adding the custom speech vendors you can use them in a Cognigy Voice Gateway
application. Make sure this application is running and accessible at the URLs
you provisioned into Cognigy Voice Gateway.
