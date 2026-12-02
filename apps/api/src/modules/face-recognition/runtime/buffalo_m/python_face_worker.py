"""Production persistent Python child-process worker over internal stdio framed IPC.

Security & operational invariants:
- No HTTP/TCP sockets or open ports; communicates strictly with parent Node process via stdin/stdout.
- Binary framing: 8-byte uint32BE [header_len, payload_len] + UTF-8 JSON header + optional raw binary payload.
- Resolves packaged runtime modules and manifest via Path(__file__).resolve().parent (cwd-independent).
- Never writes image bytes, tokens, or embedding vectors to stdout/stderr.
- Exposes ONLY production commands: ping, warmup, analyze, shutdown (no simulate_hang/crash backdoors).
"""

from __future__ import annotations

import hashlib
import json
import os
import struct
import sys
import time
from pathlib import Path

DEFAULT_MAX_IMAGE_BYTES = 512 * 1024
DEFAULT_MAX_DECODED_PIXELS = 1_000_000
MAX_INBOUND_HEADER_BYTES = 65536
MAX_INBOUND_PAYLOAD_BYTES = 2 * 1024 * 1024


def read_exact(stream, n: int) -> bytes:
    buf = bytearray()
    while len(buf) < n:
        chunk = stream.read(n - len(buf))
        if not chunk:
            if len(buf) == 0:
                return b""
            raise EOFError("Unexpected EOF while reading IPC frame")
        buf.extend(chunk)
    return bytes(buf)


def send_frame(out_stream, header: dict, binary_payload: bytes = b"") -> None:
    header_bytes = json.dumps(header, separators=(",", ":")).encode("utf-8")
    prefix = struct.pack(">II", len(header_bytes), len(binary_payload))
    out_stream.write(prefix)
    out_stream.write(header_bytes)
    if binary_payload:
        out_stream.write(binary_payload)
    out_stream.flush()


