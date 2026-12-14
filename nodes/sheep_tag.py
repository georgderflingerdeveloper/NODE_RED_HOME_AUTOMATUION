"""Read a close-up of one ear tag. Only return a suggestion for human review."""
import csv
import io
import json
import re
import subprocess
import sys

from PIL import Image, ImageOps, UnidentifiedImageError


def tag_suggestion(tsv):
    lines = {}
    for word in csv.DictReader(io.StringIO(tsv), delimiter="\t", quoting=csv.QUOTE_NONE):
        if word["level"] == "5" and word["text"].strip():
            key = (word["block_num"], word["par_num"], word["line_num"])
            lines.setdefault(key, []).append(word)

    fragments = []
    for words in lines.values():
        line = "".join(w["text"] for w in words).upper()
        if not re.fullmatch(r"(?:[A-Z]{2})?[0-9]+(?:[-.][0-9]+)*|[A-Z]{2}", line):
            # An unreadable character inside a number could change the identity.
            if re.search(r"[0-9]", line):
                return None
            continue
        if any(float(w["conf"]) < 55 for w in words):
            return None
        fragments.append(line)
    candidate = "".join(fragments)
    if len(fragments) > 1 and not re.match(r"[A-Z]{2}", candidate):
        return None
    if re.fullmatch(r"(?:[A-Z]{2})?[0-9]+(?:[-.][0-9]+)*", candidate) and 4 <= sum(c.isdigit() for c in candidate) <= 16:
        return candidate
    return None


def read_photo(source):
    try:
        with Image.open(source, formats=["JPEG"]) as image:
            if max(image.size) > 2400:
                raise ValueError("Bitte das Foto über die Tierkartei aufnehmen oder auswählen.")
            grayscale = ImageOps.autocontrast(image.convert("L"))
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError) as error:
        raise ValueError("Das Foto konnte nicht gelesen werden.") from error
    image_bytes = io.BytesIO()
    grayscale.save(image_bytes, format="PPM")
    result = subprocess.run(
        ["tesseract", "stdin", "stdout", "-l", "eng", "--psm", "6", "tsv"],
        input=image_bytes.getvalue(), capture_output=True, check=True, timeout=16,
    )
    return tag_suggestion(result.stdout.decode("utf-8"))


if __name__ == "__main__":
    try:
        print(json.dumps({"tag": read_photo(io.BytesIO(sys.stdin.buffer.read()))}))
    except ValueError as error:
        print(json.dumps({"error": str(error)}))
