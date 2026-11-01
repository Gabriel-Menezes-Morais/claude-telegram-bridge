"""Transcribe a local audio file with an already installed Whisper model."""
import argparse
import contextlib
import json
import os
from pathlib import Path
import sys


def main(argv=None):
    parser = argparse.ArgumentParser(description="Transcricao local sem chave de API nem download de modelo.")
    parser.add_argument("audio", type=Path)
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--language", default="pt")
    args = parser.parse_args(argv)
    try:
        if not args.audio.is_file():
            raise ValueError("Arquivo de audio local nao encontrado.")
        model_path = args.model.resolve()
        if not all((model_path / name).is_file() for name in ("model.bin", "config.json", "tokenizer.json")):
            raise ValueError("Modelo local incompleto: configure uma pasta com model.bin, config.json e tokenizer.json. Nenhum modelo sera baixado.")
        os.environ["HF_HUB_OFFLINE"] = "1"
        # Keep the subprocess protocol clean even if a library prints progress.
        with contextlib.redirect_stdout(sys.stderr):
            from faster_whisper import WhisperModel
            model = WhisperModel(str(model_path), device="cpu", compute_type="int8", local_files_only=True)
            segments, _ = model.transcribe(str(args.audio.resolve()), language=args.language, beam_size=5)
            text = " ".join(segment.text.strip() for segment in segments if segment.text.strip())
        print(json.dumps({"text": text}, ensure_ascii=False))
        return 0
    except Exception as error:
        print(f"Transcricao local falhou ({type(error).__name__}): {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    raise SystemExit(main())
