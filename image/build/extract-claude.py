"""VSIX から Claude Code の本体（native-binary/claude）を取り出す。

引数: <VSIX のパス> <書き出すパス> <期待する版>
拡張の package.json の版が期待と違えば失敗する。
"""

import json
import os
import sys
import zipfile

MEMBER = "extension/resources/native-binary/claude"


def main():
    vsix, dest, expected = sys.argv[1], sys.argv[2], sys.argv[3]
    with zipfile.ZipFile(vsix) as z:
        version = json.loads(z.read("extension/package.json"))["version"]
        if version != expected:
            sys.exit(f"extension version {version} != expected {expected}")
        with z.open(MEMBER) as src, open(dest, "wb") as out:
            while chunk := src.read(1 << 20):
                out.write(chunk)
    os.chmod(dest, 0o755)
    print(f"extracted claude {version} to {dest}")


if __name__ == "__main__":
    main()
