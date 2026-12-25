"""Optional local ASR; no network model downloads, hosted API, or credentials."""
import argparse
import json
import os

parser = argparse.ArgumentParser()
parser.add_argument('video')
parser.add_argument('--model', default='small')
args = parser.parse_args()
try:
    from faster_whisper import WhisperModel
    # Missing local weights produce a visible dependency failure in the caller.
    model = WhisperModel(args.model, device='cpu', compute_type='int8', local_files_only=True)
    segments, info = model.transcribe(args.video, beam_size=1, vad_filter=True)
    text = '\n'.join(f'[{part.start:.1f}s] {part.text}' for part in segments)
    print(json.dumps({'text': text, 'language': info.language}, ensure_ascii=False))
except Exception:
    print(json.dumps({'error': 'local_asr_unavailable'}))
    raise SystemExit(1)
