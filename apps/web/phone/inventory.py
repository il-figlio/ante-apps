"""Collect the app's bundled dependency notices without contacting a registry."""
import hashlib
import json
from pathlib import Path
import sys

root = Path(__file__).resolve().parent
app = Path(sys.argv[1])
manifest = json.loads((root / "preview-sources.json").read_text(encoding="utf-8"))
files = manifest["views"] + manifest["assets"] + ["src/features/sessions/SessionScreen.tsx"]
files += [
    f"src/features/practice/relay/{side}/{name}.js"
    for side in ("before", "after")
    for name in ("comments", "views", "search")
]


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


inputs = {file: digest(app / file) for file in sorted(files)}
fingerprint = hashlib.sha256(json.dumps(inputs, sort_keys=True).encode()).hexdigest()
data = {
    "input_sha256": inputs,
    "inputs_fingerprint": fingerprint,
    "output_sha256": {
        item: digest(root / item)
        for item in ["preview/index.html", "preview/app.js", "preview-inline.html"]
    },
    "packages": [],
}

supplements = json.loads((app / "licenses/supplements.json").read_text(encoding="utf-8"))
blocks = [
    "Ante Mobile paired workspace preview\n\n"
    "Local source and licence references. The app notices, trademark terms and dependency licences continue to apply.\n"
    "The use of a provider name or mark does not indicate a live connection.\n"
]


def add(title, file):
    blocks.append(title + "\n" + "-" * len(title) + "\n" + file.read_text(encoding="utf-8"))


add("Ante Mobile", app / "LICENSE")
add("Expo template", app / "LICENSE-EXPO-TEMPLATE")
add("Ante repository", app / "../../LICENSE")
for name in manifest["packages"]:
    directory = app / "node_modules" / name
    package = json.loads((directory / "package.json").read_text(encoding="utf-8"))
    key = name + "@" + package["version"]
    docs = sorted(
        doc for doc in directory.iterdir()
        if doc.name.lower() in {"license", "license.md", "license.txt", "notice"}
    )
    for store in ("npm", "npmAdditional"):
        for ref in supplements[store].get(key, []):
            doc = app / "licenses/supplements" / (ref + ".txt")
            if digest(doc) != ref:
                raise ValueError("Supplement mismatch for " + key)
            docs.append(doc)
    if not docs:
        raise ValueError("Missing notice for " + key)
    for file in docs:
        add(key, file)
    data["packages"].append({
        "package": key,
        "declared": package.get("license"),
        "notices": [doc.relative_to(app).as_posix() for doc in docs],
    })

(root / "notice-copies.txt").write_text("\n\n".join(blocks), encoding="utf-8")
(root / "inventory.json").write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
print(len(files), "view and reference inputs,", len(blocks) - 1, "notice texts")
