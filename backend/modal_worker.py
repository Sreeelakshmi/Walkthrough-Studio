"""Serverless Modal GPU worker for 3D Gaussian Splatting reconstruction.

Commercial-safe stack:
- COLMAP (BSD) for sequential camera alignment
- Nerfstudio `splatfacto` + `gsplat` (Apache 2.0) for Gaussian Splatting
  (does NOT install the non-commercial Inria 3DGS codebase)
- SPZ v2 compression (compatible with `@mkkellogg/gaussian-splats-3d`), with
  `.ksplat` / `.ply` fallback if `.spz` compression is unavailable
"""

from __future__ import annotations

import gzip
import logging
import os
import re
import shutil
import struct
import subprocess
import tempfile
import time
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any
from urllib.parse import urlparse

import modal

logger = logging.getLogger(__name__)

# Easily switchable GPU tier ("L4", "A10G", "T4") via env or constant
DEFAULT_GPU_TYPE = "L4"
GPU_TYPE = os.getenv("MODAL_GPU_TYPE", DEFAULT_GPU_TYPE)

MODAL_APP_NAME = "walkthrough-studio-gpu"
CUDA_BASE_IMAGE = "nvidia/cuda:12.4.1-devel-ubuntu22.04"
SUPPORTED_IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}
SUPPORTED_VIDEO_EXTENSIONS = {".mp4", ".mov"}

QUALITY_ITERATIONS = {
    "fast": 7000,
    "balanced": 12000,
    "high": 20000,
}

# Verified against modal==1.7.1:
# - Image.from_registry(..., add_python="3.11")
# - App.function(..., scaledown_window=..., min_containers=0)
image = (
    modal.Image.from_registry(CUDA_BASE_IMAGE, add_python="3.11")
    .apt_install(
        "ffmpeg",
        "colmap",
        "xvfb",
        "build-essential",
        "cmake",
        "ninja-build",
        "git",
        "curl",
        "unzip",
        "libgl1",
        "libglib2.0-0",
        "libgomp1",
        "libsm6",
        "libxext6",
        "libegl1",
    )
    .env(
        {
            "CUDA_HOME": "/usr/local/cuda",
            "QT_QPA_PLATFORM": "offscreen",
            "TORCH_CUDA_ARCH_LIST": "7.5;8.0;8.6;8.9",
            "PYTHONUNBUFFERED": "1",
        }
    )
    .pip_install(
        "torch==2.4.1",
        "torchvision==0.19.1",
        index_url="https://download.pytorch.org/whl/cu124",
    )
    .pip_install(
        "ninja",
        "numpy<2",
        "jaxtyping",
        "rich",
        "opencv-python-headless>=4.10.0",
        "httpx>=0.27.0",
        "boto3>=1.35.0",
    )
    # Apache 2.0 Gaussian Splatting rasterizer + Nerfstudio splatfacto
    .pip_install(
        "gsplat==1.4.0",
        index_url="https://docs.gsplat.studio/whl/pt24cu124",
    )
    .pip_install(
        "nerfstudio",
        extra_index_url="https://docs.gsplat.studio/whl/pt24cu124",
    )
    .run_commands(
        "pip install --no-cache-dir git+https://github.com/nianticlabs/spz.git || true"
    )
)

app = modal.App(MODAL_APP_NAME)
secrets = [modal.Secret.from_name("walkthrough-secrets")]


def _post_callback(
    callback_url: str,
    payload: dict[str, Any],
    *,
    raise_on_error: bool = False,
) -> None:
    """Send an authenticated status update back to the FastAPI callback endpoint."""
    if not callback_url:
        logger.debug("Skipping callback (callback_url not set): %s", payload.get("status"))
        return

    import httpx

    secret = os.getenv("CALLBACK_SECRET", "").strip()
    headers = {"Content-Type": "application/json"}
    if secret:
        headers["Authorization"] = f"Bearer {secret}"

    last_error: Exception | None = None
    attempts = 3 if raise_on_error else 2
    for attempt in range(attempts):
        try:
            with httpx.Client(timeout=20.0) as client:
                response = client.post(callback_url, json=payload, headers=headers)
                response.raise_for_status()
            return
        except Exception as exc:
            last_error = exc
            if attempt + 1 < attempts:
                time.sleep(1.5 * (attempt + 1))

    logger.warning(
        "Failed to deliver callback (%s) to %s: %s",
        payload.get("status"),
        callback_url,
        last_error,
    )
    if raise_on_error and last_error is not None:
        raise RuntimeError(f"Callback delivery failed: {last_error}") from last_error


