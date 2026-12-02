"""Production minimal InsightFace buffalo_m ONNX Runtime engine (SCRFD-2.5GF + ResNet50@WebFace600K).

Loads ONLY:
  1. det_2.5g.onnx  (SCRFD 2.5GF detector + 5-point landmarks)
  2. w600k_r50.onnx (ArcFace ResNet50@WebFace600K 512-D embedding)

Never loads unused genderage / 2d106det / 1k3d68 models.
Verifies SHA-256 checksums against packaged buffalo-m-manifest.json before inference.
Never logs image bytes, tokens, or embedding vectors.
"""

from __future__ import annotations

import hashlib
import io
import json
import math
import time
import warnings
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import cv2
import numpy as np
import onnxruntime as ort
from PIL import Image, ImageOps

ARCFACE_DST_112 = np.array(
    [
        [38.2946, 51.6963],
        [73.5318, 51.5014],
        [56.0252, 71.7366],
        [41.5493, 92.3655],
        [70.7299, 92.2041],
    ],
    dtype=np.float32,
)

DEFAULT_MAX_IMAGE_BYTES = 512 * 1024
DEFAULT_MAX_DECODED_PIXELS = 1_000_000
MIN_IMAGE_DIMENSION_PX = 112
MAX_IMAGE_DIMENSION_PX = 4096


