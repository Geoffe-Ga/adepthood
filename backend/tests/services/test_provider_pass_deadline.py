"""One app-provider pass spends one budget, retries and every dial included (#3916).

Without a vault a reflection reaches the provider through
:class:`services.marginalia.BotmasonResonanceLLM`. Each dial could take three
30 s attempts, and a pass dials up to three times (the reading, its one re-ask,
completion detection), so the server could still be working long after the
phone gave up at ``REFLECTION_TIMEOUT_MS``. The adapter now spends a single
:data:`~services.marginalia.PROVIDER_PASS_DEADLINE_SECONDS`, counted from its
first dial, across every dial it makes. ``tests/test_reflection_client_timeout``
holds the phone's wait above it.
"""

from __future__ import annotations

import asyncio

import pytest

from services import marginalia as marginalia_service
from services.botmason import LLMCreditExhaustedError, LLMProviderError, LLMResponse
from services.marginalia import BotmasonResonanceLLM, ProviderPassDeadlineError
from tests.support.fake_llm import real_provider_response

# A short budget keeps the suite fast. The dials below either return at once
# or never return, so no assertion rests on how long a sleep happened to take.
_TEST_BUDGET_SECONDS = 0.2


async def _hang(*_args: object, **_kwargs: object) -> LLMResponse:
    """A provider dial that never answers."""
    await asyncio.Event().wait()
    raise AssertionError  # pragma: no cover - the wait never returns


async def _answer(*_args: object, **_kwargs: object) -> LLMResponse:
    """A provider dial that answers at once."""
    return real_provider_response("[]")


@pytest.fixture(autouse=True)
def _short_budget(monkeypatch: pytest.MonkeyPatch) -> None:
    """Run every test here against a fraction-of-a-second budget."""
    monkeypatch.setattr(marginalia_service, "PROVIDER_PASS_DEADLINE_SECONDS", _TEST_BUDGET_SECONDS)


@pytest.mark.asyncio
async def test_a_dial_that_outlives_the_budget_fails_as_a_provider_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The overrun is the provider failure every caller already settles and refunds."""
    monkeypatch.setattr(marginalia_service, "generate_response", _hang)
    llm = BotmasonResonanceLLM(None)

    with pytest.raises(ProviderPassDeadlineError) as raised:
        await llm.complete("prompt")

    assert isinstance(raised.value, LLMProviderError)
    assert not isinstance(raised.value, LLMCreditExhaustedError)
    assert llm.usage == []


@pytest.mark.asyncio
async def test_every_dial_of_one_pass_shares_the_one_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A second dial gets what the first left, not a fresh budget of its own."""
    dials: list[str] = []

    async def first_slow_then_hang(prompt: str, *_args: object, **_kwargs: object) -> LLMResponse:
        dials.append(prompt)
        if len(dials) == 1:
            await asyncio.sleep(_TEST_BUDGET_SECONDS / 2)
            return real_provider_response("[]")
        return await _hang()

    monkeypatch.setattr(marginalia_service, "generate_response", first_slow_then_hang)
    llm = BotmasonResonanceLLM(None)
    loop = asyncio.get_running_loop()

    await llm.complete("first")
    started = loop.time()
    with pytest.raises(ProviderPassDeadlineError):
        await llm.complete("second")

    # The second dial was cut at the first dial's deadline, well inside a fresh one.
    assert loop.time() - started < _TEST_BUDGET_SECONDS
    assert len(llm.usage) == 1


@pytest.mark.asyncio
async def test_a_dial_after_the_budget_is_spent_is_refused_at_once(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A spent budget refuses the next dial before it reaches the provider."""
    dials: list[str] = []

    async def count_then_hang(prompt: str, *_args: object, **_kwargs: object) -> LLMResponse:
        dials.append(prompt)
        return await _hang()

    monkeypatch.setattr(marginalia_service, "generate_response", count_then_hang)
    llm = BotmasonResonanceLLM(None)
    with pytest.raises(ProviderPassDeadlineError):
        await llm.complete("first")

    with pytest.raises(ProviderPassDeadlineError):
        await llm.complete("second")

    assert dials == ["first"]


@pytest.mark.asyncio
async def test_the_budget_starts_at_the_first_dial_not_at_construction(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The wait for the account hold before the first dial is not the provider's time."""
    monkeypatch.setattr(marginalia_service, "generate_response", _answer)
    llm = BotmasonResonanceLLM(None)
    await asyncio.sleep(_TEST_BUDGET_SECONDS * 2)

    assert await llm.complete("prompt") == "[]"
    assert len(llm.usage) == 1
