"""Fetch the exact DLLs specified by Hellgato's vendor manifest."""
import hashlib
import json
from pathlib import Path
from urllib.request import urlopen

root = Path(__file__).resolve().parent
manifest = json.loads((root / "../../vendor/mirabox-sdk/manifest.json").read_text())
target = root / "sdk"
target.mkdir(exist_ok=True)
for item in manifest["files"]:
    path = item["path"]
    url = f"https://raw.githubusercontent.com/{manifest['repository']}/{manifest['revision']}/{path}"
    with urlopen(url, timeout=30) as response:
        data = response.read(item["size"] + 1)
    blob = b"blob %d\0" % len(data) + data
    if len(data) != item["size"] or hashlib.sha1(blob).hexdigest() != item["gitBlobSha1"]:
        raise ValueError(f"Vendor integrity check failed for {path}")
    (target / Path(path).name).write_bytes(data)