class FaceInputError(ValueError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


def estimate_norm_umeyama(lmk: np.ndarray, image_size: int = 112) -> np.ndarray:
    if lmk.shape != (5, 2):
        raise FaceInputError("ALIGNMENT_FAILED", f"Expected (5, 2) landmarks, got {lmk.shape}")
    src = lmk.astype(np.float64)
    ratio = float(image_size) / 112.0 if image_size % 112 == 0 else float(image_size) / 128.0
    diff_x = 0.0 if image_size % 112 == 0 else 8.0 * ratio
    dst = ARCFACE_DST_112.astype(np.float64) * ratio
    dst[:, 0] += diff_x

    num, dim = src.shape
    src_mean = src.mean(axis=0)
    dst_mean = dst.mean(axis=0)
    src_demean = src - src_mean
    dst_demean = dst - dst_mean

    a_mat = (dst_demean.T @ src_demean) / num
    d = np.ones((dim,), dtype=np.float64)
    if np.linalg.det(a_mat) < 0:
        d[dim - 1] = -1.0

    t_mat = np.eye(dim + 1, dtype=np.float64)
    u_mat, s_vec, v_mat = np.linalg.svd(a_mat)
    rank = np.linalg.matrix_rank(a_mat)
    if rank == 0:
        raise FaceInputError("ALIGNMENT_FAILED", "Degenerate facial landmarks (rank 0).")
    if rank == dim - 1:
        if np.linalg.det(u_mat) * np.linalg.det(v_mat) > 0:
            t_mat[:dim, :dim] = u_mat @ v_mat
        else:
            s_last = d[dim - 1]
            d[dim - 1] = -1.0
            t_mat[:dim, :dim] = u_mat @ np.diag(d) @ v_mat
            d[dim - 1] = s_last
    else:
        t_mat[:dim, :dim] = u_mat @ np.diag(d) @ v_mat

    var_sum = float(src_demean.var(axis=0).sum())
    if var_sum <= 1e-12:
        raise FaceInputError("ALIGNMENT_FAILED", "Zero-variance facial landmarks.")
    scale = (1.0 / var_sum) * float(s_vec @ d)
    t_mat[:dim, dim] = dst_mean - scale * (t_mat[:dim, :dim] @ src_mean.T)
    t_mat[:dim, :dim] *= scale
    return t_mat[:2, :].astype(np.float32)


def norm_crop(bgr_img: np.ndarray, lmk: np.ndarray, image_size: int = 112) -> np.ndarray:
    m_mat = estimate_norm_umeyama(lmk, image_size=image_size)
    return cv2.warpAffine(bgr_img, m_mat, (image_size, image_size), borderValue=0.0)


def assess_landmarks_pose(
    lmk: np.ndarray,
    *,
    max_roll_deg: float = 35.0,
    min_yaw_ratio: float = 0.08,
    max_yaw_ratio: float = 0.92,
) -> tuple[bool, float, float, str]:
    """Assesses 2D head roll and yaw symmetry from 5 SCRFD landmarks:
    [left_eye, right_eye, nose, left_mouth, right_mouth].
    """
    left_eye, right_eye, nose, left_mouth, right_mouth = lmk
    dx = float(right_eye[0] - left_eye[0])
    dy = float(right_eye[1] - left_eye[1])
    interocular = math.hypot(dx, dy)
    if not math.isfinite(interocular) or interocular < 12.0 or dx <= 4.0:
        return False, 180.0, 0.5, "EXTREME"

    roll_deg = math.degrees(math.atan2(dy, dx))
    eye_mid_y = 0.5 * float(left_eye[1] + right_eye[1])
    mouth_mid_y = 0.5 * float(left_mouth[1] + right_mouth[1])
    if mouth_mid_y <= eye_mid_y + 4.0 or float(nose[1]) <= eye_mid_y - 4.0:
        return False, round(roll_deg, 2), 0.5, "EXTREME"

    # Project nose onto eye axis for roll-compensated horizontal yaw ratio in [0, 1]
    eye_vec_x = dx / interocular
    eye_vec_y = dy / interocular
    nose_proj = (
        float(nose[0] - left_eye[0]) * eye_vec_x
        + float(nose[1] - left_eye[1]) * eye_vec_y
    )
    yaw_ratio = nose_proj / interocular

    if (
        not math.isfinite(roll_deg)
        or not math.isfinite(yaw_ratio)
        or abs(roll_deg) > max_roll_deg
        or yaw_ratio < min_yaw_ratio
        or yaw_ratio > max_yaw_ratio
    ):
        return False, round(roll_deg, 2), round(yaw_ratio, 4), "EXTREME"

    if yaw_ratio < 0.38:
        estimated_pose = "LEFT_SLIGHT"
    elif yaw_ratio > 0.62:
        estimated_pose = "RIGHT_SLIGHT"
    else:
        estimated_pose = "FRONT"

    return True, round(roll_deg, 2), round(yaw_ratio, 4), estimated_pose


def _distance2bbox(points: np.ndarray, distance: np.ndarray) -> np.ndarray:
    x1 = points[:, 0] - distance[:, 0]
    y1 = points[:, 1] - distance[:, 1]
    x2 = points[:, 0] + distance[:, 2]
    y2 = points[:, 1] + distance[:, 3]
    return np.stack([x1, y1, x2, y2], axis=-1)


def _distance2kps(points: np.ndarray, distance: np.ndarray) -> np.ndarray:
    preds = []
    for i in range(0, distance.shape[1], 2):
        px = points[:, 0] + distance[:, i]
        py = points[:, 1] + distance[:, i + 1]
        preds.append(px)
        preds.append(py)
    return np.stack(preds, axis=-1)


def _nms(dets: np.ndarray, thresh: float = 0.4) -> list[int]:
    x1 = dets[:, 0]
    y1 = dets[:, 1]
    x2 = dets[:, 2]
    y2 = dets[:, 3]
    scores = dets[:, 4]

    areas = (x2 - x1 + 1.0) * (y2 - y1 + 1.0)
    order = scores.argsort()[::-1]
    keep: list[int] = []
    while order.size > 0:
        i = int(order[0])
        keep.append(i)
        xx1 = np.maximum(x1[i], x1[order[1:]])
        yy1 = np.maximum(y1[i], y1[order[1:]])
        xx2 = np.minimum(x2[i], x2[order[1:]])
        yy2 = np.minimum(y2[i], y2[order[1:]])

        w = np.maximum(0.0, xx2 - xx1 + 1.0)
        h = np.maximum(0.0, yy2 - yy1 + 1.0)
        inter = w * h
        ovr = inter / (areas[i] + areas[order[1:]] - inter + 1e-12)
        inds = np.where(ovr <= thresh)[0]
        order = order[inds + 1]
    return keep


def decode_validated_image_bytes(
    raw_bytes: bytes,
    *,
    max_bytes: int = DEFAULT_MAX_IMAGE_BYTES,
    max_pixels: int = DEFAULT_MAX_DECODED_PIXELS,
    require_jpeg: bool = True,
) -> tuple[np.ndarray, dict[str, Any]]:
    if not raw_bytes:
        raise FaceInputError("EMPTY_PAYLOAD", "Image payload is empty.")
    if len(raw_bytes) > max_bytes:
        raise FaceInputError(
            "PAYLOAD_TOO_LARGE",
            f"Image byte length {len(raw_bytes)} exceeds hard limit {max_bytes}.",
        )
    if require_jpeg and (
        len(raw_bytes) < 16
        or raw_bytes[0] != 0xFF
        or raw_bytes[1] != 0xD8
        or raw_bytes[2] != 0xFF
    ):
        raise FaceInputError(
            "INVALID_MIME",
            "Image bytes do not start with JPEG SOI marker (0xFFD8FF).",
        )

    prev_max_pixels = Image.MAX_IMAGE_PIXELS
    Image.MAX_IMAGE_PIXELS = max_pixels * 2
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(raw_bytes)) as pil_img:
                fmt = (pil_img.format or "").upper()
                if require_jpeg and fmt != "JPEG":
                    raise FaceInputError(
                        "INVALID_MIME",
                        f"Expected real JPEG image, decoded format={fmt!r}.",
                    )
                if not require_jpeg and fmt not in ("JPEG", "PNG", "WEBP"):
                    raise FaceInputError(
                        "INVALID_MIME", f"Unsupported image format={fmt!r}."
                    )
                if (
                    getattr(pil_img, "is_animated", False)
                    or getattr(pil_img, "n_frames", 1) != 1
                ):
                    raise FaceInputError(
                        "ANIMATED_IMAGE", "Animated images are rejected."
                    )
                raw_w, raw_h = pil_img.size
                if raw_w <= 0 or raw_h <= 0 or (raw_w * raw_h) > max_pixels:
                    raise FaceInputError(
                        "PIXEL_LIMIT_EXCEEDED",
                        f"Decoded dimensions {raw_w}x{raw_h} ({raw_w * raw_h} px) exceed limit {max_pixels} px.",
                    )
                oriented = ImageOps.exif_transpose(pil_img).convert("RGB")
                rgb = np.asarray(oriented, dtype=np.uint8)
    except FaceInputError:
        raise
    except Image.DecompressionBombError as exc:
        raise FaceInputError(
            "PIXEL_LIMIT_EXCEEDED", f"Image exceeds pixel limit {max_pixels}."
        ) from exc
    except Exception as exc:
        raise FaceInputError(
            "CORRUPT_IMAGE", "Malformed or undecodable image bytes."
        ) from exc
    finally:
        Image.MAX_IMAGE_PIXELS = prev_max_pixels

    bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
    out_h, out_w = bgr.shape[:2]
    if (
        out_w < MIN_IMAGE_DIMENSION_PX
        or out_h < MIN_IMAGE_DIMENSION_PX
        or out_w > MAX_IMAGE_DIMENSION_PX
        or out_h > MAX_IMAGE_DIMENSION_PX
    ):
        raise FaceInputError(
            "DIMENSIONS_OUT_OF_RANGE",
            f"Decoded dimensions {out_w}x{out_h} outside [{MIN_IMAGE_DIMENSION_PX}, {MAX_IMAGE_DIMENSION_PX}].",
        )
    if out_w * out_h > max_pixels:
        raise FaceInputError(
            "PIXEL_LIMIT_EXCEEDED",
            f"Oriented dimensions {out_w}x{out_h} exceed limit {max_pixels} px.",
        )

    return bgr, {
        "format": fmt,
        "byteLength": len(raw_bytes),
        "width": out_w,
        "height": out_h,
        "decodedPixels": out_w * out_h,
    }


