"""Boot the pinned Habit Goblin package as a separate E2E process."""

from __future__ import annotations

import os
import socket
from pathlib import Path

import uvicorn
from habit_goblin.main import RuntimeConfig, create_runtime_app

READY_PREFIX = "HABIT_GOBLIN_E2E_READY port="


def _required(variable: str) -> str:
    value = os.environ.get(variable, "").strip()
    if not value:
        raise RuntimeError(f"{variable} is required")
    return value


def main() -> None:
    """Compose production Habit Goblin code with per-run E2E resources."""
    secret_file = Path(_required("HABIT_GOBLIN_E2E_TOKEN_FILE"))
    secret = secret_file.read_bytes().strip()
    if not secret:
        raise RuntimeError("Habit Goblin E2E token file is empty")

    app = create_runtime_app(
        RuntimeConfig(
            database=Path(_required("HABIT_GOBLIN_E2E_DATABASE")),
            token_secret=secret,
            token_issuer="habit-goblin",
            token_audience="habit-goblin",
        )
    )
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    port = listener.getsockname()[1]
    print(f"{READY_PREFIX}{port}", flush=True)
    uvicorn.Server(
        uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
    ).run(sockets=[listener])


if __name__ == "__main__":
    main()
