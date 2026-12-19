from sqlalchemy import JSON, Integer, String, Text, create_engine, inspect, text
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, sessionmaker

from ..config import DATABASE_URL


def _database_url(url: str) -> str:
    if url.startswith("postgres://"):
        return "postgresql+psycopg://" + url[len("postgres://"):]
    if url.startswith("postgresql://"):
        return "postgresql+psycopg://" + url[len("postgresql://"):]
    return url


url = _database_url(DATABASE_URL)
engine = create_engine(
    url,
    connect_args={"check_same_thread": False} if url.startswith("sqlite:") else {},
    pool_pre_ping=True,
)
SessionLocal = sessionmaker(bind=engine, expire_on_commit=False)


class Base(DeclarativeBase):
    pass


class JobRow(Base):
    __tablename__ = "reconstruction_jobs"

    job_id: Mapped[str] = mapped_column(String(32), primary_key=True)
    owner_id: Mapped[str] = mapped_column(String(128), default="legacy", index=True)
    call_id: Mapped[str | None] = mapped_column(String(128), nullable=True, index=True)
    status: Mapped[str] = mapped_column(String(32), index=True)
    stage: Mapped[str | None] = mapped_column(String(32), nullable=True)
    progress: Mapped[int] = mapped_column(Integer, default=0)
    backend: Mapped[str] = mapped_column(String(32))
    quality: Mapped[str] = mapped_column(String(16))
    message: Mapped[str] = mapped_column(Text)
    error_log: Mapped[str | None] = mapped_column(Text, nullable=True)
    splat_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    frames_extracted: Mapped[int | None] = mapped_column(Integer, nullable=True)
    splat_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    estimated_seconds_remaining: Mapped[int | None] = mapped_column(Integer, nullable=True)
    gps: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    created_at: Mapped[str] = mapped_column(String(40))
    updated_at: Mapped[str] = mapped_column(String(40))
    work_dir: Mapped[str] = mapped_column(Text)
    input_path: Mapped[str] = mapped_column(Text)
    input_kind: Mapped[str] = mapped_column(String(16))
    input_key: Mapped[str | None] = mapped_column(Text, nullable=True)
    fps: Mapped[int] = mapped_column(Integer, default=2)


class SceneRow(Base):
    __tablename__ = "scenes"

    scene_id: Mapped[str] = mapped_column(String(128), primary_key=True)
    owner_id: Mapped[str] = mapped_column(String(128), default="legacy", index=True)
    title: Mapped[str] = mapped_column(String(256))
    mode: Mapped[str] = mapped_column(String(32), index=True)
    payload: Mapped[dict] = mapped_column(JSON)
    created_at: Mapped[str] = mapped_column(String(40))
    updated_at: Mapped[str] = mapped_column(String(40))


def initialize_database() -> None:
    Base.metadata.create_all(engine)
    inspector = inspect(engine)
    if "reconstruction_jobs" in inspector.get_table_names():
        existing = {col["name"] for col in inspector.get_columns("reconstruction_jobs")}
        migrations = {
            "call_id": "VARCHAR(128)",
            "stage": "VARCHAR(32)",
            "splat_count": "INTEGER",
            "input_key": "TEXT",
            "owner_id": "VARCHAR(128) NOT NULL DEFAULT 'legacy'",
        }
        with engine.begin() as conn:
            for col_name, col_type in migrations.items():
                if col_name not in existing:
                    conn.execute(
                        text(f"ALTER TABLE reconstruction_jobs ADD COLUMN {col_name} {col_type}")
                    )
    if "scenes" in inspector.get_table_names():
        existing = {col["name"] for col in inspector.get_columns("scenes")}
        if "owner_id" not in existing:
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE scenes ADD COLUMN owner_id VARCHAR(128) NOT NULL DEFAULT 'legacy'"))