def compute_blur_laplacian_var(bgr_crop: np.ndarray) -> float:
    gray = cv2.cvtColor(bgr_crop, cv2.COLOR_BGR2GRAY)
    return float(cv2.Laplacian(gray, cv2.CV_64F).var())


@dataclass
class DetectedFace:
    bbox: np.ndarray
    score: float
    kps: np.ndarray


class ScrfdDetector:
    def __init__(
        self,
        model_path: Path,
        *,
        intra_threads: int = 4,
        det_size: tuple[int, int] = (640, 640),
        det_thresh: float = 0.5,
        nms_thresh: float = 0.4,
    ) -> None:
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = intra_threads
        opts.inter_op_num_threads = 1
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        self.session = ort.InferenceSession(
            str(model_path), sess_options=opts, providers=["CPUExecutionProvider"]
        )
        self.input_name = self.session.get_inputs()[0].name
        self.output_names = [o.name for o in self.session.get_outputs()]
        self.det_size = det_size
        self.det_thresh = det_thresh
        self.nms_thresh = nms_thresh
        self.input_mean = 127.5
        self.input_std = 128.0
        self.fmc = 3
        self.feat_stride_fpn = [8, 16, 32]
        self.num_anchors = 2
        self._center_cache: dict[tuple[int, int, int], np.ndarray] = {}
        if len(self.output_names) != 9:
            raise RuntimeError(
                f"Expected 9 outputs in {model_path.name}, got {len(self.output_names)}"
            )

    def detect(self, bgr_img: np.ndarray) -> list[DetectedFace]:
        orig_h, orig_w = bgr_img.shape[:2]
        target_w, target_h = self.det_size
        im_ratio = float(orig_h) / float(orig_w)
        model_ratio = float(target_h) / float(target_w)
        if im_ratio > model_ratio:
            new_h = target_h
            new_w = max(1, int(new_h / im_ratio))
        else:
            new_w = target_w
            new_h = max(1, int(new_w * im_ratio))
        det_scale = float(new_h) / float(orig_h)

        resized = cv2.resize(bgr_img, (new_w, new_h))
        det_img = np.zeros((target_h, target_w, 3), dtype=np.uint8)
        det_img[:new_h, :new_w, :] = resized

        blob = cv2.dnn.blobFromImage(
            det_img,
            1.0 / self.input_std,
            self.det_size,
            (self.input_mean, self.input_mean, self.input_mean),
            swapRB=True,
        )
        net_outs = self.session.run(self.output_names, {self.input_name: blob})

        scores_list: list[np.ndarray] = []
        bboxes_list: list[np.ndarray] = []
        kps_list: list[np.ndarray] = []
        in_h, in_w = blob.shape[2], blob.shape[3]

        for idx, stride in enumerate(self.feat_stride_fpn):
            scores = net_outs[idx].reshape(-1, 1)
            bbox_preds = net_outs[idx + self.fmc].reshape(-1, 4) * stride
            kps_preds = net_outs[idx + self.fmc * 2].reshape(-1, 10) * stride

            f_h = in_h // stride
            f_w = in_w // stride
            key = (f_h, f_w, stride)
            anchor_centers = self._center_cache.get(key)
            if anchor_centers is None:
                centers = np.stack(np.mgrid[:f_h, :f_w][::-1], axis=-1).astype(np.float32)
                centers = (centers * stride).reshape((-1, 2))
                if self.num_anchors > 1:
                    centers = np.stack([centers] * self.num_anchors, axis=1).reshape((-1, 2))
                self._center_cache[key] = centers
                anchor_centers = centers

            pos_inds = np.where(scores[:, 0] >= self.det_thresh)[0]
            if pos_inds.size == 0:
                continue
            bboxes = _distance2bbox(anchor_centers, bbox_preds)
            kpss = _distance2kps(anchor_centers, kps_preds).reshape((-1, 5, 2))
            scores_list.append(scores[pos_inds])
            bboxes_list.append(bboxes[pos_inds])
            kps_list.append(kpss[pos_inds])

        if not scores_list:
            return []

        scores_all = np.vstack(scores_list)
        order = scores_all.ravel().argsort()[::-1]
        bboxes_all = (np.vstack(bboxes_list) / det_scale)[order]
        kps_all = (np.vstack(kps_list) / det_scale)[order]
        scores_sorted = scores_all[order]

        pre_det = np.hstack((bboxes_all, scores_sorted)).astype(np.float32, copy=False)
        keep = _nms(pre_det, self.nms_thresh)

        results: list[DetectedFace] = []
        for k in keep:
            box = pre_det[k, :4].copy()
            box[0] = np.clip(box[0], 0.0, float(orig_w))
            box[1] = np.clip(box[1], 0.0, float(orig_h))
            box[2] = np.clip(box[2], 0.0, float(orig_w))
            box[3] = np.clip(box[3], 0.0, float(orig_h))
            results.append(
                DetectedFace(
                    bbox=box,
                    score=float(pre_det[k, 4]),
                    kps=kps_all[k].astype(np.float32),
                )
            )
        return results


