"""FastAPI application for 糊涂账."""

from __future__ import annotations

import sys
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from . import api, db, importer
from .version import __version__

if getattr(sys, "frozen", False):
    STATIC = Path(sys._MEIPASS) / "app" / "static"  # type: ignore[attr-defined]
else:
    STATIC = Path(__file__).resolve().parent / "static"


class _HeaderMiddleware:
    """Pure ASGI middleware (zero BaseHTTPMiddleware / TaskGroup overhead)."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        path: str = scope.get("path", "")
        is_static = path.startswith("/static/")
        is_api = path.startswith("/api/")
        if not is_static and not is_api:
            await self.app(scope, receive, send)
            return

        async def send_with_headers(message):
            if message["type"] == "http.response.start":
                headers = list(message.get("headers", []))
                if is_static:
                    # Allow ETag / Last-Modified 304 revalidation instead of forcing no-store.
                    headers = [(k, v) for k, v in headers if k.lower() != b"cache-control"]
                    headers.append((b"cache-control", b"no-cache"))
                elif is_api:
                    headers.append((b"x-data-version", str(db.get_data_version()).encode()))
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_with_headers)


def create_app() -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        db.init_db()
        con = db.connect()
        try:
            importer.backfill_food_categories(con)
        finally:
            con.close()
        yield
        db.close_all_connections()

    app = FastAPI(title="糊涂账", version=__version__, lifespan=lifespan)
    app.add_middleware(_HeaderMiddleware)
    app.include_router(api.router)
    app.mount("/static", StaticFiles(directory=str(STATIC)), name="static")

    @app.get("/")
    def index():
        return FileResponse(STATIC / "index.html")

    @app.get("/api/health")
    def health():
        return {"ok": True, "version": __version__, "data_version": db.get_data_version()}

    return app


app = create_app()
