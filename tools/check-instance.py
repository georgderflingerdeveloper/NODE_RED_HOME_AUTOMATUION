"""Vergleiche eine Installation lesend mit dem jüngsten XN300-Tag."""
import argparse
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
UPSTREAM = "https://github.com/georgderflingerdeveloper/NODE_RED_HOME_AUTOMATUION.git"
TAG = re.compile(r"refs/tags/xn300-usb-v([0-9]+)\.([0-9]+)\.([0-9]+)")


def git(*args):
    return subprocess.check_output(
        ["git", *args], cwd=ROOT, timeout=30,
        env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})


def latest():
    releases = {}
    refs = git("ls-remote", "--refs", "--tags", UPSTREAM, "xn300-usb-v*")
    for line in refs.decode().splitlines():
        sha, ref = line.split()
        match = TAG.fullmatch(ref)
        if match:
            releases[tuple(map(int, match.groups()))] = (ref, sha)
    if not releases:
        raise ValueError("Keine freigegebene Version gefunden")
    return releases[max(releases)]


def check(directory):
    ref, sha = latest()
    tag = ref.split("/")[-1]
    if subprocess.run(["git", "show-ref", "--verify", "--quiet", ref], cwd=ROOT).returncode == 1:
        print(tag, "Neue Freigabe verfügbar. Tag abrufen und Update prüfen.")
        return 1
    if git("rev-parse", "--verify", "--quiet", "--end-of-options", ref).decode().strip() != sha:
        raise ValueError("Lokaler Tag weicht von GitHub ab")
    files = git("ls-tree", "-r", "--name-only", ref, "--", "nodes/").decode().splitlines()
    if "nodes/xn300-release.cjs" not in files:
        raise ValueError("Unvollständige Freigabe")
    changed = []
    for name in files:
        target = directory / Path(name).name
        if not target.is_file() or target.read_bytes() != git("show", ref + ":" + name):
            changed.append(target.name)
    if changed:
        print(tag, "Update oder Prüfung erforderlich:", ", ".join(changed))
        return 1
    print(tag, "Alle", len(files), "Treiberdateien entsprechen GitHub.")
    return 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="Ordner mit xn300-release.cjs")
    args = parser.parse_args()
    try:
        sys.exit(check(args.directory))
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print("Abgleich offen. GitHub-Verbindung und lokale Freigabe prüfen.", error, file=sys.stderr)
        sys.exit(2)
