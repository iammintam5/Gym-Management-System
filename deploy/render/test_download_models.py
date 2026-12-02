import hashlib
import importlib.util
import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("download_models", Path(__file__).with_name("download-models.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ModelDownloadIntegrity(unittest.TestCase):
    def test_selected_files_only_and_checksum_failures(self):
        for failure in (None, "archive", "model"):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                archive = root / "fixture.zip"
                content = b"local-fixture-not-a-real-model"
                with zipfile.ZipFile(archive, "w") as output:
                    output.writestr("buffalo_m/det_2.5g.onnx", content)
                    output.writestr("../unselected.txt", b"must not be extracted")
                manifest = root / "manifest.json"
                manifest.write_text(json.dumps({"selectedRuntimeModels": {
                    "det_2.5g.onnx": {
                        "byteLength": len(content),
                        "sha256": "0" * 64 if failure == "model" else hashlib.sha256(content).hexdigest(),
                    }
                }}))
                checksum = "0" * 64 if failure == "archive" else hashlib.sha256(archive.read_bytes()).hexdigest()
                target = root / "selected"
                with patch.object(module, "URL", archive.as_uri()), patch.object(module, "ARCHIVE_SHA256", checksum), patch.object(sys, "argv", ["download-models.py", str(manifest), str(target)]):
                    if failure:
                        with self.assertRaisesRegex(RuntimeError, "checksum mismatch"):
                            module.main()
                    else:
                        module.main()
                        self.assertEqual((target / "det_2.5g.onnx").read_bytes(), content)
                        self.assertEqual([p.name for p in target.iterdir()], ["det_2.5g.onnx"])
                        self.assertFalse((root / "unselected.txt").exists())


if __name__ == "__main__":
    unittest.main()
