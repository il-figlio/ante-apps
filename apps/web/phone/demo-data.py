"""One-file diffs from the fictional Relay project, with both sets of line numbers."""
from pathlib import Path
import difflib
import json
import sys

source = Path(sys.argv[1]) / "src/features/practice/relay"


def record(name):
    old, new = [
        (source / stage / (name + ".js")).read_text(encoding="utf-8").splitlines()
        for stage in ("before", "after")
    ]
    lines = []
    diff = difflib.SequenceMatcher(None, old, new, autojunk=False)
    for group in diff.get_grouped_opcodes(3):
        start1, start2 = group[0][1], group[0][3]
        count1, count2 = group[-1][2] - start1, group[-1][4] - start2
        hunk = f"@@ -{start1 + 1},{count1} +{start2 + 1},{count2} @@"
        lines.append(dict(kind="hunk", text=hunk))
        for key, a, b, c, d in group:
            if key in {"replace", "delete"}:
                lines.extend(
                    dict(kind="del", oldNumber=i + 1, newNumber=None, text=old[i])
                    for i in range(a, b)
                )
            if key in {"replace", "insert"}:
                lines.extend(
                    dict(kind="add", newNumber=i + 1, oldNumber=None, text=new[i])
                    for i in range(c, d)
                )
            if key == "equal":
                lines.extend(
                    dict(kind="context", newNumber=c + i - a + 1, oldNumber=i + 1, text=old[i])
                    for i in range(a, b)
                )
    return dict(
        relative="src/" + name + ".js",
        status="modified",
        staged=False,
        unstaged=True,
        additions=sum(item["kind"] == "add" for item in lines),
        deletions=sum(item["kind"] == "del" for item in lines),
        lines=lines,
    )


if __name__ == "__main__":
    samples = {"retry": "comments", "views": "views", "search": "search"}
    print(json.dumps({key: record(name) for key, name in samples.items()}, ensure_ascii=False))