class ArcFaceRecognizer:
    def __init__(self, model_path: Path, *, intra_threads: int = 4) -> None:
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = intra_threads
        opts.inter_op_num_threads = 1
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        self.session = ort.InferenceSession(
            str(model_path), sess_options=opts, providers=["CPUExecutionProvider"]
        )
        inp = self.session.get_inputs()[0]
        out = self.session.get_outputs()[0]
        self.input_name = inp.name
        self.output_names = [out.name]
        self.input_size = (int(inp.shape[3]), int(inp.shape[2]))
        self.embedding_dim = int(out.shape[1])
        self.input_mean = 127.5
        self.input_std = 127.5

    def embed_aligned(self, aligned_bgr_112: np.ndarray) -> tuple[np.ndarray, float]:
        blob = cv2.dnn.blobFromImages(
            [aligned_bgr_112],
            1.0 / self.input_std,
            self.input_size,
            (self.input_mean, self.input_mean, self.input_mean),
            swapRB=True,
        )
        raw_out = self.session.run(self.output_names, {self.input_name: blob})[0]
        vec = np.asarray(raw_out[0], dtype=np.float32)
        if vec.shape != (self.embedding_dim,) or not np.all(np.isfinite(vec)):
            raise RuntimeError("Recognizer produced non-finite or malformed embedding.")
        raw_norm = float(np.linalg.norm(vec))
        if raw_norm <= 1e-12:
            raise RuntimeError("Recognizer produced zero-norm embedding.")
        normed = (vec / raw_norm).astype(np.float32)
        return normed, raw_norm


