import mimetypes
import shutil
from pathlib import Path, PurePosixPath
from typing import Iterator

from ..config import (
    S3_ACCESS_KEY_ID,
    S3_BUCKET,
    S3_ENDPOINT_URL,
    S3_REGION,
    S3_SECRET_ACCESS_KEY,
    STORAGE_DIR,
)


class StorageService:
    """Local filesystem storage by default, with an S3-compatible R2 backend."""

    def __init__(self) -> None:
        self.bucket = S3_BUCKET
        self.root = STORAGE_DIR.resolve()
        self.client = None
        if self.bucket:
            import boto3
            from botocore.config import Config as BotoConfig

            self.client = boto3.client(
                "s3",
                endpoint_url=S3_ENDPOINT_URL or None,
                region_name=S3_REGION,
                aws_access_key_id=S3_ACCESS_KEY_ID or None,
                aws_secret_access_key=S3_SECRET_ACCESS_KEY or None,
                config=BotoConfig(
                    signature_version="s3v4",
                    s3={"addressing_style": "path"},
                ),
            )

    @property
    def is_remote(self) -> bool:
        return self.client is not None

    @staticmethod
    def _key(key: str) -> str:
        normalized = PurePosixPath(key)
        if normalized.is_absolute() or any(part in {"", ".", ".."} for part in normalized.parts):
            raise ValueError("Invalid storage key.")
        return normalized.as_posix()

    def local_path(self, key: str) -> Path:
        path = (self.root / self._key(key)).resolve()
        if self.root not in path.parents:
            raise ValueError("Storage path escapes the configured root.")
        return path

    def put_file(self, source: Path, key: str, content_type: str | None = None) -> None:
        key = self._key(key)
        if self.client:
            extra = {"ContentType": content_type} if content_type else None
            self.client.upload_file(
                str(source),
                self.bucket,
                key,
                ExtraArgs=extra,
            )
            return
        destination = self.local_path(key)
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, destination)

    def presign_get_url(self, key: str, expires_in: int = 3600) -> str:
        key = self._key(key)
        if not self.client:
            raise RuntimeError("Presigned URLs require S3/R2 remote storage to be configured.")
        return str(
            self.client.generate_presigned_url(
                "get_object",
                Params={"Bucket": self.bucket, "Key": key},
                ExpiresIn=expires_in,
            )
        )

    def presign_put_url(
        self,
        key: str,
        content_type: str = "application/octet-stream",
        expires_in: int = 3600,
    ) -> str:
        key = self._key(key)
        if not self.client:
            raise RuntimeError("Presigned URLs require S3/R2 remote storage to be configured.")
        return str(
            self.client.generate_presigned_url(
                "put_object",
                Params={"Bucket": self.bucket, "Key": key, "ContentType": content_type},
                ExpiresIn=expires_in,
            )
        )

    def size(self, key: str) -> int | None:
        key = self._key(key)
        if self.client:
            try:
                return int(self.client.head_object(Bucket=self.bucket, Key=key)["ContentLength"])
            except self.client.exceptions.NoSuchKey:
                return None
            except Exception as exc:
                if getattr(exc, "response", {}).get("Error", {}).get("Code") in {"404", "NoSuchKey"}:
                    return None
                raise
        path = self.local_path(key)
        return path.stat().st_size if path.is_file() else None

    def read_range(self, key: str, start: int, end: int) -> Iterator[bytes]:
        key = self._key(key)
        if self.client:
            response = self.client.get_object(
                Bucket=self.bucket,
                Key=key,
                Range=f"bytes={start}-{end}",
            )
            body = response["Body"]
            try:
                while chunk := body.read(1024 * 1024):
                    yield chunk
            finally:
                body.close()
            return

        path = self.local_path(key)

        def chunks() -> Iterator[bytes]:
            with path.open("rb") as media:
                media.seek(start)
                remaining = end - start + 1
                while remaining > 0:
                    chunk = media.read(min(1024 * 1024, remaining))
                    if not chunk:
                        break
                    remaining -= len(chunk)
                    yield chunk

        yield from chunks()

    def content_type(self, key: str) -> str:
        return mimetypes.guess_type(self._key(key))[0] or "application/octet-stream"

    def delete_prefix(self, prefix: str) -> None:
        prefix = self._key(prefix).rstrip("/") + "/"
        if self.client:
            paginator = self.client.get_paginator("list_objects_v2")
            for page in paginator.paginate(Bucket=self.bucket, Prefix=prefix):
                objects = [{"Key": item["Key"]} for item in page.get("Contents", [])]
                if objects:
                    self.client.delete_objects(Bucket=self.bucket, Delete={"Objects": objects})
            return
        path = self.local_path(prefix.rstrip("/"))
        if path.exists():
            shutil.rmtree(path)


storage_service = StorageService()
