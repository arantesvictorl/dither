<p align="center">
  <img src="extension/docs/banner.png" alt="Dither" width="880">
</p>

<p align="center">
  A browser extension for recording, transcribing and managing meetings, with local audio processing and configurable AI models.
</p>

<p align="center">
  Chrome · WebGPU · Manifest V3
</p>

<p align="center">
  <img src="extension/docs/painel-gravando.png" alt="Dither side panel beside a simulated Google Meet call while recording" width="760">
</p>
<p align="center"><sub>Recording controls beside the call, without covering the video tiles (simulated meeting).</sub></p>

## Features

- Record meeting audio and your microphone in Google Meet and Microsoft Teams on the web.
- Start and stop recordings automatically, or use the extension controls and keyboard shortcut.
- Keep recording controls beside the call without covering the meeting.
- Transcribe locally via WebGPU, or configure a compatible API.
- Separate speakers locally, with a compatible API or from meeting captions.
- Review recordings, search transcripts, play audio and export text or audio.
- Recover interrupted sessions and retry transcription without discarding the previous result.
- Switch between light and dark themes.

Google Meet is in daily use. Teams web support is experimental and has not yet been validated in a real meeting. The desktop Teams app is not supported.

## Installation

Requirements: Chrome 127+, Node.js 22+ for building; Apple Silicon is recommended for the larger local model.

```bash
git clone https://github.com/arantesvictorl/dither.git
cd dither/extension
npm install
npm run build
```

Open `chrome://extensions/`, enable **Developer mode**, select **Load unpacked**, and choose the `extension/` directory.

The manifest includes a public key, so the extension ID is always `gdmhnfdnaoejegingmmeepmblbammhfc`, wherever the folder lives. Chrome keeps recordings, settings and permissions by extension ID, so they survive moving or re-cloning the repository. An install loaded from a manifest without this key had an ID derived from its folder path; after reloading with the key, the extension uses the fixed ID and recordings made under the old one no longer appear in it. Download the recordings you need before updating such an install. Every checkout shares this ID, so test other branches in a separate Chrome profile (`--user-data-dir`) to keep your everyday install untouched.

To build a distributable ZIP, run `npm run package` in that directory.

## Usage

Open a meeting in the browser. Dither can start recording automatically where supported, or you can use the popup or `Alt+Shift+R`. When the meeting ends, recording stops and transcription can begin automatically. Open a saved session to revisit the audio and transcript.

## Processing and privacy

Local transcription and diarization run on your computer; model weights are downloaded from Hugging Face. The two engines are configurable independently. If either is configured to use an API, meeting audio is sent to that service and the interface displays **API** instead of **Local**.

Recordings and transcripts are stored in IndexedDB. API keys are stored in Chrome local extension storage, not synchronized with your Google account. Anyone with access to your Chrome profile may be able to read them. Obtain appropriate permission before recording or sharing meeting audio.

See [Configuration and compatibility](docs/CONFIGURATION.md) for model choices, provider formats, limitations and benchmark notes.

## Interface

The interface uses rounded typography, solid shadows and a deterministic geometric background made of large blocks and localized pixel fragments. Both themes share the same symbol and component language.

The [art direction](docs/ART_DIRECTION.md) documents the visual identity. The screenshots on this page show the real interface with a simulated meeting and sample data; see [screenshot instructions](docs/SCREENSHOTS.md) to regenerate them.

<p align="center">
  <img src="extension/docs/popup-escuro.png" alt="Dither popup in the dark theme" width="240">
  &nbsp;
  <img src="extension/docs/popup-gravando.png" alt="Dither popup while recording, with timer and active speakers" width="240">
</p>
<p align="center"><sub>Recording in the light theme and recording history in the dark theme.</sub></p>

<p align="center">
  <img src="extension/docs/transcricao.png" alt="Transcript page with speakers, search and talk-time summary" width="760">
</p>
<p align="center"><sub>Transcript with speakers, search and a talk-time summary.</sub></p>

See the settings interface in [light mode](extension/docs/configuracoes.png) and [dark mode](extension/docs/configuracoes-escuro.png).

## Development

```bash
cd extension
npm test
npm run build
```

The extension uses Manifest V3, Transformers.js, ONNX Runtime WebGPU, esbuild and IndexedDB. An optional [diarization server](diarize-server/README.md) is available.

- [Architecture and development](docs/ARCHITECTURE.md)
- [Configuration and compatibility](docs/CONFIGURATION.md)
- [Technical reference (Portuguese)](docs/TECHNICAL_REFERENCE.md)
- [Domain context](CONTEXT.md)
- [Art direction](docs/ART_DIRECTION.md)