class BuffaloMRuntime:
    """Production detector + recognizer runtime pinned to buffalo-m-manifest.json."""

    def __init__(
        self,
        model_dir: Path,
        manifest_path: Path,
        *,
        intra_threads: int = 4,
        det_size: tuple[int, int] = (640, 640),
        det_thresh: float = 0.5,
        min_det_score: float = 0.6,
        min_face_px: int = 80,
        min_blur_laplacian_var: float = 25.0,
        max_roll_deg: float = 35.0,
        min_yaw_ratio: float = 0.08,
        max_yaw_ratio: float = 0.92,
    ) -> None:
        t0 = time.perf_counter()
        if not manifest_path.exists():
            raise FileNotFoundError(f"Missing packaged manifest: {manifest_path}")
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

        self.model_dir = model_dir.resolve()
        self.det_path = self.model_dir / "det_2.5g.onnx"
        self.rec_path = self.model_dir / "w600k_r50.onnx"
        if not self.det_path.exists() or not self.rec_path.exists():
            raise FileNotFoundError(
                f"Missing required ONNX weights in {self.model_dir} "
                "(expected det_2.5g.onnx and w600k_r50.onnx)."
            )

        det_sha = sha256_file(self.det_path)
        rec_sha = sha256_file(self.rec_path)
        expected_det = manifest["selectedRuntimeModels"]["det_2.5g.onnx"]["sha256"]
        expected_rec = manifest["selectedRuntimeModels"]["w600k_r50.onnx"]["sha256"]
        if det_sha != expected_det:
            raise RuntimeError("Integrity check failed for det_2.5g.onnx")
        if rec_sha != expected_rec:
            raise RuntimeError("Integrity check failed for w600k_r50.onnx")

        t_det0 = time.perf_counter()
        self.detector = ScrfdDetector(
            self.det_path,
            intra_threads=intra_threads,
            det_size=det_size,
            det_thresh=det_thresh,
        )
        self.det_load_ms = (time.perf_counter() - t_det0) * 1000.0

        t_rec0 = time.perf_counter()
        self.recognizer = ArcFaceRecognizer(self.rec_path, intra_threads=intra_threads)
        self.rec_load_ms = (time.perf_counter() - t_rec0) * 1000.0

        self.cold_load_ms = (time.perf_counter() - t0) * 1000.0
        self.intra_threads = intra_threads
        self.min_det_score = min_det_score
        self.min_face_px = min_face_px
        self.min_blur_laplacian_var = min_blur_laplacian_var
        self.max_roll_deg = max_roll_deg
        self.min_yaw_ratio = min_yaw_ratio
        self.max_yaw_ratio = max_yaw_ratio

        self.det_sha256 = det_sha
        self.rec_sha256 = rec_sha
        self.model_pack_name = str(manifest["modelPackName"])
        self.model_version = str(manifest["modelVersion"])
        self.detector_model_version = str(manifest["detectorModelVersion"])
        self.preprocess_version = str(manifest["preprocessVersion"])

    def _base_meta(self) -> dict[str, Any]:
        return {
            "modelPackName": self.model_pack_name,
            "modelVersion": self.model_version,
            "detectorModelVersion": self.detector_model_version,
            "preprocessVersion": self.preprocess_version,
        }

    def analyze_image_bytes(
        self,
        raw_bytes: bytes,
        *,
        require_jpeg: bool = True,
        max_bytes: int = DEFAULT_MAX_IMAGE_BYTES,
        max_pixels: int = DEFAULT_MAX_DECODED_PIXELS,
    ) -> dict[str, Any]:
        t_start = time.perf_counter()
        t_dec0 = time.perf_counter()
        bgr, img_meta = decode_validated_image_bytes(
            raw_bytes,
            max_bytes=max_bytes,
            max_pixels=max_pixels,
            require_jpeg=require_jpeg,
        )
        decode_ms = (time.perf_counter() - t_dec0) * 1000.0

        t_det0 = time.perf_counter()
        faces = self.detector.detect(bgr)
        detect_ms = (time.perf_counter() - t_det0) * 1000.0

        face_count = len(faces)
        if face_count == 0:
            return {
                **self._base_meta(),
                "status": "NO_FACE",
                "faceCount": 0,
                "embedding": None,
                "imageMeta": img_meta,
                "quality": None,
                "timings": {
                    "decodeMs": round(decode_ms, 3),
                    "detectMs": round(detect_ms, 3),
                    "alignMs": 0.0,
                    "embedMs": 0.0,
                    "totalMs": round((time.perf_counter() - t_start) * 1000.0, 3),
                },
            }

        if face_count > 1:
            return {
                **self._base_meta(),
                "status": "MULTI_FACE",
                "faceCount": face_count,
                "embedding": None,
                "imageMeta": img_meta,
                "quality": None,
                "timings": {
                    "decodeMs": round(decode_ms, 3),
                    "detectMs": round(detect_ms, 3),
                    "alignMs": 0.0,
                    "embedMs": 0.0,
                    "totalMs": round((time.perf_counter() - t_start) * 1000.0, 3),
                },
            }

        face = faces[0]
        box_w = float(face.bbox[2] - face.bbox[0])
        box_h = float(face.bbox[3] - face.bbox[1])
        min_side = min(box_w, box_h)

        pose_ok, roll_deg, yaw_ratio, estimated_pose = assess_landmarks_pose(
            face.kps,
            max_roll_deg=self.max_roll_deg,
            min_yaw_ratio=self.min_yaw_ratio,
            max_yaw_ratio=self.max_yaw_ratio,
        )

        t_align0 = time.perf_counter()
        aligned = norm_crop(bgr, face.kps, image_size=112)
        blur_var = compute_blur_laplacian_var(aligned)
        align_ms = (time.perf_counter() - t_align0) * 1000.0

        quality = {
            "detScore": round(face.score, 4),
            "bboxWidthPx": round(box_w, 2),
            "bboxHeightPx": round(box_h, 2),
            "faceAreaRatio": round(
                (box_w * box_h) / max(1.0, float(img_meta["decodedPixels"])), 4
            ),
            "alignedLaplacianVar": round(blur_var, 2),
            "headRollDeg": roll_deg,
            "yawEyeRatio": yaw_ratio,
            "estimatedPose": estimated_pose,
        }

        def early_reject(status_code: str) -> dict[str, Any]:
            return {
                **self._base_meta(),
                "status": status_code,
                "faceCount": 1,
                "embedding": None,
                "imageMeta": img_meta,
                "quality": quality,
                "timings": {
                    "decodeMs": round(decode_ms, 3),
                    "detectMs": round(detect_ms, 3),
                    "alignMs": round(align_ms, 3),
                    "embedMs": 0.0,
                    "totalMs": round((time.perf_counter() - t_start) * 1000.0, 3),
                },
            }

        if face.score < self.min_det_score:
            return early_reject("LOW_DETECTION_SCORE")
        if min_side < self.min_face_px:
            return early_reject("FACE_TOO_SMALL")
        if not pose_ok:
            return early_reject("FACE_POSE_INVALID")
        if blur_var < self.min_blur_laplacian_var:
            return early_reject("FACE_TOO_BLURRY")

        t_emb0 = time.perf_counter()
        embedding, raw_norm = self.recognizer.embed_aligned(aligned)
        embed_ms = (time.perf_counter() - t_emb0) * 1000.0
        quality["rawEmbeddingNorm"] = round(raw_norm, 4)

        return {
            **self._base_meta(),
            "status": "OK",
            "faceCount": 1,
            "embedding": embedding,
            "embeddingDim": int(embedding.shape[0]),
            "l2Norm": float(np.linalg.norm(embedding)),
            "imageMeta": img_meta,
            "quality": quality,
            "timings": {
                "decodeMs": round(decode_ms, 3),
                "detectMs": round(detect_ms, 3),
                "alignMs": round(align_ms, 3),
                "embedMs": round(embed_ms, 3),
                "totalMs": round((time.perf_counter() - t_start) * 1000.0, 3),
            },
        }
