from pathlib import Path

import cv2
import numpy as np


def stitch_panorama(frames_dir: Path, output_path: Path) -> int:
    frame_paths = sorted(
        path for path in frames_dir.iterdir()
        if path.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}
    )
    if len(frame_paths) < 16:
        raise ValueError("At least 16 keyframes are required to stitch a panorama.")

    images = []
    for frame_path in frame_paths:
        image = cv2.imread(str(frame_path), cv2.IMREAD_COLOR)
        if image is None:
            raise ValueError(f"Keyframe '{frame_path.name}' is not a readable image.")
        height, width = image.shape[:2]
        longest_side = max(width, height)
        if longest_side > 1280:
            scale = 1280 / longest_side
            image = cv2.resize(
                image,
                (round(width * scale), round(height * scale)),
                interpolation=cv2.INTER_AREA,
            )
        images.append(image)

    stitcher = cv2.Stitcher_create(cv2.Stitcher_PANORAMA)
    try:
        status, panorama = stitcher.stitch(images)
    except cv2.error as exc:
        raise ValueError(
            "OpenCV could not process these frames. Capture a steady, overlapping 360° sweep and retry."
        ) from exc
    if status != cv2.Stitcher_OK or panorama is None:
        raise ValueError(
            "OpenCV could not align these frames into a panorama. Capture a steady, overlapping 360° sweep and retry."
        )

    canvas_width, canvas_height = 2048, 1024
    scale = min(canvas_width / panorama.shape[1], canvas_height / panorama.shape[0])
    resized = cv2.resize(
        panorama,
        (round(panorama.shape[1] * scale), round(panorama.shape[0] * scale)),
        interpolation=cv2.INTER_AREA if scale < 1 else cv2.INTER_CUBIC,
    )
    canvas = np.zeros((canvas_height, canvas_width, 3), dtype=panorama.dtype)
    x = (canvas_width - resized.shape[1]) // 2
    y = (canvas_height - resized.shape[0]) // 2
    canvas[y:y + resized.shape[0], x:x + resized.shape[1]] = resized

    output_path.parent.mkdir(parents=True, exist_ok=True)
    if not cv2.imwrite(str(output_path), canvas, [cv2.IMWRITE_JPEG_QUALITY, 92]):
        raise ValueError("The stitched panorama could not be saved.")
    return len(images)
