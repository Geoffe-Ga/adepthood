"""Guards that ``.github/dependabot.yml`` watches every dependency this repo ships.

Dependabot reads only the directories an entry names, and says nothing about the
ones it was never told of. The two Dockerfiles had no entry, so the web image
stayed on nginx 1.27 long after that branch stopped receiving security releases,
while the lockfiles beside it were bumped every week.

The file is parsed as text for the reason ``test_dependabot_ignores.py`` gives:
PyYAML is deliberately absent from this repo's requirements files.
"""

from __future__ import annotations

import pathlib
import re

import pytest

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent.parent
DEPENDABOT_CONFIG = REPO_ROOT / ".github" / "dependabot.yml"

# Every file that pins something we build or ship, and the ecosystem that reads it.
_WATCHED_FILES = {
    "backend/Dockerfile": "docker",
    "frontend/Dockerfile": "docker",
    "backend/requirements-lock.txt": "pip",
    "scripts/graph/requirements.txt": "pip",
    "frontend/package-lock.json": "npm",
}

_ENTRY = re.compile(
    r'^  - package-ecosystem: "(?P<ecosystem>[^"]+)"\n'
    r"(?P<body>(?:(?!  - package-ecosystem:).*\n?)*)",
    re.MULTILINE,
)
_DIRECTORY = re.compile(r'^    directory: "(?P<path>[^"]+)"', re.MULTILINE)
_DIRECTORIES = re.compile(r'^    directories:\n(?P<items>(?:      - "[^"]+"\n)+)', re.MULTILINE)


# One PR for small updates, none for new majors. The rule names an update type,
# not a version range, because a range would silence security updates as well.
_SKIPS_MAJORS = (
    '      - dependency-name: "*"\n'
    "        update-types:\n"
    '          - "version-update:semver-major"\n'
)
_GROUPS_SMALL_UPDATES = re.compile(
    r"^        update-types:\n"
    r'(?=(?:          - "\w+"\n)*          - "patch"\n)'
    r'(?=(?:          - "\w+"\n)*          - "minor"\n)',
    re.MULTILINE,
)


def watched_directories(config: str) -> set[tuple[str, str]]:
    """Return every ``(ecosystem, directory)`` pair a Dependabot config declares."""
    pairs: set[tuple[str, str]] = set()
    for entry in _ENTRY.finditer(config):
        body = entry.group("body")
        paths = [match.group("path") for match in _DIRECTORY.finditer(body)]
        for block in _DIRECTORIES.finditer(body):
            paths.extend(re.findall(r'"([^"]+)"', block.group("items")))
        pairs.update((entry.group("ecosystem"), path) for path in paths)
    return pairs


@pytest.mark.parametrize(("manifest", "ecosystem"), sorted(_WATCHED_FILES.items()))
def test_every_shipped_manifest_is_watched(manifest: str, ecosystem: str) -> None:
    """Each pinned manifest exists and sits in a directory its ecosystem watches."""
    path = REPO_ROOT / manifest
    assert path.is_file(), f"{manifest} moved; point this guard and dependabot.yml at it"
    directory = "/" + path.parent.relative_to(REPO_ROOT).as_posix()
    watched = watched_directories(DEPENDABOT_CONFIG.read_text(encoding="utf-8"))
    assert (ecosystem, directory) in watched, (
        f"no {ecosystem} entry watches {directory}, so nothing proposes updates to {manifest}"
    )


def test_every_dockerfile_is_listed_here() -> None:
    """A new Dockerfile must join the table above, not go unwatched."""
    found = {
        path.relative_to(REPO_ROOT).as_posix()
        for depth in ("", "*/", "*/*/")
        for path in REPO_ROOT.glob(f"{depth}Dockerfile")
    }
    listed = {name for name, ecosystem in _WATCHED_FILES.items() if ecosystem == "docker"}
    assert found == listed


def test_the_parser_reads_both_directory_spellings() -> None:
    """``directory`` and ``directories`` both count, each for its own ecosystem."""
    config = (
        "updates:\n"
        '  - package-ecosystem: "npm"\n'
        '    directory: "/web"\n'
        '  - package-ecosystem: "docker"\n'
        "    directories:\n"
        '      - "/api"\n'
        '      - "/web"\n'
    )
    assert watched_directories(config) == {("npm", "/web"), ("docker", "/api"), ("docker", "/web")}


def test_every_entry_groups_small_updates_and_skips_majors() -> None:
    """No entry proposes majors, or one PR per small update."""
    entries = list(_ENTRY.finditer(DEPENDABOT_CONFIG.read_text(encoding="utf-8")))
    assert entries, "parsed no entries; this guard would be vacuous"
    for entry in entries:
        body = entry.group("body")
        name = entry.group("ecosystem")
        assert _SKIPS_MAJORS in body, f"a {name} entry still proposes major versions"
        assert _GROUPS_SMALL_UPDATES.search(body), f"a {name} entry does not batch small updates"
