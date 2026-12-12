"""Prepare a release before merging, then validate the exact commit CI is building."""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import sys
from pathlib import Path

MANIFEST = Path("client/package.json")
LOCK = Path("client/package-lock.json")
README = Path("README.md")
# The last installer built before the fork started tagging releases.
UNTAGGED = {"1.2.0": "c75559caf7c31f7c25f545f9abc9fb3b9ca031ed"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def command(*args):
    return subprocess.run(
        args, check=True, stdout=subprocess.PIPE, encoding="utf-8",
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ).stdout.strip()


def parts(value):
    require(isinstance(value, str) and re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", value),
            f"Expected a stable major.minor.patch version, got {value!r}")
    numbers = tuple(map(int, value.split(".")))
    require(max(numbers) <= 65535, "Version exceeds the Windows file version range")
    return numbers


def next_version(current, kind):
    major, minor, patch = parts(current)
    if kind == "major":
        return f"{major + 1}.0.0"
    if kind == "minor":
        return f"{major}.{minor + 1}.0"
    require(kind == "patch", "Choose major, minor or patch")
    return f"{major}.{minor}.{patch + 1}"


def section(version):
    return re.compile(r"^## What's new in " + re.escape(version) + r"\n\n(?P<notes>- [^\n]+(?:\n- [^\n]+)*)\n\n", re.M)


def validate(texts, previous=None):
    version = json.loads(texts[MANIFEST])["version"]
    current = parts(version)
    if previous is not None:
        require(current > parts(previous), f"Release version {version} must be newer than {previous}")
    lock = json.loads(texts[LOCK])
    require(lock["version"] == lock["packages"][""]["version"] == version, "Package lock version mismatch")
    readme = texts[README]
    require(f'alt="ATHENA Fork {version}"' in readme and f"/badge/fork-{version}-" in readme,
            "README version badge mismatch")
    match = section(version).search(readme)
    require(match and match["notes"].strip() != "-", "Missing README release notes for this version")
    return version, match["notes"]


def read_files():
    return {path: path.read_text(encoding="utf-8") for path in (MANIFEST, LOCK, README)}


def previous_version(base):
    require(re.fullmatch(r"[a-f0-9]{40}", base) and base != "0" * 40, "Missing previous main commit")
    command("git", "merge-base", "--is-ancestor", base, "HEAD")
    return json.loads(command("git", "show", f"{base}:{MANIFEST.as_posix()}"))["version"]


def check(base):
    return validate(read_files(), previous_version(base))


# Only the initial automation-only push can keep the shipped version. The
# draft writer always uses check(), even for an attempt to rerun that push.
SETUP_BASE = "9cb4626f662e63b5ec8dcaa1c9e5202a728e65d3"
SETUP_FILES = {
    ".github/actions/package/action.yml", ".github/release.py", ".github/test_release.py",
    ".github/verify-installer.ps1", ".github/workflows/pr-checks.yml",
    ".github/workflows/release.yml", "README.md",
}


def plan(base):
    if base == SETUP_BASE:
        changed = command("git", "diff", "--no-renames", "--name-only", base, "HEAD")
        if set(changed.splitlines()) == SETUP_FILES:
            version, _ = validate(read_files())
            require(version == previous_version(base), "Workflow setup must preserve the version")
            return None
    return check(base)[0]


def prepare(kind):
    texts = read_files()
    current, _ = validate(texts)
    version = next_version(current, kind)
    tag = f"refs/tags/v{current}"
    base = UNTAGGED.get(current, tag)
    # Resolve before touching any file. Missing history or a second bump must stop here.
    start = command("git", "rev-parse", "--verify", base + "^{commit}")
    require(previous_version(start) == current, f"Unexpected version at {base}")
    subjects = command("git", "log", "--reverse", "--no-merges", "--format=%s", f"{start}..HEAD")
    require(subjects, "No committed changes since the last version")
    notes = "\n".join(f"- {subject}" for subject in subjects.splitlines() if subject.strip())
    for path, count in ((MANIFEST, 1), (LOCK, 2)):
        texts[path] = texts[path].replace(f'"version": "{current}"', f'"version": "{version}"', count)
    readme = texts[README].replace(f'alt="ATHENA Fork {current}"', f'alt="ATHENA Fork {version}"', 1)
    readme = readme.replace(f"/badge/fork-{current}-", f"/badge/fork-{version}-", 1)
    texts[README] = section(current).sub(lambda _: f"## What's new in {version}\n\n{notes}\n\n", readme, count=1)
    require(validate(texts, current)[0] == version, "Could not update all version fields")
    for path, text in texts.items():
        newline = "\r\n" if b"\r\n" in path.read_bytes() else "\n"
        path.write_text(text, encoding="utf-8", newline=newline)
    print(f"Prepared {version}. Review the README bullets before merging into main.")


def api(path, *args):
    return json.loads(command("gh", "api", f"repos/{{owner}}/{{repo}}/{path}", *args))


def ensure_draft(version, notes, sha, checksum):
    tag = f"v{version}"
    ref = f"refs/tags/{tag}"
    refs = api(f"git/matching-refs/tags/{tag}")
    existing = next((item for item in refs if item["ref"] == ref), None)
    if existing:
        require(existing["object"]["sha"] == sha, f"{tag} already points to another commit")

    pages = api("releases?per_page=100", "--paginate", "--slurp")
    matches = [r for page in pages for r in page if r["tag_name"] == tag]
    marker = f"<!-- athena-windows:{sha} -->"
    if matches:
        require(existing and len(matches) == 1 and matches[0]["draft"] and marker in (matches[0]["body"] or ""),
                f"Refusing to modify an existing release for {tag}")
        draft = matches[0]
        if not draft["assets"]:
            # Nothing landed. A fresh NSIS build may have a different timestamp.
            body, count = re.subn(r"^SHA-256 [a-f0-9]{64}$", f"SHA-256 {checksum}", draft["body"], flags=re.M)
            require(count == 1, "Missing or ambiguous draft checksum")
            if body != draft["body"]:
                return api(f"releases/{draft['id']}", "-X", "PATCH", "-f", f"body={body}")
        return draft

    # Creating a draft alone can defer tag creation until publication.
    if not existing:
        api("git/refs", "-X", "POST", "-f", f"ref={ref}", "-f", f"sha={sha}")
    body = (f"{notes}\n\nWindows x64 · Manual installation · Unsigned installer\n\n"
            f"Built from {sha}. Verify the download with the attached SHA-256 file.\n\nSHA-256 {checksum}\n\n{marker}")
    return api("releases", "-X", "POST", "-f", f"tag_name={tag}", "-f", f"target_commitish={sha}",
               "-F", "draft=true", "-f", f"name=ATHENA Fork {version}", "-f", f"body={body}")


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def attach(release, path):
    require(release["draft"], "The release is already public")
    expected = "sha256:" + digest(path)
    command("gh", "release", "upload", release["tag_name"], str(path))
    updated = api(f"releases/{release['id']}")
    require(updated["draft"] and any(a["name"] == path.name and a["state"] == "uploaded"
            and a.get("digest") == expected for a in updated["assets"]), f"Upload verification failed for {path.name}")
    return updated


def stage_assets(release, installer, directory):
    # Keep the first verified upload on rerun. NSIS rebuilds can differ byte for byte.
    filename = f"ATHENA-Fork-Setup-{release['tag_name'][1:]}.exe"
    checksum = directory / (filename + ".sha256")
    assets = {asset["name"]: asset for asset in release["assets"]}
    require(assets.keys() <= {filename, checksum.name}, "Unexpected draft attachments")
    require(all(asset["state"] == "uploaded" for asset in assets.values()), "Incomplete upload needs review")
    require(release["draft"], "The release is already public")
    if filename not in assets:
        require(not assets, "Checksum without installer")
        package = directory / filename
        shutil.copyfile(installer, package)
        actual = digest(package)
        require(f"SHA-256 {actual}" in release["body"].splitlines(), "The installer changed before upload")
        release = attach(release, package)
    else:
        stored = assets[filename].get("digest") or ""
        require(re.fullmatch(r"sha256:[0-9a-f]{64}", stored), "Missing installer digest on GitHub")
        actual = stored.removeprefix("sha256:")
        require(f"SHA-256 {actual}" in release["body"].splitlines(), "Installer digest differs from the original build")

    checksum.write_bytes(f"{actual}  {filename}\n".encode("ascii"))
    if checksum.name in assets:
        require(assets[checksum.name].get("digest") == "sha256:" + digest(checksum), "Draft checksum mismatch")
    else:
        attach(release, checksum)


def draft(base):
    require(os.getenv("GITHUB_EVENT_NAME") == "push" and os.getenv("GITHUB_REF") == "refs/heads/main",
            "Drafts require a push to main")
    sha = os.environ["GITHUB_SHA"]
    require(command("git", "rev-parse", "HEAD") == sha, "Checkout differs from the event commit")
    command("git", "diff", "--quiet", "HEAD", "--", MANIFEST, LOCK, README)
    version, notes = check(base)
    installer = Path("client/release") / f"ATHENA Fork Setup {version}.exe"
    require(installer.is_file() and installer.stat().st_size, f"Missing {installer}")
    release = ensure_draft(version, notes, sha, digest(installer))
    with tempfile.TemporaryDirectory() as temp:
        stage_assets(release, installer, Path(temp))
    print(f"Verified draft for v{version} at {sha}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("prepare").add_argument("kind", choices=["major", "minor", "patch"])
    commands.add_parser("check").add_argument("base", help="Previous main commit SHA")
    commands.add_parser("plan").add_argument("base", help="Plan the GitHub Actions release for this push")
    commands.add_parser("draft").add_argument("base", help="Previous main commit SHA")
    args = parser.parse_args()
    try:
        if args.action == "prepare":
            prepare(args.kind)
        elif args.action == "check":
            print(check(args.base)[0])
        elif args.action == "plan":
            version = plan(args.base)
            with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
                print("build=" + ("true" if version else "false"), file=output)
            print(f"Release {version}" if version else "Initial workflow setup only. No release.")
        else:
            draft(args.base)
    except (ValueError, KeyError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
