"""Download the official research model pack; retain only checksum-pinned files."""

import hashlib
import json
import shutil
import sys
import tempfile
import time
import urllib.request
import zipfile
from pathlib import Path

URL = "https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_m.zip"
ARCHIVE_SHA256 = "d98264bd8f2dc75cbc2ddce2a14e636e02bb857b3051c234b737bf3b614edca9"
MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024


def main():
    manifest = json.loads(Path(sys.argv[1]).read_text())
    target = Path(sys.argv[2])
    target.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as temporary:
        archive = Path(temporary) / "buffalo_m.zip"
        digest = hashlib.sha256()
        total = 0
        started = time.monotonic()
        reported = 0
        request = urllib.request.Request(URL, headers={"User-Agent": "AuraGym-Research-Build"})
        with urllib.request.urlopen(request, timeout=60) as response, archive.open("wb") as output:
            while chunk := response.read(1024 * 1024):
                total += len(chunk)
                if total > MAX_ARCHIVE_BYTES or time.monotonic() - started > 600:
                    raise RuntimeError("Model archive exceeds build limits")
                digest.update(chunk)
                output.write(chunk)
                if total - reported >= 32 * 1024 * 1024:
                    print(f"Official model archive downloaded: {total // (1024 * 1024)} MiB", flush=True)
                    reported = total
        if digest.hexdigest() != ARCHIVE_SHA256:
            raise RuntimeError("Official model archive checksum mismatch")
        with zipfile.ZipFile(archive) as package:
            for name, expected in manifest["selectedRuntimeModels"].items():
                matches = [item for item in package.infolist() if Path(item.filename).name == name]
                if len(matches) != 1 or matches[0].file_size != expected["byteLength"]:
                    raise RuntimeError("Unexpected model archive member")
                output_path = target / name
                with package.open(matches[0]) as source, output_path.open("wb") as output:
                    shutil.copyfileobj(source, output, length=1024 * 1024)
                with output_path.open("rb") as source:
                    actual = hashlib.file_digest(source, "sha256").hexdigest()
                if actual != expected["sha256"]:
                    raise RuntimeError("Extracted model checksum mismatch")
    print("Official model archive and both selected model checksums verified.")


if __name__ == "__main__":
    main()