def _download_input(input_url: str, destination: Path) -> Path:
    """Stream an input zip or video from a presigned URL to disk."""
    import httpx

    destination.parent.mkdir(parents=True, exist_ok=True)
    with httpx.Client(timeout=httpx.Timeout(300.0, connect=30.0), follow_redirects=True) as client:
        with client.stream("GET", input_url) as response:
            response.raise_for_status()
            with destination.open("wb") as target:
                for chunk in response.iter_bytes(chunk_size=1024 * 1024):
                    target.write(chunk)
    if not destination.is_file() or destination.stat().st_size == 0:
        raise RuntimeError("Downloaded input file is empty.")
    return destination


def _extract_keyframes_zip(archive_path: Path, frames_dir: Path) -> list[Path]:
    """Safely extract keyframe images from an uploaded zip archive."""
    if not zipfile.is_zipfile(archive_path):
        raise RuntimeError("Uploaded keyframes payload is not a valid zip archive.")

    frames_dir.mkdir(parents=True, exist_ok=True)
    extracted: list[Path] = []
    with zipfile.ZipFile(archive_path, "r") as zf:
        members = sorted(
            (info for info in zf.infolist() if not info.is_dir()),
            key=lambda info: info.filename,
        )
        index = 0
        for member in members:
            member_path = PurePosixPath(member.filename)
            if member_path.is_absolute() or ".." in member_path.parts:
                raise RuntimeError(f"Unsafe path inside keyframes archive: {member.filename}")
            if member_path.name.startswith(".") or "__MACOSX" in member_path.parts:
                continue
            suffix = member_path.suffix.lower()
            if suffix not in SUPPORTED_IMAGE_EXTENSIONS:
                continue
            dest = frames_dir / f"frame_{index:05d}{suffix}"
            with zf.open(member, "r") as src, dest.open("wb") as dst:
                shutil.copyfileobj(src, dst)
            extracted.append(dest)
            index += 1

    if len(extracted) < 3:
        raise RuntimeError("Keyframes archive must contain at least 3 valid image files.")
    return extracted


