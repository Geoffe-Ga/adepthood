"""What a praxis page says, without what only its file needed (#4210).

Creek wrote its older pages as one sentence made from the page's own header:
"Praxis `Rest first` is a insight (proposed); review as_needed." It says nothing
about the practice and shows a stored value to a reader, so it is read as no
words at all. Its newer pages end on a link to their source, in the vault's own
link marks; the page already names its sources beside the text, so that line is
left out too.

Only these two exact shapes go. Anything else on a page is the writer's.
"""

from __future__ import annotations

import re
from typing import Annotated, Final

from pydantic import AfterValidator

_MADE_FROM_ITS_HEADER: Final = re.compile(
    r"Praxis `.*` is an? [a-z]+ \([a-z]+\)(?:; review [a-z_]+)?\."
)

#: The closing link, whole, or cut short where a vault capped an excerpt.
_SOURCE_LINK: Final = re.compile(r"(?:^|\s+)From \[\[[^\]\n]*(?:\]\]\.?)?\s*\Z")


def plain_praxis_text(text: str) -> str:
    """Return ``text`` as a reader should see it, or ``""`` when it says nothing."""
    if _MADE_FROM_ITS_HEADER.fullmatch(text.strip()):
        return ""
    return _SOURCE_LINK.sub("", text)


#: A praxis page's excerpt or body on a response.
PraxisText = Annotated[str, AfterValidator(plain_praxis_text)]
