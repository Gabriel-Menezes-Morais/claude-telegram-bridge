import contextlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("transcribe_local", Path(__file__).resolve().parents[1] / "src" / "transcribe-local.py")
transcribe_local = importlib.util.module_from_spec(spec)
spec.loader.exec_module(transcribe_local)


class LocalTranscriptionTest(unittest.TestCase):
    def test_local_model_contract_preserves_unicode_and_keeps_logs_off_stdout(self):
        with tempfile.TemporaryDirectory(prefix="telegram-stt-test-") as directory:
            root = Path(directory)
            audio = root / "voz.mp3"
            audio.write_bytes(b"test audio")
            for name in ("model.bin", "config.json", "tokenizer.json"):
                (root / name).write_bytes(b"local model fixture")
            seen = {}

            class Model:
                def __init__(self, path, **options):
                    seen.update(path=path, options=options)
                    print("library progress")

                def transcribe(self, path, **options):
                    seen.update(audio=path, transcription=options)
                    return iter([SimpleNamespace(text=" Olá, ação! "), SimpleNamespace(text=" próximo áudio ")]), None

            stdout, stderr = io.StringIO(), io.StringIO()
            with patch.dict("sys.modules", {"faster_whisper": SimpleNamespace(WhisperModel=Model)}), patch.dict("os.environ"), contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                code = transcribe_local.main([str(audio), "--model", str(root), "--language", "pt"])
            self.assertEqual(code, 0)
            self.assertEqual(json.loads(stdout.getvalue()), {"text": "Olá, ação! próximo áudio"})
            self.assertIn("library progress", stderr.getvalue())
            self.assertEqual(seen["options"], {"device": "cpu", "compute_type": "int8", "local_files_only": True})
            self.assertEqual(seen["transcription"]["language"], "pt")

    def test_missing_model_rejects_before_loading_or_downloading(self):
        with tempfile.TemporaryDirectory(prefix="telegram-stt-test-") as directory:
            root = Path(directory)
            audio = root / "voz.mp3"
            audio.write_bytes(b"test audio")
            stdout, stderr = io.StringIO(), io.StringIO()
            with patch.dict("sys.modules", {"faster_whisper": None}), contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                code = transcribe_local.main([str(audio), "--model", str(root)])
            self.assertEqual(code, 1)
            self.assertEqual(stdout.getvalue(), "")
            self.assertIn("Nenhum modelo sera baixado", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