def main() -> None:
    runtime_dir = Path(__file__).resolve().parent
    if str(runtime_dir) not in sys.path:
        sys.path.insert(0, str(runtime_dir))

    model_dir_raw = os.environ.get("FACE_V2_MODEL_DIR", "").strip()
    manifest_raw = os.environ.get(
        "FACE_V2_MANIFEST_PATH", str(runtime_dir / "buffalo-m-manifest.json")
    ).strip()
    manifest_path = Path(manifest_raw).resolve()

    intra_threads = max(1, min(16, int(os.environ.get("FACE_V2_INTRA_THREADS", "4"))))
    min_face_px = max(32, int(os.environ.get("FACE_V2_MIN_FACE_PX", "80")))
    min_det_score = float(os.environ.get("FACE_V2_MIN_DET_SCORE", "0.6"))
    min_blur_var = float(os.environ.get("FACE_V2_MIN_BLUR_VAR", "25.0"))
    max_roll_deg = float(os.environ.get("FACE_V2_MAX_ROLL_DEG", "35.0"))

    in_stream = sys.stdin.buffer
    out_stream = sys.stdout.buffer

    runtime = None
    psutil_proc = None
    psutil_checked = False
    FaceInputErrorCls = None
    import_ms = 0.0

    def get_rss_bytes() -> int:
        nonlocal psutil_proc, psutil_checked
        if not psutil_checked:
            psutil_checked = True
            try:
                import psutil

                psutil_proc = psutil.Process(os.getpid())
            except Exception:
                psutil_proc = None
        if psutil_proc is not None:
            try:
                return int(psutil_proc.memory_info().rss)
            except Exception:
                return 0
        return 0

    def preflight_verify_models() -> Path:
        if not model_dir_raw:
            raise FileNotFoundError(
                "FACE_V2_MODEL_DIR is not configured for buffalo_m ONNX runtime."
            )
        model_dir = Path(model_dir_raw).resolve()
        det_path = model_dir / "det_2.5g.onnx"
        rec_path = model_dir / "w600k_r50.onnx"
        if not det_path.exists() or not rec_path.exists():
            raise FileNotFoundError(
                "Missing required ONNX weights (expected det_2.5g.onnx and w600k_r50.onnx)."
            )
        if not manifest_path.exists():
            raise FileNotFoundError("Missing packaged buffalo-m-manifest.json.")

        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        for name, p in (("det_2.5g.onnx", det_path), ("w600k_r50.onnx", rec_path)):
            expected = manifest["selectedRuntimeModels"][name]["sha256"]
            h = hashlib.sha256()
            with p.open("rb") as f:
                while chunk := f.read(1024 * 1024):
                    h.update(chunk)
            if h.hexdigest() != expected:
                raise RuntimeError(f"Model SHA-256 mismatch for {name}")
        return model_dir

    def ensure_runtime():
        nonlocal runtime, FaceInputErrorCls, import_ms
        if runtime is None:
            verified_model_dir = preflight_verify_models()
            t_imp0 = time.perf_counter()
            from buffalo_m_runtime import (
                BuffaloMRuntime,
                FaceInputError as _FaceInputError,
            )

            import_ms = (time.perf_counter() - t_imp0) * 1000.0
            FaceInputErrorCls = _FaceInputError
            runtime = BuffaloMRuntime(
                model_dir=verified_model_dir,
                manifest_path=manifest_path,
                intra_threads=intra_threads,
                min_det_score=min_det_score,
                min_face_px=min_face_px,
                min_blur_laplacian_var=min_blur_var,
                max_roll_deg=max_roll_deg,
            )
        return runtime

    send_frame(
        out_stream,
        {
            "taskId": 0,
            "type": "ready",
            "pid": os.getpid(),
        },
    )

    while True:
        try:
            prefix = read_exact(in_stream, 8)
        except EOFError:
            break
        if not prefix:
            break

        header_len, payload_len = struct.unpack(">II", prefix)
        if (
            header_len == 0
            or header_len > MAX_INBOUND_HEADER_BYTES
            or payload_len > MAX_INBOUND_PAYLOAD_BYTES
        ):
            send_frame(
                out_stream,
                {
                    "taskId": -1,
                    "ok": False,
                    "error": {
                        "code": "IPC_FRAME_TOO_LARGE",
                        "message": "IPC header or payload exceeded safety limit.",
                    },
                },
            )
            break

        try:
            header_raw = read_exact(in_stream, header_len)
            if not header_raw:
                break
            header = json.loads(header_raw.decode("utf-8"))
            if not isinstance(header, dict):
                raise ValueError("IPC header must be a JSON object")
            payload_bytes = (
                read_exact(in_stream, payload_len) if payload_len > 0 else b""
            )
            if payload_len > 0 and len(payload_bytes) != payload_len:
                break
        except (EOFError, UnicodeDecodeError, ValueError):
            break

        task_id = header.get("taskId")
        cmd = header.get("type")

        try:
            if cmd == "ping":
                send_frame(
                    out_stream,
                    {
                        "taskId": task_id,
                        "ok": True,
                        "result": {
                            "pid": os.getpid(),
                            "loaded": runtime is not None,
                        },
                    },
                )
            elif cmd == "warmup":
                was_loaded = runtime is not None
                rt = ensure_runtime()
                send_frame(
                    out_stream,
                    {
                        "taskId": task_id,
                        "ok": True,
                        "result": {
                            "pid": os.getpid(),
                            "wasLoaded": was_loaded,
                            "modelPackName": rt.model_pack_name,
                            "modelVersion": rt.model_version,
                            "detectorModelVersion": rt.detector_model_version,
                            "preprocessVersion": rt.preprocess_version,
                            "detectorSha256": rt.det_sha256,
                            "recognizerSha256": rt.rec_sha256,
                            "embeddingDim": rt.recognizer.embedding_dim,
                            "nativeImportMs": round(import_ms, 3),
                            "coldLoadMs": round(rt.cold_load_ms, 3),
                            "detLoadMs": round(rt.det_load_ms, 3),
                            "recLoadMs": round(rt.rec_load_ms, 3),
                            "intraThreads": rt.intra_threads,
                            "rssBytes": get_rss_bytes(),
                        },
                    },
                )
            elif cmd == "analyze":
                rt = ensure_runtime()
                max_bytes = int(header.get("maxBytes", DEFAULT_MAX_IMAGE_BYTES))
                max_pixels = int(header.get("maxPixels", DEFAULT_MAX_DECODED_PIXELS))
                require_jpeg = bool(header.get("requireJpeg", True))
                res = rt.analyze_image_bytes(
                    payload_bytes,
                    require_jpeg=require_jpeg,
                    max_bytes=max_bytes,
                    max_pixels=max_pixels,
                )
                emb = res.pop("embedding", None)
                emb_bytes = emb.astype("<f4").tobytes() if emb is not None else b""
                res["pid"] = os.getpid()
                res["rssBytes"] = get_rss_bytes()
                send_frame(
                    out_stream,
                    {"taskId": task_id, "ok": True, "result": res},
                    binary_payload=emb_bytes,
                )
            elif cmd == "shutdown":
                send_frame(
                    out_stream,
                    {"taskId": task_id, "ok": True, "result": {"shutdown": True}},
                )
                break
            else:
                send_frame(
                    out_stream,
                    {
                        "taskId": task_id,
                        "ok": False,
                        "error": {
                            "code": "UNSUPPORTED_COMMAND",
                            "message": f"Unsupported command: {cmd!r}",
                        },
                    },
                )
        except Exception as exc:
            if FaceInputErrorCls is not None and isinstance(exc, FaceInputErrorCls):
                send_frame(
                    out_stream,
                    {
                        "taskId": task_id,
                        "ok": False,
                        "error": {"code": exc.code, "message": str(exc)},
                    },
                )
            elif isinstance(exc, FileNotFoundError):
                send_frame(
                    out_stream,
                    {
                        "taskId": task_id,
                        "ok": False,
                        "error": {"code": "MODEL_NOT_FOUND", "message": str(exc)},
                    },
                )
            else:
                send_frame(
                    out_stream,
                    {
                        "taskId": task_id,
                        "ok": False,
                        "error": {
                            "code": "WORKER_INFERENCE_ERROR",
                            "message": f"{type(exc).__name__}: {exc}",
                        },
                    },
                )


if __name__ == "__main__":
    main()
