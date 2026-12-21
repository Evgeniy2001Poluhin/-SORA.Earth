"""Cache the versioned bundles on the FastAPI SPA mount only."""
import re

from fastapi.staticfiles import StaticFiles
from starlette.responses import Response
from starlette.types import Scope


# Vite emits a new filename when a JS or CSS bundle changes. On a normal
# navigation even conditional requests consume the shared request budget.
_BUNDLE = re.compile(r"[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.(?:js|css)")


class SpaAssets(StaticFiles):
    async def get_response(self, path: str, scope: Scope) -> Response:
        response = await super().get_response(path, scope)
        if response.status_code in (200, 304) and _BUNDLE.fullmatch(path):
            response.headers.setdefault("Cache-Control", "private, max-age=3600, immutable")
        return response
