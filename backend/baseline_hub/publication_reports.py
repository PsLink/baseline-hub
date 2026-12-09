"""Name reviewed report files by their content."""

from hashlib import sha256
from pathlib import PurePosixPath

from baseline_hub.publication_metadata import link_reports
from baseline_hub.publishing_errors import PublishingError


def name_reports(files, variants, metadata_path):
    names = {}
    for file in files:
        if file.kind == "report" and file.path.endswith(".html"):
            path = PurePosixPath(file.path)
            digest = sha256(file.text.encode()).hexdigest()
            filename = f"{path.stem[:180]}-{digest}.html"
            names[path.name] = filename
            file.path = str(path.with_name(filename))
    if not names:
        return set()
    baseline = next((v for v in variants if v.get("role") == "baseline"), None)
    if baseline is None:
        return set()
    baseline_ref = f"{baseline['id']}@{baseline['version']}"
    pairs = {(baseline_ref, f"{v['id']}@{v['version']}") for v in variants
             if v.get("role") == "optimized"}
    for file in files:
        if file.kind == "metadata" and file.path == metadata_path:
            file.text, rows = link_reports(file.text, names, pairs)
            return rows
    return set()


def require_hashed_reports(files):
    for file in files:
        if file.get("kind") == "report" and file["path"].endswith(".html"):
            digest = sha256(file["text"].encode()).hexdigest()
            if not file["path"].endswith(f"-{digest}.html"):
                raise PublishingError("报告文件名已更新，请重新预览", "needs_review")
