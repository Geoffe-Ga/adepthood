"""Opt-in live provider lanes.

``test_anthropic_model_catalogue`` reconciles the model allowlist, while
``test_resonance_yield`` measures marginalia yield and habit detection on an
invented journal fixture, and ``test_reflection_quality`` scores the notes and
letters a real model writes for the synthetic corpus. Each lane is armed by an
explicit environment opt-in, which the two resonance lanes share; ordinary
pytest never performs provider traffic. An unarmed resonance lane is deselected
at collection (``conftest.py``), never skipped, so it cannot blur the scheduled
model check's skip-based "no verdict" signal.
"""
