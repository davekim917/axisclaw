"""Verify an approved stylesheet in outbound HTML or ZIP entries."""

import io
import json
import pathlib
import sys
import zipfile
import zlib
from html.parser import HTMLParser

HTML_SUFFIXES = (".html", ".htm")
CHECKED_SUFFIXES = (*HTML_SUFFIXES, ".zip")
MAX_HTML_BYTES = 16 * 1024 * 1024
MAX_ARCHIVE_MEMBERS = 4096
MAX_ARCHIVE_DEPTH = 3


INERT = {"template", "noscript", "title", "textarea", "iframe", "noframes", "xmp"}


class InvalidFoundation(Exception):
    pass


class FirstStylesheet(HTMLParser):
    def __init__(self):
        super().__init__()
        self.inert = []
        self.in_head = False
        self.past_head = False
        self.first = None
        self.collecting = False

    def handle_starttag(self, tag, attrs):
        if tag in INERT:
            self.inert.append(tag)
        if self.inert:
            return
        if tag == "head" and not self.past_head:
            self.in_head = True
        if tag == "body":
            self.in_head = False
            self.past_head = True
        if tag == "style" and self.first is None:
            self.first = []
            self.collecting = self.in_head and not attrs

    def handle_endtag(self, tag):
        if self.inert:
            if self.inert[-1] == tag:
                self.inert.pop()
            return
        if tag == "head":
            self.in_head = False
            self.past_head = True
        if tag == "style":
            self.collecting = False

    def handle_data(self, data):
        if self.collecting:
            self.first.append(data)


def check_html(data, foundation, marker):
    page = FirstStylesheet()
    try:
        page.feed(data.decode("utf-8"))
        page.close()
    except UnicodeError:
        return "Save the HTML as valid UTF-8."
    except (AttributeError, TypeError, ValueError) as error:
        return f"HTML foundation check could not parse the document: {type(error).__name__}."
    if not page.first or not "".join(page.first).lstrip().startswith(foundation):
        return f'Inline the approved "{marker}" foundation.'
    return None


def check_attachment(path, name, stylesheet, marker_or_error):
    if not name.lower().endswith(CHECKED_SUFFIXES):
        return None
    remaining = MAX_HTML_BYTES
    remaining_members = MAX_ARCHIVE_MEMBERS
    foundation = None

    def inspect(stream, name, depth):
        nonlocal remaining, remaining_members, foundation
        if name.lower().endswith(HTML_SUFFIXES):
            if foundation is None:
                if not stylesheet:
                    raise InvalidFoundation(marker_or_error)
                try:
                    foundation = pathlib.Path(stylesheet).read_bytes().decode("utf-8").strip()
                except (OSError, UnicodeError) as error:
                    raise InvalidFoundation("Cannot read the approved HTML foundation stylesheet.") from error
            data = stream.read(remaining + 1)
            remaining -= len(data)
            if remaining < 0:
                return "The HTML exceeds the delivery check's 16 MiB expanded size limit."
            return check_html(data, foundation, marker_or_error)
        if depth == MAX_ARCHIVE_DEPTH:
            return "The ZIP exceeds the delivery check's nesting limit."
        archive_stream = stream
        if depth:
            data = stream.read(remaining + 1)
            remaining -= len(data)
            if remaining < 0:
                return "The ZIP exceeds the delivery check's expanded size limit."
            archive_stream = io.BytesIO(data)
        with zipfile.ZipFile(archive_stream) as archive:
            members = archive.infolist()
            remaining_members -= len(members)
            if remaining_members < 0:
                return "The ZIP exceeds the delivery check's member limit."
            for member in members:
                if member.is_dir() or not member.filename.lower().endswith(CHECKED_SUFFIXES):
                    continue
                with archive.open(member) as data:
                    issue = inspect(data, member.filename, depth + 1)
                if issue:
                    return f"ZIP member {json.dumps(member.filename[:160])}: {issue}"
        return None

    try:
        with path.open("rb") as stream:
            return inspect(stream, name, 0)
    except (zipfile.BadZipFile, OSError, RuntimeError, NotImplementedError, zlib.error):
        return "Could not inspect the file or ZIP entries. Re-create the archive without encryption and retry."


def main():
    path, name, stylesheet, marker_or_error = sys.argv[1:5]
    try:
        failure = check_attachment(pathlib.Path(path), name, stylesheet, marker_or_error)
    except InvalidFoundation as error:
        print(f"{error} Ask the host operator to repair the registry.")
        return 78
    if failure:
        print(failure)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