def _extract_video_frames(video_path: Path, frames_dir: Path, fps: int = 2) -> list[Path]:
    """Extract evenly spaced frames at 2 FPS capped at 1080p via ffmpeg."""
    frames_dir.mkdir(parents=True, exist_ok=True)
    clamped_fps = max(1, min(int(fps), 2))
    pattern = str(frames_dir / "frame_%05d.jpg")
    cmd = [
        "ffmpeg",
        "-y",
        "-i",
        str(video_path),
        "-vf",
        f"fps={clamped_fps},scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease",
        "-q:v",
        "3",
        pattern,
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg exited with code {proc.returncode}: {proc.stderr[-400:].strip()}")

    frames = sorted(frames_dir.glob("frame_*.jpg"))
    if len(frames) < 3:
        raise RuntimeError("Video produced fewer than 3 frames after extraction.")
    return frames


def filter_blurry_frames_opencv(
    frames_dir: Path,
    variance_threshold: float = 100.0,
    fallback_threshold: float = 12.0,
    max_frames: int = 60,
    max_dimension: int = 1920,
) -> int:
    """Filter blurry frames using OpenCV Laplacian variance and normalize oversized images."""
    import cv2

    frames = sorted(
        path for path in frames_dir.iterdir()
        if path.is_file() and path.suffix.lower() in SUPPORTED_IMAGE_EXTENSIONS
    )
    if not frames:
        return 0

    kept: list[Path] = []
    scored: list[tuple[Path, float]] = []

    for frame in frames:
        image = cv2.imread(str(frame))
        if image is None:
            frame.unlink(missing_ok=True)
            continue

        height, width = image.shape[:2]
        longest_side = max(width, height)
        if longest_side > max_dimension:
            scale = max_dimension / longest_side
            image = cv2.resize(
                image,
                (round(width * scale), round(height * scale)),
                interpolation=cv2.INTER_AREA,
            )
            cv2.imwrite(str(frame), image, [cv2.IMWRITE_JPEG_QUALITY, 92])

        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
        variance = float(cv2.Laplacian(gray, cv2.CV_64F).var())
        scored.append((frame, variance))
        if variance >= variance_threshold:
            kept.append(frame)

    if len(kept) < 3:
        fallback = [frame for frame, variance in scored if variance >= fallback_threshold]
        if len(fallback) >= 3:
            kept = fallback

    if len(kept) > max_frames:
        step = len(kept) / max_frames
        kept = [kept[round(idx * step)] for idx in range(max_frames) if round(idx * step) < len(kept)]

    keep_names = {frame.name for frame in kept}
    for frame in frames:
        if frame.name not in keep_names:
            frame.unlink(missing_ok=True)

    return len(kept)


def _run_subprocess_with_progress(
    command: list[str],
    *,
    callback_url: str,
    job_id: str,
    stage: str,
    progress_start: int,
    progress_end: int,
    expected_seconds: int,
    message: str,
    env: dict[str, str] | None = None,
) -> None:
    """Run a CLI command while emitting throttled progress updates."""
    merged_env = os.environ.copy()
    if env:
        merged_env.update(env)

    process = subprocess.Popen(
        command,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        errors="replace",
        env=merged_env,
        bufsize=1,
    )

    tail_lines: list[str] = []
    started = time.monotonic()
    last_callback_at = started
    last_progress = progress_start

    try:
        assert process.stdout is not None
        for line in process.stdout:
            stripped = line.rstrip()
            if stripped:
                tail_lines.append(stripped)
                if len(tail_lines) > 60:
                    del tail_lines[:-60]

            now = time.monotonic()
            if now - last_callback_at >= 15.0:
                elapsed = now - started
                fraction = min(0.95, elapsed / max(1, expected_seconds))
                progress = progress_start + round((progress_end - progress_start) * fraction)
                if progress > last_progress:
                    last_progress = progress
                    last_callback_at = now
                    _post_callback(
                        callback_url,
                        {
                            "job_id": job_id,
                            "status": stage,
                            "stage": stage,
                            "progress": progress,
                            "message": message,
                        },
                    )
        return_code = process.wait()
    except BaseException:
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=10)
        raise

    if return_code != 0:
        tail = "\n".join(tail_lines[-20:])
        raise RuntimeError(
            f"Command '{command[0]}' failed (exit {return_code}): {tail[-800:]}"
        )


def _read_ply_gaussian_data(ply_path: Path) -> tuple[int, list[str], dict[str, Any]]:
    """Parse a binary little-endian 3DGS PLY file into numpy column arrays."""
    import numpy as np

    ply_type_map = {
        "char": "i1",
        "int8": "i1",
        "uchar": "u1",
        "uint8": "u1",
        "short": "<i2",
        "int16": "<i2",
        "ushort": "<u2",
        "uint16": "<u2",
        "int": "<i4",
        "int32": "<i4",
        "uint": "<u4",
        "uint32": "<u4",
        "float": "<f4",
        "float32": "<f4",
        "double": "<f8",
        "float64": "<f8",
    }

    with ply_path.open("rb") as f:
        header_lines: list[str] = []
        while True:
            raw_line = f.readline()
            if not raw_line:
                raise RuntimeError("Unexpected EOF while reading PLY header.")
            line = raw_line.decode("ascii", errors="strict").strip()
            header_lines.append(line)
            if line == "end_header":
                break
        data_offset = f.tell()

    fmt = None
    vertex_count = 0
    in_vertex = False
    dtype_fields: list[tuple[str, str]] = []
    prop_names: list[str] = []

    for line in header_lines:
        parts = line.split()
        if not parts:
            continue
        if parts[0] == "format":
            fmt = parts[1]
        elif parts[0] == "element":
            in_vertex = parts[1] == "vertex"
            if in_vertex:
                vertex_count = int(parts[2])
        elif parts[0] == "property" and in_vertex:
            if parts[1] == "list":
                raise RuntimeError("Unsupported list property in Gaussian PLY.")
            np_dtype = ply_type_map.get(parts[1])
            if np_dtype is None:
                raise RuntimeError(f"Unsupported PLY property type: {parts[1]}")
            dtype_fields.append((parts[2], np_dtype))
            prop_names.append(parts[2])

    if fmt != "binary_little_endian":
        raise RuntimeError(f"Unsupported PLY format '{fmt}'; expected binary_little_endian.")
    if vertex_count <= 0:
        raise RuntimeError("Exported PLY contains zero splats.")

    dtype = np.dtype(dtype_fields)
    with ply_path.open("rb") as f:
        f.seek(data_offset)
        arr = np.fromfile(f, dtype=dtype, count=vertex_count)

    columns = {name: arr[name] for name in prop_names}
    return vertex_count, prop_names, columns


