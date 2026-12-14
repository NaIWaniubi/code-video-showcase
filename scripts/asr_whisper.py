#!/usr/bin/env python
"""
asr_whisper.py — local word-level ASR adapter for `cvs caption`.

The model is never downloaded implicitly: HF_HUB_OFFLINE/TRANSFORMERS_OFFLINE
are set by default. Use an already cached model or pass a local model path.
stdout is JSON only; diagnostics go to stderr. Exit codes: 0 success, 2
environment/model unavailable, 3 runtime failure.
"""
import argparse
import hashlib
import json
import os
import sys

os.environ.setdefault('HF_HUB_OFFLINE', '1')
os.environ.setdefault('TRANSFORMERS_OFFLINE', '1')


def eprint(*args):
    print(*args, file=sys.stderr, flush=True)


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def write_doc(doc, json_out):
    text = json.dumps(doc, ensure_ascii=False, indent=1)
    if json_out:
        os.makedirs(os.path.dirname(os.path.abspath(json_out)), exist_ok=True)
        with open(json_out, 'w', encoding='utf-8', newline='\n') as fh:
            fh.write(text + '\n')
        eprint(f'[asr] wrote {json_out}')
    else:
        print(text)


def unavailable(code, message, json_out, engine_version=None):
    doc = {'status': 'unavailable', 'available': False, 'engine': 'faster-whisper',
           'engineVersion': engine_version, 'error': {'code': code, 'message': message}}
    write_doc(doc, json_out)
    return 2


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--media', required=True)
    ap.add_argument('--model', default='large-v3')
    ap.add_argument('--device', default='auto', choices=['auto', 'cpu', 'cuda'])
    ap.add_argument('--language', default='auto')
    ap.add_argument('--compute-type', default='int8')
    ap.add_argument('--beam', type=int, default=5)
    ap.add_argument('--vad', choices=['on', 'off'], default='on')
    ap.add_argument('--probe', action='store_true', help='probe import/runtime only; do not load a model')
    ap.add_argument('--json', dest='json_out', default='')
    args = ap.parse_args()

    try:
        import faster_whisper as fw
        from faster_whisper import WhisperModel  # noqa: F401
    except Exception as exc:  # noqa: BLE001
        eprint(f'[asr] [E_ASR_ENV] faster-whisper 不可导入: {exc}')
        eprint('[asr] 安装：pip install faster-whisper；模型须预先放入 HF_HOME（本适配器不自动下载）')
        return unavailable('E_ASR_ENV', str(exc), args.json_out)

    engine_version = getattr(fw, '__version__', 'unknown')
    try:
        import ctranslate2
        ct_version = getattr(ctranslate2, '__version__', 'unknown')
    except Exception:  # noqa: BLE001
        ct_version = 'unknown'

    if args.probe:
        doc = {'status': 'ok', 'available': True, 'engine': 'faster-whisper',
               'engineVersion': engine_version, 'ctranslate2Version': ct_version,
               'model': args.model, 'modelCache': 'not-probed', 'downloadPolicy': 'offline-only'}
        write_doc(doc, args.json_out)
        return 0

    if not os.path.isfile(args.media):
        eprint(f'[asr] [E_ASR_MEDIA] no such file: {args.media}')
        return unavailable('E_ASR_MEDIA', f'no such file: {args.media}', args.json_out, engine_version)

    device = args.device
    if device == 'auto':
        try:
            import torch  # type: ignore
            device = 'cuda' if torch.cuda.is_available() else 'cpu'
        except Exception:  # noqa: BLE001
            device = 'cpu'
    eprint(f'[asr] model={args.model} device={device} compute={args.compute_type} offline-only=true')

    try:
        model = WhisperModel(args.model, device=device, compute_type=args.compute_type)
    except Exception as exc:  # noqa: BLE001
        eprint(f'[asr] [E_ASR_ENV] model unavailable: {type(exc).__name__}: {exc}')
        return unavailable('E_ASR_ENV', f'{type(exc).__name__}: {exc}', args.json_out, engine_version)

    try:
        lang = None if args.language == 'auto' else args.language
        result = model.transcribe(
            args.media, language=lang, word_timestamps=True,
            vad_filter=args.vad == 'on', beam_size=args.beam)
        if isinstance(result, tuple) and len(result) == 2:
            segments, info = result
            pairs = ((segment, info) for segment in segments)
        else:
            pairs = result
        out_segments = []
        for segment, info in pairs:
            words = [
                {'w': word.word, 't0': round(float(word.start), 3), 't1': round(float(word.end), 3),
                 'probability': round(float(getattr(word, 'probability', 0.0) or 0.0), 4)}
                for word in (getattr(segment, 'words', None) or [])
                if word.word and word.word.strip()
            ]
            out_segments.append({
                'start': round(float(segment.start), 3),
                'end': round(float(segment.end), 3),
                'text': segment.text.strip(),
                'words': words,
            })
            eprint(f'[asr] [{segment.start:7.2f} → {segment.end:7.2f}] {segment.text.strip()[:60]}')
    except Exception as exc:  # noqa: BLE001
        eprint(f'[asr] [E_ASR_RUN] {type(exc).__name__}: {exc}')
        doc = {'status': 'error', 'available': True, 'engine': 'faster-whisper',
               'engineVersion': engine_version, 'error': {'code': 'E_ASR_RUN', 'message': f'{type(exc).__name__}: {exc}'}}
        write_doc(doc, args.json_out)
        return 3

    doc = {
        'status': 'ok',
        'available': True,
        'engine': 'faster-whisper',
        'engineVersion': engine_version,
        'ctranslate2Version': ct_version,
        'model': args.model,
        'device': device,
        'computeType': args.compute_type,
        'language': getattr(info, 'language', lang) or 'unknown',
        'languageProbability': round(float(getattr(info, 'language_probability', 0) or 0), 4),
        'mediaSha256': sha256_file(args.media),
        'wordTimestamps': True,
        'parameters': {'beam': args.beam, 'vadFilter': args.vad == 'on', 'wordTimestamps': True, 'offlineOnly': True},
        'segments': out_segments,
    }
    write_doc(doc, args.json_out)
    return 0


if __name__ == '__main__':
    sys.exit(main())
