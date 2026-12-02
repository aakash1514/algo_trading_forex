"""Suite-wide test settings. The tests never use a real secret: tokens are minted and verified with a fixed,
test-only JWT secret, set before collection, so the suite runs the same on a laptop with a .env and in CI with no
.env at all. load_env_file only fills variables that are unset, so .env's JWT_ACCESS_SECRET is never read here.
The service itself is unchanged: without JWT_ACCESS_SECRET it still refuses every token (auth.access_secret)."""

from __future__ import annotations

import os

import pytest

TEST_JWT_ACCESS_SECRET = "test-only-ml-service-jwt-secret-not-used-anywhere-else-0123456789"

_saved: dict[str, str | None] = {}


def pytest_configure(config: pytest.Config) -> None:
    _saved["JWT_ACCESS_SECRET"] = os.environ.get("JWT_ACCESS_SECRET")
    os.environ["JWT_ACCESS_SECRET"] = TEST_JWT_ACCESS_SECRET


def pytest_unconfigure(config: pytest.Config) -> None:
    previous = _saved.get("JWT_ACCESS_SECRET")
    if previous is None:
        os.environ.pop("JWT_ACCESS_SECRET", None)
    else:
        os.environ["JWT_ACCESS_SECRET"] = previous