def count_ply_splats(ply_path: Path) -> int | None:
    """Quickly read the vertex count from a PLY header."""
    try:
        with ply_path.open("rb") as f:
            for _ in range(256):
                line = f.readline().decode("ascii", errors="ignore").strip()
                if line.startswith("element vertex "):
                    return int(line.split()[2])
                if line == "end_header":
                    break
    except Exception:
        return None
    return None


def convert_ply_to_spz_v2(ply_path: Path, spz_path: Path) -> int:
    """Compress a standard 3DGS PLY into SPZ v2 (gzipped) compatible with gaussian-splats-3d."""
    import numpy as np

    num_points, prop_names, cols = _read_ply_gaussian_data(ply_path)

    for required in ("x", "y", "z", "opacity", "f_dc_0", "f_dc_1", "f_dc_2", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3"):
        if required not in cols:
            raise RuntimeError(f"PLY missing required Gaussian property '{required}'.")

    # Determine SH degree from f_rest_* columns (0, 9 -> deg 1, 24 -> deg 2, 45 -> deg 3)
    rest_indices = sorted(
        int(m.group(1))
        for name in prop_names
        if (m := re.fullmatch(r"f_rest_(\d+)", name))
    )
    num_rest = len(rest_indices)
    if num_rest >= 45:
        sh_degree, sh_dim = 3, 15
    elif num_rest >= 24:
        sh_degree, sh_dim = 2, 8
    elif num_rest >= 9:
        sh_degree, sh_dim = 1, 3
    else:
        sh_degree, sh_dim = 0, 0

    fractional_bits = 12
    scale_factor = float(1 << fractional_bits)

    # 1. Positions: signed 24-bit fixed point (3 bytes per coordinate)
    positions = np.stack([cols["x"], cols["y"], cols["z"]], axis=1).astype(np.float32)
    fixed = np.clip(
        np.rint(positions * scale_factor),
        -(1 << 23),
        (1 << 23) - 1,
    ).astype(np.int32)
    pos_bytes = np.ascontiguousarray(fixed.view(np.uint8).reshape(num_points, 3, 4)[:, :, :3]).tobytes()

    # 2. Alphas: sigmoid(opacity) quantized to uint8
    opacity = np.clip(cols["opacity"].astype(np.float32), -20.0, 20.0)
    alphas = np.clip(np.rint((1.0 / (1.0 + np.exp(-opacity))) * 255.0), 0, 255).astype(np.uint8)

    # 3. Colors: f_dc * COLOR_SCALE(0.15) + 0.5 -> uint8
    f_dc = np.stack([cols["f_dc_0"], cols["f_dc_1"], cols["f_dc_2"]], axis=1).astype(np.float32)
    colors = np.clip(np.rint((f_dc * 0.15 + 0.5) * 255.0), 0, 255).astype(np.uint8)

    # 4. Scales: (log_scale + 10.0) * 16.0 -> uint8
    log_scales = np.stack([cols["scale_0"], cols["scale_1"], cols["scale_2"]], axis=1).astype(np.float32)
    scales = np.clip(np.rint((log_scales + 10.0) * 16.0), 0, 255).astype(np.uint8)

    # 5. Rotations: normalize (w, x, y, z), ensure w >= 0, store (x, y, z) -> uint8
    quats = np.stack([cols["rot_0"], cols["rot_1"], cols["rot_2"], cols["rot_3"]], axis=1).astype(np.float32)
    norms = np.linalg.norm(quats, axis=1, keepdims=True)
    norms = np.where(norms > 1e-8, norms, 1.0)
    quats = quats / norms
    flip = quats[:, 0:1] < 0
    quats = np.where(flip, -quats, quats)
    rot_xyz = np.clip(np.rint((quats[:, 1:4] + 1.0) * 127.5), 0, 255).astype(np.uint8)

    # 6. Higher-order SH coefficients interleaved (coeff k, channel R/G/B)
    if sh_dim > 0:
        stride = num_rest // 3
        rest_cols = np.stack([cols[f"f_rest_{i}"] for i in range(3 * stride)], axis=1).astype(np.float32)
        # Reshape (N, 3, stride) -> slice (N, 3, sh_dim) -> transpose (N, sh_dim, 3)
        sh_grid = rest_cols.reshape(num_points, 3, stride)[:, :, :sh_dim]
        sh_interleaved = np.transpose(sh_grid, (0, 2, 1)).reshape(num_points, sh_dim * 3)
        sh_bytes = np.clip(np.rint(sh_interleaved * 128.0 + 128.0), 0, 255).astype(np.uint8).tobytes()
    else:
        sh_bytes = b""

    header = struct.pack(
        "<IIIBBBB",
        0x5053474E,  # SPZ magic "NGSP"
        2,           # SPZ v2 (gzipped; supported by gaussian-splats-3d)
        num_points,
        sh_degree,
        fractional_bits,
        0,           # flags
        0,           # reserved
    )

    payload = b"".join(
        [
            header,
            pos_bytes,
            alphas.tobytes(),
            colors.tobytes(),
            scales.tobytes(),
            rot_xyz.tobytes(),
            sh_bytes,
        ]
    )
    spz_path.parent.mkdir(parents=True, exist_ok=True)
    spz_path.write_bytes(gzip.compress(payload, compresslevel=6))
    return num_points


def _is_viewer_compatible_spz(spz_path: Path) -> bool:
    """Verify an SPZ file is gzipped SPZ v1/v2 so the mobile viewer can decode it."""
    try:
        raw = spz_path.read_bytes()
        if not raw.startswith(b"\x1f\x8b"):
            return False
        header = gzip.decompress(raw)[:16]
        if len(header) < 16:
            return False
        magic, version = struct.unpack("<II", header[:8])
        return magic == 0x5053474E and version in {1, 2}
    except Exception:
        return False


def _export_compressed_splat(ply_path: Path, export_dir: Path) -> tuple[Path, int | None]:
    """Convert exported PLY to .spz (v2), falling back to .ksplat or .ply if needed."""
    splat_count = count_ply_splats(ply_path)
    spz_target = export_dir / "scene.spz"

    # 1. Try spz-convert CLI if installed
    spz_bin = shutil.which("spz-convert")
    if spz_bin:
        proc = subprocess.run([spz_bin, str(ply_path), str(spz_target)], capture_output=True, text=True, check=False)
        if proc.returncode == 0 and spz_target.is_file() and _is_viewer_compatible_spz(spz_target):
            return spz_target, splat_count

    # 2. Try nianticlabs/spz Python bindings (force v2 if supported)
    try:
        import spz  # type: ignore[import-not-found]

        cloud = spz.load_ply(str(ply_path))
        if hasattr(spz, "PackOptions"):
            opts = spz.PackOptions()
            if hasattr(opts, "version"):
                opts.version = 2
            spz.save_spz(cloud, str(spz_target), opts)
        else:
            spz.save_spz(cloud, str(spz_target))
        if spz_target.is_file() and _is_viewer_compatible_spz(spz_target):
            return spz_target, splat_count
    except Exception as exc:
        logger.info("Native spz package unavailable or non-v2 (%s); using built-in SPZ v2 packer.", exc)

    # 3. Built-in NumPy SPZ v2 compressor
    try:
        packed_count = convert_ply_to_spz_v2(ply_path, spz_target)
        if spz_target.is_file() and spz_target.stat().st_size > 0:
            return spz_target, packed_count
    except Exception as exc:
        logger.warning("Built-in SPZ v2 compression failed (%s); trying fallback format.", exc)

    # 4. Fallback to .ksplat if splat-transform is installed
    ksplat_target = export_dir / "scene.ksplat"
    splat_transform = shutil.which("splat-transform")
    if splat_transform:
        proc = subprocess.run(
            [splat_transform, str(ply_path), str(ksplat_target)],
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode == 0 and ksplat_target.is_file() and ksplat_target.stat().st_size > 0:
            return ksplat_target, splat_count

    # 5. Ultimate fallback: raw .ply (supported natively by @mkkellogg/gaussian-splats-3d)
    ply_target = export_dir / "scene.ply"
    if ply_path.resolve() != ply_target.resolve():
        shutil.copy2(ply_path, ply_target)
    return ply_target, splat_count


def _put_presigned(url: str, file_path: Path) -> None:
    """Stream-upload a file to an S3/R2 presigned PUT URL without buffering it in memory."""
    import httpx

    file_size = file_path.stat().st_size

    def _iter_chunks() -> Any:
        with file_path.open("rb") as payload:
            while chunk := payload.read(1024 * 1024):
                yield chunk

    with httpx.Client(timeout=300.0) as client:
        response = client.put(
            url,
            content=_iter_chunks(),
            headers={
                "Content-Type": "application/octet-stream",
                "Content-Length": str(file_size),
            },
        )
        response.raise_for_status()


def _upload_output_artifact(
    *,
    job_id: str,
    output_file: Path,
    output_upload_url: str,
    output_key: str | None,
    output_bucket: str | None,
    output_public_url: str | None,
) -> str:
    """Upload the finished 3D file directly to Cloudflare R2 / S3 and return output_url."""
    import boto3
    from botocore.config import Config as BotoConfig

    final_key = output_key or f"scenes/{job_id}/{output_file.name}"
    if output_key:
        parent = PurePosixPath(output_key).parent
        final_key = str(parent / output_file.name) if str(parent) != "." else output_file.name

    bucket = output_bucket or os.getenv("S3_BUCKET", "").strip()
    endpoint_url = os.getenv("S3_ENDPOINT_URL", "").strip() or None
    region_name = os.getenv("S3_REGION", "auto").strip() or "auto"
    access_key = os.getenv("S3_ACCESS_KEY_ID", "").strip() or None
    secret_key = os.getenv("S3_SECRET_ACCESS_KEY", "").strip() or None
    public_base = (output_public_url or os.getenv("S3_PUBLIC_URL", "")).strip()

    # Prefer direct presigned PUT when extension matches the signed .spz target
    if output_upload_url and output_file.suffix.lower() == ".spz":
        _put_presigned(output_upload_url, output_file)
    elif bucket and access_key and secret_key:
        client = boto3.client(
            "s3",
            endpoint_url=endpoint_url,
            region_name=region_name,
            aws_access_key_id=access_key,
            aws_secret_access_key=secret_key,
            config=BotoConfig(signature_version="s3v4"),
        )
        client.upload_file(
            str(output_file),
            bucket,
            final_key,
            ExtraArgs={"ContentType": "application/octet-stream"},
        )
    elif output_upload_url:
        _put_presigned(output_upload_url, output_file)
    else:
        raise RuntimeError(
            "No output upload target configured (missing output_upload_url and R2/S3 credentials)."
        )

    if public_base:
        return f"{public_base.rstrip('/')}/{final_key}"
    return f"/api/media/{job_id}/{output_file.name}"


@app.function(
    image=image,
    gpu=GPU_TYPE,
    timeout=900,
    retries=1,
    scaledown_window=60,
    min_containers=0,
    secrets=secrets,
)
def reconstruct_splat(
    job_id: str,
    quality: str = "fast",
    input_type: str = "video",
    input_url: str = "",
    output_upload_url: str = "",
    callback_url: str = "",
    output_key: str | None = None,
    output_bucket: str | None = None,
    output_public_url: str | None = None,
    fps: int = 2,
) -> dict[str, Any]:
    """Run blur filtering, COLMAP sequential alignment, Nerfstudio splatfacto, SPZ compression, and R2/S3 upload."""
    import torch

    if not torch.cuda.is_available():
        raise RuntimeError("CUDA GPU unavailable inside Modal reconstruction container.")

    if not input_url:
        raise ValueError("input_url is required.")

    iterations = QUALITY_ITERATIONS.get(quality, QUALITY_ITERATIONS["fast"])
    tmp_dir = Path(tempfile.mkdtemp(prefix=f"walkthrough_{job_id}_"))
    try:
        frames_dir = tmp_dir / "frames"
        processed_dir = tmp_dir / "processed"
        outputs_dir = tmp_dir / "outputs"
        export_dir = tmp_dir / "export"
        frames_dir.mkdir(parents=True, exist_ok=True)
        export_dir.mkdir(parents=True, exist_ok=True)

        # 1. Download input archive or video
        _post_callback(
            callback_url,
            {
                "job_id": job_id,
                "status": "filtering_frames",
                "stage": "filtering_frames",
                "progress": 6,
                "message": "Downloading capture media on GPU worker...",
            },
        )

        parsed_path = urlparse(input_url).path
        url_suffix = Path(parsed_path).suffix.lower()

        if input_type == "keyframes":
            archive_path = _download_input(input_url, tmp_dir / "keyframes.zip")
            _extract_keyframes_zip(archive_path, frames_dir)
        elif input_type == "video":
            video_suffix = url_suffix if url_suffix in SUPPORTED_VIDEO_EXTENSIONS else ".mp4"
            video_path = _download_input(input_url, tmp_dir / f"source{video_suffix}")
            _post_callback(
                callback_url,
                {
                    "job_id": job_id,
                    "status": "filtering_frames",
                    "stage": "filtering_frames",
                    "progress": 10,
                    "message": "Extracting frames at 2 FPS (max 1080p) via ffmpeg...",
                },
            )
            _extract_video_frames(video_path, frames_dir, fps=fps)
        else:
            raise ValueError(f"Unsupported input_type '{input_type}'. Expected 'keyframes' or 'video'.")

        # 2 & 3. OpenCV Laplacian variance blur filter
        _post_callback(
            callback_url,
            {
                "job_id": job_id,
                "status": "filtering_frames",
                "stage": "filtering_frames",
                "progress": 14,
                "message": "Filtering blurry frames with OpenCV Laplacian variance...",
            },
        )
        frame_count = filter_blurry_frames_opencv(frames_dir)
        if frame_count < 3:
            raise RuntimeError(
                f"Only {frame_count} sharp frames remained after blur filtering; capture at least 3 sharp frames."
            )

        # 4. COLMAP sequential alignment
        _post_callback(
            callback_url,
            {
                "job_id": job_id,
                "status": "aligning_cameras",
                "stage": "aligning_cameras",
                "progress": 20,
                "frame_count": frame_count,
                "message": f"Aligning {frame_count} frames with COLMAP sequential matcher...",
            },
        )
        colmap_cmd = [
            "ns-process-data",
            "images",
            "--data",
            str(frames_dir),
            "--output-dir",
            str(processed_dir),
            "--matching-method",
            "sequential",
        ]
        if shutil.which("xvfb-run"):
            colmap_cmd = ["xvfb-run", "-a", *colmap_cmd]

        _run_subprocess_with_progress(
            colmap_cmd,
            callback_url=callback_url,
            job_id=job_id,
            stage="aligning_cameras",
            progress_start=20,
            progress_end=40,
            expected_seconds=60,
            message="Aligning camera poses with COLMAP sequential matcher...",
            env={"QT_QPA_PLATFORM": "offscreen"},
        )

        transforms_path = processed_dir / "transforms.json"
        if not transforms_path.is_file():
            raise RuntimeError("COLMAP alignment did not produce transforms.json.")

        # 5. Nerfstudio splatfacto / gsplat training
        _post_callback(
            callback_url,
            {
                "job_id": job_id,
                "status": "training_splats",
                "stage": "training_splats",
                "progress": 42,
                "frame_count": frame_count,
                "message": f"Training splatfacto/gsplat for {iterations:,} iterations...",
            },
        )
        train_cmd = [
            "ns-train",
            "splatfacto",
            "--data",
            str(processed_dir),
            "--output-dir",
            str(outputs_dir),
            "--viewer.quit-on-train-completion",
            "True",
            "--max-num-iterations",
            str(iterations),
        ]
        _run_subprocess_with_progress(
            train_cmd,
            callback_url=callback_url,
            job_id=job_id,
            stage="training_splats",
            progress_start=42,
            progress_end=84,
            expected_seconds=120 if quality == "fast" else 300,
            message=f"Training Gaussian splats ({iterations:,} iterations)...",
        )

        config_files = sorted(outputs_dir.rglob("config.yml"))
        if not config_files:
            raise RuntimeError("Nerfstudio completed without writing a config.yml checkpoint.")

        # 6. Export and compress to .spz (with .ksplat/.ply fallback)
        _post_callback(
            callback_url,
            {
                "job_id": job_id,
                "status": "compressing",
                "stage": "compressing",
                "progress": 88,
                "frame_count": frame_count,
                "message": "Exporting Gaussian splats from checkpoint...",
            },
        )
        ply_export_dir = tmp_dir / "ply_export"
        _run_subprocess_with_progress(
            [
                "ns-export",
                "gaussian-splat",
                "--load-config",
                str(config_files[-1]),
                "--output-dir",
                str(ply_export_dir),
            ],
            callback_url=callback_url,
            job_id=job_id,
            stage="compressing",
            progress_start=88,
            progress_end=93,
            expected_seconds=20,
            message="Exporting Gaussian splat PLY...",
        )
        exported_ply = next(ply_export_dir.glob("*.ply"), None)
        if exported_ply is None:
            raise RuntimeError("Nerfstudio export did not produce a .ply file.")

        _post_callback(
            callback_url,
            {
                "job_id": job_id,
                "status": "compressing",
                "stage": "compressing",
                "progress": 95,
                "frame_count": frame_count,
                "message": "Compressing Gaussian splat to .spz...",
            },
        )
        final_artifact, splat_count = _export_compressed_splat(exported_ply, export_dir)

        # 7. Upload directly to R2 / S3
        _post_callback(
            callback_url,
            {
                "job_id": job_id,
                "status": "compressing",
                "stage": "compressing",
                "progress": 98,
                "frame_count": frame_count,
                "splat_count": splat_count,
                "message": f"Uploading {final_artifact.name} to cloud storage...",
            },
        )
        output_url = _upload_output_artifact(
            job_id=job_id,
            output_file=final_artifact,
            output_upload_url=output_upload_url,
            output_key=output_key,
            output_bucket=output_bucket,
            output_public_url=output_public_url,
        )

        result = {
            "job_id": job_id,
            "status": "ready",
            "stage": "ready",
            "progress": 100,
            "message": "Reconstruction is ready.",
            "output_url": output_url,
            "frame_count": frame_count,
            "splat_count": splat_count,
            "artifact_format": final_artifact.suffix.lstrip("."),
        }
        _post_callback(callback_url, result, raise_on_error=False)
        return result

    except Exception as exc:
        concise_error = f"{type(exc).__name__}: {str(exc)[:500]}"
        logger.exception("Modal reconstruction failed for job %s", job_id)
        _post_callback(
            callback_url,
            {
                "job_id": job_id,
                "status": "failed",
                "stage": "failed",
                "progress": 100,
                "message": "Reconstruction failed on GPU worker.",
                "error": concise_error,
            },
            raise_on_error=False,
        )
        raise
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


@app.function(
    image=image,
    gpu=GPU_TYPE,
    timeout=120,
    scaledown_window=30,
    min_containers=0,
)
def smoke_test() -> dict[str, Any]:
    """Verify container startup, CUDA visibility, gsplat/nerfstudio imports, and CLI tools."""
    import boto3
    import cv2
    import gsplat
    import httpx
    import nerfstudio
    import torch

    spz_installed = False
    try:
        import spz  # type: ignore[import-not-found]  # noqa: F401

        spz_installed = True
    except ImportError:
        pass

    return {
        "cuda_available": bool(torch.cuda.is_available()),
        "gpu_name": torch.cuda.get_device_name(0) if torch.cuda.is_available() else None,
        "torch_version": torch.__version__,
        "gsplat_version": getattr(gsplat, "__version__", "unknown"),
        "nerfstudio_version": getattr(nerfstudio, "__version__", "unknown"),
        "cv2_version": cv2.__version__,
        "httpx_version": httpx.__version__,
        "boto3_version": boto3.__version__,
        "spz_bindings_available": spz_installed,
        "ffmpeg_path": shutil.which("ffmpeg"),
        "colmap_path": shutil.which("colmap"),
        "ns_train_path": shutil.which("ns-train"),
        "ns_process_data_path": shutil.which("ns-process-data"),
        "ns_export_path": shutil.which("ns-export"),
    }


@app.local_entrypoint()
def main() -> None:
    """Run a quick GPU container smoke test via `modal run modal_worker.py`."""
    import json

    print(json.dumps(smoke_test.remote(), indent=2))
