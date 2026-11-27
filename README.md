<p align="center">
  <img src="extension/icons/symbol.svg" alt="Dither icon" width="88">
</p>

<h1 align="center">Dither</h1>

<p align="center">
  A browser extension for recording, transcribing and managing meetings, with local audio processing and configurable AI models.
</p>

<p align="center">
  Chrome · WebGPU · Manifest V3
</p>

## Features

- Record meeting audio and your microphone in Google Meet and Microsoft Teams on the web.
- Start and stop recordings automatically, or use the extension controls and keyboard shortcut.
- Keep recording controls beside the call without covering the meeting.
- Transcribe locally with Whisper large-v3-turbo via WebGPU, or configure a compatible API.
- Separate speakers with NVIDIA Nemotron 3 Diarization, a compatible API or meeting captions.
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

To build a distributable ZIP, run `npm run package` in that directory.

## Usage

Open a meeting in the browser. Dither can start recording automatically where supported, or you can use the popup or `Alt+Shift+R`. When the meeting ends, recording stops and transcription can begin automatically. Open a saved session to revisit the audio and transcript.

## Processing and privacy

Local transcription and diarization run on your computer; model weights are downloaded from Hugging Face. The two engines are configurable independently. If either is configured to use an API, meeting audio is sent to that service and the interface displays **API** instead of **Local**.

Recordings and transcripts are stored in IndexedDB. API keys are stored in Chrome local extension storage, not synchronized with your Google account. Anyone with access to your Chrome profile may be able to read them. Obtain appropriate permission before recording or sharing meeting audio.

See [Configuration and compatibility](docs/CONFIGURATION.md) for model choices, provider formats, limitations and benchmark notes.

## Interface

The interface uses rounded typography, solid shadows and a deterministic geometric background made of large blocks and localized pixel fragments. Both themes share the same symbol and component language.

The [art direction](docs/ART_DIRECTION.md) documents the visual identity. The screenshots below show the real interface with a simulated meeting and sample data; see [screenshot instructions](docs/SCREENSHOTS.md) to regenerate them.

<p align="center">
  <img src="extension/docs/popup.png" alt="Dither popup in the light theme, with the recordings list" width="240">
  &nbsp;
  <img src="extension/docs/popup-escuro.png" alt="Dither popup in the dark theme" width="240">
  &nbsp;
  <img src="extension/docs/popup-gravando.png" alt="Dither popup while recording, with timer and active speakers" width="240">
</p>
<p align="center"><sub>Popup in the light and dark themes, and while recording.</sub></p>

<p align="center">
  <img src="extension/docs/painel-gravando.png" alt="Dither side panel beside a simulated Google Meet call while recording" width="760">
</p>
<p align="center"><sub>Recording controls beside the call, without covering the video tiles.</sub></p>

<p align="center">
  <img src="extension/docs/transcricao.png" alt="Transcript page with speakers, search and talk-time summary" width="760">
</p>
<p align="center"><sub>Transcript with speakers, search and a talk-time summary.</sub></p>

<p align="center">
  <img src="extension/docs/configuracoes.png" alt="Dither settings for transcription, diarization and recording" width="480">
</p>
<p align="center"><sub>Settings for transcription, speaker separation and recording.</sub></p>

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
