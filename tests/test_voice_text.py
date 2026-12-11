from backend.voice.text import apply_corrections, end_at_forced_cut, start_after_forced_cut


def test_corrections_replace_whole_words_case_insensitively():
    assert apply_corrections("lo metemos en athenawork hoy", [("AthenaWork", "ATHENA Fork")]) == "lo metemos en ATHENA Fork hoy"
    assert apply_corrections("AthenaWorks", [("AthenaWork", "X")]) == "AthenaWorks"
    assert apply_corrections("sin cambios", [("", "X")]) == "sin cambios"


def test_forced_cut_drops_only_a_single_trailing_period():
    assert end_at_forced_cut("capaz de grabarme.") == "capaz de grabarme"
    assert end_at_forced_cut("¿vale?") == "¿vale?"
    assert end_at_forced_cut("y luego...") == "y luego..."


def test_text_after_a_forced_cut_continues_in_lowercase():
    assert start_after_forced_cut("El audio y lo demás") == "el audio y lo demás"
    assert start_after_forced_cut("Claude lo revisa") == "Claude lo revisa"
    assert start_after_forced_cut("MCP primero") == "MCP primero"
    assert start_after_forced_cut("Proyecto nuevo", preserved=["Proyecto"]) == "Proyecto nuevo"
    assert start_after_forced_cut("") == ""


def test_corrections_are_ordered_and_both_sides_are_literal():
    assert apply_corrections("¿A+B? aaab", [("a+b", "alias"), ("ALIAS", r"\1.$")]) == r"¿\1.$? aaab"
    assert start_after_forced_cut("¿Ahora?") == "¿Ahora?"
    assert end_at_forced_cut("todavía…") == "todavía…"
